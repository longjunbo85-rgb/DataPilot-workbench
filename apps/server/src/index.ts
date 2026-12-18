import type { FastifyInstance } from 'fastify';
import { APP_STAGE, CONTRACT_VERSION } from '@datapilot/contracts';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { openDatabase, type DatabaseHandle } from './db/connection.js';
import { assertStartupMigrationSafe, migrate } from './db/migrate.js';
import { StartupError } from './errors.js';
import { createLogger, type LoggerHandle } from './logger.js';
import {
  createPathLayout,
  ensureRuntimeDirectories,
  repoRoot
} from './paths.js';
import type { RuntimeContext } from './runtime.js';
import { SERVER_VERSION } from './constants.js';

interface StartupFailurePayload {
  level: 'fatal';
  time: string;
  app: string;
  code: string;
  message: string;
  source: string | null;
  path: string | null;
}

function buildFailurePayload(error: unknown): StartupFailurePayload {
  const startup = error instanceof StartupError ? error : null;
  return {
    level: 'fatal',
    time: new Date().toISOString(),
    app: 'datapilot-server',
    code: startup?.code ?? 'STARTUP_FAILED',
    message: error instanceof Error ? error.message : String(error),
    source: startup?.source ?? null,
    path: startup?.fieldPath ?? null
  };
}

async function failStartup(error: unknown, loggerHandle: LoggerHandle | null): Promise<never> {
  const payload = buildFailurePayload(error);
  const location = ` 来源=${payload.source ?? '未知'} 字段=${payload.path ?? '未知'}`;
  console.error(`[DataPilot] 启动失败 [${payload.code}] ${payload.message}${location}`);
  console.error(JSON.stringify(payload));
  if (loggerHandle) {
    loggerHandle.logger.fatal(payload, 'startup failed');
    try {
      await loggerHandle.close();
    } catch {
      // 启动失败时日志关闭失败不应掩盖根因。
    }
  }
  process.exit(error instanceof StartupError ? 2 : 1);
}

function isShutdownMessage(message: unknown): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as { type?: unknown }).type === 'shutdown'
  );
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  let configHandle: ReturnType<typeof loadConfig>;
  try {
    configHandle = loadConfig();
  } catch (error) {
    await failStartup(error, null);
    return;
  }

  const config = configHandle.config;
  const paths = createPathLayout({
    repoRoot,
    dataRoot: config.storage.dataRoot,
    databaseFile: config.database.file
  });

  let loggerHandle: LoggerHandle | null = null;
  let dbHandle: DatabaseHandle | null = null;
  let app: FastifyInstance | null = null;

  try {
    assertStartupMigrationSafe(paths.databaseFile, paths.migrationsDir);
    ensureRuntimeDirectories(paths);
    loggerHandle = createLogger(config, paths.logDir);
    dbHandle = openDatabase(paths.databaseFile);
    const migration = migrate(dbHandle.db, paths.migrationsDir, { allowUpgrade: false });

    const runtime: RuntimeContext = {
      config: configHandle,
      db: dbHandle,
      paths,
      logger: loggerHandle.logger,
      startedAt,
      version: SERVER_VERSION,
      stage: APP_STAGE,
      contractVersion: CONTRACT_VERSION
    };

    app = await buildApp(runtime);
    await app.listen({ host: config.server.host, port: config.server.port });

    const address = app.server.address();
    const actualPort =
      typeof address === 'object' && address !== null ? address.port : config.server.port;
    runtime.config.config.server.port = actualPort;

    loggerHandle.logger.info(
      {
        host: config.server.host,
        port: actualPort,
        dataRoot: paths.dataRoot,
        databaseFile: paths.databaseFile,
        productVersion: SERVER_VERSION, apiContractVersion: CONTRACT_VERSION, compatibilityStage: APP_STAGE,
        migrationsApplied: migration.applied,
        schemaVersion: migration.schemaVersion,
        environment: config.app.environment
      },
      'DataPilot server ready'
    );

    process.send?.({
      type: 'ready',
      host: config.server.host,
      port: actualPort,
      pid: process.pid,
      schemaVersion: migration.schemaVersion
    });

    let shuttingDown = false;
    const shutdown = async (reason: string, exitCode: number): Promise<void> => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      loggerHandle?.logger.info({ reason }, 'shutting down');
      const forceExit = setTimeout(() => {
        loggerHandle?.logger.fatal({ reason }, 'shutdown timeout, forcing exit');
        process.exit(1);
      }, 5000);
      forceExit.unref();

      try {
        await app?.close();
      } catch (error) {
        loggerHandle?.logger.error({ err: error }, 'failed to close http server');
      }
      try {
        dbHandle?.close();
      } catch (error) {
        loggerHandle?.logger.error({ err: error }, 'failed to close database');
      }
      try {
        await loggerHandle?.close();
      } catch {
        // 忽略日志关闭异常。
      }
      clearTimeout(forceExit);
      process.exit(exitCode);
    };

    process.on('SIGINT', () => void shutdown('SIGINT', 0));
    process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
    process.on('message', (message) => {
      if (isShutdownMessage(message)) {
        void shutdown('ipc', 0);
      }
    });
    process.on('uncaughtException', (error) => {
      loggerHandle?.logger.fatal({ err: error }, 'uncaught exception');
      void shutdown('uncaughtException', 1);
    });
    process.on('unhandledRejection', (reason) => {
      loggerHandle?.logger.fatal({ err: reason }, 'unhandled rejection');
      void shutdown('unhandledRejection', 1);
    });
  } catch (error) {
    if (app) {
      try {
        await app.close();
      } catch {
        // 启动失败时忽略关闭异常。
      }
    }
    try {
      dbHandle?.close();
    } catch {
      // 启动失败时忽略关闭异常。
    }
    await failStartup(error, loggerHandle);
  }
}

void main();
