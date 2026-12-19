import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AssetDetail, QualityBatch, CleaningPlan, ProjectRestoreResult } from '@datapilot/contracts';
import { withTransaction } from '../src/db/transaction.js';
import type { BackupManifest } from '../src/modules/projects/backup-manifest.js';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

let runtime: TestRuntime;
let base: string;
const projects = '/api/v1/projects';
const restores = projects + '/restores';

async function request<T>(url: string, payload?: unknown): Promise<T> {
  const r = await runtime.app.inject({
    method: payload === undefined ? 'GET' : 'POST', url, payload: payload as never,
    headers: url === projects ? { 'idempotency-key': randomUUID() } :
      Buffer.isBuffer(payload) ? { 'content-type': 'application/octet-stream' } : {}
  });
  expect(r.statusCode, url + '：' + r.body.slice(0, 400)).toBeLessThan(400);
  return r.json().data as T;
}

beforeEach(async () => {
  runtime = await createTestRuntime();
  base = projects + '/' + (await request<{id: string}>(projects, {name: '备份演练'})).id;
});
afterEach(async () => { await runtime.close(); });

async function ingest(name = 'history.csv', data = Buffer.from('id,qty\n0007,1\n0012,2\n'), target?: string) {
  const src = await request<{id: string}>(base + '/data-sources', {name});
  const batch = await request<{id: string}>(base + '/ingest/batches', {sourceId: src.id});
  const url = base + '/ingest/batches/' + batch.id;
  const view = await request<{groups: Array<{id: string}>}>(url + '/files?name=' + encodeURIComponent(name), data);
  const {assets} = await request<{assets: Array<{assetId: string}>}>(url + '/commit', target ? {
    groups: [{groupId: view.groups[0]!.id, targetAssetId: target}]
  } : {});
  return request<AssetDetail>(base + '/assets/' + assets[0]!.assetId);
}

async function archive() {
  const backup = await request<{id: string}>(base + '/backups', {});
  const response = await runtime.app.inject({method: 'GET', url: base + '/backups/' + backup.id + '/download'});
  expect(response.statusCode).toBe(200);
  return response.rawPayload;
}

function revise(original: Buffer, update: (manifest: BackupManifest, zip: AdmZip) => void): Buffer {
  const zip = new AdmZip(original);
  const manifest = JSON.parse(zip.readAsText('manifest.json')) as BackupManifest;
  update(manifest, zip);
  zip.updateFile('manifest.json', Buffer.from(JSON.stringify(manifest)));
  return zip.toBuffer();
}

async function upload(data: Buffer, expected = 201, idempotency = randomUUID()) {
  const result = await runtime.app.inject({method: 'POST', url: restores, payload: data,
    headers: { 'content-type': 'application/zip', 'idempotency-key': idempotency }});
  expect(result.statusCode, result.body.slice(0, 500)).toBe(expected);
  if (expected >= 400) expect(result.json().error.code).toBe('BACKUP_INVALID');
  return result.json().data as ProjectRestoreResult;
}

async function first(project: string) {
  const p = projects + '/' + project;
  const listing = await request<{items: Array<{id: string}>}>(p + '/assets');
  return request<AssetDetail>(p + '/assets/' + listing.items[0]!.id);
}

function inventory() {
  return {
    dirs: readdirSync(path.join(runtime.dataRoot, 'projects')).sort(),
    counts: ['projects','assets','asset_versions','asset_fields','physical_parts','project_events',
      'audit_events','data_sources','ingest_batches','field_mappings','t4_knowledge_events','t4_relationships']
      .map(t => runtime.db.db.prepare('SELECT COUNT(*) AS n FROM ' + t).get()!.n)
  };
}

describe('ZIP v1 · 版本历史、兼容性和原子恢复', () => {
  it('合法高重复 CSV 用标准 ZIP 保存，字节、行数和封存哈希均可恢复',async()=>{
    // Repeated business values are normal (for example a common status within one partition).
    const csv=Buffer.from('status,region\n'+'active,central\n'.repeat(12000));
    const live=await ingest('status.csv',csv);
    const b=await archive();
    const z=new AdmZip(b), m=JSON.parse(z.readAsText('manifest.json')) as BackupManifest;
    const part=m.assets!.assets[0]!.parts[0]!;
    expect(z.getEntry(part.archivePath)?.header.method).toBe(0);
    expect(z.readFile(part.archivePath)).toEqual(csv);
    const preview=await runtime.app.inject({method:'POST',url:restores+'/preview',payload:b,
      headers:{'content-type':'application/zip','idempotency-key':randomUUID()}});
    expect(preview.statusCode,preview.body).toBe(200);
    const restored=await first((await upload(b)).project.id);
    expect(restored.activeVersion!.version.coverage.scannedRows).toBe(12000);
    expect(restored.activeVersion!.version.contentHash).toBe(live.activeVersion!.version.contentHash);
  });

  it('支持旧版无资产 ZIP 和仅含活动资产的旧格式；不依赖源实例', async () => {
    const before = await ingest();
    const current = await archive();
    const legacy = revise(current, (m, z) => {
      m.appVersion = '0.5.0';
      // Reconstruct an actual pre-R3 archive. Leaving a schema-23 Studio entry on a schema-2 manifest is not a legacy ZIP.
      if(m.studio){ z.deleteFile(m.studio.path); delete m.studio; }
      z.deleteFile(m.knowledge!.path);
      delete m.knowledge;
      delete m.assets!.localSources;
      for (const a of m.assets!.assets) {
        delete a.sourceLink;
        delete a.sourceAssetId;
        delete a.activeVersionId;
        delete a.versions;
        for (const f of a.fields) delete f.confirmedType;
      }
    });
    const t1 = revise(legacy, (m, z) => {
      m.appVersion = '0.2.0';
      m.schemaVersion = 2;
      z.deleteFile(m.assets!.assets[0]!.parts[0]!.archivePath);
      delete m.assets;
    });
    await runtime.close();
    runtime = await createTestRuntime();
    const restored = await upload(legacy);
    const detail = await first(restored.project.id);
    expect(detail.activeVersion!.version.contentHash).toBe(before.activeVersion!.version.contentHash);
    expect(detail.id).not.toBe(before.id);
    expect((await upload(t1)).restoredAssets).toBe(0);
    expect(runtime.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('按本地来源身份重建管理归属和逐版来源，保留启停，完全舍弃连接与机器路径',async()=>{
    const readSources=(p:string)=>request<{items:Array<{id:string;name:string;kind:string;status:string;scope:string}>}>(p+'/data-sources');
    const add=(name:string,kind='local_file',scope='')=>request<{id:string}>(base+'/data-sources',{name,kind,scope});
    const first=await add('实训合同目录','local_directory','C:/private-lab/do-not-migrate');
    const second=await add('补录批次');
    const unused=await add('未用本地源','local_directory');
    const risky=await add('https://service.invalid:5444/ledger','local_file');
    runtime.db.db.prepare("UPDATE data_sources SET kind='mysql',credential_ref=? WHERE id=?").run('fixture-secret-ref',risky.id);
    const importTo=async(sourceId:string,name:string,qty:string,targetAssetId?:string)=>{
      const b=await request<{id:string}>(base+'/ingest/batches',{sourceId});
      const root=base+'/ingest/batches/'+b.id;
      const x=await request<{groups:Array<{id:string}>}>(root+'/files?name='+name,Buffer.from('id,qty\n0007,'+qty+'\n'));
      return (await request<{assets:Array<{assetId:string;versionId:string}>}>(root+'/commit',{
        groups:[{groupId:x.groups[0]!.id,targetAssetId}]})).assets[0]!;
    };
    const v1=await importTo(first.id,'sales.csv','1');
    const v2=await importTo(second.id,'sales-patch.csv','2',v1.assetId);
    const ext=await importTo(risky.id,'reference.csv','3');
    const d=await runtime.app.inject({method:'PATCH',url:base+'/data-sources/'+first.id,payload:{status:'disabled'}});
    expect(d.statusCode,d.body).toBe(200);
    const raw=await archive();
    const doc=new AdmZip(raw).readAsText('manifest.json');
    const m=JSON.parse(doc) as BackupManifest;
    expect(m.assets!.localSources?.items).toEqual(expect.arrayContaining([
      {key:first.id,name:'实训合同目录',kind:'local_directory',status:'disabled',fallback:false},
      {key:second.id,name:'补录批次',kind:'local_file',status:'enabled',fallback:false},
      {key:unused.id,name:'未用本地源',kind:'local_directory',status:'enabled',fallback:false},
      {key:risky.id,name:'恢复文件来源 1',kind:'local_file',status:'disabled',fallback:true}
    ]));
    expect(doc).not.toMatch(/private-lab|service\.invalid|fixture-secret-ref|"mysql"|"credential_ref"/);
    const old=m.assets!.assets.find(a=>a.sourceAssetId===v1.assetId)!;
    expect(old.sourceLink).toBe(first.id);
    expect(old.versions!.map(v=>v.sourceLink)).toEqual([first.id,second.id]);
    const restored=await upload(raw);
    const target=projects+'/'+restored.project.id;
    const sources=(await readSources(target)).items;
    expect(sources).toHaveLength(4);
    expect(sources.every(s=>s.scope===''&&![first.id,second.id,unused.id,risky.id].includes(s.id))).toBe(true);
    const directory=sources.find(s=>s.name==='实训合同目录')!;
    const patch=sources.find(s=>s.name==='补录批次')!;
    const fallback=sources.find(s=>s.name==='恢复文件来源 1')!;
    expect(directory).toMatchObject({kind:'local_directory',status:'disabled'});
    expect(fallback).toMatchObject({kind:'local_file',status:'disabled'});
    expect((await request<{items:Array<{name:string}>}>(target+'/assets?sourceId='+directory.id)).items.map(x=>x.name)).toEqual(['sales']);
    expect((await request<{items:Array<{name:string}>}>(target+'/assets?sourceId='+fallback.id)).items.map(x=>x.name)).toEqual(['reference']);
    const live=runtime.db.db.prepare('SELECT b.source_id,v.content_hash FROM asset_versions v JOIN assets a ON a.id=v.asset_id JOIN ingest_batches b ON b.id=v.source_batch_id WHERE a.project_id=? AND a.name=? ORDER BY v.version_number').all(restored.project.id,'sales');
    const oldHashes=runtime.db.db.prepare('SELECT content_hash FROM asset_versions WHERE id IN (?,?) ORDER BY version_number').all(v1.versionId,v2.versionId);
    expect(live.map(r=>r.source_id)).toEqual([directory.id,patch.id]);
    expect(live.map(r=>r.content_hash)).toEqual(oldHashes.map(r=>r.content_hash));
    expect(runtime.db.db.prepare('SELECT source_id FROM assets WHERE id=?').get(ext.assetId)?.source_id).toBe(risky.id);
    const u=await runtime.app.inject({method:'POST',url:target+'/ingest/batches',payload:{sourceId:fallback.id}});
    expect(u.statusCode).toBe(409);
    const prior=inventory();
    await upload(revise(raw,x=>{x.assets!.localSources!.projectId=restored.project.id;}),400);
    await upload(revise(raw,x=>{x.assets!.assets.find(a=>a.sourceAssetId===v1.assetId)!.versions![1]!.sourceLink=patch.id;}),400);
    await upload(revise(raw,x=>{Object.assign(x.assets!.localSources!.items[0]!,{scope:'C:/do-not-import'});}),400);
    await upload(revise(raw,x=>{x.assets!.localSources!.items[0]!.name='192.0.2.1';}),400);
    expect(inventory()).toEqual(prior);
  });

  it('保留追加版本、拒绝行、字段确认和父链，跨实例复原并幂等重试', async () => {
    const root = await ingest();
    await request(base + '/assets/' + root.id + '/field-type', {fieldKey:'col_qty', logicalType:'string'});
    const source = await ingest('history2.csv', Buffer.from('id,qty\n0007,09\n0012,03\n0009\n'), root.id);
    expect(source.versions).toHaveLength(2);
    expect(source.rejectedCount).toBe(1);
    const data = await archive();
    await runtime.close();
    runtime = await createTestRuntime();
    const key = randomUUID();
    const restored = await upload(data, 201, key);
    const copy = await first(restored.project.id);
    expect(copy.versions).toHaveLength(2);
    expect(copy.rejectedCount).toBe(1);
    expect(copy.versions.map(v => [v.versionNumber,v.contentHash,v.schemaHash,v.createdAt,v.sealedAt]))
      .toEqual(source.versions.map(v => [v.versionNumber,v.contentHash,v.schemaHash,v.createdAt,v.sealedAt]));
    expect(copy.versions[0]!.parentId).toBe(copy.versions[1]!.id);
    expect(copy.versions.every(v => !source.versions.some(old => old.id === v.id))).toBe(true);
    expect(copy.fields.map(f => [f.stableKey, f.confirmedType])).toEqual(source.fields.map(f => [f.stableKey, f.confirmedType]));
    const prior = inventory();
    expect(await upload(data, 201, key)).toEqual(restored);
    expect(inventory()).toEqual(prior);
  });

  it('回放多次类型变化的实际封存状态，二次备份仍保持相同的内容和结构摘要', async () => {
    const a = await ingest();
    const typeUrl = base + '/assets/' + a.id + '/field-type';
    await request(typeUrl, {fieldKey:'col_qty', logicalType:'string'});
    await ingest('v2.csv', Buffer.from('id,qty\n0007,17\n0012,22\n'), a.id);
    await request(typeUrl, {fieldKey:'col_qty', logicalType:'decimal'});
    await ingest('v3.csv', Buffer.from('id,qty\n0007,3.5\n0012,4.2\n'), a.id);
    const current = await request<AssetDetail>(typeUrl, {fieldKey:'col_qty', logicalType:'text'});
    const signatures = (a: AssetDetail) => a.versions.map(v => [v.versionNumber, v.contentHash, v.schemaHash]);
    expect(new Set(current.versions.map(v => v.schemaHash)).size).toBe(3);
    for (let round = 0; round < 2; round++) {
      const data = await archive();
      const restored = await upload(data);
      const copy = await first(restored.project.id);
      expect(signatures(copy)).toEqual(signatures(current));
      expect(copy.fields.find(f => f.stableKey === 'col_qty')?.confirmedType).toBe('text');
      await upload(revise(data, m => {
        m.assets!.assets[0]!.versions![1]!.sealedTypes![1] = 'date';
      }), 400);
      base = projects + '/' + restored.project.id;
    }
  });

  it('无历史类型元数据的旧项目只接受摘要能验证的类型；证据缺失时不登记损坏备份', async () => {
    const a = await ingest();
    const url = base + '/assets/' + a.id + '/field-type';
    await request(url, {fieldKey:'col_qty', logicalType:'string'});
    const v2 = await ingest('third.csv', Buffer.from('id,qty\n0007,10\n0012,20\n'), a.id);
    // 仅在测试临时库还原旧结构：保留推断类型，去掉新写入的 sealedType。
    runtime.db.db.prepare("UPDATE field_mappings SET type_profile=json_remove(type_profile,'$.sealedType') " +
      'WHERE asset_version_id IN (?,?)').run(a.activeVersionId, v2.activeVersionId);
    const recovered = await upload(await archive());
    expect((await first(recovered.project.id)).versions.map(v => v.schemaHash))
      .toEqual(v2.versions.map(v => v.schemaHash));
    await request(url, {fieldKey:'col_qty', logicalType:'decimal'});
    const before = await request(base + '/backups');
    const rejected = await runtime.app.inject({method:'POST', url:base + '/backups', payload:{}});
    expect(rejected.statusCode, rejected.body).toBe(400);
    expect(rejected.json().error.code).toBe('BACKUP_INVALID');
    expect(rejected.json().error.message).toContain('封存字段类型');
    expect(await request(base + '/backups')).toEqual(before);
  });

  it('重建同一工作簿中的多个工作表，并保持原件去重和准确行数', async () => {
    await ingest('multi_sheet.xlsx', readFileSync(path.join(repoRoot, 'fixtures/synthetic/excel/multi_sheet.xlsx')));
    const data = await archive();
    const manifest = JSON.parse(new AdmZip(data).readAsText('manifest.json')) as BackupManifest;
    expect(manifest.assets!.entryCount).toBe(1);
    const copy = await upload(data);
    const list = await request<{items: Array<{name:string;recordCount:number}>}>(projects + '/' + copy.project.id + '/assets');
    expect(list.items).toHaveLength(2);
    expect(list.items.find(a => a.name.includes('客户'))?.recordCount).toBe(2);
    expect(list.items.find(a => a.name.includes('订单'))?.recordCount).toBe(3);
  });

  it('原始事项和清洗派生行同时可查，重新计算摘要也不能伪造物理来源坐标', async () => {
    const a = await ingest('dedup.csv', Buffer.from('id,qty\n0007,1\n0007,1\n0012,3\n'));
    const assetVersionId = a.activeVersionId!;
    const quality = base + '/quality';
    const rule = await request<{id:string}>(quality + '/rules', {
      name:'精确重复', kind:'exact_duplicate', args:{fieldKeys:[], keyFields:['col_id']}, severity:'warning'
    });
    await request(quality + '/mappings', {ruleId: rule.id, assetVersionId});
    const batch = await request<QualityBatch>(quality + '/batches', {assetVersionId});
    await expect.poll(async () => (await request<QualityBatch>(quality + '/batches/' + batch.id)).status)
      .toBe('completed');
    const plan = await request<CleaningPlan>(quality + '/cleaning-plans', {
      assetVersionId, batchId:batch.id, keyFields:['col_id'], options:{actions:[], removeExactDuplicates:true}
    });
    const done = await request<CleaningPlan>(quality + '/cleaning-plans/' + plan.id + '/execute', {
      expectedVersionId:assetVersionId
    });
    expect(done.status).toBe('executed');
    const data = await archive();
    const restored = await upload(data);
    const copy = await first(restored.project.id);
    expect(copy.versions.map(v => v.coverage.scannedRows)).toEqual([2,3]);
    const ref = projects + '/' + restored.project.id + '/assets/' + copy.id;
    const preview = await request<{items: Array<{sourceRow:number}>}>(ref + '/preview');
    expect(preview.items.map(r => r.sourceRow)).toEqual([2,4]);
    const raw = await request<{items: unknown[]}>(ref + '/preview?versionId=' + copy.versions[1]!.id);
    expect(raw.items).toHaveLength(3);
    const before = inventory();
    const bad = revise(data, (m,z) => {
      const d = m.assets!.assets[0]!.versions![1]!.derivedRows!;
      const bytes = Buffer.from(z.readAsText(d.archivePath).replace('"s":4','"s":9'));
      z.deleteFile(d.archivePath);
      d.sha256 = createHash('sha256').update(bytes).digest('hex');
      d.archivePath = 'assets/' + d.sha256 + '.ndjson';
      z.addFile(d.archivePath, bytes);
    });
    await upload(bad, 400);
    expect(inventory()).toEqual(before);
    expect(runtime.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('拒绝跨资产父链、重复版本、降级、篡改及后置校验错误，保留原库且幂等键可复用', async () => {
    const a = await ingest();
    await ingest('v2.csv', Buffer.from('id,qty\n0012,200\n'), a.id);
    await ingest('other.csv');
    const original = await archive();
    const before = inventory();
    const key = randomUUID();
    const invalid: Array<(m:BackupManifest, z:AdmZip) => void> = [
      m => { m.assets!.assets[0]!.versions![1]!.parentId = m.assets!.assets[1]!.activeVersionId!; },
      m => { m.assets!.assets[0]!.versions![1]!.id = m.assets!.assets[0]!.versions![0]!.id; },
      (m,z) => { z.deleteFile(m.knowledge!.path); delete m.knowledge; },
      (m,z) => { z.updateFile(m.knowledge!.path, Buffer.from('{}')); },
      m => { m.assets!.assets[1]!.versions![0]!.contentHash = '0'.repeat(64); }
    ];
    for (const mutation of invalid) {
      await upload(revise(original, mutation), 400, key);
      expect(inventory()).toEqual(before);
      expect(runtime.db.db.isTransaction).toBe(false);
    }
    expect((await upload(original, 201, key)).restoredAssets).toBe(2);
    expect(runtime.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('嵌套回滚保留父事务，外层失败能撤销已经释放的内层保存点', () => {
    const db = runtime.db.db;
    db.exec('CREATE TEMP TABLE savepoint_probe (n INTEGER PRIMARY KEY)');
    const append = (n: number) => db.prepare('INSERT INTO savepoint_probe VALUES (?)').run(n);
    withTransaction(db, () => {
      append(1);
      expect(() => withTransaction(db, () => {
        append(2);
        withTransaction(db, () => append(3));
        throw Error('回滚内层');
      })).toThrow('回滚内层');
      append(4);
    });
    expect(() => withTransaction(db, () => {
      withTransaction(db, () => append(5));
      throw Error('回滚外层');
    })).toThrow('回滚外层');
    expect(db.isTransaction).toBe(false);
    expect(db.prepare('SELECT n FROM savepoint_probe ORDER BY n').all()).toEqual([{n:1},{n:4}]);
  });
});

describe('签认依赖 · 字段原地改型防护', () => {
  async function retype(asset: AssetDetail, fieldKey: string, expected: number, same = false) {
    const current = asset.fields.find(f => f.stableKey === fieldKey)!.logicalType;
    const logicalType = same ? current : current === 'string' ? 'integer' : 'string';
    const reply = await runtime.app.inject({method:'POST', url:base + '/assets/' + asset.id + '/field-type',
      payload:{fieldKey, logicalType}});
    expect(reply.statusCode, reply.body.slice(0, 200)).toBe(expected);
    if (expected === 409) {
      expect(reply.json().error.code).toBe('CONFLICT');
      expect(reply.json().error.message).toContain('重新签认');
    }
    const actual = await request<AssetDetail>(base + '/assets/' + asset.id);
    expect(actual.fields.find(f => f.stableKey === fieldKey)?.logicalType)
      .toBe(expected === 409 ? current : logicalType);
  }

  it('当前已签字典阻止实质改型，不拦同类型确认、无关列及新版本；恢复副本仍受保护', async () => {
    const a = await ingest();
    const field = {assetId:a.id, assetVersionId:a.activeVersionId, fieldKey:'col_qty'};
    const candidate = await request<{candidates:Array<{id:string}>}>(base + '/knowledge/candidates', {
      ...field, definition:'本次销售件数', unit:'件', sourceRef:'合成合同', expectedRevision:0
    });
    await request(base + '/knowledge/decisions', {
      ...field, candidateId:candidate.candidates[0]!.id, reason:'复核合同', expectedRevision:1
    });
    await retype(a, 'col_qty', 409);
    await retype(a, 'col_qty', 200, true);
    await retype(a, 'col_id', 200);
    const original = base;
    const restored = await upload(await archive());
    base = projects + '/' + restored.project.id;
    const copy = await first(restored.project.id);
    await retype(copy, 'col_qty', 409);
    base = original;
    const newer = await ingest('history_new.csv', Buffer.from('id,qty\n0007,6\n'), a.id);
    await retype(newer, 'col_qty', 200);
  });

  it('签认后保护两侧复合键和日期窗口，替换任一输入后旧关系失效且不误锁新版本', async () => {
    const data = Buffer.from('id,branch,day,qty\n0007,A,2026-06-10,1\n0012,B,2026-06-11,2\n');
    const left = await ingest('clients.csv', data);
    const right = await ingest('orders.csv', data);
    const edge = await request<{id:string}>(base + '/relationships', {
      leftAssetId:left.id, leftVersionId:left.activeVersionId, leftKeys:['col_id','col_branch'],
      rightAssetId:right.id, rightVersionId:right.activeVersionId, rightKeys:['col_id','col_branch'],
      cardinality:'1:1', window:{leftKey:'col_day',rightKey:'col_day',minDays:0,maxDays:5}
    });
    await request(base + '/relationships/' + edge.id + '/confirm',{reason:'已核对两侧门店和日期'});
    for (const a of [left, right]) {
      for (const key of ['col_id','col_branch','col_day']) await retype(a, key, 409);
      await retype(a, 'col_qty', 200);
    }
    const updated = await ingest('clients_updated.csv', data, left.id);
    await retype(updated, 'col_day', 200);
    await retype(right, 'col_branch', 200);
    const list = await request<{items:Array<{status:string}>}>(base + '/relationships');
    expect(list.items[0]!.status).toBe('stale');
  });
});
