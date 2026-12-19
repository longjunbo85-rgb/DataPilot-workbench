import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempDisposableSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RowStoreWriter } from '../src/modules/assets/ndjson.js';
import { AssetStorage } from '../src/modules/assets/storage.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

type Scope = {api:string; plan:string; asset:string; version:string; source:string; project:string};
const tables={
  versions:'asset_versions', parts:'physical_parts', mappings:'field_mappings', changes:'quality_data_changes',
  batches:'quality_batches', issues:'quality_issues', plans:'cleaning_plans',
  events:'project_events', audit:'audit_events'
} as const;
const csv='code,amount\n001,10.00\n001,10.00\n002,\n';

describe('A06 / T3 · 清洗产物、变更台账、复检和审计的发布边界',()=>{
  let rt:TestRuntime, dir:ReturnType<typeof mkdtempDisposableSync>, s:Scope, initial:ReturnType<typeof snap>;
  let original:Buffer;
  const open=()=>createTestRuntime({}, {dataRoot:dir.path,cleanup:false});
  const reopen=async()=>{await rt.close();rt=await open();};
  const assetPath=(suffix='')=>s.api+'/assets/'+s.asset+suffix;
  const planPath=()=>s.api+'/quality/cleaning-plans/'+s.plan;
  const execute=(expectedVersionId=s.version)=>rt.app.inject({method:'POST',url:planPath()+'/execute',payload:{expectedVersionId}});
  const dataDir=()=>path.join(dir.path,'projects','project-'+s.project);
  const rowFile=(version=s.version)=>path.join(dataDir(),'derived',version,'rows.ndjson');

  async function call(url:string,payload?:object,method?:'PATCH') {
    const r=await rt.app.inject({method:method??(payload?'POST':'GET'),url,payload,headers:{'idempotency-key':randomUUID()}});
    expect(r.statusCode,r.body.slice(0,220)).toBeLessThan(300);
    return r.json().data;
  }
  function snap() {
    const state=Object.fromEntries(Object.entries(tables).map(([name,table])=>[
      name,rt.db.db.prepare('SELECT * FROM '+table+' WHERE project_id=? ORDER BY rowid').all(s.project)
    ])) as Record<keyof typeof tables, Record<string, SQLOutputValue>[]>;
    const pointer=rt.db.db.prepare('SELECT active_version_id FROM assets WHERE project_id=? AND id=?').get(s.project,s.asset);
    return {...state,pointer};
  }
  async function preserved(expectCleanDirs=true) {
    expect(snap()).toEqual(initial);
    expect(readFileSync(rowFile())).toEqual(original);
    expect((await call(assetPath('/preview'))).total).toBe(3);
    expect((await call(planPath())).status).toBe('previewed');
    expect(rt.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(rt.db.db.prepare('PRAGMA integrity_check').get()).toEqual({integrity_check:'ok'});
    if(expectCleanDirs)expect(readdirSync(path.join(dataDir(),'derived'))).toEqual([s.version]);
  }
  function injectSql(hook:string) {
    rt.db.db.exec("CREATE TEMP TRIGGER a06_clean_fault "+hook+" BEGIN SELECT RAISE(ABORT,'synthetic cleaning fault'); END");
  }
  async function proveOnce() {
    const replies=await Promise.all([execute(),execute()]);
    expect(replies.map(r=>r.statusCode)).toEqual([200,200]);
    const a=replies[0]!.json().data;
    expect(replies[1]!.json().data).toEqual(a);
    expect(a).toMatchObject({status:'executed',recheck:{before:{rowCount:3},after:{rowCount:2},diff:{removedRows:1},
      ledger:{stored:1,total:1,complete:true},reconciliation:{balanced:true}}});
    const pointer=(await call(assetPath())).activeVersionId;
    expect(pointer).toBe(a.resultVersionId);expect(pointer).not.toBe(s.version);
    expect((await call(assetPath('/preview'))).total).toBe(2);
    expect(readFileSync(rowFile())).toEqual(original);
    expect(rt.db.db.prepare("SELECT count(*) AS n FROM audit_events WHERE action='quality.cleaning.execute'").get()).toEqual({n:1});
    const now=snap();
    expect(now.versions).toHaveLength(2);
    expect(now.changes).toHaveLength(1);
    expect(now.batches).toHaveLength(2);
    expect(now.issues).toHaveLength(2);
    expect(now.events!.length-initial.events!.length).toBe(1);
    expect(now.audit!.length-initial.audit!.length).toBe(2);
    await reopen();
    expect((await execute()).json().data).toEqual(a);
    expect(snap()).toEqual(now);
  }
  beforeEach(async()=>{
    dir=mkdtempDisposableSync(path.join(tmpdir(),'dp-clean-fault-'));
    rt=await open();
    const project=(await call('/api/v1/projects',{name:'独立合成清洗故障验证'})).id;
    const api='/api/v1/projects/'+project;
    const source=(await call(api+'/data-sources',{name:'清洗故障合成来源'})).id;
    const b=api+'/ingest/batches/'+(await call(api+'/ingest/batches',{sourceId:source})).id;
    const up=await rt.app.inject({method:'POST',url:b+'/files?name=amounts.csv',payload:Buffer.from(csv),
      headers:{'content-type':'application/octet-stream'}});
    expect(up.statusCode).toBe(201);
    const {assetId:asset,versionId:version}=(await call(b+'/commit',{})).assets[0];
    const rule=(await call(api+'/quality/rules',{name:'金额非空',kind:'not_null',
      args:{fieldKeys:['col_amount']},severity:'blocking'})).id;
    await call(api+'/quality/mappings',{ruleId:rule,assetVersionId:version});
    const batchId=(await call(api+'/quality/batches',{assetVersionId:version})).id;
    const batchUri=api+'/quality/batches/'+batchId;
    await vi.waitFor(async()=>expect((await call(batchUri)).status).toBe('completed'),{timeout:6000,interval:30});
    const plan=(await call(api+'/quality/cleaning-plans',{assetVersionId:version,batchId,keyFields:['col_code'],
      options:{actions:[],removeExactDuplicates:true}})).id;
    s={api,project,source,asset,version,plan};
    initial=snap();
    expect(initial.issues).toHaveLength(1);
    original=readFileSync(rowFile());
  });
  afterEach(async()=>{vi.restoreAllMocks();await rt?.close();dir?.remove();});

  it.each([
    ['change','BEFORE INSERT ON main.quality_data_changes'],
    ['recheck','BEFORE INSERT ON main.quality_issues'],
    ['event',"BEFORE INSERT ON main.project_events WHEN NEW.type='quality.batch.completed'"],
    ['receipt',"BEFORE UPDATE OF status ON main.cleaning_plans WHEN NEW.status='executed'"],
    ['audit',"BEFORE INSERT ON main.audit_events WHEN NEW.action='quality.cleaning.execute'"]
  ])('%s 失败后活动指针与所有检查点不变，重启显式双请求仅保存一次',async(_label,trigger)=>{
    injectSql(trigger);
    expect((await execute()).statusCode).toBe(500);
    await reopen();await preserved();await proveOnce();
  });
  it('SQLite 限页写满时整笔回滚，不填满磁盘',async()=>{
    const db=rt.db.db;
    db.exec('CREATE TABLE a06_clean_pressure (blob BLOB)');
    const pages=Number(db.prepare('PRAGMA page_count').get()!.page_count);
    db.exec('PRAGMA max_page_count='+(pages+16));
    let hit=false;
    db.function('at_clean_pressure',()=>{hit=true;return 0;});
    db.exec("CREATE TEMP TRIGGER a06_clean_full BEFORE INSERT ON main.audit_events "+
      "WHEN NEW.action='quality.cleaning.execute' BEGIN SELECT at_clean_pressure(); "+
      "INSERT INTO a06_clean_pressure VALUES(zeroblob(2097152)); END");
    expect((await execute()).statusCode).toBe(500);expect(hit).toBe(true);
    await reopen();await preserved();await proveOnce();
  });
  it('准备行文件时写入错误，只清除本次临时目录和未引用候选，不动旧版本',async()=>{
    vi.spyOn(RowStoreWriter.prototype,'finish').mockImplementationOnce(()=>{throw Error('synthetic disk write failure');});
    expect((await execute()).statusCode).toBe(500);
    await preserved();
    expect(readdirSync(path.join(dataDir(),'staging','cleaning'))).toEqual([]);
    await proveOnce();
  });
  it.each(['source','archive','fields','connection'])('候选就绪后失去 %s，后续不得越权发布',async fault=>{
    const promote=AssetStorage.prototype.promoteDerived;
    vi.spyOn(AssetStorage.prototype,'promoteDerived').mockImplementationOnce(function(this:AssetStorage,...args){
      const ptr=promote.apply(this,args);
      if(fault==='connection')rt.db.close();
      else{
        const db=new DatabaseSync(rt.db.file);
        try{
          if(fault==='source')db.prepare("UPDATE data_sources SET status='disabled' WHERE id=?").run(s.source);
          if(fault==='archive')db.prepare("UPDATE projects SET status='archived' WHERE id=?").run(s.project);
          if(fault==='fields')db.prepare("UPDATE asset_fields SET logical_type='string' WHERE asset_id=? AND stable_key='col_amount'").run(s.asset);
        }finally{db.close();}
      }
      return ptr;
    });
    expect((await execute()).statusCode).toBe(fault==='connection'?500:409);
    await reopen();await preserved(fault!=='connection');
    if(fault==='source'||fault==='archive')expect((await execute()).statusCode).toBe(409);
  });
  it('SQLite COMMIT 已生效、调用确认丢失，原回执查询不会删除文件或重复落账',async()=>{
    const exec=rt.db.db.exec.bind(rt.db.db);
    let lost=false;
    vi.spyOn(rt.db.db,'exec').mockImplementation(sql=>{
      exec(sql);
      if(!lost&&sql==='COMMIT'&&rt.db.db.prepare("SELECT 1 FROM cleaning_plans WHERE id=? AND status='executed'").get(s.plan)){
        lost=true;throw Error('synthetic lost commit acknowledgment');
      }
    });
    expect((await execute()).statusCode).toBe(500);expect(lost).toBe(true);
    await reopen();
    const a=(await call(planPath()));
    expect(a).toMatchObject({status:'executed',recheck:{after:{rowCount:2}}});
    expect(readFileSync(rowFile(a.resultVersionId)).length).toBeGreaterThan(0);
    expect((await execute()).json().data).toEqual(a);
    expect((await execute(randomUUID())).statusCode).toBe(409);
    expect((await execute()).json().data).toEqual(a);
    expect(snap().versions).toHaveLength(2);
    expect(snap().changes).toHaveLength(1);
    expect(snap().batches).toHaveLength(2);
  });
  it('未绑定的请求不消耗预览；历史回执缺审计不伪作成功',async()=>{
    expect((await execute(randomUUID())).statusCode).toBe(409);
    await preserved();
    const saved=rt.db.db.prepare('SELECT * FROM cleaning_plans WHERE id=?').get(s.plan)!;
    await proveOnce();
    const published=rt.db.db.prepare('SELECT * FROM cleaning_plans WHERE id=?').get(s.plan)!;
    const legacy=randomUUID();
    // Mimic the prior version having committed an executed receipt but not its own success audit.
    rt.db.db.prepare(`INSERT INTO cleaning_plans
      (id,project_id,asset_id,asset_version_id,batch_id,status,options,preview,result_version_id,recheck,created_at,executed_at)
      VALUES(?,?,?,?,?,'executed',?,?,?,?,?,?)`).run(legacy,s.project,s.asset,s.version,saved.batch_id??null,
        saved.options??null,saved.preview??null,published.result_version_id??null,published.recheck??null,
        saved.created_at??null,published.executed_at??null);
    const before=snap();
    const replay=await rt.app.inject({method:'POST',url:s.api+'/quality/cleaning-plans/'+legacy+'/execute',payload:{expectedVersionId:s.version}});
    expect(replay.statusCode).toBe(409);
    expect(snap()).toEqual(before);
  });
  it('产物缺失不重复生成新版本，不宣称旧回执可用',async()=>{
    const done=(await execute()).json().data;
    expect(done.status).toBe('executed');
    const rows=rowFile(done.resultVersionId),withheld=path.join(dir.path,'withheld.ndjson');
    renameSync(rows,withheld);
    try{
      const before=snap();
      expect((await execute()).statusCode).toBe(409);
      expect(snap()).toEqual(before);
    }finally{renameSync(withheld,rows);}
    expect((await execute()).json().data).toEqual(done);
  });
  it('临提交前已修改预览计划，不用旧参数继续写入',async()=>{
    const promote=AssetStorage.prototype.promoteDerived;
    vi.spyOn(AssetStorage.prototype,'promoteDerived').mockImplementationOnce(function(this:AssetStorage,...args){
      const ptr=promote.apply(this,args);
      const db=new DatabaseSync(rt.db.file);
      try{
        db.prepare("UPDATE cleaning_plans SET options=json_set(options,'$.removeExactDuplicates',0) WHERE id=?").run(s.plan);
      }finally{db.close();}
      return ptr;
    });
    expect((await execute()).statusCode).toBe(409);
    const now=snap();
    expect({...now,plans:initial.plans}).toEqual(initial);
    expect(now.plans[0]?.options).not.toBe(initial.plans[0]?.options);
    expect(readdirSync(path.join(dataDir(),'derived'))).toEqual([s.version]);
  });
  it.each(['pointer','audit'])('真实子进程在 %s 事务内直接退出，重启只允许显式重放一次',async seam=>{
    await rt.close();
    const hook=seam==='pointer'?'BEFORE UPDATE OF active_version_id ON main.assets':
      "AFTER INSERT ON main.audit_events WHEN NEW.action='quality.cleaning.execute'";
    const code=[
      "import {createTestRuntime} from './apps/server/test/helpers.ts';",
      'const rt=await createTestRuntime({},{dataRoot:'+JSON.stringify(dir.path)+',cleanup:false});',
      "const db=rt.db.db; db.function('hard_stop',()=>process.exit(87));",
      "db.exec("+JSON.stringify('CREATE TEMP TRIGGER end_before_commit '+hook+' BEGIN SELECT hard_stop(); END')+");",
      "await rt.app.inject("+JSON.stringify({method:'POST',url:planPath()+'/execute',payload:{expectedVersionId:s.version}})+");process.exit(88);"
    ].join('\n');
    const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','--eval',code],
      {encoding:'utf8',timeout:12000,windowsHide:true});
    expect(child.status,child.stderr).toBe(87);
    rt=await open();
    await preserved(false);await proveOnce();
  });
});
