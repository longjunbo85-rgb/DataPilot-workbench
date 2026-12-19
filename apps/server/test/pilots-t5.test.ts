import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';
import { parsePilot, pilotRequest, PILOT_LIMITS } from '../src/modules/pilots/parser.js';
import { isolatedSelect } from '../src/modules/pilots/routes.js';
import type { WorkerInput } from '../src/modules/pilots/worker.js';

const keys=['col_id','col_金额','col_城市'];
const sample: WorkerInput = {
  width:3,records:[['0003','1.2000',null],['0002','1.20',''],['0001','9007199254740993.99','杭州']],
  plan:{columns:[0,1],filters:[],order:{col:0,descending:false},limit:2},
  params:[],maxResultBytes:1024
};

describe('T5 受控只读子集',()=>{
  it('生成封闭的列序号计划，保留中文字段与参数顺序',()=>{
    const parsed=parsePilot('select "col_金额", col_id FROM input WHERE col_城市 = ? AND col_id <> ? ORDER BY col_金额 desc LIMIT 10',2,keys);
    expect(parsed.fields).toEqual(['col_金额','col_id','col_城市']);
    expect(parsed.plan).toEqual({
      columns:[0,1], filters:[{col:2,op:'='},{col:1,op:'<>'}],
      order:{col:0,descending:true},limit:10
    });
    expect(parsePilot('SELECT * FROM input',0,keys).plan.limit).toBe(50);
  });
  it('语法错误可定位，拒绝未授权资源、表达式、扩展语句、写入及多语句',()=>{
    const examples=[
      'SELECT * FROM projects','SELECT * FROM sqlite_master','DELETE FROM input',
      'PRAGMA database_list','ATTACH DATABASE ? AS external','SELECT * FROM input; SELECT * FROM input',
      'SELECT * FROM input JOIN other','SELECT * FROM input UNION SELECT * FROM second',
      'SELECT count(*) FROM input','SELECT * FROM input WHERE col_id = 1',
      'SELECT * FROM input -- comment', 'SELECT col_id, col_id FROM input',
      'SELECT * FROM input LIMIT 0','SELECT * FROM input LIMIT 201',
      'SELECT * FROM input ORDER BY col_id, col_金额','SELECT * FROM input LIMIT -1'
    ];
    for (const sql of examples) {
      expect(()=>parsePilot(sql,0,keys),sql).toThrow(/第 \d+ 个字符/);
    }
    expect(()=>parsePilot('SELECT * FROM input WHERE col_id = ?',0,keys)).toThrow('1 个文本参数');
    expect(()=>parsePilot('SELECT * FROM input',0,Array.from({length:33},(_,i)=>'col_'+i))).toThrow('32');
  });
  it('拒绝隐式参数转换、超长参数与未定义选项',()=>{
    const request={assetId:randomUUID(),assetVersionId:randomUUID(),sql:'SELECT * FROM input'};
    for (const extra of [{params:[1]},{params:['x'.repeat(513)]},{params:['\0']},{table:'other'},{sql:' '.repeat(5000)}]) {
      expect(()=>pilotRequest({...request,...extra})).toThrow();
    }
  });
  it('真实隔离 SQLite 按文本排序；保留前导零、精确小数、空串、NULL 差别',async()=>{
    const run=(input:WorkerInput)=>isolatedSelect(input,new AbortController().signal,PILOT_LIMITS.timeoutMs);
    expect(await run(sample)).toEqual({
      rows:[['0001','9007199254740993.99'],['0002','1.20']],indexes:[2,1],truncated:true
    });
    const missing=await run({...sample,plan:{...sample.plan,columns:[2],filters:[{col:2,op:'IS NULL'}]}});
    expect(missing).toEqual({rows:[[null]],indexes:[0],truncated:false});
    const empty=await run({...sample,params:[''],plan:{...sample.plan,columns:[2],filters:[{col:2,op:'='}]}});
    expect(empty).toEqual({rows:[['']],indexes:[1],truncated:false});
  });
  it('隔离执行器拒绝超限结果；预取消与执行中取消均不返回部分结果',async()=>{
    await expect(isolatedSelect({...sample,maxResultBytes:1},new AbortController().signal,5000))
      .rejects.toMatchObject({statusCode:422});
    await expect(isolatedSelect(sample,AbortSignal.abort(),5000)).rejects.toMatchObject({statusCode:409});
    const controller=new AbortController();
    const pending=isolatedSelect(sample,controller.signal,5000);
    controller.abort();
    await expect(pending).rejects.toMatchObject({statusCode:409});
    await expect(isolatedSelect(sample,new AbortController().signal,1)).rejects.toMatchObject({statusCode:504});
  });
});

describe('T5 项目入口 · 内置合成样本，不接触用户数据',()=>{
  let rt:TestRuntime;
  let projectId:string, otherId:string, sourceId:string;
  let pinned:{assetId:string;assetVersionId:string};
  const base=(id=projectId)=>'/api/v1/projects/'+id;
  async function post(url:string,body:Record<string,unknown>){
    const res=await rt.app.inject({method:'POST',url,payload:body,headers:{'idempotency-key':randomUUID()}});
    expect(res.statusCode,res.body).toBeLessThan(400);
    return res.json().data;
  }
  async function ingest(name:string,csv:string) {
    const batch=await post(base()+'/ingest/batches',{sourceId});
    const uploads=base()+'/ingest/batches/'+batch.id;
    const up=await rt.app.inject({method:'POST',url:uploads+'/files?name='+name+'.csv',
      payload:Buffer.from(csv),headers:{'content-type':'application/octet-stream'}});
    expect(up.statusCode,up.body).toBeLessThan(400);
    const commit=await post(uploads+'/commit',{});
    return {assetId:commit.assets[0].assetId as string,assetVersionId:commit.assets[0].versionId as string};
  }
  function run(body:Record<string,unknown>,project=projectId) {
    return rt.app.inject({method:'POST',url:base(project)+'/sql/pilots',payload:{...pinned,...body}});
  }
  beforeAll(async()=>{
    const dataRoot=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','pilot-fixture-'));
    rt=await createTestRuntime({},{dataRoot,cleanup:false});
    projectId=(await post('/api/v1/projects',{name:'甲项目'})).id;
    otherId=(await post('/api/v1/projects',{name:'乙项目'})).id;
    sourceId=(await post(base()+'/data-sources',{name:'本地合成 CSV'})).id;
    pinned=await ingest('contracts','id,amount,city\n0012,1.2300,渝中\n0007,19.33,渝中\n0020,50.00,江北\n');
  });
  afterAll(async()=>{ if (rt) await rt.close(); });
  it('实际导入、筛选、限额、指纹和回溯核对，项目库无写入',async()=>{
    const before=rt.db.db.prepare('SELECT total_changes() AS n').get();
    const q={sql:'SELECT col_id, col_amount FROM input WHERE col_city = ? ORDER BY col_id ASC LIMIT 1',params:['渝中']};
    const res=await run(q);
    expect(res.statusCode,res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const data=res.json().data;
    expect(data.rows).toEqual([['0007','19.33']]);
    expect(data.columns).toEqual(['col_id','col_amount']);
    expect(data.lineage).toEqual([{part:1,row:3,recordNumber:2}]);
    expect(data.truncated).toBe(true);
    expect(data.source).toMatchObject({...pinned,projectId,scannedRows:3,fields:['col_id','col_amount','col_city']});
    expect(data.source.contentHash).toMatch(/^[a-f0-9]{64}$/);
    const rerun=(await run(q)).json().data;
    expect(rerun.executionId).not.toBe(data.executionId);
    expect(rerun.fingerprint).toBe(data.fingerprint);
    const other=(await run({...q,params:['江北']})).json().data;
    expect(other.fingerprint).not.toBe(data.fingerprint);
    expect(rt.db.db.prepare('SELECT total_changes() AS n').get()).toEqual(before);
  });
  it('参数作为值处理，空结果仍有列名，超出允许语法时不回显参数或输入明细',async()=>{
    const empty=await run({sql:'SELECT * FROM input WHERE col_city = ?',params:["O'Reilly"]});
    expect(empty.statusCode).toBe(200);
    expect(empty.json().data).toMatchObject({columns:['col_id','col_amount','col_city'],rows:[],lineage:[],truncated:false});
    const failed=await run({sql:'SELECT * FROM unknown_table',params:['只应在请求中出现']});
    expect(failed.statusCode).toBe(400);
    expect(failed.json().error.details[0].path).toBe('sql[14]');
    expect(failed.body).not.toContain('只应在请求中出现');
    expect(failed.body).not.toContain('unknown_table');
  });
  it('拒绝跨项目、非活动版本、缺陷输入和超过 5,000 行的源表',async()=>{
    const sql='SELECT * FROM input LIMIT 1';
    expect((await run({sql},otherId)).statusCode).toBe(404);
    expect((await run({sql,assetVersionId:randomUUID()})).statusCode).toBe(409);
    const bad=await ingest('broken','id,amount\n01,30\n02\n03,40\n');
    expect((await run({...bad,sql})).statusCode).toBe(409);
    const large=await ingest('large','id,amount\n'+Array.from({length:5001},(_,i)=>i+',1\n').join(''));
    expect((await run({...large,sql})).statusCode).toBe(422);
  });
  it('正好 5,000 行可运行，超出 200 行只回传有来源的预览',async()=>{
    const exact=await ingest('exact','id,amount\n'+Array.from({length:5000},(_,i)=>String(i).padStart(4,'0')+',1.0000\n').join(''));
    const response=await run({...exact,sql:'SELECT col_id FROM input ORDER BY col_id DESC LIMIT 200'});
    expect(response.statusCode,response.body.slice(0,160)).toBe(200);
    const result=response.json().data;
    expect(result.rows).toHaveLength(200);
    expect(result.lineage).toHaveLength(200);
    expect(result.source.scannedRows).toBe(5000);
    expect(result.truncated).toBe(true);
    expect(result.rows[0]).toEqual(['4999']);
    expect(result.lineage[199]).toEqual({part:1,row:4802,recordNumber:4801});
  });
  it('同时最多两个试算，完成后释放并发名额',async()=>{
    const call=()=>run({sql:'SELECT col_id FROM input LIMIT 1'});
    const running=await Promise.all([call(),call(),call()]);
    expect(running.map(r=>r.statusCode).sort()).toEqual([200,200,429]);
    expect((await call()).statusCode).toBe(200);
  });
  it('禁用数据源和归档项目不再接受旧页面上的试算',async()=>{
    const sql='SELECT * FROM input LIMIT 1';
    const source=(status:'disabled'|'enabled')=>rt.app.inject({
      method:'PATCH',url:base()+'/data-sources/'+sourceId,payload:{status}
    });
    expect((await source('disabled')).statusCode).toBe(200);
    expect((await run({sql})).statusCode).toBe(409);
    expect((await source('enabled')).statusCode).toBe(200);
    const project=await rt.app.inject({method:'GET',url:base()});
    const archived=await rt.app.inject({method:'PATCH',url:base()+'/status',payload:{
      status:'archived',expectedRevision:project.json().data.revision
    }});
    expect(archived.statusCode).toBe(200);
    expect((await run({sql})).json().error.code).toBe('PROJECT_ARCHIVED');
    const active=await rt.app.inject({method:'PATCH',url:base()+'/status',payload:{
      status:'active',expectedRevision:archived.json().data.revision
    }});
    expect(active.statusCode).toBe(200);
  });
});
