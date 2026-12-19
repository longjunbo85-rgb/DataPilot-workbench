import { createHash, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import type { AssetDetail, ProjectRestoreResult } from '@datapilot/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { listKnowledge } from '../src/modules/knowledge/service.js';
import { collectKnowledge, type KnowledgeSnapshot } from '../src/modules/projects/knowledge-backup-port.js';
import type { Relation, Edge } from '../src/modules/relationships/service.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

type Dictionary = ReturnType<typeof listKnowledge>;
type Field = Dictionary['items'][number];
type Relations = {items: Relation[]; edges: Edge[]};
const projects = '/api/v1/projects';
const base = (id: string) => projects + '/' + id;
let runtime: TestRuntime;
let source: string;

beforeEach(async () => {
  runtime = await createTestRuntime();
  source = (await api<{id:string}>(projects, {name:'签认备份', templateId:'blank'})).id;
});
afterEach(async () => { await runtime.close(); });

async function api<T>(url: string, body?: object, expected = body ? 201 : 200): Promise<T> {
  const reply = await runtime.app.inject({method:body ? 'POST' : 'GET', url, payload:body,
    headers:url === projects || url.endsWith('/restore') ? {'idempotency-key':randomUUID()} : {}});
  expect(reply.statusCode, url + ': ' + reply.body.slice(0, 250)).toBe(expected);
  return (expected >= 400 ? reply.json().error : reply.json().data) as T;
}

async function asset(name: string, csv: string, targetAssetId?: string) {
  const p = base(source);
  const src = await api<{id:string}>(p + '/data-sources', {name});
  const batch = await api<{id:string}>(p + '/ingest/batches', {sourceId:src.id});
  const url = p + '/ingest/batches/' + batch.id;
  const uploaded = await runtime.app.inject({method:'POST', url:url + '/files?name=' + name + '.csv',
    headers:{'content-type':'application/octet-stream'}, payload:Buffer.from('eid,amount,posted\n' + csv)});
  expect(uploaded.statusCode, uploaded.body).toBe(201);
  const payload = targetAssetId ? {groups:[{
    groupId:(await api<{groups:{id:string}[]}>(url)).groups[0]!.id, targetAssetId
  }]} : {};
  const result = await api<{assets:[{assetId:string}]}>(url + '/commit', payload);
  return api<AssetDetail>(p + '/assets/' + result.assets[0].assetId);
}

function field(a: AssetDetail) {
  return {assetId:a.id, assetVersionId:a.activeVersionId!, fieldKey:'col_amount'};
}

async function sign(a: AssetDetail) {
  const prefix = base(source) + '/knowledge';
  const proposal = await api<Field>(prefix + '/candidates', {...field(a), expectedRevision:0,
    definition:'  含税金额\n保留两位小数  ', unit:'元', sourceRef:'原始字典 ' + a.id});
  return api<Field>(prefix + '/decisions', {...field(a), expectedRevision:1,
    candidateId:proposal.candidates[0]!.id, reason:'依据合成样本签认'});
}

async function fixture() {
  const left = await asset('contracts', '0007,150.00,2026-01-01\n0012,80.00,2026-01-02\n');
  const right = await asset('receipts', '0007,100.00,2026-01-02\n0012,50.00,2026-01-03\n');
  const a = await sign(left), b = await sign(right);
  const spec = {leftAssetId:left.id, leftVersionId:left.activeVersionId, leftKeys:['col_eid'],
    rightAssetId:right.id, rightVersionId:right.activeVersionId, rightKeys:['col_eid'], cardinality:'1:1',
    window:{leftKey:'col_posted', rightKey:'col_posted', minDays:0, maxDays:1}};
  const url = base(source) + '/relationships';
  const created = await api<Relation>(url, {...spec, knowledgeIds:[a.confirmed!.id]});
  const signed = await api<Relation>(url + '/' + created.id + '/confirm', {reason:'核对左表口径'}, 200);
  expect(signed.status).toBe('confirmed');
  return {a,b,left,right,spec,url,signed};
}

async function backup(id = source) {
  const url = base(id) + '/backups';
  const saved = await api<{id:string}>(url, {});
  const download = await runtime.app.inject({method:'GET', url:url + '/' + saved.id + '/download'});
  expect(download.statusCode).toBe(200);
  const bytes = download.rawPayload;
  const zip = new AdmZip(bytes);
  const archived = JSON.parse(zip.readAsText('knowledge/t4.json')) as KnowledgeSnapshot;
  expect(archived).toEqual(collectKnowledge(runtime.db.db, id));
  return {bytes, restorePath:url + '/' + saved.id + '/restore'};
}

function upload(bytes: Buffer, preview = false, key = randomUUID()) {
  return runtime.app.inject({method:'POST', url:projects + '/restores' + (preview ? '/preview' : ''),
    headers:{'content-type':'application/zip', 'idempotency-key': key}, payload:bytes});
}

function forge(bytes: Buffer, change: (snapshot: KnowledgeSnapshot) => void, refreshDigest = true) {
  const zip = new AdmZip(bytes);
  const manifest = JSON.parse(zip.readAsText('manifest.json'));
  const file = 'knowledge/t4.json';
  const snapshot = JSON.parse(zip.readAsText(file)) as KnowledgeSnapshot;
  change(snapshot);
  const payload = Buffer.from(JSON.stringify(snapshot));
  zip.updateFile(file, payload);
  if (refreshDigest) {
    manifest.knowledge.sha256 = createHash('sha256').update(payload).digest('hex');
    manifest.knowledge.sizeBytes = payload.byteLength;
    zip.updateFile('manifest.json', Buffer.from(JSON.stringify(manifest)));
  }
  return zip.toBuffer();
}

function footprint() {
  return {
    dirs:readdirSync(path.join(runtime.dataRoot,'projects')).sort(),
    counts:['projects','assets','asset_versions','audit_events','project_events','t4_knowledge_events',
      't4_relationships'].map(t => runtime.db.db.prepare('SELECT count(*) AS n FROM ' + t).get()?.n)
  };
}

describe('T4 · 跨项目 ZIP 字典、签认、诊断与证据', () => {
  it('同一候选被再次签认仍保留旧依赖失效，未受影响的关系仍可使用，草稿不自动转正', async () => {
    const {a,b,left,spec,url,signed} = await fixture();
    const other = await api<Relation>(url, {...spec,knowledgeIds:[b.confirmed!.id]});
    const current = await api<Relation>(url + '/' + other.id + '/confirm', {reason:'核对右表口径'}, 200);
    await api<Relation>(url, spec);
    const blocked = await api<Relation>(url, {...spec,leftKeys:['col_amount'],rightKeys:['col_amount']});
    expect(blocked.report.blocked).toBe(true);
    await api<Field>(base(source) + '/knowledge/candidates', {...field(left), expectedRevision:2,
      definition:'另一种合同金额单位', unit:'万元', sourceRef:'第二版字典'});
    const revised = await api<Field>(base(source) + '/knowledge/decisions', {...field(left), expectedRevision:3,
      candidateId:a.confirmed!.id, reason:'复核后仍用元，不再沿用旧签认'});
    const before = collectKnowledge(runtime.db.db, source);
    const {bytes} = await backup();
    const key = randomUUID();
    const uploaded = await upload(bytes, false, key);
    expect(uploaded.statusCode, uploaded.body).toBe(201);
    const restored = uploaded.json().data.project.id as string;
    expect(restored).not.toBe(source);
    expect((await upload(bytes,false,key)).json().data.project.id).toBe(restored);
    const result = await api<Relations>(base(restored) + '/relationships');
    expect(result.items).toHaveLength(4);
    const stale = result.items.find(r => r.reason === signed.reason)!;
    const valid = result.items.find(r => r.reason === current.reason)!;
    expect(stale).toMatchObject({status:'stale',createdAt:signed.createdAt,confirmedAt:signed.confirmedAt,
      window:spec.window, staleReasons:['引用的口径已修订或失效，需重新核对']});
    expect(valid).toMatchObject({status:'confirmed',confirmedAt:current.confirmedAt,staleReasons:[]});
    expect(stale.report.lineage.left).toEqual({...signed.report.lineage.left,
      assetId:stale.leftAssetId,versionId:stale.leftVersionId});
    expect(stale.leftAssetId).not.toBe(left.id);
    expect(stale.leftVersionId).not.toBe(left.activeVersionId);
    expect(stale.id).not.toBe(signed.id);
    const dict = await api<Dictionary>(base(restored) + '/knowledge?status=confirmed');
    const changed = dict.items.find(f => f.assetId === stale.leftAssetId)!;
    const unchanged = dict.items.find(f => f.assetId === valid.rightAssetId)!;
    expect(changed).toMatchObject({canPublish:true,revision:4,status:'confirmed',
      impact:[{id:stale.id,stale:true}],confirmed:{sourceRef:'原始字典 ' + left.id,
        definition:'  含税金额\n保留两位小数  '}});
    expect(changed.candidates).toHaveLength(2);
    expect(changed.confirmed!.id).not.toBe(a.confirmed!.id);
    expect(changed.decisions).toHaveLength(2);
    revised.decisions.forEach((decision, index) => {
      const newDecision = changed.decisions[index]!;
      expect(newDecision.id).not.toBe(decision.id);
      expect(newDecision).toEqual({...decision,id:newDecision.id,candidateId:changed.confirmed!.id});
    });
    expect(stale.knowledge).toEqual([{id:changed.confirmed!.id,version:2}]);
    expect(stale.knowledgeIds).toEqual([changed.confirmed!.id]);
    expect(valid.knowledge).toEqual([{id:unchanged.confirmed!.id,version:2}]);
    expect(result.edges).toContainEqual({type:'knowledge',from:changed.confirmed!.id + '@2',
      to:'diagnostic:' + stale.id,relationId:stale.id,status:'stale'});
    const broken = result.items.find(r => r.report.blocked)!;
    expect(broken.status).toBe('candidate');
    expect(broken.report.issues).toEqual(blocked.report.issues);
    await api(base(restored) + '/relationships/' + broken.id + '/confirm', {reason:'不可签认'},409);
    await api(base(restored) + '/relationships/' + stale.id + '/confirm', {reason:'不可续签'},409);
    const fresh = result.items.find(r => r.status === 'candidate' && !r.report.blocked)!;
    const approved = await api<Relation>(base(restored) + '/relationships/' + fresh.id + '/confirm',
      {reason:'在新项目独立签认'},200);
    expect(approved.status).toBe('confirmed');
    await backup(restored);
    expect(collectKnowledge(runtime.db.db, source)).toEqual(before);
  });

  it('在不含原项目的新工作区离线恢复；多口径顺序、未裁决冲突和来源文本保持不变', async () => {
    const {a,b,left,url,spec} = await fixture();
    const link = await api<Relation>(url, {...spec, knowledgeIds:[b.confirmed!.id,a.confirmed!.id]});
    const entry = await api<Relation>(url + '/' + link.id + '/confirm', {reason:'核对双方原始口径'},200);
    await api<Field>(base(source) + '/knowledge/candidates', {...field(left), expectedRevision:2,
      definition:'金额（未裁决）', unit:'万元', sourceRef:'另一份未签字的样本'});
    const {bytes} = await backup();
    const original = runtime;
    runtime = await createTestRuntime();
    try {
      const reply = await upload(bytes);
      expect(reply.statusCode,reply.body).toBe(201);
      const target = reply.json().data.project.id as string;
      expect(footprint().dirs).toHaveLength(1);
      const dict = await api<Dictionary>(base(target) + '/knowledge');
      expect(dict.coverage).toMatchObject({conflict:1, confirmed:1});
      const conflict = dict.items.find(f => f.status === 'conflict')!;
      expect(conflict).toMatchObject({revision:3, canPublish:false, confirmed:null});
      expect(conflict.candidates.map(c => c.sourceRef)).toEqual(['原始字典 ' + left.id,'另一份未签字的样本']);
      const r = (await api<Relations>(base(target) + '/relationships')).items.find(i => i.reason === entry.reason)!;
      const expected = [dict.items.find(f => f.status === 'confirmed')!.confirmed!.id, conflict.candidates[0]!.id];
      expect(r.status).toBe('stale');
      expect(r.knowledgeIds).toEqual(expected);
      expect(r.knowledge).toEqual(expected.map(id => ({id,version:2})));
    } finally {
      await runtime.close();
      runtime = original;
    }
  });

  it.each(['sealed','archived'])('更换资产版本后可查阅 %s 历史，旧关系不复活，当前版本不继承签认', async status => {
    const {left,signed} = await fixture();
    const next = await asset('revision', '0007,160.00,2026-01-01\n0012,80.00,2026-01-02\n', left.id);
    expect(next.activeVersionId).not.toBe(left.activeVersionId);
    if (status === 'archived') {
      // No archive action in the local version UI yet. Exercise the persisted schema state in this disposable DB.
      const update = runtime.db.db.prepare("UPDATE asset_versions SET status='archived' WHERE project_id=? AND id=?");
      expect(update.run(source,left.activeVersionId!).changes).toBe(1);
    }
    const {restorePath} = await backup();
    const target = (await api<ProjectRestoreResult>(restorePath, {})).project.id;
    const r = (await api<Relations>(base(target) + '/relationships')).items[0]!;
    expect(r).toMatchObject({status:'stale', reason:signed.reason,confirmedAt:signed.confirmedAt});
    expect(r.staleReasons).toContain('左表版本已变更或不可用');
    const current = await api<AssetDetail>(base(target) + '/assets/' + r.leftAssetId);
    expect(current.versions).toHaveLength(2);
    expect(current.activeVersionId).not.toBe(r.leftVersionId);
    expect(current.activeVersion!.version.contentHash).toBe(next.activeVersion!.version.contentHash);
    expect(current.versions.find(v => v.id === r.leftVersionId)).toMatchObject({
      contentHash:signed.report.lineage.left.contentHash, status, versionNumber:1,
      createdAt:left.activeVersion!.version.createdAt, sealedAt:left.activeVersion!.version.sealedAt
    });
    const dictionary = base(target) + '/knowledge?assetId=' + r.leftAssetId;
    expect((await api<Dictionary>(dictionary)).coverage.confirmed).toBe(0);
    const old = await api<Dictionary>(dictionary + '&assetVersionId=' + r.leftVersionId);
    expect(old.items.find(f => f.fieldKey === 'col_amount')).toMatchObject({
      status:'confirmed', active:false, canPublish:false, confirmed:{id:r.knowledge[0]!.id,unit:'元'},
      impact:[{id:r.id,stale:true}]
    });
  });

  it('拒绝错误的摘要、外部项目、冒签、断档、非本字段签认、跨版本和伪造依赖', async () => {
    const {bytes} = await fixture().then(() => backup());
    const before = footprint();
    const corrupt = forge(bytes, s => { s.events[0]!.definition = '摘要已不匹配'; },false);
    expect((await upload(corrupt,true)).statusCode).toBe(400);
    const changes: Array<(s:KnowledgeSnapshot) => void> = [
      s => { s.events[0]!.projectId = randomUUID(); },
      s => { s.events[0]!.actorId = '伪造的签认人'; },
      s => { s.events[1]!.revision = 3; },
      s => { s.events[1]!.fieldKey = 'col_eid'; },
      s => { s.events[1]!.fieldKey = 'col_missing'; },
      s => { s.events[3]!.candidateId = s.events[0]!.id; },
      s => { s.events[0]!.assetVersionId = s.events[2]!.assetVersionId; },
      s => { s.relationships[0]!.projectId = randomUUID(); },
      s => { s.relationships[0]!.knowledge[0]!.version = 1; },
      s => { s.relationships[0]!.spec.knowledgeIds = []; },
      s => { s.relationships[0]!.spec.window!.minDays = 12; },
      s => { s.relationships[0]!.report.lineage.left.versionId = randomUUID(); },
      s => { s.relationships[0]!.report.lineage.right.contentHash = 'a'.repeat(64); },
      s => { s.relationships[0]!.report.lineage.right.versionNumber = 999; },
      s => { s.events[0]!.createdAt = '2001-01-01T00:00:00.000Z'; },
      s => { s.relationships[0]!.reason = '  '; },
      s => { Object.assign(s.relationships[0]!, {status:'confirmed'}); }
    ];
    for (const change of changes) {
      const malicious = forge(bytes,change);
      const preview = await upload(malicious,true);
      expect(preview.statusCode,String(change)).toBe(400);
      expect(preview.json().error.code).toBe('BACKUP_INVALID');
      expect((await upload(malicious)).statusCode,String(change)).toBe(400);
    }
    expect(footprint()).toEqual(before);
  });

  it('摘要重新生成也要用恢复后的真实行复算；失败撤回文件、项目、审计、签认和幂等记录', async () => {
    await fixture();
    const {bytes} = await backup();
    const initial = footprint();
    const key = randomUUID();
    const malicious = forge(bytes, s => {
      s.relationships[0]!.report.lineage.left.coordinateHash = 'f'.repeat(64);
    });
    const rejected = await upload(malicious,false,key);
    expect(rejected.statusCode,rejected.body).toBe(400);
    expect(rejected.json().error.code).toBe('BACKUP_INVALID');
    expect(rejected.json().error.message).toContain('复算');
    expect(footprint()).toEqual(initial);
    const retry = await upload(bytes,false,key);
    expect(retry.statusCode,retry.body).toBe(201);
    expect(footprint().dirs).toHaveLength(initial.dirs.length + 1);
    expect(runtime.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
