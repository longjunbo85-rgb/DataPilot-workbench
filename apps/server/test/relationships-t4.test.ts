import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AssetDetail } from '@datapilot/contracts';
import type { RelationInput, Report } from '../src/modules/relationships/diagnostics.js';
import { getConfirmedRelationship, type Edge, type Relation } from '../src/modules/relationships/service.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

let runtime: TestRuntime;
let projectId: string;
let project: string;
let base: string;
beforeEach(async () => {
  runtime = await createTestRuntime();
  projectId = await newProject('关系核对');
  project = '/api/v1/projects/' + projectId;
  base = project + '/relationships';
});
afterEach(async () => { await runtime.close(); });

async function json<T>(url: string, body?: unknown, expected?: number, headers?: Record<string,string>): Promise<T> {
  const response = await runtime.app.inject({
    method: body === undefined ? 'GET' : 'POST', url, headers, payload: body as never
  });
  if (expected !== undefined) expect(response.statusCode, response.body).toBe(expected);
  else if (response.statusCode >= 400) throw Error(response.body);
  return response.json().data as T;
}

async function newProject(name: string) {
  return (await json<{id: string}>('/api/v1/projects', {name}, 201, {'idempotency-key': randomUUID()})).id;
}

async function asset(name: string, csv: string, pid = projectId): Promise<AssetDetail> {
  const p = '/api/v1/projects/' + pid;
  const source = await json<{id:string}>(p + '/data-sources', { name });
  const batch = await json<{id:string}>(p + '/ingest/batches', { sourceId: source.id });
  const prefix = p + '/ingest/batches/' + batch.id;
  await json(prefix + '/files?name=' + name + '.csv', Buffer.from(csv), 201, {'content-type':'application/octet-stream'});
  const result = await json<{assets:Array<{assetId:string}>}>(prefix + '/commit', {});
  return json<AssetDetail>(p + '/assets/' + result.assets[0]!.assetId);
}

function key(asset: AssetDetail, name: string) {
  return asset.fields.find(f => f.name === name)!.stableKey;
}
function pair(left: AssetDetail, right: AssetDetail, cardinality: RelationInput['cardinality'] = '1:N'): RelationInput {
  return {
    leftAssetId: left.id, leftVersionId:left.activeVersionId!, leftKeys:[key(left,'id')],
    rightAssetId:right.id, rightVersionId:right.activeVersionId!, rightKeys:[key(right,'id')], cardinality
  };
}

async function sample() {
  const left = await asset('contracts', 'id,amount,date\nC01,100.00,2026-06-01\nC02,50.00,2026-06-10\nC03,0.00,2026-06-12\n');
  const right = await asset('receipts', 'id,amount,date\nC01,20.00,2026-06-05\nC01,30.00,2026-06-20\nC02,10.00,2026-07-10\n');
  return { left, right, spec: pair(left, right) };
}
function confirmation(id:string, reason = '复核当前合同与回款的业务粒度', expected = 200) {
  return json<Relation>(base + '/' + id + '/confirm', { reason }, expected);
}
async function sign(asset: AssetDetail, pid = projectId) {
  const prefix = '/api/v1/projects/' + pid + '/knowledge/';
  const field = { assetId: asset.id, assetVersionId: asset.activeVersionId, fieldKey:key(asset,'amount') };
  const candidate = await json<{candidates: {id:string}[]}>(prefix + 'candidates',
    {...field, definition:'合同金额', unit:'元', sourceRef:'合成字典 v1', expectedRevision:0});
  const candidateId = candidate.candidates[0]!.id;
  await json(prefix + 'decisions', {...field, candidateId, reason:'已核对原始协议', expectedRevision:1});
  return { candidateId, field };
}

describe('T4 关系识别、追溯和签认', () => {
  it('A03 结构建议不代签；一对多允许未回款主记录，保留业务与真实输入证据', async () => {
    const { left, right, spec } = await sample();
    const rec = await json<{items:{leftKey:string;rightKey:string;reason:string;score:number}[]}>(
      base + '/suggestions?leftAssetId=' + left.id + '&rightAssetId=' + right.id);
    expect(rec.items[0]).toMatchObject({leftKey:spec.leftKeys[0],rightKey:spec.rightKeys[0],score:100});
    expect(rec.items[0]!.reason).toContain('交集');
    const pre = await json<Report>(base + '/preview', spec);
    expect(pre).toMatchObject({leftRows:3, rightRows:3, rightDuplicates:1, leftUnmatched:1,
      rightUnmatched:0, leftCoverage:2/3, rightCoverage:1, matchedPairs:3, blocked:false, blockingCount:0});
    expect(pre.lineage.left.contentHash).toBe(left.activeVersion!.version.contentHash);
    expect(pre.warnings.join(' ')).toContain('放大');
    expect(await json(base)).toMatchObject({items:[],edges:[]});
    const created = await json<Relation>(base,spec,201);
    expect(created.report).toEqual(pre);
    expect(created.status).toBe('candidate');
    expect(getConfirmedRelationship(runtime.db.db,projectId,created.id)).toBeNull();
    await confirmation(created.id,'  ',400);
    await json(base+'/'+created.id+'/confirm',{reason:true},400);
    const signed = await confirmation(created.id);
    expect(signed.status).toBe('confirmed');
    expect(await confirmation(created.id)).toEqual(signed);
    await confirmation(created.id,'禁止重写签认',409);
    const { items,edges } = await json<{items:Relation[];edges:Edge[]}>(base);
    expect(items).toHaveLength(1);
    expect(edges.map(e=>e.type)).toEqual(['relationship','evidence','evidence']);
    expect(edges.filter(e=>e.type==='evidence').map(e=>e.from)).toEqual([spec.leftVersionId,spec.rightVersionId]);
    expect(getConfirmedRelationship(runtime.db.db,projectId,created.id)?.status).toBe('confirmed');
    const audits = runtime.db.db.prepare("SELECT action,safe_metadata FROM audit_events WHERE project_id=? AND action LIKE 'relationship.%'").all(projectId);
    expect(audits).toHaveLength(2);
    for (const audit of audits) {
      expect(JSON.parse(String(audit.safe_metadata))).toEqual({relationId: created.id});
    }
  });

  it('A03 额外孤儿流水、主键冲突及空值全部阻断，来源坐标与键可回查', async () => {
    const left = await asset('parents','id,amount\n0001,1\n0001,5\n0002,6\n');
    const right = await asset('children','id,amount\n0001,2\n1,1\nUNKNOWN01,3\nNULL,4\n');
    const candidate = await json<Relation>(base,pair(left,right));
    expect(candidate.report).toMatchObject({leftDuplicates:1,rightMissing:1,rightUnmatched:2,matchedPairs:2,
      blocked:true, blockingCount:4});
    expect(candidate.report.issues).toContainEqual(expect.objectContaining({
      side:'right',kind:'unmatched',part:1,row:4,key:'["UNKNOWN01"]'
    }));
    await confirmation(candidate.id,'不能直接通过',409);
    expect(getConfirmedRelationship(runtime.db.db,projectId,candidate.id)).toBeNull();
    const reversed = await json<Report>(base + '/preview',pair(right,left,'N:1'));
    expect(reversed).toMatchObject({rightDuplicates:1,leftMissing:1,leftUnmatched:2,blockingCount:4});
  });

  it('复合键以有序数组精确匹配，分隔符不串键；重复字段、未知字段和键宽不一致被拒绝', async () => {
    const left = await asset('a','id,region\na|b,c\na,b|c\n');
    const right = await asset('b','id,region\na|b,c\na,b|c\n');
    const spec = pair(left,right,'1:1');
    spec.leftKeys.push(key(left,'region')); spec.rightKeys.push(key(right,'region'));
    expect(await json(base+'/preview',spec)).toMatchObject({matchedPairs:2,blocked:false,leftDuplicates:0,rightDuplicates:0});
    await json(base,{...spec,leftKeys:[spec.leftKeys[0]]},400);
    await json(base,{...spec,leftKeys:[spec.leftKeys[0],spec.leftKeys[0]]},400);
    await json(base,{...spec,rightKeys:[spec.rightKeys[0],'not_in_b']},400);
    await json(base,{...spec,unexpected:1},400);
    await json(base,{...spec,rightVersionId:randomUUID()},409);
    await json(base,pair(left,left),400);
  });

  it('自然日左右闭区间；负向等价；窗口外与非法日期分别解释且不计入匹配', async () => {
    const { left, right, spec } = await sample();
    const window = {leftKey:key(left,'date'),rightKey:key(right,'date'),minDays:4,maxDays:30};
    expect(await json(base+'/preview',{...spec,window})).toMatchObject({matchedPairs:3,blocked:false});
    expect(await json(base+'/preview',{...pair(right,left,'N:1'),
      window:{...window,leftKey:window.rightKey,rightKey:window.leftKey,minDays:-30,maxDays:-4}}))
      .toMatchObject({matchedPairs:3,blocked:false});
    const report = await json<Report>(base+'/preview',{...spec,window:{...window,maxDays:19}});
    expect(report).toMatchObject({matchedPairs:2,blocked:true,rightUnmatched:1});
    expect(report.issues).toContainEqual(expect.objectContaining({kind:'outside_window',side:'right',row:4}));
    await json(base+'/preview',{...spec,window:{...window,maxDays:3}},400);
    await json(base+'/preview',{...spec,window:{...window,maxDays:36526}},400);
    await json(base+'/preview',{...spec,window:{...window,minDays:null}},400);
    await json(base+'/preview',{...spec,window:{...window,minDays:'0'}},400);
    const bad = await asset('bad_date','id,date\nC02,2026-02-30\n');
    expect(await json(base+'/preview',{...pair(left,bad),window:{...window,rightKey:key(bad,'date')}}))
      .toMatchObject({rightInvalidDate:1,matchedPairs:0,blocked:true});
  });

  it('A04 只失效使用对应签认版本的关系；重签同一条也不会复活旧签名', async () => {
    const { left, spec } = await sample();
    const {candidateId,field}=await sign(left);
    const dependent=await json<Relation>(base,{...spec,knowledgeIds:[candidateId]});
    const plain=await json<Relation>(base,spec);
    await confirmation(plain.id); await confirmation(dependent.id);
    expect(getConfirmedRelationship(runtime.db.db,projectId,dependent.id)?.knowledge).toEqual([{id:candidateId,version:2}]);
    const conflict=await json<{impact:{id:string;stale:boolean}[]}>(project+'/knowledge/candidates',
      {...field,definition:'合同金额',unit:'万元',sourceRef:'合成旧字典 v0',expectedRevision:2});
    expect(conflict.impact.map(x=>[x.id,x.stale])).toEqual([[dependent.id,true]]);
    expect(getConfirmedRelationship(runtime.db.db,projectId,dependent.id)).toBeNull();
    expect(getConfirmedRelationship(runtime.db.db,projectId,plain.id)).not.toBeNull();
    await json(base,{...spec,knowledgeIds:[candidateId]},409);
    await json(project+'/knowledge/decisions',{...field,candidateId,reason:'重签元',expectedRevision:3});
    await confirmation(dependent.id,'重签不影响旧关系的失效状态',409);
    const current=await json<Relation>(base,{...spec,knowledgeIds:[candidateId]});
    expect(current.knowledge[0]?.version).toBe(4);
    const list=await json<{items:Relation[];edges:Edge[]}>(base);
    expect(list.items.find(i=>i.id===dependent.id)?.status).toBe('stale');
    expect(list.edges.filter(e=>e.relationId===dependent.id&&e.type==='knowledge')).toHaveLength(1);
  });

  it('跨项目、过期、缺片及归档不能签认与复用；不会写出失败记录', async () => {
    const { spec }=await sample();
    const other=await newProject('同名词条另一个项目');
    const foreign=await asset('contracts','id,amount\nC01,1\n',other);
    const signed=await sign(foreign,other);
    await json(base,{...spec,knowledgeIds:[signed.candidateId]},409);
    await json(base,{...spec,leftAssetId:foreign.id,leftVersionId:foreign.activeVersionId},404);
    const created=await json<Relation>(base,spec);
    await json('/api/v1/projects/'+other+'/relationships/'+created.id+'/confirm',{reason:'外部关系'},404);
    expect(await json('/api/v1/projects/'+other+'/relationships')).toMatchObject({items:[],edges:[]});
    expect(await json(base)).toMatchObject({items:[{status:'candidate'}]});
    const db=runtime.db.db;
    const id=spec.leftVersionId;
    const coverage=db.prepare('SELECT coverage FROM asset_versions WHERE id=?').get(id)!.coverage;
    db.prepare("UPDATE asset_versions SET coverage=json_set(coverage,'$.missingParts',1) WHERE id=?").run(id);
    await json(base,spec,409);
    await confirmation(created.id,'不完整输入',409);
    db.prepare('UPDATE asset_versions SET coverage=? WHERE id=?').run(coverage!,id);
    await confirmation(created.id);
    db.prepare("UPDATE asset_versions SET coverage=json_set(coverage,'$.rejectedRows',2) WHERE id=?").run(id);
    expect(getConfirmedRelationship(db,projectId,created.id)).toBeNull();
    db.prepare('UPDATE asset_versions SET coverage=? WHERE id=?').run(coverage!,id);
    db.prepare("UPDATE asset_versions SET status='archived' WHERE id=?").run(id);
    expect(getConfirmedRelationship(db,projectId,created.id)).toBeNull();
    db.prepare("UPDATE asset_versions SET status='sealed' WHERE id=?").run(id);
    db.prepare("UPDATE projects SET status='archived' WHERE id=?").run(projectId);
    expect(getConfirmedRelationship(db,projectId,created.id)).toBeNull();
    await json(base,spec,409);
    await confirmation(created.id,'归档不可签认',409);
  });

  it('20,001 行不允许偷采样；登记摘要变更后原签认失效', async () => {
    const { left, right, spec } = await sample();
    const created=await json<Relation>(base,spec);
    await confirmation(created.id);
    const db=runtime.db.db;
    db.prepare('UPDATE asset_versions SET content_hash=? WHERE id=?').run('0'.repeat(64),spec.leftVersionId);
    expect(getConfirmedRelationship(db, projectId, created.id)).toBeNull();
    await json(base+'/preview',spec,409);
    db.prepare('UPDATE asset_versions SET content_hash=? WHERE id=?').run(left.activeVersion!.version.contentHash,spec.leftVersionId);
    const huge=await asset('too_many','id,seq\n'+Array.from({length:20_001},(_,i)=>'X,'+i).join('\n')+'\n');
    expect(huge.recordCount).toBe(20_001);
    await json(base+'/preview',pair(huge,right),422);
    await json(base+'/suggestions?leftAssetId='+huge.id+'&rightAssetId='+right.id,undefined,422);
  });

  it('报告样例截断不改变阻断计数；多对多不展开笛卡儿积', async () => {
    const left=await asset('heavy_left','id,seq\n'+Array.from({length:160},(_,i)=>'X,'+i).join('\n')+'\n');
    const right=await asset('heavy_right','id,seq\n'+Array.from({length:130},(_,i)=>'X,'+i).join('\n')+'\n');
    const report=await json<Report>(base+'/preview',pair(left,right,'1:1'));
    expect(report).toMatchObject({matchedPairs:20_800,issueCount:288,issuesTruncated:true,blocked:true,leftExpansion:130,rightExpansion:160});
    expect(report.issues).toHaveLength(100);
    const legitimate=await json<Report>(base+'/preview',pair(left,right,'N:N'));
    expect(legitimate).toMatchObject({matchedPairs:20_800,blocked:false});
    expect(legitimate.warnings.join(' ')).toContain('放大');
  });
});
