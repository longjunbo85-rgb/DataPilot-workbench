import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AssetDetail } from '@datapilot/contracts';
import { repoRoot } from '../src/paths.js';
import type { runChainPilot } from '../src/modules/multi-pilot/chain-routes.js';
import type { Relation } from '../src/modules/relationships/service.js';
import type { RelationInput } from '../src/modules/relationships/diagnostics.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

type Result = Awaited<ReturnType<typeof runChainPilot>>;
const l = (key:string) => ({side:'left', key:'col_' + key});
const r = (key:string) => ({side:'right', key:'col_' + key});


const m = (key:string) => ({side:'middle', key:'col_' + key});
describe('三表受控 SQL · 已签认关系链与真实合成导入', () => {
  let runtime:TestRuntime, projectId:string, project:string, base:string;
  let hosts:AssetDetail, contracts:AssetDetail, receipts:AssetDetail, first:Relation, second:Relation;
  async function api<T>(url:string, body?:unknown, headers?:Record<string,string>):Promise<T> {
    const res = await runtime.app.inject({
      method:body === undefined ? 'GET' : 'POST', url, payload:body as never, headers
    });
    expect(res.statusCode, res.body.slice(0,300)).toBeLessThan(400);
    return res.json().data as T;
  }
  async function create(name:string) {
    const item = await api<{id:string}>('/api/v1/projects',{name},{'idempotency-key':randomUUID()});
    return item.id;
  }
  async function asset(name:string, csv:string):Promise<AssetDetail> {
    const source = await api<{id:string}>(project + '/data-sources', {name});
    const batch = await api<{id:string}>(project + '/ingest/batches', {sourceId:source.id});
    const prefix = project + '/ingest/batches/' + batch.id;
    await api(prefix + '/files?name=' + name + '.csv', Buffer.from(csv), {'content-type':'application/octet-stream'});
    const commit = await api<{assets:{assetId:string}[]}>(prefix + '/commit', {});
    return api<AssetDetail>(project + '/assets/' + commit.assets[0]!.assetId);
  }
  function pair(a:AssetDetail, b:AssetDetail, cardinality:RelationInput['cardinality']='1:N'): RelationInput {
    return {
      leftAssetId:a.id, leftVersionId:a.activeVersionId!, leftKeys:['col_id'],
      rightAssetId:b.id, rightVersionId:b.activeVersionId!, rightKeys:['col_id'], cardinality
    };
  }
  async function confirm(spec:RelationInput) {
    const candidate = await api<Relation>(project + '/relationships', spec);
    return api<Relation>(project + '/relationships/' + candidate.id + '/confirm', {reason:'合成数据已核对'});
  }
  function call(extra:Record<string,unknown> = {}, url = base) {
    return runtime.app.inject({method:'POST', url, payload:{relationshipIds:[first.id,second.id], joinType:'LEFT', ...extra}});
  }
  async function run(extra:Record<string,unknown> = {}):Promise<Result> {
    const res = await call(extra);
    expect(res.statusCode, res.body.slice(0,500)).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    return res.json().data as Result;
  }

  beforeAll(async () => {
    const dataRoot=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','chain-pilot-fixture-'));
    runtime=await createTestRuntime({}, {dataRoot,cleanup:false});
    projectId=await create('已签认三表');
    project='/api/v1/projects/'+projectId;
    base=project+'/sql/chain-pilots';
    hosts=await asset('owners','id,city\nA,渝中\nB,渝北\nC,江北\nD,九龙坡\n');
    contracts=await asset('contracts','id,number,amount\nA,001,100.00\nA,002,50.00\nC,003,20.00\nD,004,10.00\n');
    receipts=await asset('receipts','id,seq\n001,R11\n001,R12\n002,R21\n003,R31\n');
    first=await confirm(pair(hosts,contracts));
    second=await confirm({...pair(contracts,receipts),leftKeys:['col_number']});
  });
  afterAll(async()=>{if(runtime) await runtime.close();});
  const query={columns:[l('id'),m('number'),m('amount'),r('seq')],amount:m('amount')};

  it('A03 · LEFT 三表单条 SQL 6 行、280→180，未匹配层级保持 NULL，源库零写入', async () => {
    const before=runtime.db.db.prepare('SELECT total_changes() AS n').get();
    const d=await run(query);
    expect(d.rows).toEqual([
      ['A','001','100.00','R11'],['A','001','100.00','R12'],['A','002','50.00','R21'],
      ['B',null,null,null],['C','003','20.00','R31'],['D','004','10.00',null]
    ]);
    expect(d.columns).toEqual(['left.col_id','middle.col_number','middle.col_amount','right.col_seq']);
    expect(d.diagnostics).toMatchObject({
      firstJoinRows:5,joinRows:6,leftRepeated:1,middleRepeated:1,rightRepeated:0,
      leftDropped:0,middleDropped:0,rightDropped:0,
      amount:{input:'180',joined:'280',extra:'100',dropped:'0',filtered:'280',uniqueFiltered:'180'}
    });
    expect(d.lineage[1]).toEqual({
      left:{part:1,row:2,recordNumber:1},middle:{part:1,row:2,recordNumber:1},right:{part:1,row:3,recordNumber:2}
    });
    expect(d.lineage[3]).toEqual({left:{part:1,row:3,recordNumber:2},middle:null,right:null});
    expect(d.lineage[5]).toMatchObject({middle:{part:1,row:5,recordNumber:4},right:null});
    expect(d.source.left).toMatchObject(first.report.lineage.left);
    expect(d.source.middle).toMatchObject(second.report.lineage.left);
    expect(d.source.right).toMatchObject(second.report.lineage.right);
    expect(d.sql).toMatch(/FROM lhs AS l LEFT JOIN mid AS m[\s\S]+LEFT JOIN rhs AS r/);
    expect(d.params).toEqual(['50']);
    const replay=await run(d.query);
    expect(replay.fingerprint).toBe(d.fingerprint);
    expect(replay.executionId).not.toBe(d.executionId);
    expect(runtime.db.db.prepare('SELECT total_changes() AS n').get()).toEqual(before);
  });

  it('INNER 连续两跳，预览只取 1 行但统计 4 行；未覆盖和重复金额分列',async()=>{
    const d=await run({...query,joinType:'INNER',limit:1});
    expect(d).toMatchObject({
      totalRows:4,truncated:true,rows:[['A','001','100.00','R11']],params:['1'],
      diagnostics:{firstJoinRows:4,joinRows:4,leftDropped:2,middleDropped:1,rightDropped:0,
        amount:{input:'180',joined:'270',extra:'100',dropped:'10',uniqueFiltered:'170'}}
    });
    expect(d.sql).toContain('INNER JOIN mid');
    expect(d.sql).toContain('INNER JOIN rhs');
    expect(d.lineage).toHaveLength(1);
  });

  it('拒绝错序、外项目、候选、失效中表、非法参数和原始 SQL',async()=>{
    const ids=[first.id,second.id];
    const other=await create('另一工程');
    expect((await call({},'/api/v1/projects/'+other+'/sql/chain-pilots')).statusCode).toBe(409);
    expect((await call({relationshipIds:[second.id,first.id]})).statusCode).toBe(409);
    const unsigned=await api<Relation>(project+'/relationships',pair(hosts,contracts));
    expect((await call({relationshipIds:[unsigned.id,second.id]})).statusCode).toBe(409);
    for(const extra of [
      {relationshipIds:[ids[0]]},{relationshipIds:[first.id,first.id]}, {joinType:'CROSS'},
      {sql:'SELECT 1'},{filter:{...r('id'),op:'IS NULL'}}, {limit:'50'},
      {columns:[m('amount'),m('amount')]},{columns:[l('amount')]},{amount:{...m('amount'),expr:'x'}}
    ]) expect((await call(extra)).statusCode).toBe(400);
    const patch=(status:string)=>runtime.app.inject({method:'PATCH',url:project+'/data-sources/'+contracts.sourceId,payload:{status}});
    expect((await patch('disabled')).statusCode).toBe(200);
    expect((await call()).statusCode).toBe(409);
    expect((await patch('enabled')).statusCode).toBe(200);
    expect((await call()).statusCode).toBe(200);
  });

  it('单跳各 225 个匹配对、链式超过 5 万；不能用 LIMIT 1 隐藏放大',async()=>{
    const many='id,seq\n'+Array.from({length:225},(_,i)=>'X,'+i).join('\n')+'\n';
    const a=await asset('chain_a',many), b=await asset('chain_b','id,seq\nX,1\n'), c=await asset('chain_c',many);
    const ab=await confirm(pair(a,b,'N:1')),bc=await confirm(pair(b,c,'1:N'));
    const result=await call({relationshipIds:[ab.id,bc.id],limit:1});
    expect(result.statusCode,result.body.slice(0,200)).toBe(422);
    expect(result.json().error.message).toContain('50,000');
  });
});
