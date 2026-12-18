import type { StageId, SystemInfo } from '@datapilot/contracts';
import { APP_NAME } from '@datapilot/contracts';
import type { LoadedConfig } from '../../config.js';
import { isLoopbackHost } from '../../config.js';
import type { DatabaseHandle } from '../../db/connection.js';
import type { PathLayout } from '../../paths.js';

export interface SystemContext {
  config: LoadedConfig;
  db: DatabaseHandle;
  paths: PathLayout;
  startedAt: string;
  version: string;
  stage: StageId;
  contractVersion: string;
}

export function collectSystemInfo(ctx: SystemContext): SystemInfo {
  return {
    appName: APP_NAME,
    version: ctx.version,
    stage: ctx.stage,
    contractVersion: ctx.contractVersion,
    environment: ctx.config.config.app.environment,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
    server: {
      host: ctx.config.config.server.host,
      port: ctx.config.config.server.port,
      loopbackOnly: isLoopbackHost(ctx.config.config.server.host)
    },
    paths: {
      repoRoot: ctx.paths.repoRoot,
      dataRoot: ctx.paths.dataRoot,
      databaseFile: ctx.paths.databaseFile,
      logDir: ctx.paths.logDir,
      webDist: ctx.paths.webDist,
      migrationsDir: ctx.paths.migrationsDir
    },
    database: {
      schemaVersion: ctx.db.schemaVersion(),
      migrationsApplied: ctx.db.migrationsApplied(),
      journalMode: ctx.db.journalMode()
    },
    configSource: ctx.config.source,
    configOverrides: ctx.config.overrides,
    startedAt: ctx.startedAt
  };
}
