import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StartupError } from '../src/errors.js';
import { loadConfig } from '../src/config.js';
import { createTempRepo } from './helpers.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

async function makeRepo(): Promise<string> {
  const repo = await createTempRepo();
  cleanups.push(repo.cleanup);
  return repo.root;
}

function writeConfig(root: string, value: unknown, name = 'datapilot.json'): string {
  const dir = path.join(root, 'config');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
  return file;
}

function expectConfigError(fn: () => unknown, fieldPath: string): void {
  try {
    fn();
    throw new Error('预期抛出 CONFIG_INVALID，但调用成功');
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError);
    const startup = error as StartupError;
    expect(startup.code).toBe('CONFIG_INVALID');
    expect(startup.fieldPath).toBe(fieldPath);
    expect(startup.message.length).toBeGreaterThan(0);
  }
}

describe('T0 配置加载', () => {
  it('无配置文件时使用回环地址与运行目录默认值', async () => {
    const root = await makeRepo();
    const loaded = loadConfig({ env: {}, repoRoot: root });
    expect(loaded.source).toBe('default');
    expect(loaded.sourcePath).toBeNull();
    expect(loaded.config.server.host).toBe('127.0.0.1');
    expect(loaded.config.server.port).toBe(8787);
    expect(loaded.config.storage.dataRoot).toBe(path.join(root, 'runtime', 'data'));
    expect(loaded.config.database.file).toBe(
      path.join(root, 'runtime', 'data', 'db', 'datapilot.db')
    );
    expect(loaded.config.app.environment).toBe('development');
    expect(loaded.config.logging.toFile).toBe(true);
    expect(loaded.config.security.allowNonLoopback).toBe(false);
  });

  it('读取配置文件并记录来源', async () => {
    const root = await makeRepo();
    const file = writeConfig(root, {
      server: { host: '127.0.0.1', port: 9911 },
      storage: { dataRoot: 'data-custom' },
      logging: { level: 'debug', toFile: false },
      app: { environment: 'production' }
    });
    const loaded = loadConfig({ env: {}, repoRoot: root });
    expect(loaded.source).toBe('file');
    expect(loaded.sourcePath).toBe(file);
    expect(loaded.config.server.port).toBe(9911);
    expect(loaded.config.storage.dataRoot).toBe(path.join(root, 'data-custom'));
    expect(loaded.config.database.file).toBe(
      path.join(root, 'data-custom', 'db', 'datapilot.db')
    );
    expect(loaded.config.logging.level).toBe('debug');
    expect(loaded.config.logging.toFile).toBe(false);
    expect(loaded.config.app.environment).toBe('production');
  });

  it('环境变量覆盖配置文件并记录生效项', async () => {
    const root = await makeRepo();
    writeConfig(root, {
      server: { host: '127.0.0.1', port: 9911 },
      logging: { level: 'debug' }
    });
    const loaded = loadConfig({
      env: {
        DATAPILOT_PORT: '9922',
        DATAPILOT_LOG_LEVEL: 'warn',
        DATAPILOT_LOG_TO_FILE: 'false',
        DATAPILOT_ENV: 'test'
      },
      repoRoot: root
    });
    expect(loaded.config.server.port).toBe(9922);
    expect(loaded.config.logging.level).toBe('warn');
    expect(loaded.config.logging.toFile).toBe(false);
    expect(loaded.config.app.environment).toBe('test');
    expect(loaded.overrides).toContain('DATAPILOT_PORT');
    expect(loaded.overrides).toContain('DATAPILOT_LOG_LEVEL');
  });

  it('坏 JSON 配置文件给出可定位错误', async () => {
    const root = await makeRepo();
    const file = writeConfig(root, '{"server": {');
    try {
      loadConfig({ env: {}, repoRoot: root });
      throw new Error('预期配置文件解析失败');
    } catch (error) {
      expect(error).toBeInstanceOf(StartupError);
      const startup = error as StartupError;
      expect(startup.code).toBe('CONFIG_INVALID');
      expect(startup.source).toBe(file);
      expect(startup.fieldPath).toBe('$');
      expect(startup.message).toContain(file);
    }
  });

  it('非法端口类型定位到 server.port', async () => {
    const root = await makeRepo();
    writeConfig(root, { server: { port: 'abc' } });
    expectConfigError(() => loadConfig({ env: {}, repoRoot: root }), 'server.port');
  });

  it('未知配置项定位到具体字段', async () => {
    const root = await makeRepo();
    writeConfig(root, { server: { port: 8787, magic: true } });
    expectConfigError(() => loadConfig({ env: {}, repoRoot: root }), 'server.magic');
  });

  it('默认拒绝非回环绑定并定位 server.host', async () => {
    const root = await makeRepo();
    writeConfig(root, { server: { host: '0.0.0.0' } });
    expectConfigError(() => loadConfig({ env: {}, repoRoot: root }), 'server.host');
  });

  it('显式允许后可绑定非回环地址', async () => {
    const root = await makeRepo();
    writeConfig(root, {
      server: { host: '0.0.0.0' },
      security: { allowNonLoopback: true }
    });
    const loaded = loadConfig({ env: {}, repoRoot: root });
    expect(loaded.config.server.host).toBe('0.0.0.0');
    expect(loaded.config.security.allowNonLoopback).toBe(true);
  });

  it('DATAPILOT_CONFIG 指向不存在文件时立即失败', async () => {
    const root = await makeRepo();
    const missing = path.join(root, 'config', 'missing.json');
    expectConfigError(
      () => loadConfig({ env: { DATAPILOT_CONFIG: missing }, repoRoot: root }),
      'DATAPILOT_CONFIG'
    );
  });

  it('非法环境变量端口给出可定位错误', async () => {
    const root = await makeRepo();
    expectConfigError(
      () => loadConfig({ env: { DATAPILOT_PORT: 'abc' }, repoRoot: root }),
      'DATAPILOT_PORT'
    );
  });

  it('非法日志开关值给出可定位错误', async () => {
    const root = await makeRepo();
    expectConfigError(
      () => loadConfig({ env: { DATAPILOT_LOG_TO_FILE: 'maybe' }, repoRoot: root }),
      'DATAPILOT_LOG_TO_FILE'
    );
  });
});
