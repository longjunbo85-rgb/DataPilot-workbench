import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetStorage } from '../src/modules/assets/storage.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

// Only Fastify injection and a disposable synthetic workspace. No listener, real data or provider.
describe('A06 · T2 接入候选与活动指针的事务边界', () => {
  let rt: TestRuntime, dir: ReturnType<typeof mkdtempDisposableSync>;
  let base: string, source: string, asset: string, old: string, batch: string, uri: string;
  let body: {groups: {groupId: string; targetAssetId: string}[]};
  let baseline: ReturnType<typeof ledger>, bytes: Buffer;
  const open = () => createTestRuntime({}, {dataRoot:dir.path, cleanup:false});
  const commit = () => rt.app.inject({method:'POST', url:uri+'/commit', payload:body});
  const rows = (version:string) => readFileSync(path.join(dir.path,'projects','project-'+base.split('/').at(-1),'derived',version,'rows.ndjson'));
  async function request(url:string, payload?:object) {
    const r=await rt.app.inject({method:payload?'POST':'GET',url,payload,headers:{'idempotency-key':randomUUID()}});
    expect(r.statusCode,r.body.slice(0,220)).toBeLessThan(300);
    return r.json().data;
  }
  async function upload(csv:string) {
    const id=(await request(base+'/ingest/batches',{sourceId:source})).id;
    const url=base+'/ingest/batches/'+id;
    const r=await rt.app.inject({method:'POST',url:url+'/files?name=income.csv',payload:Buffer.from(csv),
      headers:{'content-type':'application/octet-stream'}});
    expect(r.statusCode).toBe(201);
    return {id,url,groupId:r.json().data.groups[0].id};
  }
  function ledger() {
    const read=(sql:string)=>rt.db.db.prepare(sql).all();
    return {
      pointers:read('SELECT id,active_version_id FROM assets ORDER BY id'),
      versions:read('SELECT * FROM asset_versions ORDER BY id'),
      mappings:read('SELECT * FROM field_mappings ORDER BY id'),
      parts:read('SELECT * FROM physical_parts ORDER BY id'),
      objects:read('SELECT * FROM project_objects ORDER BY sha256'),
      events:read("SELECT * FROM project_events WHERE type='asset.imported' ORDER BY cursor"),
      audits:read("SELECT * FROM audit_events WHERE action='asset.ingest.commit' ORDER BY id")
    };
  }
  async function preserved() {
    expect(ledger()).toEqual(baseline);
    expect(rows(old)).toEqual(bytes);
    expect((await request(base+'/assets/'+asset+'/preview')).items[0].values.col_amount).toBe('10.00');
    expect(rt.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(rt.db.db.prepare('PRAGMA integrity_check').get()).toEqual({integrity_check:'ok'});
    expect((await request(uri)).files[0].status).toBe('parsed');
  }
  async function once() {
    const l=ledger();
    expect(l.versions).toHaveLength(2);
    expect(l.events).toHaveLength(2);
    expect(l.audits).toHaveLength(2);
    expect(l.mappings).toHaveLength(4);
    expect(rows(old)).toEqual(bytes);
    expect((await request(uri)).status).toBe('completed');
    expect((await request(base+'/assets/'+asset+'/preview')).items[0].values.col_amount).toBe('25.00');
    expect((await commit()).statusCode).toBe(200);
    expect(ledger()).toEqual(l);
  }
  beforeEach(async()=>{
    dir=mkdtempDisposableSync(path.join(tmpdir(),'dp-a06-test-'));
    rt=await open();
    base='/api/v1/projects/'+(await request('/api/v1/projects',{name:'独立接入恢复验证'})).id;
    source=(await request(base+'/data-sources',{name:'恢复样本'})).id;
    const original=await upload('code,amount\n001,10.00\n');
    const first=(await request(original.url+'/commit',{})).assets[0];
    asset=first.assetId;old=first.versionId;
    const next=await upload('amount,code\n25.00,001\n');
    batch=next.id;uri=next.url;
    body={groups:[{groupId:next.groupId,targetAssetId:asset}]};
    baseline=ledger();bytes=rows(old);
  });
  afterEach(async()=>{vi.restoreAllMocks();await rt.close();dir.remove();});

  it.each(['event','audit','completed','full'])('%s 落账失败，指针、映射、行、审计和事件均不变',async point=>{
    const db=rt.db.db;
    const where=point==='event' ? "BEFORE INSERT ON main.project_events WHEN NEW.type='asset.imported'"
      : point==='completed' ? "BEFORE UPDATE OF status ON main.ingest_batches WHEN NEW.status='completed'"
      : "BEFORE INSERT ON main.audit_events WHEN NEW.action='asset.ingest.commit'";
    let hit=false;
    db.function('a06_fault',()=>{hit=true;return 0;});
    if (point==='full') {
      // Constrain this DB only, never exhaust the host disk.
      db.exec('CREATE TABLE a06_pressure(payload BLOB)');
      const pages=Number(db.prepare('PRAGMA page_count').get()!.page_count);
      db.exec('PRAGMA max_page_count='+(pages+16));
    }
    const fail=point==='full'?'INSERT INTO a06_pressure VALUES(zeroblob(2097152))':"SELECT RAISE(ABORT,'a06 abort')";
    db.exec('CREATE TEMP TRIGGER stop_ingest '+where+' BEGIN SELECT a06_fault(); '+fail+'; END;');
    expect((await commit()).statusCode).toBe(500);
    expect(hit).toBe(true);
    await rt.close();rt=await open();
    await preserved();
    expect((await request(uri)).status).toBe('failed');
    expect((await commit()).statusCode).toBe(409);
  });

  it.each(['source','cancel','archive','file','field','closed'])('候选就绪后 %s，拒绝覆盖或盲重试',async point=>{
    const promote=AssetStorage.prototype.promoteDerived;
    vi.spyOn(AssetStorage.prototype,'promoteDerived').mockImplementationOnce(function(this:AssetStorage,...args){
      const result=promote.apply(this,args);
      if(point==='closed') rt.db.close();
      else if(point==='file'){
        const file=rt.db.db.prepare('SELECT sha256 FROM ingest_files WHERE batch_id=?').get(batch)!;
        writeFileSync(this.resolve(args[0],'staging/'+batch+'/'+file.sha256+'.csv'),'amount,code\n99.00,001\n');
      }else{
        const other=new DatabaseSync(rt.db.file);
        try{
          if(point==='source')other.prepare("UPDATE data_sources SET status='disabled' WHERE id=?").run(source);
          if(point==='cancel')other.prepare("UPDATE ingest_batches SET status='cancelled' WHERE id=?").run(batch);
          if(point==='archive')other.exec("UPDATE projects SET status='archived'");
          if(point==='field')other.prepare("UPDATE asset_fields SET logical_type='string' WHERE asset_id=? AND stable_key='col_amount'").run(asset);
        }finally{other.close();}
      }
      return result;
    });
    expect((await commit()).statusCode).toBe(point==='closed'?500:409);
    await rt.close();rt=await open();
    await preserved();
    const state=(await request(uri)).status;
    if(point==='cancel')expect(state).toBe('cancelled');
    if(point==='closed')expect(state).toBe('ready');
    expect(state).not.toBe('committing');
  });

  it('提交前已停用的数据源不能改写分组或发布',async()=>{
    const before=await request(uri);
    const change=await rt.app.inject({method:'PATCH',url:base+'/data-sources/'+source,payload:{status:'disabled'}});
    expect(change.statusCode).toBe(200);
    expect((await commit()).statusCode).toBe(409);
    expect((await request(uri)).groups).toEqual(before.groups);
    await preserved();
  });

  it('同一批次新增表加追加版本，审计失败时两份候选都必须撤销',async()=>{
    const up=await rt.app.inject({method:'POST',url:uri+'/files?name=second.csv',
      payload:Buffer.from('key,count\\nS,2\\n'),headers:{'content-type':'application/octet-stream'}});
    expect(up.statusCode).toBe(201);
    const groups=up.json().data.groups;
    expect(groups).toHaveLength(2);
    body={groups:[{groupId:groups.find((g:{tableName:string})=>g.tableName==='income').id,targetAssetId:asset}]};
    rt.db.db.exec("CREATE TEMP TRIGGER stop_both BEFORE INSERT ON main.audit_events "+
      "WHEN NEW.action='asset.ingest.commit' BEGIN SELECT RAISE(ABORT,'both'); END;");
    expect((await commit()).statusCode).toBe(500);
    await preserved();
    expect((await request(uri)).files.map((f:{status:string})=>f.status)).toEqual(['parsed','parsed']);
  });

  it('清理暂存失败不会删除已提交的派生文件',async()=>{
    vi.spyOn(AssetStorage.prototype,'removeBatchStaging').mockImplementationOnce(()=>{throw Error('fixture locked');});
    expect((await commit()).statusCode).toBe(201);
    await rt.close();rt=await open();await once();
  });

  it('SQLite COMMIT 完成但确认丢失：回读对账，已提交文件不删、请求不重复',async()=>{
    const exec=rt.db.db.exec.bind(rt.db.db);
    let lost=false;
    vi.spyOn(rt.db.db,'exec').mockImplementation(sql=>{
      exec(sql);
      if(!lost && sql==='COMMIT' && rt.db.db.prepare('SELECT 1 FROM asset_versions WHERE source_batch_id=?').get(batch)){
        lost=true;throw Error('fixture lost ack');
      }
    });
    const r=await commit();
    expect(lost).toBe(true);
    expect(r.statusCode).toBe(500);
    await rt.close();rt=await open();await once();
  });

  it.each(['pointer','audit'])('真实子进程在 %s 写入窗口退出，重启可显式提交且并发重放只有一个版本',async point=>{
    await rt.close();
    const hook=point==='pointer'?'BEFORE UPDATE OF active_version_id ON main.assets'
      :"AFTER INSERT ON main.audit_events WHEN NEW.action='asset.ingest.commit'";
    // Exit from SQLite itself before the outer COMMIT, without executing JS cleanup.
    const code=[
      "import {createTestRuntime} from './apps/server/test/helpers.ts';",
      'const rt=await createTestRuntime({},{dataRoot:'+JSON.stringify(dir.path)+',cleanup:false});',
      "const db=rt.db.db; db.function('stop_here',()=>process.exit(86));",
      "db.exec("+JSON.stringify('CREATE TEMP TRIGGER die '+hook+' BEGIN SELECT stop_here(); END;')+");",
      "await rt.app.inject("+JSON.stringify({method:'POST',url:uri+'/commit',payload:body})+");process.exit(87);"
    ].join('\n');
    const r=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',code],
      {encoding:'utf8',timeout:15000,windowsHide:true});
    expect(r.status,r.stderr).toBe(86);
    rt=await open();
    await preserved();
    expect((await request(uri)).status).toBe('ready');
    const pair=await Promise.all([commit(),commit()]);
    expect(pair.map(x=>x.statusCode).sort()).toEqual([200,201]);
    expect(pair.map(x=>x.json().data.batch.id)).toEqual([batch,batch]);
    await once();
  });
});
