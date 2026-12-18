import { accessSync, constants, statfsSync } from 'node:fs';
import type {
  DatabaseHealthCheck,
  HealthResponse,
  HealthState,
  StageId
} from '@datapilot/contracts';
import type { LoadedConfig } from '../../config.js';
import { isLoopbackHost } from '../../config.js';
import type { DatabaseHandle } from '../../db/connection.js';
import type { PathLayout } from '../../paths.js';

export interface HealthContext {
  config: LoadedConfig;
  db: DatabaseHandle;
  paths: PathLayout;
  startedAt: string;
  version: string;
  stage: StageId;
}

export interface HealthResult {
  health: HealthResponse;
  httpStatus: 200 | 503;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 健康检查读取真实运行状态：SQLite 查询、迁移版本、数据目录写入权限与剩余空间。
 * 任一项失败时整体为 degraded，并返回 HTTP 503，不能伪装为正常。
 */
export function collectHealth(ctx: HealthContext): HealthResult {
  const checks: HealthResponse['checks'] = {
    api: {
      status: 'ok',
      latencyMs: 0,
      detail: 'HTTP 服务可响应',
      version: ctx.version,
      stage: ctx.stage
    },
    database: {
      status: 'ok',
      latencyMs: null,
      detail: null,
      schemaVersion: 0,
      migrationsApplied: 0,
      journalMode: 'unknown',
      file: ctx.db.file,
      sizeBytes: 0
    },
    storage: {
      status: 'ok',
      latencyMs: null,
      detail: null,
      dataRoot: ctx.paths.dataRoot,
      writable: false,
      freeBytes: null
    },
    config: {
      status: 'ok',
      latencyMs: 0,
      detail: ctx.config.sourcePath ?? '使用默认配置',
      source: ctx.config.source,
      overrides: ctx.config.overrides,
      host: ctx.config.config.server.host,
      port: ctx.config.config.server.port
    }
  };

  const dbStart = performance.now();
  try {
    ctx.db.db.prepare('SELECT 1 AS ok').get();
    const databaseCheck: DatabaseHealthCheck = {
      status: 'ok',
      latencyMs: roundMs(performance.now() - dbStart),
      detail: 'SQLite 连接正常',
      schemaVersion: ctx.db.schemaVersion(),
      migrationsApplied: ctx.db.migrationsApplied(),
      journalMode: ctx.db.journalMode(),
      file: ctx.db.file,
      sizeBytes: ctx.db.sizeBytes()
    };
    if (databaseCheck.schemaVersion < 1) {
      databaseCheck.status = 'error';
      databaseCheck.detail = '数据库尚未执行迁移';
    }
    checks.database = databaseCheck;
  } catch (error) {
    checks.database = {
      ...checks.database,
      status: 'error',
      latencyMs: roundMs(performance.now() - dbStart),
      detail: `SQLite 检查失败：${errorMessage(error)}`
    };
  }

  const storageStart = performance.now();
  try {
    accessSync(ctx.paths.dataRoot, constants.W_OK);
    let freeBytes: number | null = null;
    try {
      const stats = statfsSync(ctx.paths.dataRoot);
      freeBytes = stats.bsize * stats.bavail;
    } catch {
      freeBytes = null;
    }
    checks.storage = {
      status: 'ok',
      latencyMs: roundMs(performance.now() - storageStart),
      detail: '数据根目录可写',
      dataRoot: ctx.paths.dataRoot,
      writable: true,
      freeBytes
    };
  } catch (error) {
    checks.storage = {
      ...checks.storage,
      status: 'error',
      latencyMs: roundMs(performance.now() - storageStart),
      detail: `数据根目录不可写：${errorMessage(error)}`
    };
  }

  const states: HealthState[] = [
    checks.api.status,
    checks.database.status,
    checks.storage.status,
    checks.config.status
  ];
  const status: HealthState = states.every((state) => state === 'ok') ? 'ok' : 'degraded';

  return {
    health: {
      status,
      version: ctx.version,
      stage: ctx.stage,
      startedAt: ctx.startedAt,
      uptimeMs: Math.max(0, Date.now() - Date.parse(ctx.startedAt)),
      checks
    },
    httpStatus: status === 'ok' ? 200 : 503
  };
}

export function isLoopbackServer(config: LoadedConfig): boolean {
  return isLoopbackHost(config.config.server.host);
}
