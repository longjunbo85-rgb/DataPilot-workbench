import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertStartupMigrationSafe } from '../src/db/migrate.js';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime } from './helpers.js';

const exec=promisify(execFile);
const cli=path.join(repoRoot,'scripts','cold-backup.mjs');
const run=(...args:string[])=>exec(process.execPath,[cli,...args],{windowsHide:true,timeout:30000});
const hash=(file:string)=>createHash('sha256').update(readFileSync(file)).digest('hex');

describe('冷备份数据恢复：实际合成项目 ZIP 与全新 SQLite',()=>{
  let root:string, source:string, capsule:string, pid:string;
  beforeAll(async()=>{
    root=mkdtempSync(path.join(realpathSync.native(tmpdir()),'datapilot-recover-'));
    source=path.join(root,'workspace');capsule=path.join(root,'cold');
    const rt=await createTestRuntime({},{dataRoot:source,cleanup:false});
    const post=async(url:string,data:unknown,type?:string)=>{
      const r=await rt.app.inject({method:'POST',url,payload:data as object,
        headers:{'idempotency-key':randomUUID(),...(type?{'content-type':type}:{})}});
      expect(r.statusCode,r.body.slice(0,200)).toBeLessThan(300);
      return r.json().data;
    };
    try {
      pid=(await post('/api/v1/projects',{name:'可继续操作的合成数据'})).id;
      const base='/api/v1/projects/'+pid;
      const src=(await post(base+'/data-sources',{name:'合成表'})).id;
      const add=async(name:string,bytes:string)=>{
        const {id}=await post(base+'/ingest/batches',{sourceId:src});
        const intake=base+'/ingest/batches/'+id;
        await post(intake+'/files?name='+name+'.csv',Buffer.from(bytes),'text/csv');
        return (await post(intake+'/commit',{})).assets[0];
      };
      const left=await add('clients','id,amount\n0007,125.12\n0009,25.00\n');
      const right=await add('cities','id,city\n0007,渝中\n0009,江北\n');
      const relation=await post(base+'/relationships',{
        leftAssetId:left.assetId,leftVersionId:left.versionId,leftKeys:['col_id'],
        rightAssetId:right.assetId,rightVersionId:right.versionId,rightKeys:['col_id'],cardinality:'1:1'
      });
      await post(base+'/relationships/'+relation.id+'/confirm',{reason:'仅源项目有效的合成签认'});
      const task=await post(base+'/etl/tasks',{name:'形成维表',layer:'DWD',assetId:left.assetId,
        assetVersionId:left.versionId,columns:[{source:'col_id',as:'id'}]});
      const preview=await post(base+'/etl/tasks/'+task.id+'/preview',{});
      await post(base+'/etl/tasks/'+task.id+'/execute',{confirm:true,requestId:randomUUID(),previewHash:preview.previewHash});
      rt.db.db.prepare('INSERT INTO permission_grants(id,project_id,actor_id,scope,actions,granted_at) VALUES(?,?,?,?,?,?)')
        .run(randomUUID(),pid,'local-user','read','[]',new Date().toISOString());
      expect(rt.db.db.prepare('SELECT count(*) n FROM tasks').get()?.n).toBeGreaterThan(0);
    } finally {await rt.close();}
    const lock=new DatabaseSync(path.join(source,'.instance.sqlite'));lock.close();
    writeFileSync(path.join(source,'.isolated-v1'),'DataPilot isolated demo workspace / 1\n');
    await run('create',source,capsule,'--local-sensitive');
  },30000);
  afterAll(()=>{if(root)rmSync(root,{recursive:true,force:true});});

  it('恢复资产可在新运行库查看；只有只读血缘，没有旧任务、签认或授权',async()=>{
    const newWorkspace=path.join(root,'restored');
    const original=path.join(source,'db','datapilot.db'), cold=path.join(capsule,'metadata.sqlite');
    const originalHash=hash(original), coldHash=hash(cold);
    const r=JSON.parse((await run('recover-new',capsule,newWorkspace,'--data-only')).stdout);
    expect(r).toMatchObject({mode:'fresh-data-only',schema:23,authorizationsRestored:false,
      tasksRestored:false,activeApprovalsRestored:false,results:[{sourceProjectId:pid,assets:3}]});
    const target=r.results[0].targetProjectId;
    expect(target).not.toBe(pid);
    expect(hash(original)).toBe(originalHash);
    expect(hash(cold)).toBe(coldHash);
    expect(()=>assertStartupMigrationSafe(cold,path.join(repoRoot,'db','migrations'))).toThrow(/不能启动/);
    const destination=path.join(newWorkspace,'db','datapilot.db');
    const restoredHash=hash(destination);
    await expect(run('recover-new',capsule,newWorkspace,'--data-only')).rejects.toThrow(/尚不存在/);
    expect(hash(destination)).toBe(restoredHash);
    const live=await createTestRuntime({},{dataRoot:newWorkspace,cleanup:false});
    try {
      const base='/api/v1/projects/'+target;
      const list=(await live.app.inject({url:base+'/assets'})).json().data.items;
      expect(list).toHaveLength(3);
      const firms=list.find((a:{name:string})=>a.name==='clients');
      const res=await live.app.inject({url:base+'/assets/'+firms.id+'/preview'});
      expect(res.statusCode,res.body).toBe(200);
      expect(res.body).toContain('125.12');
      expect(res.body).toContain('0007');
      const related=await live.app.inject({url:base+'/relationships'});
      expect(related.json().data.items).toEqual([]);
      const etl=(await live.app.inject({url:base+'/backup-etl-lineage'})).json().data.items;
      expect(etl).toHaveLength(1);
      expect(etl[0].original.projectId).toBe(pid);
      expect(etl[0].mapped.output.versionId).not.toBe(etl[0].original.output.versionId);
      expect(live.db.db.prepare('SELECT count(*) n FROM tasks').get()?.n).toBe(0);
      expect(live.db.db.prepare('SELECT count(*) n FROM permission_grants').get()?.n).toBe(0);
    } finally {await live.close();}
  },30000);

  it('真实演练核对可恢复数量和排除范围，既不创建目标，也不留下可启动的临时库',async()=>{
    const dest=path.join(root,'planned-workspace');
    const sourceSql=path.join(source,'db','datapilot.db');
    const original=hash(sourceSql),cold=hash(path.join(capsule,'metadata.sqlite'));
    const listing=readdirSync(root);
    const rehearsed=JSON.parse((await run('rehearse-new',capsule,dest,'--data-only')).stdout);
    expect(rehearsed).toMatchObject({mode:'recovery-rehearsal',canRestore:true,activation:false,
      coverage:{projects:1,assets:3,assetVersions:3,
        evidence:{etlLineage:1,metricPublications:0,metricVerifications:0,qualityAndCleaning:0,
          groupMetricDefinitions:0,groupMetricReceipts:0,pairMetricDefinitions:0,pairMetricReceipts:0,
          trainingCompletions:0,workflowCompletions:0}}});
    expect(rehearsed.excluded).toContain('旧授权、字段字典与签认、表关系及指标签认');
    expect(rehearsed.manifestSha256).toBe(hash(path.join(capsule,'manifest.json')));
    expect(rehearsed.requiredFreeBytes).toBe(rehearsed.backupBytes*3+16*1024**2);
    expect(rehearsed).not.toHaveProperty('results');
    expect(hash(sourceSql)).toBe(original);
    expect(hash(path.join(capsule,'metadata.sqlite'))).toBe(cold);
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(root)).toEqual(listing);
    const restored=JSON.parse((await run('recover-new',capsule,dest,'--data-only','--expect-manifest',rehearsed.manifestSha256)).stdout);
    expect(restored.coverage).toEqual(rehearsed.coverage);
    expect(restored.excluded).toEqual(rehearsed.excluded);
    expect(JSON.parse(readFileSync(path.join(dest,'recovery-summary.json'),'utf8')).manifestSha256).toBe(rehearsed.manifestSha256);
  },30000);

  it('内容仍能通过字节核验但不再是演练版本时拒绝恢复，旧目标和清单不修改',async()=>{
    const copy=path.join(root,'manifest-drift'),dest=path.join(root,'manifest-drift-target');
    await run('stage-check',capsule,copy);
    const marker=path.join(copy,'manifest.json'),original=hash(marker);
    writeFileSync(marker,readFileSync(marker,'utf8')+'\n');
    const modified=hash(marker);
    expect(modified).not.toBe(original);
    await run('verify',copy);
    await expect(run('recover-new',copy,dest,'--data-only','--expect-manifest',original)).rejects.toThrow(/重新演练/);
    expect(existsSync(dest)).toBe(false);
    expect(hash(marker)).toBe(modified);
  },30000);

  it('未确认不恢复；冷备份受损时不创建目标',async()=>{
    const newWorkspace=path.join(root,'broken-target');
    const tampered=path.join(root,'tampered');
    await run('stage-check',capsule,tampered);
    await expect(run('recover-new',tampered,newWorkspace)).rejects.toThrow(/用法/);
    const m=JSON.parse(readFileSync(path.join(tampered,'manifest.json'),'utf8'));
    const entry=m.files.find((x:{path:string})=>x.path.includes('/original/'));
    writeFileSync(path.join(tampered,...entry.path.split('/')),'damaged');
    await expect(run('recover-new',tampered,newWorkspace,'--data-only')).rejects.toThrow(/字节校验失败/);
    expect(existsSync(newWorkspace)).toBe(false);
  });

  it('冷包文件校验通过但旧历史内容非法时，不留下可启动的新库',async()=>{
    const fakeSource=path.join(root,'negative-source');
    const rt=await createTestRuntime({},{dataRoot:fakeSource,cleanup:false});
    try {
      const project=await rt.app.inject({method:'POST',url:'/api/v1/projects',
        headers:{'idempotency-key':randomUUID()},payload:{name:'合成负例'}});
      const projectId=project.json().data.id,id=randomUUID(),uri=id+'.json';
      const e=path.join(fakeSource,'projects','project-'+projectId,'backup-publication-history');
      mkdirSync(e,{recursive:true});
      const bytes=Buffer.from(JSON.stringify({note:'semantically invalid history'}));
      writeFileSync(path.join(e,uri),bytes);
      rt.db.db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(id,projectId,'T6','backup.metric-publication.archive.v1',uri,
          createHash('sha256').update(bytes).digest('hex'),bytes.length,'none','local-user',new Date().toISOString());
    } finally {await rt.close();}
    const lock=new DatabaseSync(path.join(fakeSource,'.instance.sqlite'));lock.close();
    writeFileSync(path.join(fakeSource,'.isolated-v1'),'DataPilot isolated demo workspace / 1\n');
    const suit=path.join(root,'cold-semantic'),dest=path.join(root,'not-activatable');
    await run('create',fakeSource,suit,'--local-sensitive');
    await run('verify',suit);
    const before=hash(path.join(suit,'metadata.sqlite'));
    const listing=readdirSync(root);
    await expect(run('rehearse-new',suit,dest,'--data-only')).rejects.toThrow(/历史指标归档/);
    expect(existsSync(dest)).toBe(false);
    expect(readdirSync(root)).toEqual(listing);
    await expect(run('recover-new',suit,dest,'--data-only')).rejects.toThrow(/历史指标归档/);
    expect(existsSync(dest)).toBe(false);
    expect(hash(path.join(suit,'metadata.sqlite'))).toBe(before);
  });
});

