import { createHash, randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';
import { definition } from '../src/modules/etl/engine.js';

const data = 'id,amount,city,note\n0007,1.2300,重庆,"a,""b"""\n0012,9007199254740993.99,重庆,"两\n行"\n0020,50.00,杭州,\n';
const columns = [
  {source:'col_id',as:'客户编号'}, {source:'col_amount',as:'金额'}, {source:'col_note',as:'备注'}
];
const plan = {name:'重庆回款',layer:'DWD',columns,filter:{field:'col_city',op:'eq',value:'重庆'}};

describe('单表加工：使用隔离数据根、真实 SQLite 和资产服务',()=>{
  let rt:TestRuntime, projectId:string, sourceId:string, other:string;
  let input:{assetId:string;assetVersionId:string};
  let root:string;
  const base = (p=projectId)=>'/api/v1/projects/'+p;
  const tasks = (p=projectId)=>base(p)+'/etl/tasks';
  const folder = ()=>path.join(root,'projects','project-'+projectId);
  const versions = ()=>readdirSync(path.join(folder(),'derived')).sort();
  const originals = ()=>readdirSync(path.join(folder(),'original')).sort();
  const request = async (url:string,body?:object,status?:number) => {
    const res = await rt.app.inject({method:body?'POST':'GET',url,payload:body,headers:{'idempotency-key':randomUUID()}});
    const msg = url+': '+res.body.slice(0,250);
    if (status) expect(res.statusCode,msg).toBe(status);
    else expect(res.statusCode,msg).toBeLessThan(300);
    return status && status>=400 ? res.json().error : res.json().data;
  };
  async function ingest(name:string,csv:string,targetAssetId?:string) {
    const b = await request(base()+'/ingest/batches',{sourceId});
    const here = base()+'/ingest/batches/'+b.id;
    const up = await rt.app.inject({method:'POST',url:here+'/files?name='+name+'.csv',payload:Buffer.from(csv),
      headers:{'content-type':'application/octet-stream'}});
    expect(up.statusCode,up.body).toBe(201);
    const groups = targetAssetId ? {groups:[{groupId:up.json().data.groups[0].id,targetAssetId}]} : {};
    const published = (await request(here+'/commit',groups)).assets[0];
    return {assetId:published.assetId as string,assetVersionId:published.versionId as string};
  }
  async function setup() {
    rt = await createTestRuntime({},{dataRoot:root,cleanup:false});
  }
  async function close() {await rt.close();}
  beforeAll(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','etl-fixture-'));
    await setup();
    projectId=(await request('/api/v1/projects',{name:'加工甲'})).id;
    other=(await request('/api/v1/projects',{name:'加工乙'})).id;
    sourceId=(await request(base()+'/data-sources',{name:'合成输入'})).id;
    input=await ingest('contracts',data);
  });
  afterAll(async()=>{if(rt) await close();});

  async function save(extra:Record<string,unknown>={}) {
    return request(tasks(),{...input,...plan,...extra});
  }
  const confirm = (previewHash:string)=>({previewHash,confirm:true,requestId:randomUUID()});
  const taskPath = (id:string)=>tasks()+'/'+id;
  const preview = (id:string)=>request(taskPath(id)+'/preview',{});
  const history = (id:string)=>request(taskPath(id)+'/attempts');

  it('封闭计划：拒绝未知 SQL、网络、文件、重名列、自动转换及失效输入',async()=>{
    const good = {...input,...plan};
    for (const bad of [{sql:'select 1'}, {path:'input.csv'}, {url:'https://example.org'}, {layer:'../DWD'},
      {columns:[]}, {columns:[columns[0],columns[0]]},
      {columns:[{source:'col_id',as:'a b'},{source:'col_amount',as:'a_b'}]},
      {filter:{field:'col_id',op:'eq',value:7}}, {filter:{field:'col_id',op:'isEmpty',value:'x'}},
      {filter:{field:'col_id',op:'contains',value:''}}]) {
      expect(()=>definition({...good,...bad})).toThrow();
    }
    await request(tasks(),{...good,columns:[{source:'col_unknown',as:'未知'}]},400);
    await request(tasks(),{...good,assetVersionId:randomUUID()},409);
    await request(tasks(other),good,404);
    expect((await request(tasks())).items).toEqual([]);
  });

  it('备份未执行的单表草稿，保留封存输入、筛选操作和字段，不复制筛选值或预览授权',async()=>{
    const draft=await save({name:'内部任务名',columns:[{source:'col_id',as:'内部别名'}],
      aggregate:{sum:'col_amount'},filter:{field:'col_city',op:'contains',value:'PRIVATE_CITY_SENTINEL'}});
    const draftPreview=await preview(draft.id);
    const {id}=await request(base()+'/backups',{});
    const downloaded=await rt.app.inject({url:base()+'/backups/'+id+'/download'});
    expect(downloaded.statusCode).toBe(200);
    const entry='history/etl-drafts.json';
    const raw=new AdmZip(downloaded.rawPayload).readAsText(entry);
    expect(raw).not.toMatch(/内部任务名|内部别名|PRIVATE_CITY_SENTINEL|previewHash|token_hash/);
    expect(raw).not.toContain(draftPreview.previewHash);
    const i=JSON.parse(raw).items.find((x:any)=>x.original.taskId===draft.id);
    expect(i.original).toMatchObject({projectId,input:{assetId:input.assetId,versionId:input.assetVersionId},
      design:{columns:['col_id'],sum:'col_amount',filter:{field:'col_city',op:'contains'},layer:'DWD'}});
    expect(JSON.parse(raw).items.some((x:any)=>x.original.taskId!==draft.id&&
      rt.db.db.prepare('SELECT 1 FROM etl_attempts WHERE task_id=?').get(x.original.taskId))).toBe(false);
    const upload=(payload:Buffer,preview=false)=>rt.app.inject({method:'POST',
      url:'/api/v1/projects/restores'+(preview?'/preview':''),payload,
      headers:{'content-type':'application/zip','idempotency-key':randomUUID()}});
    const r=await upload(downloaded.rawPayload);
    expect(r.statusCode,r.body).toBe(201);
    const target=r.json().data.project.id;
    const archived=(await request(base(target)+'/backup-etl-drafts')).items.find((d:any)=>d.original.taskId===draft.id);
    expect(archived.original).toEqual(i.original);
    expect(archived.sha256).toBe(i.sha256);
    expect(archived.mapped.input.versionId).not.toBe(input.assetVersionId);
    expect(archived.mapped.input.contentHash).toBe(i.original.input.contentHash);
    expect((await request(tasks(target))).items).toEqual([]);
    await request(tasks(target)+'/'+draft.id+'/preview',{},404);
    const re=await request(base(target)+'/backups',{});
    const reDownload=await rt.app.inject({url:base(target)+'/backups/'+re.id+'/download'});
    expect(JSON.parse(new AdmZip(reDownload.rawPayload).readAsText(entry)).items.find((x:any)=>x.original.taskId===draft.id)).toEqual(archived);
    const sum=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
    async function reject(mutate?:(x:any)=>void){
      const z=new AdmZip(downloaded.rawPayload);
      if(!mutate)z.deleteFile(entry);
      else{
        const d=JSON.parse(raw),m=JSON.parse(z.readAsText('manifest.json'));
        const row=d.items.find((x:any)=>x.original.taskId===draft.id);
        mutate(row);
        row.sha256=sum(JSON.stringify(row.original));
        const bytes=Buffer.from(JSON.stringify(d));
        m.draftArchive.sizeBytes=bytes.length;m.draftArchive.sha256=sum(bytes);
        z.updateFile(entry,bytes);z.updateFile('manifest.json',Buffer.from(JSON.stringify(m)));
      }
      const bad=await upload(z.toBuffer(),true);
      expect(bad.statusCode,bad.body).toBe(400);
      expect(bad.json().error.code).toBe('BACKUP_INVALID');
    }
    await reject();
    await reject(x=>{x.mapped.projectId=target;});
    await reject(x=>{x.original.design.columns=['col_not_an_input'];});
    await reject(x=>{x.original.design.filter.value='engine should not accept';});
  });

  it('保存不可变计划、纯预览、明确确认、完整回读、实际版本血缘和幂等复用',async()=>{
    const before=await request(base()+'/assets/'+input.assetId);
    const saved = await save();
    expect(await save()).toMatchObject({id:saved.id,replayed:true});
    expect(saved.plan).toMatchObject({sql:null,engine:'text-projection-v1',spec:{...plan,...input}});
    const v=versions(),o=originals();
    const first=await preview(saved.id);
    const p=await preview(saved.id);
    expect(p).toMatchObject({mode:'preview',columns:['客户编号','金额','备注'],inputRows:3,outputRows:2,
      rows:[['0007','1.2300','a,"b"'],['0012','9007199254740993.99','两\n行']]});
    expect(p.resultHash).toBe(first.resultHash);
    expect(p.previewHash).not.toBe(first.previewHash);
    const exec=taskPath(saved.id)+'/execute';
    await request(exec,{...confirm(p.previewHash),confirm:'true'},400);
    await request(exec,confirm(first.previewHash),409);
    await request(tasks(other)+'/'+saved.id+'/preview',{},404);
    await request(tasks(other)+'/'+saved.id+'/execute',confirm(p.previewHash),404);
    expect((await history(saved.id)).items).toEqual([]);
    expect(versions()).toEqual(v);
    expect(originals()).toEqual(o);
    const body=confirm(p.previewHash);
    const run=await request(exec,body,201);
    expect(run).toMatchObject({status:'succeeded',replayed:false,inputRows:3,outputRows:2,resultHash:p.resultHash,
      lineage:{granularity:'version',inputVersionId:input.assetVersionId,outputVersionId:run.artifact.versionId}});
    expect(run.artifact.assetId).not.toBe(input.assetId);
    expect(run.artifact.versionId).not.toBe(input.assetVersionId);
    expect(await request(exec,body,200)).toMatchObject({id:run.id,replayed:true});
    await request(exec,confirm(p.previewHash),409);
    expect((await history(saved.id)).items).toHaveLength(1);
    expect(await request(base()+'/assets/'+input.assetId)).toEqual(before);
    const output=await request(base()+'/assets/'+run.artifact.assetId);
    expect(output).toMatchObject({recordCount:2,versionCount:1,activeVersionId:run.artifact.versionId,
      completeness:'complete',activeVersion:{version:{contentHash:run.artifact.contentHash}}});
    const page=await request(base()+'/assets/'+run.artifact.assetId+'/preview?limit=20&offset=0');
    expect(page.items.map((r:{values:Record<string,string>})=>Object.values(r.values))).toEqual(p.rows);

    await close(); await setup();
    expect((await history(saved.id)).items[0]).toMatchObject({id:run.id,artifact:run.artifact});
    const next=await preview(saved.id);
    const retry=await request(exec,confirm(next.previewHash),201);
    expect(retry.artifact.versionId).not.toBe(run.artifact.versionId);
    expect(retry.artifact.contentHash).toBe(run.artifact.contentHash);
    expect((await history(saved.id)).items).toHaveLength(2);
    expect(originals().length).toBe(o.length+1);
  });

  it('插入实际血缘时故障：回滚产物、批次、行存储和事件，保留失败回执且不误删共享对象',async()=>{
    for (const label of ['重庆回款','新产物']) {
      const saved = await save(label==='重庆回款' ? {} : {name:label,filter:null});
      const p = await preview(saved.id);
      const v = versions(), o = originals();
      const before = rt.db.db.prepare('SELECT (SELECT count(*) FROM assets) AS a,'+
        '(SELECT count(*) FROM ingest_batches) AS b,(SELECT count(*) FROM etl_artifacts) AS c,'+
        "(SELECT count(*) FROM project_events WHERE type='asset.imported') AS d").get();
      rt.db.db.exec("CREATE TEMP TRIGGER test_etl_fault BEFORE INSERT ON etl_lineage_edges BEGIN SELECT RAISE(ABORT,'synthetic'); END");
      const body=confirm(p.previewHash);
      try {
        await request(taskPath(saved.id)+'/execute',body,500);
      } finally { rt.db.db.exec('DROP TRIGGER test_etl_fault'); }
      expect((await history(saved.id)).items[0]).toMatchObject({
        status:'failed',artifact:null,lineage:null,outputRows:null,resultHash:null
      });
      expect(versions()).toEqual(v);
      expect(originals()).toEqual(o);
      expect(readdirSync(path.join(folder(),'staging'))).toEqual([]);
      expect(rt.db.db.prepare('SELECT (SELECT count(*) FROM assets) AS a,'+
        '(SELECT count(*) FROM ingest_batches) AS b,(SELECT count(*) FROM etl_artifacts) AS c,'+
        "(SELECT count(*) FROM project_events WHERE type='asset.imported') AS d").get()).toEqual(before);
      await request(taskPath(saved.id)+'/execute',body,409);
      await request(taskPath(saved.id)+'/execute',confirm(p.previewHash),409);
    }
  });

  it('预览后停用数据源、行存储篡改、过期令牌均不能发布',async()=>{
    const saved=await save({name:'校验输入',layer:'自定义'});
    const exec=taskPath(saved.id)+'/execute';
    const p=await preview(saved.id);
    const before=versions();
    const status=async (value:string)=>{
      const r=await rt.app.inject({method:'PATCH',url:base()+'/data-sources/'+sourceId,payload:{status:value}});
      expect(r.statusCode,r.body).toBe(200);
    };
    await status('disabled');
    try { await request(exec,confirm(p.previewHash),409); }
    finally {await status('enabled');}
    const again=await preview(saved.id);
    const rows=path.join(folder(),'derived',input.assetVersionId,'rows.ndjson');
    const content=readFileSync(rows,'utf8');
    try {
      writeFileSync(rows,content.replace('1.2300','1.2500'));
      await request(exec,confirm(again.previewHash),409);
    } finally {writeFileSync(rows,content);}
    const stale=await preview(saved.id);
    rt.db.db.prepare("UPDATE etl_previews SET expires_at='2000-01-01' WHERE task_id=?").run(saved.id);
    await request(exec,confirm(stale.previewHash),409);
    expect(versions()).toEqual(before);
    expect((await history(saved.id)).items).toHaveLength(2);
  });

  it('文本筛选语义、全空投影阻断、超过 20 行的预览仍按全量执行',async()=>{
    for (const [op,value,expected] of [['contains','庆',2],['ne','重庆',1],['eq','重庆',2],
      ['isEmpty',undefined,1],['notEmpty',undefined,2]] as const) {
      const field=value===undefined?'col_note':'col_city';
      const saved=await save({name:'筛选'+op,filter:{field,op,value}});
      expect((await preview(saved.id)).outputRows).toBe(expected);
    }
    const blank=await save({name:'不丢空行',filter:null,columns:[{source:'col_note',as:'备注'}]});
    await request(taskPath(blank.id)+'/preview',{},422);
    const lots=await ingest('many','id,city\n'+Array.from({length:55},(_,i)=>i+',重庆\n').join(''));
    const saved=await save({...lots,name:'预览与全量',columns:[columns[0]]});
    const p=await preview(saved.id);
    expect(p.rows).toHaveLength(20);
    expect(p).toMatchObject({truncated:true,inputRows:55,outputRows:55});
    const run=await request(taskPath(saved.id)+'/execute',confirm(p.previewHash));
    expect((await request(base()+'/assets/'+run.artifact.assetId)).recordCount).toBe(55);
    const tooMany=await ingest('tooMany','id,city\n'+'123,重庆\n'.repeat(5001));
    await request(tasks(),{...plan,...tooMany,columns:[columns[0]]},422);
  });

  it('相邻引号字段、逗号、换行及双引号逐列无损回读；不允许跨任务复用请求标识', async()=>{
    const sample=await ingest('quoted','"编号","备注","地区"\r\n"0012","He said ""yes"", ok","重庆\n渝中"\r\n');
    const cols=[{source:'col_编号',as:'编号'},{source:'col_备注',as:'备注,原文'},{source:'col_地区',as:'地区,原文'}];
    const saved=await save({...sample,name:'多引号',columns:cols,filter:null});
    const p=await preview(saved.id);
    expect(p.rows).toEqual([['0012','He said "yes", ok','重庆\n渝中']]);
    const req=confirm(p.previewHash);
    const published=await request(taskPath(saved.id)+'/execute',req,201);
    const page=await request(base()+'/assets/'+published.artifact.assetId+'/preview?limit=20&offset=0');
    expect(Object.values(page.items[0].values)).toEqual(p.rows[0]);
    const sibling=await save({...sample,name:'另一任务',columns:cols,filter:null});
    const q=await preview(sibling.id);
    await request(taskPath(sibling.id)+'/execute',{...req,previewHash:q.previewHash},409);
    expect((await history(sibling.id)).items).toHaveLength(0);
  });

  it('分组先过滤后计数，等额记录不去重，精确正负小数与全空组得到相同预览和新资产',async()=>{
    const payments=await ingest('grouped','eid,city,amount,state\n'+
      '0007,渝中,9007199254740993.99,ok\n0007,渝中,+0.010,ok\n0007,渝中,+0.010,ok\n'+
      '0007,渝中,-1.00,ok\n0007,渝中,NULL,ok\n0007,渝中,1000,skip\n'+
      '0012,渝中,,ok\n0012,渝中,null,ok\n0007,南岸,-0.000000000000000001,ok\n'+
      '0021,渝中,7,ok\n0021,渝中,-7.00,ok\n');
    const spec={...payments,name:'按企业及地区汇总',layer:'ADS',
      columns:[{source:'col_eid',as:'企业'},{source:'col_city',as:'地区'}],
      aggregate:{sum:'col_amount'},filter:{field:'col_state',op:'eq',value:'ok'}};
    const task=await save(spec);
    expect(task.plan.engine).toBe('decimal-group-v1');
    const p=await preview(task.id);
    expect(p).toMatchObject({columns:['企业','地区','记录数','金额合计'],inputRows:11,outputRows:4,rows:[
      ['0007','渝中','5','9007199254740993.010'],['0012','渝中','2',''],
      ['0007','南岸','1','-0.000000000000000001'],['0021','渝中','2','0.00']
    ]});
    const published=await request(taskPath(task.id)+'/execute',confirm(p.previewHash));
    const page=await request(base()+'/assets/'+published.artifact.assetId+'/preview?limit=20&offset=0');
    expect(page.items.map((r:{values:Record<string,string>})=>Object.values(r.values))).toEqual(p.rows);
    expect(published).toMatchObject({inputRows:11,outputRows:4,lineage:{granularity:'version',
      inputVersionId:payments.assetVersionId,outputVersionId:published.artifact.versionId}});
    const retry=await preview(task.id);
    expect(retry.resultHash).toBe(p.resultHash);
    for (const bad of [{aggregate:{sum:'col_eid'}},{columns:[{source:'col_city',as:'记录数'}]},
      {aggregate:{sum:'col_not_a_field'}},{aggregate:{sum:'col_amount',distinct:true}}]) {
      await request(tasks(),{...spec,...bad},400);
    }
    const invalid=await ingest('badAmounts','eid,city,amount,state\n0123,渝中,5e9,ok\n');
    const bad=await save({...spec,...invalid});
    await request(taskPath(bad.id)+'/preview',{},422);
    expect((await history(bad.id)).items).toEqual([]);
  });

  it('口径候选不可发布，签认版本锁定，后续冲突阻断执行；活动输入变化后旧任务不可重跑',async()=>{
    const here=base()+'/knowledge/';
    const field={...input,fieldKey:'col_amount'};
    const candidate={...field,expectedRevision:0,definition:'合同额',unit:'元',sourceRef:'合成字典'};
    const first=await request(here+'candidates',candidate);
    await request(tasks(),{...plan,...input},409);
    const id=first.candidates[0].id;
    await request(here+'decisions',{...field,expectedRevision:1,candidateId:id,reason:'合成样本口径'});
    const signed=await save({name:'口径验证'});
    expect(signed.plan.inputs[1].knowledge).toEqual({id,version:2});
    const p=await preview(signed.id);
    await request(here+'candidates',{...candidate,expectedRevision:2,unit:'万元'});
    await request(taskPath(signed.id)+'/execute',confirm(p.previewHash),409);
    const old=await save({name:'版本检查',columns:[columns[0]]});
    const q=await preview(old.id);
    const updated=await ingest('changed',data.replace('0007','0017'),input.assetId);
    expect(updated.assetVersionId).not.toBe(input.assetVersionId);
    await request(taskPath(old.id)+'/execute',confirm(q.previewHash),409);
    await request(taskPath(old.id)+'/preview',{},409);
    const audit=rt.db.db.prepare("SELECT action,safe_metadata FROM audit_events WHERE action LIKE 'etl.%'").all();
    expect(audit.length).toBeGreaterThan(0);
    const guid=expect.stringMatching(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i);
    for (const item of audit) {
      const meta=JSON.parse(String(item.safe_metadata)) as Record<string,unknown>;
      // A random hash/UUID can contain "0012"; allow only explicitly non-user metadata fields and types.
      if (item.action==='etl.saved') expect(meta).toEqual({planHash:expect.stringMatching(/^[\da-f]{64}$/i),version:guid});
      else if (item.action==='etl.succeeded') expect(meta).toEqual({attemptId:guid,artifactId:guid,inputRows:expect.any(Number),outputRows:expect.any(Number)});
      else {
        expect(item.action).toBe('etl.failed');
        expect(meta).toEqual({attemptId:guid,code:expect.stringMatching(/^[A-Z][A-Z_]+$/)});
      }
      expect(JSON.stringify(meta)).not.toMatch(/1\.2300|重庆|"0012"|万元/);
    }
  });
});
