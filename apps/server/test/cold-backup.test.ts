import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { assertStartupMigrationSafe } from '../src/db/migrate.js';
import { createTestRuntime } from './helpers.js';

const exec=promisify(execFile);
const cli=path.join(repoRoot,'scripts','cold-backup.mjs');
const run=(...args:string[])=>exec(process.execPath,[cli,...args],{windowsHide:true,timeout:15000});
const digest=(file:string)=>createHash('sha256').update(readFileSync(file)).digest('hex');

describe('工作空间冷备份预检 · 真实合成 SQLite 和原始/派生文件',()=>{
  let root:string,source:string,snapshot:string,file:string,before:string;
  beforeAll(async()=>{
    root=mkdtempSync(path.join(realpathSync.native(tmpdir()),'datapilot-cold-'));
    source=path.join(root,'workspace');snapshot=path.join(root,'cold');
    const rt=await createTestRuntime({},{dataRoot:source,cleanup:false});
    try {
      const project=await rt.app.inject({method:'POST',url:'/api/v1/projects',
        headers:{'idempotency-key':randomUUID()},payload:{name:'合成工作空间'}});
      expect(project.statusCode).toBe(201);
      const projectId=project.json().data.id;
      const base='/api/v1/projects/'+projectId;
      const src=await rt.app.inject({method:'POST',url:base+'/data-sources',payload:{name:'合成来源'}});
      const sourceId=src.json().data.id;
      const bat=await rt.app.inject({method:'POST',url:base+'/ingest/batches',payload:{sourceId}});
      const intake=base+'/ingest/batches/'+bat.json().data.id;
      const upl=await rt.app.inject({method:'POST',url:intake+'/files?name=detail.csv',
        headers:{'content-type':'text/csv'},payload:Buffer.from('id,amount\n0007,125.12\n0009,25.00\n')});
      expect(upl.statusCode).toBe(201);
      const result=await rt.app.inject({method:'POST',url:intake+'/commit',payload:{}});
      expect(result.statusCode).toBe(201);
      const evidenceId=randomUUID();
      const evidenceDir=path.join(source,'projects','project-'+projectId,'backup-publication-history');
      mkdirSync(evidenceDir,{recursive:true});
      const uri=evidenceId+'.json', e=path.join(evidenceDir,uri);
      writeFileSync(e,JSON.stringify({fixture:'historical bytes only, not a live publication'}));
      rt.db.db.prepare(`INSERT INTO evidence_records
        (id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .run(evidenceId,projectId,'T6','backup.metric-publication.archive.v1',uri,digest(e),readFileSync(e).length,
          'none','local-user',new Date().toISOString());
      rt.db.db.prepare(`INSERT INTO permission_grants(id,project_id,actor_id,scope,actions,granted_at) VALUES(?,?,?,?,?,?)`)
        .run(randomUUID(),projectId,'local-user','read','[]',new Date().toISOString());
      file=rt.db.file;
    } finally {await rt.close();}
    const lock=new DatabaseSync(path.join(source,'.instance.sqlite'));lock.close();
    writeFileSync(path.join(source,'.isolated-v1'),'DataPilot isolated demo workspace / 1\n');
    writeFileSync(path.join(source,'runtime-private.fixture'),'THIS_IS_UNMANAGED_RUNTIME_CONFIG');
    before=digest(file);
  });
  afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});

  it('冷复制、离线核验和独立演练一致；不复制运行配置、不改变原库、不允许覆盖',async()=>{
    // A closed WAL-mode workspace can retain an empty WAL and shared-memory index.
    writeFileSync(file+'-wal','');
    writeFileSync(file+'-shm','');
    const done=JSON.parse((await run('create',source,snapshot,'--local-sensitive')).stdout);
    expect(existsSync(file+'-wal')).toBe(true);
    expect(existsSync(file+'-shm')).toBe(true);
    expect(done).toMatchObject({status:'verified-read-only',projects:1,versions:1,files:6,activation:false});
    expect(digest(file)).toBe(before);
    expect(existsSync(path.join(snapshot,'runtime-private.fixture'))).toBe(false);
    expect(existsSync(path.join(snapshot,'db','datapilot.db'))).toBe(false);
    expect(existsSync(path.join(snapshot,'.isolated-v1'))).toBe(false);
    expect(()=>assertStartupMigrationSafe(path.join(snapshot,'metadata.sqlite'),path.join(repoRoot,'db','migrations')))
      .toThrow(/不能启动为工作区/);
    const check=path.join(root,'verify-copy');
    expect(JSON.parse((await run('verify',snapshot)).stdout)).toEqual(done);
    const manifest=JSON.parse(readFileSync(path.join(snapshot,'manifest.json'),'utf8'));
    expect(manifest.files.filter((v:{path:string})=>v.path.includes('backup-publication-history'))).toHaveLength(1);
    expect(JSON.parse((await run('stage-check',snapshot,check)).stdout)).toEqual(done);
    await expect(run('stage-check',snapshot,check)).rejects.toThrow(/尚不存在/);
    await expect(run('create',source,source,'--local-sensitive')).rejects.toThrow(/尚不存在/);
    expect(digest(file)).toBe(before);
  });
  it('缺文件、受损以及按新摘要改写的原始文件均不通过 SQLite 引用核验',async()=>{
    const target=path.join(root,'tamper');
    await run('stage-check',snapshot,target);
    const manifestPath=path.join(target,'manifest.json'),m=JSON.parse(readFileSync(manifestPath,'utf8'));
    const entry=m.files.find((f:{path:string})=>f.path.includes('/original/'));
    const original=path.join(target,...entry.path.split('/'));
    const buf=readFileSync(original);
    unlinkSync(original);
    await expect(run('verify',target)).rejects.toThrow(/缺少/);
    writeFileSync(original,Buffer.alloc(buf.length,65));
    await expect(run('verify',target)).rejects.toThrow(/字节校验失败/);
    entry.sha256=digest(original);
    writeFileSync(manifestPath,JSON.stringify(m));
    await expect(run('verify',target)).rejects.toThrow(/SQLite 引用/);
    expect(digest(file)).toBe(before);
  });
  it('派生行篡改即使重算文件摘要也和已封存版本不符',async()=>{
    const target=path.join(root,'tamper-derived');
    await run('stage-check',snapshot,target);
    const manifestPath=path.join(target,'manifest.json'),m=JSON.parse(readFileSync(manifestPath,'utf8'));
    const entry=m.files.find((f:{path:string})=>f.path.endsWith('/rows.ndjson'));
    const changed=path.join(target,...entry.path.split('/'));
    const beforeRows=readFileSync(changed,'utf8');
    expect(beforeRows).toContain('125.12');
    writeFileSync(changed,beforeRows.replace('125.12','925.12'));
    entry.sha256=digest(changed);
    writeFileSync(manifestPath,JSON.stringify(m));
    await expect(run('verify',target)).rejects.toThrow(/派生行内容与数据库版本摘要不一致/);
  });
  it('检测运行中的工作空间，不创建目标；未显式选择本机备份也不会导出',async()=>{
    const lock=new DatabaseSync(path.join(source,'.instance.sqlite'));
    lock.exec('BEGIN IMMEDIATE');
    const no=path.join(root,'must-not-exist');
    try {await expect(run('create',source,no,'--local-sensitive')).rejects.toThrow(/仍在运行/);}
    finally {lock.close();}
    await expect(run('create',source,no)).rejects.toThrow(/用法/);
    writeFileSync(file+'-wal','not-empty');
    await expect(run('create',source,no,'--local-sensitive')).rejects.toThrow(/未合并的日志/);
    expect(existsSync(no)).toBe(false);
  });
});

