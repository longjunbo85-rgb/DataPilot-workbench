import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { pino } from 'pino';
import { CONTRACT_VERSION, APP_STAGE } from '@datapilot/contracts';
import { loadConfig } from '../src/config.js';
import { openDatabase, type DatabaseHandle } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { buildApp } from '../src/app.js';
import { createPathLayout, ensureRuntimeDirectories, repoRoot } from '../src/paths.js';
import type { RuntimeContext } from '../src/runtime.js';
import { SERVER_VERSION } from '../src/constants.js';

export interface TestRuntime {
  app: FastifyInstance;
  ctx: RuntimeContext;
  db: DatabaseHandle;
  dataRoot: string;
  close(): Promise<void>;
}

export interface TestRuntimeOptions {
  dataRoot?: string;
  cleanup?: boolean;
  /** Synthetic P02 integration: do not create a database file. */
  memoryDb?: boolean;
}

/** 为每个测试创建独立临时数据根，执行真实迁移后构建应用。 */
export async function createTestRuntime(
  envOverrides: NodeJS.ProcessEnv = {},
  options: TestRuntimeOptions = {}
): Promise<TestRuntime> {
  const dataRoot = options.dataRoot ?? mkdtempSync(path.join(tmpdir(), 'datapilot-test-'));
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    DATAPILOT_DATA_ROOT: dataRoot,
    DATAPILOT_LOG_LEVEL: 'silent',
    DATAPILOT_LOG_TO_FILE: 'false',
    ...envOverrides
  };

  const loaded = loadConfig({ env, repoRoot });
  const paths = createPathLayout({
    repoRoot,
    dataRoot: loaded.config.storage.dataRoot,
    databaseFile: loaded.config.database.file
  });
  ensureRuntimeDirectories(paths);

  const logger = pino({ level: 'silent' });
  const db = openDatabase(options.memoryDb ? ':memory:' : paths.databaseFile);
  if(options.memoryDb && db.db.prepare('PRAGMA database_list').all().some(r=>r.file!=='')) throw Error('Expected an in-memory test database');
  migrate(db.db, paths.migrationsDir);

  const ctx: RuntimeContext = {
    config: loaded,
    db,
    paths,
    logger,
    startedAt: new Date().toISOString(),
    version: SERVER_VERSION,
    stage: APP_STAGE,
    contractVersion: CONTRACT_VERSION
  };

  const app = await buildApp(ctx, { serveWeb: false });
  await app.ready();

  return {
    app,
    ctx,
    db,
    dataRoot,
    async close(): Promise<void> {
      await app.close();
      db.close();
      if (options.cleanup !== false) {
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  };
}

export async function createTempRepo(): Promise<{ root: string; cleanup(): void }> {
  const root = mkdtempSync(path.join(tmpdir(), 'datapilot-repo-'));
  return {
    root,
    cleanup(): void {
      rmSync(root, { recursive: true, force: true });
    }
  };
}
