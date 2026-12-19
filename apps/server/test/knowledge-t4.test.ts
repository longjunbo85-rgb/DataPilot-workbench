import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestRuntime, type TestRuntime } from './helpers.js';
import { getKnowledgeById, getKnowledgeSnapshot } from '../src/modules/knowledge/routes.js';
import { type Identity, type listKnowledge } from '../src/modules/knowledge/service.js';

type Dictionary = ReturnType<typeof listKnowledge>;
type Field = Dictionary['items'][number];
let runtime: TestRuntime;
let project: string;
let amount: Field;
const url = (id: string) => '/api/v1/projects/' + id + '/knowledge';
const identity = (field: Identity) =>
  ({assetId:field.assetId, assetVersionId:field.assetVersionId, fieldKey:field.fieldKey});
const candidate = (field: Field, unit = '元') =>
  ({...identity(field), expectedRevision:field.revision, definition:'合同额（含税）', unit,
    sourceRef:'  A03 合同字典\n第 7 页  '});
const decision = (field: Field, candidateId = field.candidates[0]!.id) =>
  ({...identity(field), expectedRevision:field.revision, candidateId, reason:'以双方签字合同的字段说明为准'});

async function api<T>(path: string, body?: object, expected = body ? 201 : 200): Promise<T> {
  const response = await runtime.app.inject({
    method:body ? 'POST' : 'GET', url:path, payload:body,
    headers:path === '/api/v1/projects' ? {'idempotency-key': randomUUID()} : {}
  });
  expect(response.statusCode, path + ': ' + response.body.slice(0, 200)).toBe(expected);
  if (expected >= 400) return response.json().error as T;
  expect(response.json().meta.requestId).toBeTruthy();
  return response.json().data as T;
}

async function newProject(name: string): Promise<string> {
  return (await api<{id:string}>('/api/v1/projects', {name, templateId:'blank'})).id;
}

async function importCsv(id: string, file = 'contracts.csv', targetAssetId?: string): Promise<Field> {
  const base = '/api/v1/projects/' + id;
  const source = await api<{id:string}>(base + '/data-sources', {name:file});
  const batch = await api<{id:string}>(base + '/ingest/batches', {sourceId:source.id});
  const root = base + '/ingest/batches/' + batch.id;
  const uploaded = await runtime.app.inject({
    method:'POST', url:root + '/files?name=' + file,
    headers:{'content-type':'application/octet-stream'},
    payload:Buffer.from('eid,amount\n0007,100.00\n0012,12.60\n')
  });
  expect(uploaded.statusCode).toBe(201);
  const payload = targetAssetId ? {groups:[{groupId:(await api<{groups:{id:string}[]}>(root)).groups[0]!.id, targetAssetId}]} : {};
  const publication = await runtime.app.inject({method:'POST', url:root + '/commit', payload});
  expect(publication.statusCode).toBeLessThan(300);
  const report = await api<Dictionary>(url(id) + '?assetId=' + publication.json().data.assets[0].assetId);
  expect(report.coverage).toEqual({total:2,missing:2,candidate:0,confirmed:0,conflict:0});
  return report.items.find(f => f.fieldKey === 'col_amount')!;
}

beforeEach(async () => {
  runtime = await createTestRuntime();
  project = await newProject('字典项目甲');
  amount = await importCsv(project);
});
afterEach(async () => { await runtime.close(); });

describe('T4 · 字典口径与依赖', () => {
  it('A03/A04 原文保留，候选与冲突均禁止采用，签认后才可取有效口径', async () => {
    const path = url(project);
    const a = await api<Field>(path + '/candidates', candidate(amount));
    expect(a.candidates[0]!.sourceRef).toBe(candidate(amount).sourceRef);
    expect(a.status).toBe('candidate');
    expect(a.canPublish).toBe(false);
    expect(getKnowledgeById(runtime.db.db,project,a.candidates[0]!.id)).toBeNull();
    const b = await api<Field>(path + '/candidates', {...candidate(a,'万元'), sourceRef:'A04 数据字典'});
    expect(b).toMatchObject({revision:2, status:'conflict', canPublish:false, confirmed:null});
    const filtered = await api<Dictionary>(path + '?status=conflict&q=A04');
    expect(filtered.items).toHaveLength(1);
    expect(filtered.coverage).toEqual({total:2,missing:1,candidate:0,confirmed:0,conflict:1});
    const signed = await api<Field>(path + '/decisions', decision(b));
    expect(signed).toMatchObject({revision:3,status:'confirmed',canPublish:true,confirmed:{unit:'元'}});
    expect(signed.candidates).toHaveLength(2);
    expect(signed.decisions[0]).toMatchObject({actorId:'local-user',reason:decision(b).reason});
    expect(getKnowledgeSnapshot(runtime.db.db,project,amount.assetId,amount.assetVersionId,amount.fieldKey))
      .toMatchObject({revision:3,confirmed:{unit:'元'}});
    const audit = runtime.db.db.prepare("SELECT safe_metadata FROM audit_events WHERE project_id=? AND action LIKE 'knowledge.%'").all(project);
    expect(audit).toHaveLength(3);
    expect(JSON.stringify(audit)).not.toContain('合同');
  });

  it('同名项目字段零串用，不允许跨项目、跨字段或过期版本代签', async () => {
    const other = await newProject('字典项目乙');
    const sibling = await importCsv(other);
    const a = await api<Field>(url(project) + '/candidates', candidate(amount));
    const b = await api<Field>(url(other) + '/candidates', candidate(sibling,'万元'));
    const signed = await api<Field>(url(project) + '/decisions', decision(a));
    expect(getKnowledgeById(runtime.db.db,other,signed.confirmed!.id)).toBeNull();
    await api(url(other) + '?assetId=' + amount.assetId, undefined, 404);
    await api(url(other) + '/candidates', candidate(amount), 404);
    await api(url(other) + '/decisions', decision(b,signed.confirmed!.id), 400);
    await api(url(project) + '/decisions', {...decision(a),fieldKey:'col_eid', expectedRevision:0}, 400);
    await api(url(project) + '/candidates', {...candidate(amount),assetVersionId:sibling.assetVersionId}, 404);
    const own = await api<Field>(url(other) + '/decisions', decision(b));
    expect(own.confirmed!.unit).toBe('万元');
    const result = await api<Dictionary>(url(project) + '?status=confirmed');
    expect(result.items[0]!.confirmed!.unit).toBe('元');
    expect(result.items[0]!.candidates).toHaveLength(1);
  });

  it('并发冲突、无理由、伪造签认、重复来源与空白来源都不消耗版本', async () => {
    const path = url(project);
    const a = await api<Field>(path + '/candidates', candidate(amount));
    await api(path + '/candidates', candidate(amount),409);
    await api(path + '/candidates', {...candidate(a),sourceRef:'\n  '},400);
    await api(path + '/candidates', {...candidate(a),status:'confirmed'},400);
    await api(path + '/candidates', {...candidate(a),expectedRevision:'1'},400);
    await api(path + '/candidates', candidate(a),409);
    await api(path + '/decisions', {...decision(a),reason:' '},400);
    await api(path + '/decisions', {...decision(a),actorId:'伪造管理员'},400);
    const signed = await api<Field>(path + '/decisions', decision(a));
    await api(path + '/decisions', decision(a),409);
    await api(path + '/decisions', decision(signed),409);
    expect((await api<Dictionary>(path + '?status=confirmed')).items[0]?.revision).toBe(2);
  });

  it('签认后同项目可获得同名建议，但不自动采用，不跨项目检索', async () => {
    const a = await api<Field>(url(project) + '/candidates', candidate(amount));
    await api<Field>(url(project) + '/decisions', decision(a));
    const second = await importCsv(project,'payments.csv');
    const result = await api<Dictionary>(url(project));
    expect(result.coverage).toEqual({total:4,missing:3,candidate:0,conflict:0,confirmed:1});
    const target = result.items.find(f => f.assetId===second.assetId && f.fieldKey===second.fieldKey)!;
    expect(target.status).toBe('missing');
    expect(target.suggestions[0]).toMatchObject({score:75,unit:'元',assetId:amount.assetId});
    expect(target.canPublish).toBe(false);
    const other = await newProject('项目乙');
    await importCsv(other);
    expect((await api<Dictionary>(url(other))).items.every(f => !f.suggestions.length)).toBe(true);
  });

  it('改一项仅失效真实引用它的关联，旧签认原文留存，可重新确认原定义', async () => {
    const path = url(project);
    const other = await importCsv(project,'payments.csv');
    async function sign(field: Field) {
      const a = await api<Field>(path + '/candidates', candidate(field));
      return api<Field>(path + '/decisions', decision(a));
    }
    const a = await sign(amount), b = await sign(other);
    const db = runtime.db.db;
    const relationPath = '/api/v1/projects/' + project + '/relationships';
    const pair = {leftAssetId:a.assetId, rightAssetId:b.assetId, leftVersionId:a.assetVersionId,
      rightVersionId:b.assetVersionId, leftKeys:['col_eid'], rightKeys:['col_eid'], cardinality:'1:1'};
    type Relation = {id:string; label:string; status:string};
    async function bind(field: Field) {
      const entry = await api<Relation>(relationPath, {...pair, knowledgeIds:[field.confirmed!.id]});
      const confirmed = await api<Relation>(relationPath + '/' + entry.id + '/confirm',
        {reason:'按企业编号核对两份合成样本'}, 200);
      expect(confirmed.status).toBe('confirmed');
      return confirmed;
    }
    const referenced = await bind(a), unrelated = await bind(b);
    expect((await api<Dictionary>(path + '?assetId='+amount.assetId+'&status=confirmed')).items[0]!.impact)
      .toEqual([{id:referenced.id,name:referenced.label,stale:false}]);
    const conflict = await api<Field>(path+'/candidates',candidate(a,'万元'));
    expect(conflict.status).toBe('conflict');
    expect(conflict.impact).toEqual([{id:referenced.id,name:referenced.label,stale:true}]);
    expect(getKnowledgeById(db,project,a.confirmed!.id)).toBeNull();
    expect(getKnowledgeById(db,project,b.confirmed!.id)).toMatchObject({version:2});
    await api(relationPath, {...pair,knowledgeIds:[a.confirmed!.id]}, 409);
    const statuses = (await api<{items:Relation[]}>(relationPath)).items;
    expect(statuses.find(r=>r.id === referenced.id)?.status).toBe('stale');
    expect(statuses.find(r=>r.id === unrelated.id)?.status).toBe('confirmed');
    const restored = await api<Field>(path + '/decisions',decision(conflict,a.confirmed!.id));
    expect(restored.decisions).toHaveLength(2);
    expect(restored.decisions[0]).toEqual(a.decisions[0]);
    expect(restored.impact[0]!.stale).toBe(true);
    expect(getKnowledgeById(db,project,a.confirmed!.id)).toMatchObject({version:4});
    expect((await api<Dictionary>(path+'?assetId='+b.assetId+'&status=confirmed')).items[0]!.impact)
      .toEqual([{id:unrelated.id,name:unrelated.label,stale:false}]);
  });

  it('已归档项目只读；保留签认历史，禁止新增候选和复用旧签认', async () => {
    const a = await api<Field>(url(project) + '/candidates',candidate(amount));
    const signed = await api<Field>(url(project) + '/decisions',decision(a));
    const detail = await api<{revision:number}>('/api/v1/projects/' + project);
    const patch = await runtime.app.inject({method:'PATCH',url:'/api/v1/projects/'+project+'/status',
      payload:{status:'archived', expectedRevision:detail.revision}});
    expect(patch.statusCode).toBe(200);
    expect(getKnowledgeById(runtime.db.db,project,signed.confirmed!.id)).toBeNull();
    const history = await api<Dictionary>(url(project) + '?status=confirmed');
    expect(history.items[0]).toMatchObject({canPublish:false,confirmed:{unit:'元'}});
    await api(url(project) + '/candidates',candidate(signed,'万元'),409);
    await api(url(project) + '/decisions',decision(signed),409);
  });

  it('资产版本切换后失效，历史签认只能按原版本查询，不自动迁移', async () => {
    const path = url(project);
    const a = await api<Field>(path + '/candidates', candidate(amount));
    const signed = await api<Field>(path + '/decisions', decision(a));
    const replacement = await importCsv(project, 'contracts_next.csv', amount.assetId);
    expect(replacement.assetId).toBe(amount.assetId);
    expect(replacement.assetVersionId).not.toBe(amount.assetVersionId);
    expect(replacement.revision).toBe(0);
    expect(getKnowledgeById(runtime.db.db,project,signed.confirmed!.id)).toBeNull();
    const old = await api<Dictionary>(path+'?assetId='+amount.assetId+'&assetVersionId='+amount.assetVersionId);
    expect(old.items.find(f=>f.fieldKey === amount.fieldKey)).toMatchObject({
      confirmed:{unit:'元'},status:'confirmed',active:false,canPublish:false});
    await api(path + '/candidates',candidate(signed,'万元'),409);
    await api(path + '/decisions',decision(replacement,signed.confirmed!.id),400);
  });

  it('审计记录失败时原子回滚，无候选、事件或版本残留', async () => {
    const db = runtime.db.db;
    db.exec(`CREATE TEMP TRIGGER simulated_audit_write_failure BEFORE INSERT ON audit_events
      WHEN NEW.action='knowledge.proposed' BEGIN SELECT RAISE(ABORT, 'simulated unavailable'); END`);
    await api(url(project) + '/candidates',candidate(amount),500);
    expect((await api<Dictionary>(url(project))).coverage.missing).toBe(2);
    expect(db.prepare("SELECT count(*) AS n FROM project_events WHERE project_id=? AND type='knowledge.proposed'")
      .get(project)?.n).toBe(0);
  });
});
