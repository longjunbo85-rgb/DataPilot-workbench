import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StartupError } from '../errors.js';

export interface MigrationFile {
  version: number;
  name: string;
  file: string;
  checksum: string;
  sql: string;
}

export interface MigrationResult {
  applied: number[];
  alreadyApplied: number;
  schemaVersion: number;
}

const FILE_PATTERN = /^(\d{3})_([a-z0-9_]+)\.sql$/i;

export function loadMigrations(dir: string): MigrationFile[] {
  if (!existsSync(dir)) {
    throw new StartupError('MIGRATION_FAILED', `迁移目录不存在：${dir}`, { source: dir });
  }
  const files = readdirSync(dir)
    .filter((entry) => FILE_PATTERN.test(entry))
    .sort((a, b) => a.localeCompare(b));

  if (files.length === 0) {
    throw new StartupError('MIGRATION_FAILED', `迁移目录中没有 .sql 迁移文件：${dir}`, {
      source: dir
    });
  }

  const migrations = files.map((entry) => {
    const match = FILE_PATTERN.exec(entry);
    if (!match) {
      throw new StartupError('MIGRATION_FAILED', `无法解析迁移文件名：${entry}`, {
        source: entry
      });
    }
    const version = Number(match[1]);
    const name = match[2] as string;
    const file = path.join(dir, entry);
    const sql = readFileSync(file, 'utf8');
    const checksum = createHash('sha256').update(sql, 'utf8').digest('hex');
    return { version, name, file, checksum, sql };
  });

  const versions = new Set<number>();
  for (const migration of migrations) {
    if (versions.has(migration.version)) {
      throw new StartupError(
        'MIGRATION_FAILED',
        `迁移版本号重复：${migration.version}`,
        { source: migration.file, fieldPath: `version=${migration.version}` }
      );
    }
    versions.add(migration.version);
  }

  for (let index = 0; index < migrations.length; index += 1) {
    const expected = index + 1;
    const actual = migrations[index]?.version;
    if (actual !== expected) {
      throw new StartupError(
        'MIGRATION_FAILED',
        `迁移版本必须从 001 连续编号，缺少版本 ${String(expected).padStart(3, '0')}`,
        { source: migrations[index]?.file ?? dir }
      );
    }
  }

  return migrations;
}

type MigrationRow = { version: number; name: string; checksum: string };

function inspect(db: DatabaseSync, migrations: MigrationFile[], dir: string): number {
  if (Number(db.prepare('PRAGMA application_id').get()?.application_id)===0x44504342) {
    throw new StartupError('MIGRATION_FAILED',
      '这是冷备份核验副本，不能启动为工作区或执行迁移。', {source:dir,fieldPath:'application_id'});
  }
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  const tracked = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='schema_migrations'").get();
  if (!tracked && db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1").get()) {
    throw new StartupError('MIGRATION_FAILED', '已有数据库不是可识别的 DataPilot 迁移库', { source: dir });
  }
  const appliedRows = (tracked
    ? db.prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version ASC').all()
    : []) as MigrationRow[];
  if (version !== appliedRows.length || appliedRows.some((row, index) => row.version !== index + 1)) {
    throw new StartupError('MIGRATION_FAILED', '数据库版本与迁移历史不一致，未执行迁移',
      { source: dir, fieldPath: 'user_version' });
  }
  for (const row of appliedRows) {
    const current = migrations[row.version - 1];
    if (!current) {
      throw new StartupError(
        'MIGRATION_FAILED',
        `数据库已应用迁移 ${row.version}（${row.name}），但当前代码中缺少对应文件`,
        { source: dir, fieldPath: `version=${row.version}` }
      );
    }
    if (current.checksum !== row.checksum || current.name !== row.name) {
      throw new StartupError(
        'MIGRATION_FAILED',
        `已应用迁移 ${row.version} 的文件内容发生变化，拒绝继续启动。请新增迁移而不是修改历史迁移。`,
        { source: current.file, fieldPath: `version=${row.version}` }
      );
    }
  }

  return version;
}

function refuseUpgrade(version: number, target: number, file: string): void {
  if (version > 0 && version < target) {
    throw new StartupError('MIGRATION_FAILED',
      `工作区为 schema v${version}，当前程序需要 v${target}。为保护原库，本程序不会自动升级已有数据库。`,
      { source: file, fieldPath: 'user_version' });
  }
}

/** Must run before opening an existing workspace in writable or WAL mode. */
export function assertStartupMigrationSafe(file: string, dir: string): void {
  if (!existsSync(file)) return;
  const migrations = loadMigrations(dir);
  const db = new DatabaseSync(file, { readOnly: true });
  try { refuseUpgrade(inspect(db, migrations, dir), migrations.length, file); }
  finally { db.close(); }
}

/** All pending steps commit together, or leave the original schema unchanged. */
export function migrate(
  db: DatabaseSync, dir: string, options: { allowUpgrade?: boolean } = {}
): MigrationResult {
  const migrations = loadMigrations(dir);
  let currentFile = dir;
  db.exec('BEGIN IMMEDIATE');
  try {
    const alreadyApplied = inspect(db, migrations, dir);
    if (options.allowUpgrade === false) refuseUpgrade(alreadyApplied, migrations.length, dir);
    const applied: number[] = [];
    if (alreadyApplied < migrations.length) {
      db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (' +
        'version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT');
      for (const migration of migrations.slice(alreadyApplied)) {
        currentFile = migration.file;
        db.exec(migration.sql);
        db.prepare('INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)')
          .run(migration.version, migration.name, migration.checksum, new Date().toISOString());
        db.exec(`PRAGMA user_version = ${migration.version}`);
        applied.push(migration.version);
      }
      const integrity = db.prepare('PRAGMA quick_check').get();
      if (integrity?.quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
        throw Error('数据库完整性或引用关系校验未通过');
      }
    }
    const schemaVersion = inspect(db, migrations, dir);
    if (schemaVersion !== migrations.length) throw Error('迁移后版本校验未通过');
    db.exec('COMMIT');
    return { applied, alreadyApplied, schemaVersion };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve failure */ }
    if (error instanceof StartupError) throw error;
    throw new StartupError('MIGRATION_FAILED', '迁移未提交：' +
      (error instanceof Error ? error.message : String(error)), { source: currentFile, cause: error });
  }
}
