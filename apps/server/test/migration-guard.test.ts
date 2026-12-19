import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { assertStartupMigrationSafe, loadMigrations, migrate } from '../src/db/migrate.js';
import { upgradeCopy } from '../src/db/upgrade-copy.js';
import { repoRoot } from '../src/paths.js';
import { DocumentLibrary } from '../src/modules/knowledge/documents-store.js';

const roots: string[] = [];
const fresh = () => {
  const root = mkdtempSync(path.join(realpathSync.native(tmpdir()), 'dp-migration-guard-'));
  roots.push(root);
  return root;
};
const full = path.join(repoRoot,'db','migrations');
function old() {
  const dir=fresh(), file=path.join(dir,'legacy.db');
  copyFileSync(path.join(full,'001_init.sql'),path.join(dir,'001_init.sql'));
  const db=new DatabaseSync(file);
  migrate(db,dir);
  db.close();
  return {dir,file};
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root,{recursive:true,force:true});
});
describe('保留原库的安全迁移',()=>{
  it('正常启动拒绝升级旧数据库，保留原文件字节',()=>{
    const {file}=old();
    const before=readFileSync(file);
    expect(()=>assertStartupMigrationSafe(file,full)).toThrow(/不会自动升级已有数据库/);
    expect(readFileSync(file)).toEqual(before);
  });
  it('第二条待执行迁移失败时，回滚该批之前的所有新表和版本',()=>{
    const {dir,file}=old();
    writeFileSync(path.join(dir,'002_example.sql'),'CREATE TABLE pending (id INTEGER);');
    writeFileSync(path.join(dir,'003_example.sql'),'CREATE TABLE broken SQL');
    const db=new DatabaseSync(file);
    try {
      expect(()=>migrate(db,dir)).toThrow(/迁移未提交/);
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
      expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'pending'").get()).toBeUndefined();
      expect(db.prepare('SELECT version FROM schema_migrations').all()).toEqual([{version:1}]);
    } finally { db.close(); }
  });
  it('验证副本升级和源文件哈希，拒绝覆盖已有输出',async()=>{
    const {dir,file}=old();
    const before=readFileSync(file), target=path.join(dir,'upgrade.db');
    const result=await upgradeCopy(file,target,full);
    expect(result).toMatchObject({from:1,schemaVersion:23,alreadyApplied:1,applied:[2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23]});
    expect(result.sourceSha256).not.toBe(result.upgradedSha256);
    expect(readFileSync(file)).toEqual(before);
    assertStartupMigrationSafe(target,full);
    await expect(upgradeCopy(file,target,full)).rejects.toThrow(/EEXIST/);
  });
  it('v13 合成工作区必须显式复制升级，保留项目及旧迁移记录，初始化空白分组库',async()=>{
    const dir=fresh(), next=path.join(dir,'v23-copy.db'), file=path.join(dir,'v13.db'), m=path.join(dir,'migrations-v13');
    mkdirSync(m);
    for(const f of loadMigrations(full).slice(0,13)) copyFileSync(f.file,path.join(m,path.basename(f.file)));
    const original=new DatabaseSync(file);
    let rows:unknown[];
    try {
      expect(migrate(original,m).schemaVersion).toBe(13);
      original.prepare("INSERT INTO projects(id,workspace_id,name,status,created_at,updated_at,idempotency_key) VALUES (?,?,?,'active',?,?,?)")
        .run('0d108780-081f-4c6c-9fdc-d804550208f4','local-workspace','v13 synthetic project',
          '2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','synthetic-v13-project');
      rows=original.prepare('SELECT version,name,checksum,applied_at FROM schema_migrations ORDER BY version').all();
    } finally {original.close();}
    const bytes=readFileSync(file);
    expect(()=>assertStartupMigrationSafe(file,full)).toThrow(/schema v13.*v23/);
    const applied=await upgradeCopy(file,next,full);
    expect(applied).toMatchObject({from:13,schemaVersion:23,alreadyApplied:13,applied:[14,15,16,17,18,19,20,21,22,23]});
    expect(readFileSync(file)).toEqual(bytes);
    expect(()=>assertStartupMigrationSafe(next,m)).toThrow(/缺少对应文件/);
    assertStartupMigrationSafe(next,full);
    const copy=new DatabaseSync(next,{readOnly:true});
    try {
      expect(copy.prepare('SELECT name FROM projects').all()).toEqual([{name:'v13 synthetic project'}]);
      expect(copy.prepare('SELECT version,name,checksum,applied_at FROM schema_migrations WHERE version<=13 ORDER BY version').all()).toEqual(rows);
      expect(copy.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(copy.prepare('SELECT count(*) AS n FROM group_metric_definitions').get()?.n).toBe(0);
      expect(copy.prepare('SELECT count(*) AS n FROM group_metric_receipts').get()?.n).toBe(0);
      expect(copy.prepare('SELECT count(*) AS n FROM metric_registry_definitions').get()?.n).toBe(0);
    } finally {copy.close();}
  });

  it('v14 工作区仅升级副本：保留 14 条迁移校验、原项目、试算审计，不伪造双表归档',async()=>{
    const dir=fresh(),m=path.join(dir,'v14'),file=path.join(dir,'original.db'),target=path.join(dir,'v23-copy.db');
    mkdirSync(m);
    for(const f of loadMigrations(full).slice(0,14))copyFileSync(f.file,path.join(m,path.basename(f.file)));
    const p='0d108780-081f-4c6c-9fdc-d804550208f4';
    const db=new DatabaseSync(file);
    let rows:unknown[];
    try{
      expect(migrate(db,m).schemaVersion).toBe(14);
      db.prepare("INSERT INTO projects(id,workspace_id,name,status,created_at,updated_at,idempotency_key) VALUES (?,?,?,'active',?,?,?)")
        .run(p,'local-workspace','v14 synthetic project','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','synthetic-v14-project');
      db.prepare("INSERT INTO audit_events(id,project_id,actor_id,subject,action,outcome,safe_metadata,occurred_at) "+
        "VALUES ('example',?,'local-user','relationship:example','metric.pair-checked','success','{}','2026-01-01T00:00:00.000Z')").run(p);
      rows=db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
    }finally{db.close();}
    const bytes=readFileSync(file);
    expect(()=>assertStartupMigrationSafe(file,full)).toThrow(/schema v14.*v23/);
    const result=await upgradeCopy(file,target,full);
    expect(result).toMatchObject({from:14,schemaVersion:23,alreadyApplied:14,applied:[15,16,17,18,19,20,21,22,23]});
    expect(readFileSync(file)).toEqual(bytes);
    assertStartupMigrationSafe(target,full);
    expect(()=>assertStartupMigrationSafe(target,m)).toThrow(/缺少对应文件/);
    const copy=new DatabaseSync(target,{readOnly:true});
    try{
      expect(copy.prepare('SELECT * FROM schema_migrations WHERE version<=14 ORDER BY version').all()).toEqual(rows);
      expect(copy.prepare('SELECT name FROM projects WHERE id=?').get(p)?.name).toBe('v14 synthetic project');
      expect(copy.prepare('SELECT action FROM audit_events WHERE project_id=?').get(p)?.action).toBe('metric.pair-checked');
      expect(copy.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      for(const t of ['pair_metric_definitions','pair_metric_receipts'])expect(copy.prepare('SELECT count(*) AS n FROM '+t).get()?.n).toBe(0);
    }finally{copy.close();}
  });
  it('v15 只能显式升级副本：保留 015 的校验和、旧表/触发器定义、项目及已记录审计',async()=>{
    const dir=fresh(),legacy=path.join(dir,'v15-migrations'),dbFile=path.join(dir,'v15.db'),
      target=path.join(dir,'v23-copy.db'),oldMigration='015_pair_metric_archive.sql';
    const expected='933cde06bd6713a3cc7f29ab6855109c9bdd858fe0ccf6fe18516e01945ea03e';
    mkdirSync(legacy);
    const specs=loadMigrations(full);
    expect(specs.at(-1)?.version).toBe(23);
    for(const f of specs.slice(0,15))copyFileSync(f.file,path.join(legacy,path.basename(f.file)));
    const raw=new DatabaseSync(dbFile);
    const id='0b2cea41-0e69-4ba8-a37c-e109ad1732ce';
    const stamp='2026-06-30T00:00:00.000Z';
    const schema="SELECT name, sql FROM sqlite_schema WHERE tbl_name IN ('pair_metric_definitions','pair_metric_receipts') AND sql IS NOT NULL ORDER BY name";
    const axis='SELECT version,name,checksum,applied_at FROM schema_migrations WHERE version<=15 ORDER BY version';
    let beforeTables:unknown[],beforeMigrations:unknown[];
    try{
      expect(migrate(raw,legacy).schemaVersion).toBe(15);
      raw.prepare("INSERT INTO projects(id,workspace_id,name,status,created_at,updated_at,idempotency_key) VALUES (?,?,'合成 v15 项目','active',?,?,?)")
        .run(id,'local-workspace',stamp,stamp,'v15-synthetic');
      raw.prepare("INSERT INTO audit_events(id,project_id,actor_id,subject,action,outcome,safe_metadata,occurred_at) VALUES(?,?,'local-user','synthetic','metric.pair-checked','success','{}',?)")
        .run('v15-synthetic-audit',id,stamp);
      beforeTables=raw.prepare(schema).all();beforeMigrations=raw.prepare(axis).all();
      expect(beforeTables.length).toBeGreaterThan(5);
      expect(raw.prepare('SELECT checksum FROM schema_migrations WHERE version=15').get()?.checksum).toBe(expected);
    }finally{raw.close();}
    const bytes=readFileSync(dbFile);
    expect(()=>assertStartupMigrationSafe(dbFile,full)).toThrow(/schema v15.*v23/);
    const result=await upgradeCopy(dbFile,target,full);
    expect(result).toMatchObject({from:15,schemaVersion:23,alreadyApplied:15,applied:[16,17,18,19,20,21,22,23]});
    assertStartupMigrationSafe(target,full);
    expect(readFileSync(dbFile)).toEqual(bytes);
    expect(readFileSync(path.join(full,oldMigration))).toEqual(readFileSync(path.join(legacy,oldMigration)));
    const restored=new DatabaseSync(target,{readOnly:true});
    try{
      expect(restored.prepare(axis).all()).toEqual(beforeMigrations);
      expect(restored.prepare(schema).all()).toEqual(beforeTables);
      expect(restored.prepare('SELECT name FROM projects WHERE id=?').get(id)?.name).toBe('合成 v15 项目');
      expect(restored.prepare("SELECT action FROM audit_events WHERE id='v15-synthetic-audit'").get()?.action).toBe('metric.pair-checked');
      expect(restored.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(restored.prepare("SELECT count(*) AS n FROM pair_ratio_definitions").get()?.n).toBe(0);
      expect(restored.prepare("SELECT count(*) AS n FROM pair_ratio_receipts").get()?.n).toBe(0);
    }finally{restored.close();}
  });

  it('v16 副本经显式升级到 v23，保留 001-016 校验和及附库 v1 原始字节',async()=>{
    const dir=fresh(),m=path.join(dir,'v16-migrations'),original=path.join(dir,'workspace-v16.db'),
      copy=path.join(dir,'workspace-v23-copy.db'), annex=path.join(dir,'knowledge-documents','library.sqlite');
    mkdirSync(m);
    const specs=loadMigrations(full);
    for(const f of specs.slice(0,16))copyFileSync(f.file,path.join(m,path.basename(f.file)));
    const id='4a64289d-f30d-4014-a002-f4df11732923';
    const stamp='2026-06-30T00:00:00.000Z',note=Buffer.from('\uFEFF# 合成 v16 业务文件\r\n\r\n只用于副本迁移验收。\r\n');
    const p=new DatabaseSync(original);
    let rows:unknown[],doc:string;
    try{
      expect(migrate(p,m).schemaVersion).toBe(16);
      p.prepare("INSERT INTO projects(id,workspace_id,name,status,created_at,updated_at,idempotency_key) VALUES (?,?,'合成 v16 项目','active',?,?,?)")
        .run(id,'local-workspace',stamp,stamp,'v16-synthetic');
      rows=p.prepare('SELECT version,name,checksum,applied_at FROM schema_migrations ORDER BY version').all();
      expect(rows).toHaveLength(16);
      expect(p.prepare('SELECT checksum FROM schema_migrations WHERE version=16').get()?.checksum)
        .toBe('ed50d603d42436bdd52d189038d82f4fc42399027dfb5e1f50ec8a78682d5394');
      expect(p.prepare("SELECT 1 FROM sqlite_schema WHERE name='metric_document_links'").get()).toBeUndefined();
      const library=new DocumentLibrary(p,dir);
      try{doc=library.import(id,'v16业例说明.md',note).document.id;}
      finally{library.close();}
    }finally{p.close();}
    const before=readFileSync(original),beforeAnnex=readFileSync(annex);
    expect(()=>assertStartupMigrationSafe(original,full)).toThrow(/schema v16.*v23/);
    expect(await upgradeCopy(original,copy,full)).toMatchObject({from:16,schemaVersion:23,applied:[17,18,19,20,21,22,23],alreadyApplied:16});
    expect(readFileSync(original)).toEqual(before);
    const database=new DatabaseSync(copy,{readOnly:true});
    const annexDb=new DatabaseSync(annex,{readOnly:true});
    const library=new DocumentLibrary(database,dir);
    try{
      expect(database.prepare('SELECT version,name,checksum,applied_at FROM schema_migrations WHERE version<=16 ORDER BY version').all()).toEqual(rows);
      expect(database.prepare('SELECT count(*) AS n FROM metric_document_links').get()?.n).toBe(0);
      expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(annexDb.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
      expect(library.download(id,doc,1).content).toEqual(note);
    }finally{library.close();annexDb.close();database.close();}
    expect(readFileSync(annex)).toEqual(beforeAnnex);
    for(const spec of specs.slice(0,16))expect(readFileSync(spec.file)).toEqual(readFileSync(path.join(m,path.basename(spec.file))));
  });

  it('拒绝记录版本与 user_version 不一致的数据库',()=>{
    const {file}=old();
    const db=new DatabaseSync(file);
    db.exec('PRAGMA user_version=0');
    db.close();
    expect(()=>assertStartupMigrationSafe(file,full)).toThrow(/迁移历史不一致/);
  });
});
