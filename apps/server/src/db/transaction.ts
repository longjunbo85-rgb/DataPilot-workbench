import type { DatabaseSync } from 'node:sqlite';

/** 同步 SQLite 写事务；失败时回滚并原样抛出异常。 */
export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  // 项目恢复包裹已有仓储事务：只释放内层保存点，最外层仍可一次撤销所有写入。
  // SQLite 对同名保存点按栈匹配；固定名称，不拼接任何外部值。
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT datapilot_nested' : 'BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec(nested ? 'RELEASE SAVEPOINT datapilot_nested' : 'COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec(nested
        ? 'ROLLBACK TO SAVEPOINT datapilot_nested; RELEASE SAVEPOINT datapilot_nested'
        : 'ROLLBACK');
    } catch {
      // 回滚失败时保留原始异常，避免掩盖根因。
    }
    throw error;
  }
}

/** 一致性读事务：在 WAL 下读取稳定快照，不阻塞其他写入者。 */
export function withReadTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN DEFERRED');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 保留原始异常。
    }
    throw error;
  }
}
