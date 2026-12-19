import Fastify, { type FastifyInstance } from 'fastify';
import { registerErrorHandling } from '../src/http/error-handler.js';
import { registerMetricPublicationRoutes } from '../src/modules/metric-publication/routes.js';
import { AuditRepository } from '../src/modules/audit/repository.js';
import { TaskEventRepository } from '../src/modules/tasks/events.js';
import { ProjectRepository } from '../src/modules/projects/repository.js';
import { AssetService } from '../src/modules/assets/service.js';
import { AssetStorage } from '../src/modules/assets/storage.js';
import { AssetRepository } from '../src/modules/assets/repository.js';
import { createHash, randomUUID } from 'node:crypto';
import AdmZip from 'adm-zip';
import { mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

type Asset={id:string;version:string;sourceId:string};
const fixture=(name:string)=>readFileSync(path.join(repoRoot,'fixtures','synthetic','a03-workbench',name+'.csv'),'utf8');

describe('T6 本项目二次确认发布 · 隔离项目 SQLite、实际三表核验',()=>{
  let rt:TestRuntime,root:string,project:string;
  let subjects:Asset,contracts:Asset,receipts:Asset;
  let first:string,second:string;
  const api=(p=project)=>'/api/v1/projects/'+p;
  const query=()=>({relationshipIds:[first,second],from:'2026-01-01',asOf:'2026-06-30',
    contractAmount:'col_amount',contractDate:'col_start_day',receiptId:'col_receipt_id',
    receiptAmount:'col_amount',receiptDate:'col_paid_day',status:'all-effective',mode:'contract-grain'});
  async function request(url:string,body?:object,code?:number) {
    const app=url.includes('/metrics/publications') || url.endsWith('/publish')?registry:rt.app;
    const response=await app.inject({method:body===undefined?'GET':'POST',url,payload:body,headers:{'idempotency-key':randomUUID()}});
    const message=url+' '+response.body.slice(0,400);
    if (code) expect(response.statusCode,message).toBe(code);
    else expect(response.statusCode,message).toBeLessThan(300);
    if (url.includes('/metrics/') && response.statusCode<300) expect(response.headers['cache-control']).toBe('no-store');
    if (code && code>=400) return response.json().error;
    return response.json().data;
  }
  function check(extra:Record<string,unknown>={},code=200,p=project) {
    return request(api(p)+'/metrics/verify',{...query(),...extra},code);
  }
  async function upload(name:string,csv=fixture(name),target?:Asset):Promise<Asset> {
    const sourceId=target?.sourceId??(await request(api()+'/data-sources',{name})).id;
    const b=api()+'/ingest/batches/'+(await request(api()+'/ingest/batches',{sourceId})).id;
    const up=await rt.app.inject({method:'POST',url:b+'/files?name='+name+'.csv',
      payload:Buffer.from(csv),headers:{'content-type':'application/octet-stream'}});
    expect(up.statusCode).toBe(201);
    const body=target?{groups:[{groupId:up.json().data.groups[0].id,targetAssetId:target.id}]}:{};
    const row=(await request(b+'/commit',body)).assets[0];
    return {id:row.assetId,version:row.versionId,sourceId};
  }
  async function pair(a:Asset,b:Asset,key:string,sign=true) {
    const rel=await request(api()+'/relationships',{
      leftAssetId:a.id,leftVersionId:a.version,leftKeys:[key],
      rightAssetId:b.id,rightVersionId:b.version,rightKeys:[key],cardinality:'1:N'
    });
    if (sign) await request(api()+'/relationships/'+rel.id+'/confirm',{reason:'使用合成业务编号核验'});
    return rel.id as string;
  }
  async function sign(asset:Asset,fieldKey='col_amount',unit='元',expectedRevision=0,confirm=true) {
    const identity={assetId:asset.id,assetVersionId:asset.version,fieldKey};
    const c=await request(api()+'/knowledge/candidates',{...identity,expectedRevision,definition:'测试口径 '+fieldKey,
      unit,sourceRef:'合成说明 '+expectedRevision});
    if (confirm) await request(api()+'/knowledge/decisions',{...identity,candidateId:c.candidates.at(-1).id,
      expectedRevision:expectedRevision+1,reason:'合成核对'});
  }
  async function allFields() {
    await sign(subjects,'col_subject_id','');
    for (const key of ['col_contract_id','col_subject_id','col_start_day']) await sign(contracts,key,'');
    for (const key of ['col_receipt_id','col_contract_id','col_paid_day']) await sign(receipts,key,'');
  }
  let registry:FastifyInstance;
  async function start() {
    rt=await createTestRuntime({},{dataRoot:root,cleanup:false});
    const db=rt.db.db;
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='metric_local_publications'").get()) {
      db.exec(readFileSync(path.join(repoRoot,'apps/server/src/modules/metric-publication/schema.sql'),'utf8'));
    }
    // Use canonical HTTP registration once integrated. Until then mount only the new routes on a local test adapter.
    if (rt.app.hasRoute({method:'GET',url:'/api/v1/projects/:projectId/metrics/publications'})) {
      registry=rt.app;
      return;
    }
    const audit=new AuditRepository(db),events=new TaskEventRepository(db);
    const projects=new ProjectRepository(db,events,audit);
    const storage=new AssetStorage(path.join(root,'projects'));
    const assets=new AssetService({db,projects,storage,events,audit,repo:new AssetRepository(db)});
    registry=Fastify() as unknown as FastifyInstance;
    registerErrorHandling(registry);
    registerMetricPublicationRoutes(registry,{db,assets,projects,storage,events,audit});
    await registry.ready();
  }
  async function close() {
    if (registry && registry!==rt.app) await registry.close();
    await rt.close();
  }
  const base=(p=project)=>api(p)+'/metrics/definitions';
  const route=(id:string,p=project)=>base(p)+'/'+id;
  const at=(id:string,receiptId:string,p=project)=>route(id,p)+'/receipts/'+receiptId;
  const archives=(p=project)=>api(p)+'/metrics/publications';
  function counts() {
    return rt.db.db.prepare('SELECT (SELECT count(*) FROM metric_local_publications) AS archives,'+
      '(SELECT count(*) FROM metric_local_publication_requests) AS requests,(SELECT count(*) FROM assets) AS assets,'+
      "(SELECT count(*) FROM audit_events WHERE action='metric.local.published') AS audits,"+
      "(SELECT count(*) FROM project_events WHERE type='metric.local.published') AS events").get();
  }
  const empty={archives:0,requests:0,assets:3,audits:0,events:0};
  async function authorized(extra:Record<string,unknown>={}) {
    const setup=await ready(extra);
    const reviewed=(await request(setup.url+'/review',setup.review,201)).receipt;
    const publish={requestId:randomUUID(),confirm:true,expectedFingerprint:reviewed.fingerprint,
      expectedReviewHash:reviewed.review.reviewHash,reason:'复核后归档本期指标'};
    return {...setup,reviewed,publish,path:setup.url+'/publish'};
  }
  async function draft(extra:Record<string,unknown>={},name='合同回款率') {
    const result=await check(extra);
    return {name,query:result.query,expectedFingerprint:result.fingerprint,expectedRevision:0,requestId:randomUUID()};
  }
  async function ready(extra:Record<string,unknown>={}) {
    const save=await draft(extra);
    const {definition}=await request(base(),save,201);
    const execute={revision:definition.revision,definitionHash:definition.definitionHash,requestId:randomUUID()};
    const {receipt}=await request(route(definition.id)+'/execute',execute,201);
    const url=at(definition.id,receipt.id);
    const review={confirm:true,expectedFingerprint:receipt.fingerprint,requestId:randomUUID(),reason:'独立核对签认测试'};
    return {definition,receipt,save,execute,url,review};
  }
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','metric-publication-fixture-'));
    await start();
    project=(await request('/api/v1/projects',{name:'合成三表指标'})).id;
    subjects=await upload('hosts'); contracts=await upload('contracts'); receipts=await upload('receipts');
    first=await pair(subjects,contracts,'col_subject_id');
    second=await pair(contracts,receipts,'col_contract_id');
    await sign(contracts); await sign(receipts);
  });
  afterEach(async()=>{if (rt) await close();});


  it('核验和签认都不会发布；必须独立确认，签认与发布各用各的请求号和指纹',async()=>{
    await allFields();
    const {path,publish,review,save,execute}=await authorized();
    expect(counts()).toEqual(empty);
    for (const extra of [
      {confirm:false},{confirm:1},{confirm:'true'},{reason:' '},{reason:'x'.repeat(301)},
      {requestId:'bad'},{expectedReviewHash:undefined},{expectedFingerprint:undefined},
      {rows:[{subjectId:'forged'}]},{scope:'remote'},{external:true}
    ]) await request(path,{...publish,...extra},400);
    for (const extra of [
      {requestId:save.requestId},{requestId:execute.requestId},{requestId:review.requestId},
      {expectedReviewHash:'a'.repeat(64)},{expectedFingerprint:'b'.repeat(64)}
    ]) await request(path,{...publish,...extra},409);
    expect(counts()).toEqual(empty);
    expect((await request(archives())).items).toEqual([]);
  });

  it('实际归档内容、重启回读、双击和同意图重试，均恰好一条发布与一份审计',async()=>{
    await allFields();
    const {path,publish,reviewed,definition,receipt}=await authorized();
    const [a,b]=await Promise.all([request(path,publish),request(path,publish)]);
    expect([a.created,b.created].sort()).toEqual([false,true]);
    expect(a.publication).toEqual(b.publication);
    const pub=a.publication;
    expect(pub).toMatchObject({
      projectId:project,definitionId:definition.id,revision:1,receiptId:receipt.id,
      actorId:'local-user',scope:'project-local',externalPublished:false,localPublished:true,
      current:true,staleReason:null,reason:publish.reason,reviewHash:publish.expectedReviewHash,
      fingerprint:receipt.fingerprint,definition,review:reviewed.review,report:reviewed.report
    });
    expect(pub.report.rows[0]).toMatchObject({subjectId:'001',contractAmount:'150.00',ratePct:'33.33'});
    expect(pub.report.rows).toEqual(pub.report.reference);
    expect(pub.publicationHash).toMatch(/^[0-9a-f]{64}$/);
    expect(pub.archiveHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await request(path,publish,200)).publication).toEqual(pub);
    await request(path,{...publish,reason:'试图改写理由'},409);
    const retry={...publish,requestId:randomUUID()};
    expect(await request(path,retry,200)).toMatchObject({created:false,replayed:true,publication:pub});
    await request(path,{...publish,requestId:randomUUID(),reason:'另一份理由'},409);
    expect(counts()).toEqual({archives:1,requests:2,assets:3,audits:1,events:1});
    const audit=rt.db.db.prepare("SELECT safe_metadata FROM audit_events WHERE action='metric.local.published'").get();
    expect(String(audit?.safe_metadata)).not.toContain(publish.reason);
    expect(String(audit?.safe_metadata)).not.toContain('150.00');
    expect(()=>rt.db.db.prepare("UPDATE metric_local_publications SET reason='bad' WHERE id=?").run(pub.id))
      .toThrow('immutable');
    expect(rt.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    await close();await start();
    expect((await request(archives()+'/'+pub.id)).publication).toEqual(pub);
    const list=await request(archives()+'?receiptId='+receipt.id);
    expect(list.items).toMatchObject([{id:pub.id,current:true,scope:'project-local',rowCount:3}]);
    expect(list.items[0]).not.toHaveProperty('report');
    expect((await request(archives()+'?offset=1')).items).toEqual([]);
    expect((await request(path,retry,200)).publication).toEqual(pub);
  });

  it('指标发布 ZIP 往返：保留原始证据，恢复后不续用发布、签认和授权',async()=>{
    await allFields();
    const {path: publishPath,publish}=await authorized();
    const {publication}=await request(publishPath,publish,201);
    const backup=await request(api()+'/backups',{},201);
    const original=await rt.app.inject({url:api()+'/backups/'+backup.id+'/download'});
    expect(original.statusCode).toBe(200);
    const zip=new AdmZip(original.rawPayload);
    const historyPath='history/metric-publications.json';
    const data=zip.readFile(historyPath)!;
    const entry=JSON.parse(data.toString()).items[0];
    expect(entry).toMatchObject({projectId:project,id:publication.id,publicationHash:publication.publicationHash});
    expect(JSON.parse(entry.archiveJson).report.rows).toEqual(publication.report.rows);
    const headers={'content-type':'application/zip','idempotency-key':randomUUID()};
    const preview=await rt.app.inject({method:'POST',url:'/api/v1/projects/restores/preview',headers,payload:original.rawPayload});
    expect(preview.statusCode,preview.body).toBe(200);
    expect(preview.json().data.warnings).toContain('将恢复 1 份指标发布历史，仅供查阅，不会作为新项目的发布或签认。');
    const stored=await rt.app.inject({method:'POST',url:'/api/v1/projects/restores',headers,payload:original.rawPayload});
    expect(stored.statusCode,stored.body).toBe(201);
    const restored=stored.json().data.project.id;
    expect(restored).not.toBe(project);
    expect((await request(archives(restored))).items).toEqual([]);
    expect(rt.db.db.prepare('SELECT count(*) AS n FROM metric_registry_reviews WHERE project_id=?').get(restored)).toEqual({n:0});
    expect(rt.db.db.prepare('SELECT count(*) AS n FROM permission_grants WHERE project_id=?').get(restored)).toEqual({n:0});
    expect((await request(api()+'/backup-history')).items).toEqual([]);
    const history=(await request(api(restored)+'/backup-history')).items[0];
    expect(history).toMatchObject({sourceProjectId:project,sourcePublicationId:publication.id,rowCount:3});
    await request(api()+'/backup-history/'+history.id+'/download',undefined,404);
    const out=await rt.app.inject({url:api(restored)+'/backup-history/'+history.id+'/download'});
    expect(out.headers['content-disposition']).toContain('attachment');
    expect(out.json()).toEqual(entry);
    const reBackup=await request(api(restored)+'/backups',{},201);
    const reZip=await rt.app.inject({url:api(restored)+'/backups/'+reBackup.id+'/download'});
    expect(new AdmZip(reZip.rawPayload).readFile(historyPath)).toEqual(data);
    const config=await request(api()+'/backups?scope=configuration',{},201);
    const configZip=await rt.app.inject({url:api()+'/backups/'+config.id+'/download'});
    expect(new AdmZip(configZip.rawPayload).getEntry(historyPath)).toBeNull();

    // Replacing an archive without a matching inner seal does not become valid merely by replacing the ZIP manifest hash.
    entry.archiveJson=entry.archiveJson.replace('150.00','999.00');
    const bytes=Buffer.from(JSON.stringify({formatVersion:1,items:[entry]}));
    const manifest=JSON.parse(zip.readAsText('manifest.json'));
    manifest.history.sizeBytes=bytes.byteLength;
    manifest.history.sha256=createHash('sha256').update(bytes).digest('hex');
    zip.updateFile('manifest.json',Buffer.from(JSON.stringify(manifest)));
    zip.updateFile(historyPath,bytes);
    const bad=await rt.app.inject({method:'POST',url:'/api/v1/projects/restores/preview',headers,payload:zip.toBuffer()});
    expect(bad.statusCode,bad.body).toBe(400);
    expect(bad.json().error.code).toBe('BACKUP_INVALID');
    await close();await start();
    expect((await request(api(restored)+'/backup-history')).items).toEqual([history]);
  });

  it('跨项目不可读写，不提供任意目标、未签或错例发布通道',async()=>{
    const other=(await request('/api/v1/projects',{name:'隔离验证'})).id;
    const missing=await ready();
    await allFields();
    const mismatch=await ready({mode:'detail-join'});
    const teaching=await ready({mode:'detail-join',from:'2026-06-19'});
    const unsigned=await ready();
    const approved=await authorized();
    const {definition,receipt,publish,path}=approved;
    for (const item of [missing,mismatch,teaching,unsigned]) {
      await request(item.url+'/publish',{...publish,expectedFingerprint:item.receipt.fingerprint},409);
    }
    await request(at(definition.id,receipt.id,other)+'/publish',publish,404);
    expect(counts()).toEqual(empty);
    const {publication}=await request(path,publish,201);
    await request(archives(other)+'/'+publication.id,undefined,404);
    expect((await request(archives(other)+'?receiptId='+receipt.id)).items).toEqual([]);
    await request(archives()+'?offset=-1',undefined,400);
    await request(archives()+'?limit=9999',undefined,400);
    await request(archives()+'/'+publication.id+'?format=html',undefined,400);
  });

  it('输入换版后仅保留历史，原请求可查不可复活，其他已签回执也不能再发布',async()=>{
    await allFields();
    const a=await authorized();
    const b=await authorized({asOf:'2026-07-31'});
    const pub=(await request(a.path,a.publish,201)).publication;
    await upload('receipts',fixture('receipts').replace('20.00','21.00'),receipts);
    const archived=(await request(archives()+'/'+pub.id)).publication;
    expect(archived).toMatchObject({current:false,report:pub.report,publicationHash:pub.publicationHash,review:pub.review});
    expect(archived.staleReason).toContain('历史');
    expect((await request(archives())).items[0].current).toBe(false);
    expect((await request(a.path,a.publish,200)).publication).toEqual(archived);
    await request(a.path,{...a.publish,requestId:randomUUID()},409);
    await request(b.path,b.publish,409);
    expect(counts()).toMatchObject({archives:1,requests:1,assets:3,audits:1,events:1});
  });

  it('定义修订不替换既有归档；字段口径变化，即使金额不变也须重新核验',async()=>{
    await allFields();
    const a=await authorized();
    const pub=(await request(a.path,a.publish,201)).publication;
    const next=await draft({asOf:'2026-07-31'});
    await request(base(),{...next,definitionId:a.definition.id,expectedRevision:1},201);
    expect((await request(archives()+'/'+pub.id)).publication).toMatchObject({
      current:false,definition:a.definition,report:a.receipt.report
    });
    const b=await authorized({asOf:'2026-07-31'});
    await sign(contracts,'col_amount','元',2,false);
    await request(b.path,b.publish,409);
    expect(counts()).toMatchObject({archives:1,requests:1,assets:3,audits:1,events:1});
  });

  it('模拟项目事件失败，归档、请求和审计整体回滚；重启后相同请求号可重试',async()=>{
    await allFields();
    const a=await authorized();
    rt.db.db.exec("CREATE TEMP TRIGGER fail_metric_publication BEFORE INSERT ON main.project_events "+
      "WHEN NEW.type='metric.local.published' BEGIN SELECT RAISE(ABORT,'fixture rollback'); END;");
    await request(a.path,a.publish,500);
    expect(counts()).toEqual(empty);
    await close();await start();
    const result=await request(a.path,a.publish,201);
    expect(result.created).toBe(true);
    expect(counts()).toEqual({archives:1,requests:1,assets:3,audits:1,events:1});
    expect(rt.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });
});
