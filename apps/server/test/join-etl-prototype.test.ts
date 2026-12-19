import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

const leftCsv='id,city,amount\n0007,渝中,100.00\n0012,江北,50.00\n0021,渝中,0.00\n';
const rightCsv='id,rid,note\n0007,R1,"保留,引号"\n0007,R2,"两\n行"\n0012,R3,\n';
const l=(key:string)=>({side:'left',key:'col_'+key});
const r=(key:string)=>({side:'right',key:'col_'+key});
type Asset={id:string;version:string;sourceId:string};

describe('双表 SQL 固化 · 合成数据与正式迁移、真实 Fastify 路由',()=>{
  let root:string, rt:TestRuntime;
  let project:string, other:string, left:Asset, right:Asset, relation:string;
  const api=(p=project)=>'/api/v1/projects/'+p;
  const tasks=(p=project)=>api(p)+'/etl/join-tasks';
  const at=(id:string,p=project)=>tasks(p)+'/'+id;
  const query=()=>({relationshipId:relation,joinType:'INNER',limit:200,
    columns:[l('id'),r('rid'),l('amount'),r('note')],amount:l('amount')});
  const save=(extra:Record<string,unknown>={})=>({name:'回款明细',layer:'DWD',query:query(),...extra});
  const confirm=(previewHash:string)=>({previewHash,requestId:randomUUID(),confirm:true,acceptedImpact:true});
  function call(url:string,body?:object) {
    return rt.app.inject({method:body===undefined?'GET':'POST',url,payload:body,headers:{'idempotency-key':randomUUID()}});
  }
  async function request(url:string,body?:object,code?:number) {
    const response=await call(url,body);
    const message=url+': '+response.body.slice(0,400);
    if (code) expect(response.statusCode,message).toBe(code);
    else expect(response.statusCode,message).toBeLessThan(300);
    if (code && code>=400) return response.json().error;
    if (url.includes('/etl/join-tasks')) expect(response.headers['cache-control']).toBe('no-store');
    return response.json().data;
  }
  async function upload(name:string,csv:string,target?:Asset):Promise<Asset> {
    const sourceId=target?.sourceId??(await request(api()+'/data-sources',{name})).id;
    const batch=await request(api()+'/ingest/batches',{sourceId});
    const b=api()+'/ingest/batches/'+batch.id;
    const up=await rt.app.inject({method:'POST',url:b+'/files?name='+name+'.csv',
      payload:Buffer.from(csv),headers:{'content-type':'application/octet-stream'}});
    expect(up.statusCode).toBe(201);
    const body=target?{groups:[{groupId:up.json().data.groups[0].id,targetAssetId:target.id}]}:{};
    const row=(await request(b+'/commit',body)).assets[0];
    return {id:row.assetId,version:row.versionId,sourceId};
  }
  async function pair(a:Asset,b:Asset,sign=true) {
    const rel=await request(api()+'/relationships',{
      leftAssetId:a.id,leftVersionId:a.version,leftKeys:['col_id'],
      rightAssetId:b.id,rightVersionId:b.version,rightKeys:['col_id'],cardinality:'1:N'
    });
    if (sign) await request(api()+'/relationships/'+rel.id+'/confirm',{reason:'使用合成企业编号核查回款'});
    return rel.id as string;
  }
  async function start() {
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    expect(rt.db.db.prepare("SELECT name FROM sqlite_master WHERE name='etl_join_lineage_edges' AND type='view'").get())
      .toBeTruthy();
  }
  async function close() {await rt.close();}
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','join-etl-fixture-'));
    await start();
    project=(await request('/api/v1/projects',{name:'回款核验'})).id;
    other=(await request('/api/v1/projects',{name:'独立项目'})).id;
    left=await upload('contracts',leftCsv); right=await upload('receipts',rightCsv);
    relation=await pair(left,right);
  });
  afterEach(async()=>{if (rt) await close();});
  const dir=()=>path.join(root,'projects','project-'+project);
  function snapshot() {
    const db=rt.db.db;
    const counts=db.prepare('SELECT (SELECT count(*) FROM assets) AS assets,'+
      '(SELECT count(*) FROM asset_versions) AS versions,(SELECT count(*) FROM ingest_batches) AS batches,'+
      '(SELECT count(*) FROM etl_artifacts) AS artifacts,(SELECT count(*) FROM etl_join_lineage_edges) AS edges,'+
      '(SELECT count(*) FROM data_sources) AS sources,(SELECT count(*) FROM project_objects) AS objects,'+
      "(SELECT count(*) FROM project_events WHERE type='asset.imported') AS imported").get();
    return {counts,files:['original','derived','staging'].map(s=>readdirSync(path.join(dir(),s)).sort())};
  }
  const history=(id:string)=>request(at(id)+'/attempts');

  it('已签认试算 → 明确接受连接放大 → 独立新资产；两个版本边与回执可重启复查',async()=>{
    const pre=snapshot();
    const originalLeft=await request(api()+'/assets/'+left.id);
    const originalRight=await request(api()+'/assets/'+right.id);
    const pilot=await request(api()+'/sql/multi-pilots',query());
    const p=await request(tasks()+'/preview',save({expectedFingerprint:pilot.fingerprint}));
    const id=p.task.id, exec=at(id)+'/execute';
    expect(p.rows).toEqual([['0007','R1','100.00','保留,引号'],['0007','R2','100.00','两\n行'],['0012','R3','50.00','']]);
    expect(p).toMatchObject({inputRows:6,outputRows:3,mode:'preview',truncated:false,requiresImpactAcknowledgment:true});
    expect(p.task.plan).toMatchObject({fingerprint:pilot.fingerprint,sql:pilot.sql,params:pilot.params,
      diagnostics:{amount:{input:'150',joined:'250',extra:'100',uniqueFiltered:'150'}}});
    expect(p.task.plan.impacts).toContain('duplicated_amount');
    expect((await history(id)).items).toEqual([]);
    expect(snapshot()).toEqual(pre);
    const body=confirm(p.previewHash);
    await request(exec,{...body,confirm:false},400);
    await request(exec,{...body,acceptedImpact:false},409);
    await request(exec,{...body,rows:[['forged']]},400);
    await request(at(id,other)+'/execute',body,404);
    expect(snapshot()).toEqual(pre);
    const published=await request(exec,body,201);
    expect(published.executionId).not.toBe(p.executionId);
    expect(published).toMatchObject({status:'succeeded',resultHash:p.resultHash,fingerprint:pilot.fingerprint,
      inputVersionIds:[left.version,right.version],inputRows:6,outputRows:3,acceptedImpact:true});
    const out=published.artifact;
    expect([left.id,right.id]).not.toContain(out.assetId);
    expect(published.lineage).toEqual([
      {side:'left',inputVersionId:left.version,outputVersionId:out.versionId,granularity:'version'},
      {side:'right',inputVersionId:right.version,outputVersionId:out.versionId,granularity:'version'}
    ]);
    const detail=await request(api()+'/assets/'+out.assetId);
    expect(detail).toMatchObject({recordCount:3,versionCount:1,activeVersionId:out.versionId,
      activeVersion:{version:{contentHash:out.contentHash,schemaHash:out.schemaHash}}});
    const page=await request(api()+'/assets/'+out.assetId+'/preview?limit=20&offset=0');
    expect(page.items.map((r:{values:Record<string,string>})=>Object.values(r.values))).toEqual(p.rows);
    expect(await request(api()+'/assets/'+left.id)).toEqual(originalLeft);
    expect(await request(api()+'/assets/'+right.id)).toEqual(originalRight);
    expect((await request(api()+'/etl/tasks')).items).toHaveLength(0);
    await close(); await start();
    expect((await request(tasks())).items[0]).toMatchObject({id,state:'published',inputVersionIds:[left.version,right.version]});
    expect((await history(id)).items[0]).toMatchObject({id:published.id,lineage:published.lineage});
    expect(await request(exec,body,200)).toMatchObject({id:published.id,replayed:true});
    await request(exec,confirm(p.previewHash),409);
    const q=await request(at(id)+'/preview',{});
    const again=await request(exec,confirm(q.previewHash),201);
    expect(again.artifact.versionId).not.toBe(out.versionId);
    expect(again.artifact.contentHash).toBe(out.contentHash);
    expect(rt.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('拒绝未签认、跨项目、伪 SQL、失配指纹、截断、SQL NULL 和空输出，均不产生任务或资产',async()=>{
    const unsigned=await pair(left,right,false);
    const pre=snapshot();
    const preview=tasks()+'/preview';
    await request(preview,save({query:{...query(),relationshipId:unsigned}}),409);
    await request(tasks(other)+'/preview',save(),409);
    await request(preview,save({query:{...query(),sql:'SELECT * FROM projects'}}),400);
    await request(preview,save({expectedFingerprint:'a'.repeat(64)}),409);
    await request(preview,save({query:{...query(),limit:2}}),422);
    await request(preview,save({query:{...query(),joinType:'LEFT'}}),422);
    await request(preview,save({query:{...query(),filter:{...l('id'),op:'=',value:'absent'}}}),422);
    expect((await request(tasks())).items).toEqual([]);
    expect(snapshot()).toEqual(pre);
  });

  it('201 行明确拒绝；白名单绑定参数只保留一行时 SQL 确实全量筛选，回执不截断',async()=>{
    const more=await upload('larger','id,rid,note\n'+Array.from({length:201},(_,i)=>'0007,R'+i+',甲\n').join(''));
    relation=await pair(left,more);
    const pre=snapshot();
    await request(tasks()+'/preview',save(),422);
    expect(snapshot()).toEqual(pre);
    const filtered={...query(),filter:{...r('rid'),op:'=',value:'R200'}};
    const p=await request(tasks()+'/preview',save({query:filtered}));
    expect(p.task.plan.sql).toContain(' = ?');
    expect(p.task.plan.sql).not.toContain('R200');
    expect(p.task.plan.params).toEqual(['R200']);
    expect(p).toMatchObject({inputRows:204,outputRows:1,truncated:false,rows:[['0007','R200','100.00','甲']]});
    const pub=await request(at(p.task.id)+'/execute',confirm(p.previewHash));
    expect(pub).toMatchObject({outputRows:1,inputRows:204});
    const audit=rt.db.db.prepare("SELECT safe_metadata FROM audit_events WHERE action LIKE 'etl.join.%'").all();
    expect(JSON.stringify(audit)).not.toMatch(/R200|100\.00|回款明细|SELECT/);
  });

  it('在最后一条双边执行证据写入点注入故障：无产物、无失联文件、有失败回执',async()=>{
    const p=await request(tasks()+'/preview',save());
    const pre=snapshot();
    const exec=at(p.task.id)+'/execute';
    const body=confirm(p.previewHash);
    rt.db.db.exec("CREATE TEMP TRIGGER fault BEFORE INSERT ON etl_join_runs BEGIN SELECT RAISE(ABORT,'synthetic'); END");
    try {await request(exec,body,500);} finally {rt.db.db.exec('DROP TRIGGER fault');}
    expect(snapshot()).toEqual(pre);
    expect((await history(p.task.id)).items[0]).toMatchObject({status:'failed',artifact:null,lineage:[],resultHash:null});
    await request(exec,body,409);
    const q=await request(at(p.task.id)+'/preview',{});
    expect((await request(exec,confirm(q.previewHash))).status).toBe('succeeded');
    expect(rt.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('左右源版本与坐标变化、关联停用均阻断正式发布',async()=>{
    const p=await request(tasks()+'/preview',save());
    const pre=snapshot();
    const exec=at(p.task.id)+'/execute';
    const file=path.join(dir(),'derived',right.version,'rows.ndjson');
    const content=readFileSync(file,'utf8');
    try {
      const lines=content.split('\n');
      const first=JSON.parse(lines[0]!); first.s+=8; lines[0]=JSON.stringify(first);
      writeFileSync(file,lines.join('\n'));
      await request(exec,confirm(p.previewHash),409);
    } finally {writeFileSync(file,content);}
    expect(snapshot()).toEqual(pre);
    const q=await request(at(p.task.id)+'/preview',{});
    // A TEMP trigger changes the right source after asset and evidence writes,
    // before the final signature barrier. The savepoint must also undo the change.
    rt.db.db.exec("CREATE TEMP TRIGGER etl_join_changed AFTER INSERT ON etl_join_runs BEGIN "+
      "UPDATE data_sources SET status='disabled' WHERE id=(SELECT a.source_id FROM assets a "+
      "JOIN etl_join_inputs i ON i.right_asset_id=a.id AND i.project_id=a.project_id "+
      "WHERE i.task_id=NEW.task_id AND i.project_id=NEW.project_id); END");
    try {await request(exec,confirm(q.previewHash),409);} finally {rt.db.db.exec('DROP TRIGGER etl_join_changed');}
    expect(snapshot()).toEqual(pre);
    const v=await request(at(p.task.id)+'/preview',{});
    await upload('updated',rightCsv.replace('R2','RR'),right);
    const changed=snapshot();
    await request(exec,confirm(v.previewHash),409);
    expect(snapshot()).toEqual(changed);
    expect((await history(p.task.id)).items).toHaveLength(3);
  });

  it('并行执行共享同一请求仅提交一次；同一预览不同请求只允许一个成功',async()=>{
    const p=await request(tasks()+'/preview',save());
    const exec=at(p.task.id)+'/execute';
    const body=confirm(p.previewHash);
    const same=await Promise.all([call(exec,body),call(exec,body)]);
    expect(same.map(r=>r.statusCode).sort()).toEqual([200,201]);
    expect(same[0]!.json().data.id).toBe(same[1]!.json().data.id);
    const q=await request(at(p.task.id)+'/preview',{});
    const pair=await Promise.all([call(exec,confirm(q.previewHash)),call(exec,confirm(q.previewHash))]);
    expect(pair.map(r=>r.statusCode).sort()).toEqual([201,409]);
    expect((await history(p.task.id)).items).toHaveLength(2);
    expect(snapshot().counts).toMatchObject({assets:4,artifacts:2,edges:4});
  });

  it('同一资产版本的字段口径变动后的旧预览不能发布，旧令牌不可跨预览复用',async()=>{
    const p=await request(tasks()+'/preview',save());
    const q=await request(at(p.task.id)+'/preview',{});
    const exec=at(p.task.id)+'/execute';
    await request(exec,confirm(p.previewHash),409);
    const pre=snapshot();
    await request(api()+'/knowledge/candidates',{assetId:right.id,assetVersionId:right.version,fieldKey:'col_note',
      expectedRevision:0,definition:'收款凭据备注',unit:'',sourceRef:'合成口径'});
    await request(exec,confirm(q.previewHash),409);
    expect(snapshot()).toEqual(pre);
    expect((await history(p.task.id)).items).toHaveLength(1);
  });
});
