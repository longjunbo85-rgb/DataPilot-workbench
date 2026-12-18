import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';import type { RuntimeEnvironment } from '@datapilot/contracts';
import { StartupError } from './errors.js';
import { repoRoot as defaultRepoRoot } from './paths.js';

export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const RUNTIME_ENVIRONMENTS: readonly RuntimeEnvironment[] = [
  'development',
  'test',
  'production'
];

export interface AppConfig {
  app: {
    environment: RuntimeEnvironment;
  };
  server: {
    host: string;
    port: number;
  };
  storage: {
    dataRoot: string;
  };
  database: {
    file: string;
  };
  logging: {
    level: LogLevel;
    toFile: boolean;
  };
  security: {
    allowNonLoopback: boolean;
  };
}

export interface LoadedConfig {
  config: AppConfig;
  source: 'default' | 'file';
  sourcePath: string | null;
  /** 实际生效的环境变量名（不含值），用于启动诊断。 */
  overrides: string[];
}

interface PartialConfigFile {
  app?: { environment?: RuntimeEnvironment };
  server?: { host?: string; port?: number };
  storage?: { dataRoot?: string };
  database?: { file?: string };
  logging?: { level?: LogLevel; toFile?: boolean };
  security?: { allowNonLoopback?: boolean };
}

const configFileSchema = {
  $id: 'datapilot.configFile',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  properties: {
    app: {
      type: 'object',
      additionalProperties: false,
      properties: {
        environment: { type: 'string', enum: [...RUNTIME_ENVIRONMENTS] }
      }
    },
    server: {
      type: 'object',
      additionalProperties: false,
      properties: {
        host: { type: 'string', minLength: 1, maxLength: 255 },
        port: { type: 'integer', minimum: 1, maximum: 65535 }
      }
    },
    storage: {
      type: 'object',
      additionalProperties: false,
      properties: {
        dataRoot: { type: 'string', minLength: 1, maxLength: 1024 }
      }
    },
    database: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file: { type: 'string', minLength: 1, maxLength: 1024 }
      }
    },
    logging: {
      type: 'object',
      additionalProperties: false,
      properties: {
        level: { type: 'string', enum: [...LOG_LEVELS] },
        toFile: { type: 'boolean' }
      }
    },
    security: {
      type: 'object',
      additionalProperties: false,
      properties: {
        allowNonLoopback: { type: 'boolean' }
      }
    }
  }
} as const;

const ajv = new Ajv({ allErrors: true, strict: false, useDefaults: true });
const validateConfigFile: ValidateFunction<PartialConfigFile> = ajv.compile(configFileSchema);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

function toFieldPath(error: ErrorObject): string {
  const base = error.instancePath.replace(/^\//, '').replace(/\//g, '.');
  if (error.keyword === 'required' && typeof error.params === 'object' && error.params !== null) {
    const missing = (error.params as { missingProperty?: string }).missingProperty;
    return base.length > 0 && missing ? `${base}.${missing}` : (missing ?? base);
  }
  if (
    error.keyword === 'additionalProperties' &&
    typeof error.params === 'object' &&
    error.params !== null
  ) {
    const extra = (error.params as { additionalProperty?: string }).additionalProperty;
    if (extra) {
      return base.length > 0 ? `${base}.${extra}` : extra;
    }
  }
  return base.length > 0 ? base : '$';
}

function describeValidationError(error: ErrorObject, source: string): StartupError {
  const fieldPath = toFieldPath(error);
  return new StartupError(
    'CONFIG_INVALID',
    `配置项 ${fieldPath} 无效：${error.message ?? '未知校验错误'}`,
    { source, fieldPath }
  );
}

function readEnvString(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseBoolean(raw: string, key: string, source: string): boolean {
  if (raw === '1' || raw.toLowerCase() === 'true') {
    return true;
  }
  if (raw === '0' || raw.toLowerCase() === 'false') {
    return false;
  }
  throw new StartupError('CONFIG_INVALID', `环境变量 ${key} 必须是 true/false 或 1/0`, {
    source,
    fieldPath: key
  });
}

/**
 * 配置加载顺序：内置默认值 → 配置文件 → 环境变量。
 * 配置文件路径由 DATAPILOT_CONFIG 指定；未指定时若 config/datapilot.json 存在则自动读取。
 * 所有相对路径均相对仓库根目录解析，避免受启动目录影响。
 */
export function loadConfig(
  options: { env?: NodeJS.ProcessEnv; repoRoot?: string } = {}
): LoadedConfig {
  const env = options.env ?? process.env;
  const root = options.repoRoot ?? defaultRepoRoot;
  const overrides: string[] = [];

  const explicitConfig = readEnvString(env, 'DATAPILOT_CONFIG');
  let configPath: string | null = null;
  if (explicitConfig !== undefined) {
    configPath = path.isAbsolute(explicitConfig)
      ? explicitConfig
      : path.resolve(root, explicitConfig);
    if (!existsSync(configPath)) {
      throw new StartupError('CONFIG_INVALID', `配置文件不存在：${configPath}`, {
        source: configPath,
        fieldPath: 'DATAPILOT_CONFIG'
      });
    }
  } else {
    const candidate = path.join(root, 'config', 'datapilot.json');
    if (existsSync(candidate)) {
      configPath = candidate;
    }
  }

  let fileConfig: PartialConfigFile = {};
  if (configPath !== null) {
    let raw: string;
    try {
      raw = readFileSync(configPath, 'utf8');
    } catch (error) {
      throw new StartupError(
        'CONFIG_INVALID',
        `无法读取配置文件：${configPath}（${error instanceof Error ? error.message : String(error)}）`,
        { source: configPath, fieldPath: '$', cause: error }
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new StartupError(
        'CONFIG_INVALID',
        `配置文件不是合法 JSON：${configPath}（${error instanceof Error ? error.message : String(error)}）`,
        { source: configPath, fieldPath: '$', cause: error }
      );
    }
    if (!validateConfigFile(parsed)) {
      const first = validateConfigFile.errors?.[0];
      throw first
        ? describeValidationError(first, configPath)
        : new StartupError('CONFIG_INVALID', `配置文件校验失败：${configPath}`, {
            source: configPath,
            fieldPath: '$'
          });
    }
    fileConfig = parsed;
  }

  const nodeEnv = readEnvString(env, 'DATAPILOT_ENV') ?? readEnvString(env, 'NODE_ENV');
  let environment: RuntimeEnvironment;
  if (nodeEnv !== undefined) {
    environment =
      nodeEnv === 'test' || nodeEnv === 'production' || nodeEnv === 'development'
        ? nodeEnv
        : 'development';
    if (readEnvString(env, 'DATAPILOT_ENV') !== undefined) {
      overrides.push('DATAPILOT_ENV');
    }
  } else {
    environment = fileConfig.app?.environment ?? 'development';
  }

  const host = readEnvString(env, 'DATAPILOT_HOST') ?? fileConfig.server?.host ?? '127.0.0.1';
  if (readEnvString(env, 'DATAPILOT_HOST') !== undefined) {
    overrides.push('DATAPILOT_HOST');
  }

  let port = fileConfig.server?.port ?? 8787;
  const rawPort = readEnvString(env, 'DATAPILOT_PORT');
  if (rawPort !== undefined) {
    if (!/^\d+$/.test(rawPort)) {
      throw new StartupError('CONFIG_INVALID', `环境变量 DATAPILOT_PORT 必须是整数，收到：${rawPort}`, {
        source: 'env',
        fieldPath: 'DATAPILOT_PORT'
      });
    }
    port = Number(rawPort);
    overrides.push('DATAPILOT_PORT');
  }

  const dataRootValue =
    readEnvString(env, 'DATAPILOT_DATA_ROOT') ??
    fileConfig.storage?.dataRoot ??
    path.join('runtime', 'data');
  if (readEnvString(env, 'DATAPILOT_DATA_ROOT') !== undefined) {
    overrides.push('DATAPILOT_DATA_ROOT');
  }

  const dataRoot = path.isAbsolute(dataRootValue)
    ? path.normalize(dataRootValue)
    : path.resolve(root, dataRootValue);

  const databaseFileValue =
    readEnvString(env, 'DATAPILOT_DB_FILE') ?? fileConfig.database?.file ?? '';
  if (readEnvString(env, 'DATAPILOT_DB_FILE') !== undefined) {
    overrides.push('DATAPILOT_DB_FILE');
  }
  const databaseFile =
    databaseFileValue.length > 0
      ? path.isAbsolute(databaseFileValue)
        ? path.normalize(databaseFileValue)
        : path.resolve(root, databaseFileValue)
      : path.join(dataRoot, 'db', 'datapilot.db');

  const levelValue = readEnvString(env, 'DATAPILOT_LOG_LEVEL') ?? fileConfig.logging?.level ?? 'info';
  if (readEnvString(env, 'DATAPILOT_LOG_LEVEL') !== undefined) {
    overrides.push('DATAPILOT_LOG_LEVEL');
  }
  if (!(LOG_LEVELS as readonly string[]).includes(levelValue)) {
    throw new StartupError(
      'CONFIG_INVALID',
      `日志级别无效：${levelValue}（允许值：${LOG_LEVELS.join(', ')}）`,
      { source: 'env', fieldPath: 'DATAPILOT_LOG_LEVEL' }
    );
  }

  const rawToFile = readEnvString(env, 'DATAPILOT_LOG_TO_FILE');
  const toFile =
    rawToFile !== undefined
      ? parseBoolean(rawToFile, 'DATAPILOT_LOG_TO_FILE', 'env')
      : (fileConfig.logging?.toFile ?? true);
  if (rawToFile !== undefined) {
    overrides.push('DATAPILOT_LOG_TO_FILE');
  }

  const rawAllowNonLoopback = readEnvString(env, 'DATAPILOT_ALLOW_NON_LOOPBACK');
  const allowNonLoopback =
    rawAllowNonLoopback !== undefined
      ? parseBoolean(rawAllowNonLoopback, 'DATAPILOT_ALLOW_NON_LOOPBACK', 'env')
      : (fileConfig.security?.allowNonLoopback ?? false);
  if (rawAllowNonLoopback !== undefined) {
    overrides.push('DATAPILOT_ALLOW_NON_LOOPBACK');
  }

  const config: AppConfig = {
    app: { environment },
    server: { host, port },
    storage: { dataRoot },
    database: { file: databaseFile },
    logging: { level: levelValue as LogLevel, toFile },
    security: { allowNonLoopback }
  };

  if (!validateConfigFile(config)) {
    const first = validateConfigFile.errors?.[0];
    throw first
      ? describeValidationError(first, configPath ?? 'defaults')
      : new StartupError('CONFIG_INVALID', '合并后的配置校验失败', { fieldPath: '$' });
  }

  if (config.database.file === '') {
    throw new StartupError('CONFIG_INVALID', '数据库文件路径不能为空', {
      fieldPath: 'database.file'
    });
  }

  if (!LOOPBACK_HOSTS.has(config.server.host) && !config.security.allowNonLoopback) {
    throw new StartupError(
      'CONFIG_INVALID',
      `默认只允许绑定回环地址（127.0.0.1、::1、localhost），当前为 ${config.server.host}。` +
        '如确需局域网访问，请显式设置 security.allowNonLoopback 或 DATAPILOT_ALLOW_NON_LOOPBACK=1。',
      { source: configPath ?? 'defaults', fieldPath: 'server.host' }
    );
  }

  return {
    config,
    source: configPath ? 'file' : 'default',
    sourcePath: configPath,
    overrides
  };
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}
