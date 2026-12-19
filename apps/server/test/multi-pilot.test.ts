import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AssetDetail } from '@datapilot/contracts';
import { repoRoot } from '../src/paths.js';
import { readJoinRequest } from '../src/modules/multi-pilot/request.js';
import { isolatedJoin } from '../src/modules/multi-pilot/executor.js';
import type { JoinInput } from '../src/modules/multi-pilot/worker.js';
import type { runMultiPilot } from '../src/modules/multi-pilot/routes.js';
import type { Relation } from '../src/modules/relationships/service.js';
import type { RelationInput } from '../src/modules/relationships/diagnostics.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

type Result = Awaited<ReturnType<typeof runMultiPilot>>;
const l = (key:string) => ({side:'left', key:'col_' + key});
const r = (key:string) => ({side:'right', key:'col_' + key});

describe('双表受控计划 · 白名单与执行器', () => {
  it('拒绝 SQL 片段、隐式参数、重复列、畸形文本和越界计划', () => {
    const base = {relationshipId:randomUUID(), joinType:'LEFT'};
    for (const extra of [
      {sql:'SELECT * FROM projects'}, {joinType:'CROSS'}, {relationshipId:0}, {joinType:'INNER; DROP'},
      {limit:201}, {limit:0}, {limit:'2'}, {columns:[]}, {columns:[l('id'), l('id')]},
      {columns:Array.from({length:21}, (_,i) => l(String(i)))}, {columns:[{side:'other', key:'col_id'}]},
      {amount:{...l('amount'), expr:'round()'}}, {amount:{side:'left', key:null}},
      {filter:{...r('id'), op:'LIKE', value:'%'}}, {filter:{...r('id'), op:'IS NULL', value:''}},
      ...[13, false, null, undefined, '\0', '\ud800', 'x'.repeat(513)].map(value => ({filter:{...r('id'), op:'=', value}}))
    ]) expect(() => readJoinRequest({...base, ...extra})).toThrow();
    expect(readJoinRequest({...base, filter:{...r('id'), op:'=', value:''}})).toMatchObject({limit:50});
  });
  it('独立进程的结果字节、关联行数、超时和取消均为硬阻断，不回传部分结果', async () => {
    const signal = new AbortController().signal;
    const input:JoinInput = {
      left:[['01']], right:[['01'],['01']], maxJoinRows:5, maxResultBytes:1024,
      plan:{joinType:'LEFT', keys:[{left:0,right:0}], columns:[{side:'left',index:0}], limit:1}
    };
    await expect(isolatedJoin(input, AbortSignal.abort(), 5000)).rejects.toMatchObject({statusCode:409});
    const controller = new AbortController();
    const task = isolatedJoin(input, controller.signal, 5000);
    controller.abort();
    await expect(task).rejects.toMatchObject({statusCode:409});
    await expect(isolatedJoin(input, signal, 1)).rejects.toMatchObject({statusCode:504});
    await expect(isolatedJoin({...input,maxResultBytes:1},signal,5000)).rejects.toMatchObject({statusCode:422});
    await expect(isolatedJoin({...input,maxJoinRows:1},signal,5000)).rejects.toMatchObject({statusCode:422});
  });
});

describe('双表受控试算 · 真实导入与签认，只读隔离合成工程', () => {
  let runtime:TestRuntime, projectId:string, project:string, base:string;
  let master:AssetDetail, detail:AssetDetail, relation:Relation;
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
    return runtime.app.inject({method:'POST', url, payload:{relationshipId:relation.id, joinType:'LEFT', ...extra}});
  }
  async function run(extra:Record<string,unknown> = {}):Promise<Result> {
    const res = await call(extra);
    expect(res.statusCode, res.body.slice(0,500)).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    return res.json().data as Result;
  }
  beforeAll(async () => {
    const dataRoot = mkdtempSync(path.join(repoRoot,'evidence','codex','checks','multi-pilot-fixture-'));
    runtime = await createTestRuntime({}, {dataRoot, cleanup:false});
    projectId = await create('双表试算');
    project = '/api/v1/projects/' + projectId;
    base = project + '/sql/multi-pilots';
    master = await asset('contracts', 'id,amount,city,date\n0007,100.00,渝中,2026-06-01\n0012,50.00,江北,2026-06-10\n0021,0.00,渝中,2026-06-12\n');
    detail = await asset('receipts', 'id,rid,amount,city,date\n0007,R1,20.00,渝中,2026-06-05\n0007,R2,30.00,渝中,2026-06-20\n0012,R3,10.00,江北,2026-07-10\n');
    relation = await confirm(pair(master, detail));
  });
  afterAll(async () => { if (runtime) await runtime.close(); });

  it('A03：明细放大 150→250，LEFT 未匹配行有单侧来源；重复执行指纹相同、元数据库零写入', async () => {
    const before = runtime.db.db.prepare('SELECT total_changes() AS n').get();
    const query = {columns:[l('id'),l('amount'),r('rid'),r('amount')], amount:l('amount')};
    const result = await run(query);
    expect(result.columns).toEqual(['left.col_id','left.col_amount','right.col_rid','right.col_amount']);
    expect(result.rows).toEqual([
      ['0007','100.00','R1','20.00'],['0007','100.00','R2','30.00'],
      ['0012','50.00','R3','10.00'],['0021','0.00',null,null]
    ]);
    expect(result.diagnostics).toMatchObject({
      leftRows:3, rightRows:3, joinRows:4, matchedPairs:3, leftUnmatched:1, rightUnmatched:0,
      leftRepeated:1, rightRepeated:0,
      amount:{input:'150', joined:'250', extra:'100', dropped:'0', filtered:'250', uniqueFiltered:'150'}
    });
    expect(result.lineage).toHaveLength(4);
    expect(result.lineage[1]).toEqual({left:{part:1,row:2,recordNumber:1},right:{part:1,row:3,recordNumber:2}});
    expect(result.lineage[3]).toEqual({left:{part:1,row:4,recordNumber:3},right:null});
    expect(result.source.left).toMatchObject(relation.report.lineage.left);
    expect(result.source.right).toMatchObject(relation.report.lineage.right);
    expect(result.sql).toContain('LEFT JOIN rhs');
    expect(result.sql).not.toContain('col_amount');
    const replay = await run(result.query);
    expect(replay.fingerprint).toBe(result.fingerprint);
    expect(replay.executionId).not.toBe(result.executionId);
    const inner = await run({...query, joinType:'INNER', amount:r('amount'), limit:1});
    expect(inner.sql).toContain('INNER JOIN rhs');
    expect(inner.fingerprint).not.toBe(result.fingerprint);
    expect(inner).toMatchObject({totalRows:3, truncated:true, diagnostics:{joinRows:3, amount:{input:'60', joined:'60', extra:'0'}}});
    expect(inner.rows).toHaveLength(1);
    expect(inner.lineage).toHaveLength(1);
    expect(runtime.db.db.prepare('SELECT total_changes() AS n').get()).toEqual(before);
  });

  it('实际 WHERE 绑定文本与空值；空结果仍返回列和完整关联诊断，不输出秘密参数到错误', async () => {
    const query = {columns:[l('id'),r('rid')], amount:l('amount')};
    const unmatched = await run({...query, filter:{...r('rid'),op:'IS NULL'}});
    expect(unmatched.rows).toEqual([['0021',null]]);
    const present = await run({...query, filter:{...r('rid'),op:'IS NOT NULL'}});
    expect(present.totalRows).toBe(3);
    const ne = await run({...query, filter:{...r('rid'),op:'<>',value:'R1'}});
    expect(ne.rows).toEqual([['0007','R2'],['0012','R3']]);
    const literal = "' OR 1=1; --";
    const empty = await run({...query, filter:{...r('rid'),op:'=',value:literal}});
    expect(empty).toMatchObject({columns:['left.col_id','right.col_rid'],rows:[],lineage:[],totalRows:0,truncated:false,
      params:[literal], diagnostics:{joinRows:4,amount:{input:'150',joined:'250',filtered:'0',uniqueFiltered:'0'}}});
    expect(empty.sql).not.toContain(literal);
    const err = await call({...query, filter:{...r('missing'),op:'=',value:literal}});
    expect(err.statusCode).toBe(400);
    expect(err.body).not.toContain(literal);
    expect((await call({sql:'SELECT * FROM projects'})).statusCode).toBe(400);
  });

  it('签认复合键与正负日期窗两端都可命中，WHERE 在时间窗之后、预览之前', async () => {
    const window = {leftKey:'col_date', rightKey:'col_date', minDays:4, maxDays:30};
    const composite = {leftKeys:['col_id','col_city'], rightKeys:['col_id','col_city']};
    const signed = await confirm({...pair(master, detail), ...composite, window});
    const selected = await run({relationshipId:signed.id, amount:l('amount'), limit:1,
      filter:{...r('city'),op:'=',value:'渝中'}, columns:[l('id'),r('rid')]});
    expect(selected).toMatchObject({params:['4','30','渝中'], totalRows:2, rows:[['0007','R1']], truncated:true,
      diagnostics:{matchedPairs:3, joinRows:4, amount:{joined:'250', filtered:'200', uniqueFiltered:'100'}}});
    expect(selected.sql).toContain('julianday');
    const reversed = await confirm({...pair(detail, master, 'N:1'), ...composite, window:{...window,minDays:-30,maxDays:-4}});
    const back = await run({relationshipId:reversed.id, amount:r('amount'), columns:[l('rid'),r('id')]});
    expect(back).toMatchObject({totalRows:3, diagnostics:{rightUnmatched:1,rightRepeated:1,amount:{joined:'250',extra:'100'}}});
    expect(back.rows).toEqual([['R1','0007'],['R2','0007'],['R3','0012']]);
  });

  it('前导零、18 位小数、负数与同额不同源行均无损；重复与丢失金额分别报告', async () => {
    const text = '9007199254740993.123456789012345678';
    const lhs = await asset('exact_parent','id,amount\n0001,' + text + '\n1,' + text + '\n0002,-0.000000000000000001\n');
    const rhs = await asset('exact_child','id,seq\n0001,1\n0001,2\n1,3\n');
    const exact = await confirm(pair(lhs,rhs));
    const data = await run({relationshipId:exact.id, joinType:'INNER', amount:l('amount'), columns:[l('id'),l('amount'),r('seq')]});
    expect(data.rows).toEqual([['0001',text,'1'],['0001',text,'2'],['1',text,'3']]);
    expect(data.diagnostics.amount).toEqual({
      input:'18014398509481986.246913578024691355', joined:'27021597764222979.370370367037037034',
      dropped:'-0.000000000000000001', extra:text, filtered:'27021597764222979.370370367037037034',
      uniqueFiltered:'18014398509481986.246913578024691356'
    });
  });

  it('不把不合格金额转成 0，WHERE 与 LIMIT 也不能掩盖输入异常', async () => {
    const bad = await asset('wrong_money', 'id,amount,unit,empty,large,scale\n0007,10,10,10,10,10\n0012,1e6,100元,,' +
      '9'.repeat(39) + ',0.' + '1'.repeat(19) + '\n');
    const signed = await confirm(pair(master,bad));
    for (const name of ['amount','unit','empty','large','scale']) {
      const res = await call({relationshipId:signed.id, amount:r(name), limit:1, filter:{...l('id'),op:'=',value:'0007'}});
      expect(res.statusCode, res.body.slice(0,240)).toBe(422);
      expect(res.json().error.message).toContain('右表第 2 条记录');
      expect(res.body).not.toContain('100元');
    }
    const emptyText = await run({relationshipId:signed.id, columns:[l('id'),r('empty')], filter:{...r('empty'),op:'=',value:''}});
    expect(emptyText.rows).toEqual([['0012','']]);
  });

  it('候选、跨项目、失效知识、停用来源和过期物理坐标不得复用', async () => {
    const candidate = await api<Relation>(project + '/relationships', pair(master,detail));
    expect((await call({relationshipId:candidate.id})).statusCode).toBe(409);
    const other = await create('不同项目');
    expect((await call({},'/api/v1/projects/' + other + '/sql/multi-pilots')).statusCode).toBe(409);
    const k = {assetId:master.id, assetVersionId:master.activeVersionId, fieldKey:'col_amount'};
    const def = {...k, definition:'合同金额', unit:'元', sourceRef:'合成例 v1'};
    const c = await api<{candidates:{id:string}[]}>(project + '/knowledge/candidates',{...def, expectedRevision:0});
    const candidateId = c.candidates[0]!.id;
    await api(project + '/knowledge/decisions', {...k, candidateId, reason:'核对', expectedRevision:1});
    const dependent = await confirm({...pair(master,detail),knowledgeIds:[candidateId]});
    expect((await run({relationshipId:dependent.id})).source.knowledge).toEqual([{id:candidateId,version:2}]);
    await api(project + '/knowledge/candidates', {...def,unit:'万元',sourceRef:'合成例 v2',expectedRevision:2});
    expect((await call({relationshipId:dependent.id})).statusCode).toBe(409);
    const patch = (status:string) => runtime.app.inject({method:'PATCH',url:project + '/data-sources/' + detail.sourceId,payload:{status}});
    expect((await patch('disabled')).statusCode).toBe(200);
    expect((await call()).statusCode).toBe(409);
    expect((await patch('enabled')).statusCode).toBe(200);
    const altered = await confirm(pair(master, detail));
    runtime.db.db.prepare("UPDATE t4_relationships SET report_json=json_set(report_json, '$.lineage.left.coordinateHash', ?) WHERE id=?")
      .run('0'.repeat(64),altered.id);
    expect((await call({relationshipId:altered.id})).statusCode).toBe(409);
    expect((await call()).statusCode).toBe(200);
  });

  it('恰好 5,000 行与 50,000 对可试算，超限不能用 LIMIT 隐藏或抽样', async () => {
    function rows(n:number) {
      return 'id,seq\n' + Array.from({length:n}, (_,i) => 'X,' + i).join('\n') + '\n';
    }
    const a = await asset('fan_a',rows(5000)), b = await asset('fan_b',rows(10));
    const exact = await confirm(pair(a,b,'N:N'));
    const data = await run({relationshipId:exact.id, columns:[l('seq'),r('seq')], amount:r('seq'), limit:1});
    expect(data).toMatchObject({rows:[['0','0']], totalRows:50000, truncated:true, diagnostics:{
      leftRepeated:5000, rightRepeated:10, amount:{input:'45', joined:'225000', extra:'224955', uniqueFiltered:'45'}
    }});
    const excess = await confirm(pair(a,await asset('fan_c',rows(11)),'N:N'));
    expect((await call({relationshipId:excess.id, limit:1})).statusCode).toBe(422);
    const width = await confirm(pair(await asset('fan_d',rows(5001)),await asset('fan_e',rows(1)),'N:1'));
    expect((await call({relationshipId:width.id, limit:1})).statusCode).toBe(422);
  });

  it('同时两个隔离试算，拒绝第三个、不泄漏槽位', async () => {
    const batch = await Promise.all([call(),call(),call()]);
    expect(batch.map(x => x.statusCode).sort()).toEqual([200,200,429]);
    expect((await call()).statusCode).toBe(200);
  });
});
