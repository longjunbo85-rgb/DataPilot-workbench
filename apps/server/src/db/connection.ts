import { mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { StartupError } from '../errors.js';

export interface DatabaseHandle {
  readonly db: DatabaseSync;
  readonly file: string;
  schemaVersion(): number;
  migrationsApplied(): number;
  journalMode(): string;
  sizeBytes(): number;
  close(): void;
}

function readScalarNumber(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as Record<string, unknown> | undefined;
  if (!row) {
    return 0;
  }
  const value = Object.values(row)[0];
  return typeof value === 'number' ? value : Number(value ?? 0);
}

/**
 * 打开 SQLite 元数据库并设置运行期 PRAGMA。
 * T0 只使用 Node 内置 node:sqlite，避免本地原生模块编译与 ABI 风险。
 */
export function openDatabase(file: string): DatabaseHandle {
  let db: DatabaseSync;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    db = new DatabaseSync(file);
  } catch (error) {
    throw new StartupError('DATABASE_UNAVAILABLE', `无法打开数据库文件：${file}`, {
      source: file,
      cause: error
    });
  }

  try {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA synchronous = NORMAL;');
  } catch (error) {
    db.close();
    throw new StartupError('DATABASE_UNAVAILABLE', `SQLite 初始化失败：${file}`, {
      source: file,
      cause: error
    });
  }

  let closed = false;

  const handle: DatabaseHandle = {
    db,
    file,
    schemaVersion(): number {
      return readScalarNumber(db, 'PRAGMA user_version');
    },
    migrationsApplied(): number {
      try {
        return readScalarNumber(db, 'SELECT COUNT(*) AS count FROM schema_migrations');
      } catch {
        return 0;
      }
    },
    journalMode(): string {
      try {
        const row = db.prepare('PRAGMA journal_mode').get() as
          | { journal_mode?: string }
          | undefined;
        return row?.journal_mode ?? 'unknown';
      } catch {
        return 'unknown';
      }
    },
    sizeBytes(): number {
      try {
        return statSync(file).size;
      } catch {
        return 0;
      }
    },
    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      db.close();
    }
  };

  return handle;
}
