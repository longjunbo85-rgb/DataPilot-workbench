import { loadConfig } from '../config.js';
import { openDatabase } from '../db/connection.js';
import { assertStartupMigrationSafe, migrate } from '../db/migrate.js';
import { StartupError } from '../errors.js';
import { upgradeCopy } from '../db/upgrade-copy.js';
import { createPathLayout, ensureRuntimeDirectories, repoRoot } from '../paths.js';

try {
  const loaded = loadConfig();
  const paths = createPathLayout({
    repoRoot,
    dataRoot: loaded.config.storage.dataRoot,
    databaseFile: loaded.config.database.file
  });
  if (process.argv.length > 2) {
    const [flag, source, target, ...extra] = process.argv.slice(2);
    if (flag !== '--upgrade-copy' || !source || !target || extra.length) {
      throw Error('用法：npm run db:migrate -- --upgrade-copy <已关闭的数据库> <不存在的本地验证副本>');
    }
    console.log(JSON.stringify({ ok: true, ...(await upgradeCopy(source, target, paths.migrationsDir)) }, null, 2));
    process.exit(0);
  }
  assertStartupMigrationSafe(paths.databaseFile, paths.migrationsDir);
  ensureRuntimeDirectories(paths);
  const handle = openDatabase(paths.databaseFile);
  try {
    const result = migrate(handle.db, paths.migrationsDir, { allowUpgrade: false });
    console.log(
      JSON.stringify(
        {
          ok: true,
          databaseFile: paths.databaseFile,
          applied: result.applied,
          alreadyApplied: result.alreadyApplied,
          schemaVersion: result.schemaVersion
        },
        null,
        2
      )
    );
  } finally {
    handle.close();
  }
} catch (error) {
  if (error instanceof StartupError) {
    console.error(
      `[DataPilot] 迁移失败 [${error.code}] ${error.message} 来源=${error.source ?? '未知'} 字段=${
        error.fieldPath ?? '未知'
      }`
    );
    process.exit(2);
  }
  console.error(
    `[DataPilot] 迁移失败 ${error instanceof Error ? error.message : String(error)}`
  );
  process.exit(1);
}
