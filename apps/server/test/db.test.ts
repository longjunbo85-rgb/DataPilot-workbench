import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/connection.js';
import { loadMigrations, migrate } from '../src/db/migrate.js';
import { StartupError } from '../src/errors.js';
import { repoRoot } from '../src/paths.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function copyMigrations(target: string): string {
  const source = path.join(repoRoot, 'db', 'migrations');
  mkdirSync(target, { recursive: true });
  copyFileSync(path.join(source, '001_init.sql'), path.join(target, '001_init.sql'));
  return target;
}

describe('T0 数据库与迁移', () => {
  it('创建数据库、执行迁移并可通过 SQLite 识别版本', () => {
    const dir = makeTempDir('datapilot-db-');
    const handle = openDatabase(path.join(dir, 'db', 'test.db'));
    try {
      expect(handle.journalMode()).toBe('wal');
      expect(handle.schemaVersion()).toBe(0);
      expect(handle.migrationsApplied()).toBe(0);

      const result = migrate(handle.db, path.join(repoRoot, 'db', 'migrations'));
      expect(result.applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
      expect(result.schemaVersion).toBe(23);
      expect(handle.schemaVersion()).toBe(23);
      expect(handle.migrationsApplied()).toBe(23);

      const tables = (
        handle.db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          'audit_events',
          'evidence_records',
          'permission_grants',
          'project_events',
          'projects',
          'project_backups',
          'schema_migrations',
          'tasks'
        ])
      );
    } finally {
      handle.close();
    }
  });

  it('重复执行迁移保持幂等', () => {
    const dir = makeTempDir('datapilot-migrate-');
    const handle = openDatabase(path.join(dir, 'test.db'));
    try {
      const first = migrate(handle.db, path.join(repoRoot, 'db', 'migrations'));
      const second = migrate(handle.db, path.join(repoRoot, 'db', 'migrations'));
      expect(first.applied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
      expect(second.applied).toEqual([]);
      expect(second.alreadyApplied).toBe(23);
      expect(second.schemaVersion).toBe(23);
    } finally {
      handle.close();
    }
  });

  it('保存基础记录后关闭并重新读取', () => {
    const dir = makeTempDir('datapilot-persist-');
    const file = path.join(dir, 'test.db');
    const projectId = randomUUID();
    const now = new Date().toISOString();

    const first = openDatabase(file);
    migrate(first.db, path.join(repoRoot, 'db', 'migrations'));
    first.db
      .prepare(
        `INSERT INTO projects
          (id, name, revision, workspace_id, status, idempotency_key, created_at, updated_at)
         VALUES (?, ?, 1, ?, 'active', ?, ?, ?)`
      )
      .run(projectId, '持久化测试项目', 'local-workspace', 'persist-key-0001', now, now);
    first.close();

    const second = openDatabase(file);
    try {
      expect(second.schemaVersion()).toBe(23);
      const row = second.db
        .prepare('SELECT id, name, revision, status FROM projects WHERE id = ?')
        .get(projectId) as { id: string; name: string; revision: number; status: string };
      expect(row).toEqual({
        id: projectId,
        name: '持久化测试项目',
        revision: 1,
        status: 'active'
      });
    } finally {
      second.close();
    }
  });

  it('T0 数据库可兼容迁移到 T4，不要求重建', () => {
    const v1Migrations = makeTempDir('datapilot-v1-migrations-');
    copyMigrations(v1Migrations);
    const dbDir = makeTempDir('datapilot-v1-db-');
    const handle = openDatabase(path.join(dbDir, 'test.db'));
    const projectId = randomUUID();
    const now = new Date().toISOString();
    try {
      const v1 = migrate(handle.db, v1Migrations);
      expect(v1.schemaVersion).toBe(1);
      handle.db
        .prepare(
          `INSERT INTO projects
            (id, name, revision, workspace_id, status, idempotency_key, created_at, updated_at)
           VALUES (?, 'T0 旧项目', 1, 'local-workspace', 'active', 'v1-key-0001', ?, ?)`
        )
        .run(projectId, now, now);

      const v2 = migrate(handle.db, path.join(repoRoot, 'db', 'migrations'));
      expect(v2.applied).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
      expect(v2.schemaVersion).toBe(23);

      const row = handle.db
        .prepare(
          `SELECT description, template_id, template_version, project_type, layers, config,
                  directory_name
           FROM projects WHERE id = ?`
        )
        .get(projectId) as {
        description: string | null;
        template_id: string;
        template_version: number;
        project_type: string;
        layers: string;
        config: string;
        directory_name: string;
      };
      expect(row.description).toBeNull();
      expect(row.template_id).toBe('blank');
      expect(row.template_version).toBe(1);
      expect(row.project_type).toBe('blank');
      expect(row.layers).toBe('[]');
      expect(row.config).toBe('{}');
      expect(row.directory_name).toBe(`project-${projectId}`);
    } finally {
      handle.close();
    }
  });

  it('从 T3 v4 原地加上 T4 表，保留旧项目、旧迁移校验和及数据', () => {
    const legacy = makeTempDir('datapilot-v4-migrations-');
    const full = path.join(repoRoot, 'db', 'migrations');
    for (const old of loadMigrations(full).filter(m => m.version <= 4)) {
      copyFileSync(old.file, path.join(legacy, path.basename(old.file)));
    }
    const handle = openDatabase(path.join(makeTempDir('datapilot-v4-db-'), 'test.db'));
    const id = randomUUID();
    const now = new Date().toISOString();
    try {
      expect(migrate(handle.db, legacy).schemaVersion).toBe(4);
      handle.db.prepare(`INSERT INTO projects (id,name,revision,workspace_id,status,idempotency_key,created_at,updated_at)
        VALUES (?, 'T3 合成旧项目', 1, 'local-workspace', 'active', 't3-to-t4-key', ?, ?)`).run(id, now, now);
      const oldHistory = handle.db.prepare('SELECT version,checksum FROM schema_migrations WHERE version <= 4').all();
      expect(migrate(handle.db, full)).toEqual({ applied: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23], alreadyApplied: 4, schemaVersion: 23 });
      expect(handle.db.prepare('SELECT version,checksum FROM schema_migrations WHERE version <= 4').all()).toEqual(oldHistory);
      expect(handle.db.prepare('SELECT name FROM projects WHERE id = ?').get(id)).toEqual({name:'T3 合成旧项目'});
      expect(handle.db.prepare('SELECT COUNT(*) AS total FROM t4_knowledge_events').get()).toEqual({total:0});
      expect(handle.db.prepare('SELECT COUNT(*) AS total FROM t4_relationships').get()).toEqual({total:0});
      expect(handle.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(migrate(handle.db, full).applied).toEqual([]);
    } finally { handle.close(); }
  });

  it('v6 合成工作区增量迁移到 v8：旧项目与 ETL 任务不受影响', () => {
    const all = path.join(repoRoot, 'db', 'migrations');
    const previous = makeTempDir('datapilot-v6-migrations-');
    for (const step of loadMigrations(all).filter(x=>x.version<=6)) {
      copyFileSync(step.file,path.join(previous,path.basename(step.file)));
    }
    const handle=openDatabase(path.join(makeTempDir('datapilot-v6-db-'),'db.sqlite'));
    const pid=randomUUID(), tid=randomUUID(), stamp=new Date().toISOString();
    try {
      expect(migrate(handle.db,previous).schemaVersion).toBe(6);
      handle.db.prepare(`INSERT INTO projects(id,name,revision,workspace_id,status,idempotency_key,created_at,updated_at)
        VALUES (?, '既有合成 ETL 项目', 1, 'local-workspace', 'active', 'v6-join-upgrade', ?, ?)`).run(pid,stamp,stamp);
      handle.db.prepare(`INSERT INTO tasks(id,project_id,type,state,idempotency_key,created_at,updated_at)
        VALUES (?, ?, 'etl.projection.v1', 'draft', 'v6-single-task', ?, ?)`).run(tid,pid,stamp,stamp);
      const versions=handle.db.prepare('SELECT version,checksum FROM schema_migrations WHERE version<=6').all();
      expect(migrate(handle.db,all)).toEqual({applied:[7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23],alreadyApplied:6,schemaVersion:23});
      expect(handle.db.prepare('SELECT version,checksum FROM schema_migrations WHERE version<=6').all()).toEqual(versions);
      expect(handle.db.prepare('SELECT project_id,type,state FROM tasks WHERE id=?').get(tid))
        .toEqual({project_id:pid,type:'etl.projection.v1',state:'draft'});
      expect(handle.db.prepare('SELECT COUNT(*) AS n FROM etl_join_lineage_edges').get()).toEqual({n:0});
      expect(handle.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { handle.close(); }
  });

  it('v7 合成工作区升级到 v8，旧迁移与已有双表任务保持不变', () => {
    const all = path.join(repoRoot, 'db', 'migrations');
    const prior = makeTempDir('datapilot-v7-migrations-');
    for (const step of loadMigrations(all).filter(x=>x.version<=7)) {
      copyFileSync(step.file,path.join(prior,path.basename(step.file)));
    }
    const handle=openDatabase(path.join(makeTempDir('datapilot-v7-db-'),'db.sqlite'));
    const pid=randomUUID(), tid=randomUUID(), stamp=new Date().toISOString();
    try {
      expect(migrate(handle.db,prior).schemaVersion).toBe(7);
      handle.db.prepare(`INSERT INTO projects(id,name,revision,workspace_id,status,idempotency_key,created_at,updated_at)
        VALUES (?, 'v7 合成双表项目', 1, 'local-workspace', 'active', 'metric-registry-upgrade', ?, ?)`).run(pid,stamp,stamp);
      handle.db.prepare(`INSERT INTO tasks(id,project_id,type,state,idempotency_key,created_at,updated_at)
        VALUES (?, ?, 'etl.signed-pair.v1', 'draft', 'v7-task', ?, ?)`).run(tid,pid,stamp,stamp);
      const registered=handle.db.prepare('SELECT version,checksum FROM schema_migrations WHERE version<=7').all();
      expect(migrate(handle.db,all)).toEqual({applied:[8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23],alreadyApplied:7,schemaVersion:23});
      expect(handle.db.prepare('SELECT version,checksum FROM schema_migrations WHERE version<=7').all()).toEqual(registered);
      expect(handle.db.prepare('SELECT project_id,type,state FROM tasks WHERE id=?').get(tid))
        .toEqual({project_id:pid,type:'etl.signed-pair.v1',state:'draft'});
      expect(handle.db.prepare('SELECT COUNT(*) AS n FROM metric_registry_receipts').get()).toEqual({n:0});
      expect(handle.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { handle.close(); }
  });

  it('v8 合成工作区升级到 v9，新归档为空且保留项目与原迁移', () => {
    const all = path.join(repoRoot, 'db', 'migrations');
    const prior = makeTempDir('datapilot-v8-migrations-');
    for (const step of loadMigrations(all).filter(x => x.version <= 8)) {
      copyFileSync(step.file, path.join(prior, path.basename(step.file)));
    }
    const handle = openDatabase(path.join(makeTempDir('datapilot-v8-db-'), 'db.sqlite'));
    try {
      expect(migrate(handle.db, prior).schemaVersion).toBe(8);
      const pid = randomUUID(), stamp = new Date().toISOString();
      handle.db.prepare(`INSERT INTO projects(id,name,revision,workspace_id,status,idempotency_key,created_at,updated_at)
        VALUES (?, 'v8 合成指标项目', 1, 'local-workspace', 'active', 'metric-publication-upgrade', ?, ?)`).run(pid, stamp, stamp);
      const registered = handle.db.prepare('SELECT version,checksum FROM schema_migrations WHERE version <= 8').all();
      expect(migrate(handle.db, all)).toEqual({ applied: [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23], alreadyApplied: 8, schemaVersion: 23 });
      expect(handle.db.prepare('SELECT version,checksum FROM schema_migrations WHERE version <= 8').all()).toEqual(registered);
      expect(handle.db.prepare('SELECT name FROM projects WHERE id=?').get(pid)).toEqual({ name: 'v8 合成指标项目' });
      expect(handle.db.prepare('SELECT COUNT(*) AS n FROM metric_local_publications').get()).toEqual({ n: 0 });
      expect(handle.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { handle.close(); }
  });

  it('v9 合成项目升级到 v10，旧本地归档表与迁移保持，新会话表为空', () => {
    const all = path.join(repoRoot, 'db', 'migrations');
    const prior = makeTempDir('datapilot-v9-migrations-');
    for (const step of loadMigrations(all).filter(x => x.version <= 9)) {
      copyFileSync(step.file, path.join(prior, path.basename(step.file)));
    }
    const handle = openDatabase(path.join(makeTempDir('datapilot-v9-db-'), 'db.sqlite'));
    try {
      expect(migrate(handle.db, prior).schemaVersion).toBe(9);
      const pid = randomUUID(), stamp = new Date().toISOString();
      handle.db.prepare(`INSERT INTO projects(id,name,revision,workspace_id,status,idempotency_key,created_at,updated_at)
        VALUES (?, 'v9 合成项目', 1, 'local-workspace', 'active', 'local-agent-upgrade', ?, ?)`).run(pid, stamp, stamp);
      const registered = handle.db.prepare('SELECT version,checksum FROM schema_migrations WHERE version <= 9').all();
      const priorArchive = handle.db.prepare("SELECT sql FROM sqlite_schema WHERE name='metric_local_publications'").get();
      expect(migrate(handle.db, all)).toEqual({ applied: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23], alreadyApplied: 9, schemaVersion: 23 });
      expect(handle.db.prepare('SELECT version,checksum FROM schema_migrations WHERE version <= 9').all()).toEqual(registered);
      expect(handle.db.prepare("SELECT sql FROM sqlite_schema WHERE name='metric_local_publications'").get()).toEqual(priorArchive);
      expect(handle.db.prepare('SELECT name FROM projects WHERE id=?').get(pid)).toEqual({ name: 'v9 合成项目' });
      expect(handle.db.prepare('SELECT COUNT(*) AS n FROM local_agent_runs').get()).toEqual({ n: 0 });
      expect(handle.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { handle.close(); }
  });

  it('v11 合成工作区升级到 v23，保留受控会话、指标归档结构和旧校验和', () => {
    const full = path.join(repoRoot, 'db', 'migrations');
    const prior = makeTempDir('datapilot-v11-migrations-');
    for (const step of loadMigrations(full).filter(x => x.version <= 11)) {
      copyFileSync(step.file, path.join(prior, path.basename(step.file)));
    }
    const handle = openDatabase(path.join(makeTempDir('datapilot-v11-db-'), 'db.sqlite'));
    try {
      expect(migrate(handle.db, prior).schemaVersion).toBe(11);
      const pid = randomUUID(), stamp = new Date().toISOString();
      handle.db.prepare(`INSERT INTO projects(id,name,revision,workspace_id,status,idempotency_key,created_at,updated_at)
        VALUES (?, 'v11 合成项目', 1, 'local-workspace', 'active', 'workflow-upgrade', ?, ?)`).run(pid, stamp, stamp);
      const definition = "SELECT name,sql FROM sqlite_schema WHERE name IN ('agent_control_runs','agent_handoff_leases','metric_local_publications') ORDER BY name";
      const tally = 'SELECT version,checksum FROM schema_migrations WHERE version <= 11';
      const structure = handle.db.prepare(definition).all();
      const migrated = handle.db.prepare(tally).all();
      expect(structure).toHaveLength(3);
      expect(migrate(handle.db, full)).toEqual({ applied: [12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23], alreadyApplied: 11, schemaVersion: 23 });
      expect(handle.db.prepare(definition).all()).toEqual(structure);
      expect(handle.db.prepare(tally).all()).toEqual(migrated);
      expect(handle.db.prepare('SELECT name FROM projects WHERE id=?').get(pid)).toEqual({ name: 'v11 合成项目' });
      expect(handle.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { handle.close(); }
  });

  it('v12 合成工作区升级到 v23，保留工作流、指标归档结构和旧校验和', () => {
    const full = path.join(repoRoot, 'db', 'migrations');
    const prior = makeTempDir('datapilot-v12-migrations-');
    for (const step of loadMigrations(full).filter(x => x.version <= 12)) {
      copyFileSync(step.file, path.join(prior, path.basename(step.file)));
    }
    const handle = openDatabase(path.join(makeTempDir('datapilot-v12-db-'), 'db.sqlite'));
    try {
      expect(migrate(handle.db, prior).schemaVersion).toBe(12);
      const pid = randomUUID(), stamp = new Date().toISOString();
      handle.db.prepare(`INSERT INTO projects(id,name,revision,workspace_id,status,idempotency_key,created_at,updated_at)
        VALUES (?, 'v12 合成项目', 1, 'local-workspace', 'active', 'training-upgrade', ?, ?)`).run(pid, stamp, stamp);
      const definition = "SELECT name,sql FROM sqlite_schema WHERE name IN ('local_workflow_runs','agent_handoff_leases','metric_local_publications') ORDER BY name";
      const tally = 'SELECT version,checksum FROM schema_migrations WHERE version <= 12';
      const structure = handle.db.prepare(definition).all();
      const migrated = handle.db.prepare(tally).all();
      expect(structure).toHaveLength(3);
      expect(migrate(handle.db, full)).toEqual({ applied: [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23], alreadyApplied: 12, schemaVersion: 23 });
      expect(handle.db.prepare(definition).all()).toEqual(structure);
      expect(handle.db.prepare(tally).all()).toEqual(migrated);
      expect(handle.db.prepare('SELECT name FROM projects WHERE id=?').get(pid)).toEqual({ name: 'v12 合成项目' });
      expect(handle.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally { handle.close(); }
  });

  it('已应用迁移文件被修改时拒绝启动', () => {
    const migrationsDir = makeTempDir('datapilot-migrations-');
    copyMigrations(migrationsDir);
    const dbDir = makeTempDir('datapilot-checksum-');
    const handle = openDatabase(path.join(dbDir, 'test.db'));
    try {
      migrate(handle.db, migrationsDir);
      appendFileSync(path.join(migrationsDir, '001_init.sql'), '\n-- changed after apply\n', 'utf8');
      expect(() => migrate(handle.db, migrationsDir)).toThrowError(StartupError);
      try {
        migrate(handle.db, migrationsDir);
      } catch (error) {
        const startup = error as StartupError;
        expect(startup.code).toBe('MIGRATION_FAILED');
        expect(startup.message).toContain('内容发生变化');
        expect(startup.source).toContain('001_init.sql');
      }
    } finally {
      handle.close();
    }
  });

  it('迁移版本不连续时拒绝执行', () => {
    const migrationsDir = makeTempDir('datapilot-gap-');
    copyMigrations(migrationsDir);
    writeFileSync(path.join(migrationsDir, '003_fake.sql'), 'SELECT 1;', 'utf8');
    expect(() => loadMigrations(migrationsDir)).toThrowError(StartupError);
    try {
      loadMigrations(migrationsDir);
    } catch (error) {
      expect((error as StartupError).message).toContain('缺少版本 002');
    }
  });

  it('迁移目录缺失时给出明确错误', () => {
    expect(() => loadMigrations(path.join(repoRoot, 'db', 'not-exists'))).toThrowError(
      StartupError
    );
  });
});
