import { createHash } from 'node:crypto';
import { createReadStream, constants, lstatSync, realpathSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './connection.js';
import { migrate } from './migrate.js';

async function digest(file: string): Promise<string> {
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(file)) sha.update(chunk);
  return sha.digest('hex');
}

/** Offline, local-only schema rehearsal, not a project or disaster-recovery backup. */
export async function upgradeCopy(input: string, output: string, migrations: string) {
  const source = path.resolve(input);
  const target = path.resolve(output);
  const parent = path.dirname(target);
  const original = lstatSync(source);
  if (path.relative(source,realpathSync.native(source)) || !original.isFile() || original.nlink !== 1 ||
      original.isSymbolicLink() || path.relative(parent,realpathSync.native(parent))) {
    throw Error('输入和输出目录必须直接指向普通本地路径，不得包含链接');
  }
  const assertOffline = () => {
    for (const sidecar of ['-journal','-wal','-shm']) {
      if (lstatSync(source + sidecar, {throwIfNoEntry:false})) {
        throw Error('检测到数据库运行文件。关闭工作台并正常退出后再执行；请勿手动删除运行文件。');
      }
    }
  };
  assertOffline();
  const before = await digest(source);
  // COPYFILE_EXCL prevents overwriting the original, another rehearsal, or a linked existing file.
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  assertOffline();
  if (await digest(target) !== before || await digest(source) !== before) {
    throw Error('工作区在复制过程中发生变化；输出副本未升级，不可使用');
  }
  const probe = new DatabaseSync(target, {readOnly:true});
  let from: number;
  try {
    from = Number(probe.prepare('PRAGMA user_version').get()?.user_version);
    if (probe.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw Error('副本完整性校验未通过');
  } finally { probe.close(); }
  const db = openDatabase(target);
  let result;
  try { result = migrate(db.db, migrations, { allowUpgrade: true }); }
  finally { db.close(); }
  assertOffline();
  if (await digest(source) !== before) throw Error('原文件在测试期间被其他进程改动，请勿使用输出副本。');
  return { from, ...result, sourceSha256: before, upgradedSha256: await digest(target) };
}
