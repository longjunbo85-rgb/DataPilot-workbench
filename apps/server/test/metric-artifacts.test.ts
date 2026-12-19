import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GroupMetricDefinition, MetricArtifactSummary, MetricArtifactPin, PairDefinition } from '@datapilot/contracts';
import { repoRoot } from '../src/paths.js';
import { createTestRuntime, type TestRuntime } from './helpers.js';

// Share the synthetic fixture and independent byte checks with the isolated Windows launcher.
const suite=pathToFileURL(path.join(repoRoot,'scripts','check-metric-artifact-isolated.mjs')).href;
type Seed={p:string;project:string;pair:PairDefinition;group:GroupMetricDefinition;old:unknown};
type Index={formatVersion:1;projectId:string;items:MetricArtifactSummary[]};
type Proof={index:Index;objects:Map<string,Buffer>};
const helpers=await import(suite);
const projects='/api/v1/projects/';
const base=(id:string)=>projects+id;
const list=(id:string)=>base(id)+'/backup-metric-artifacts';
const manifest='manifest.json',index='history/metric-artifacts/index.json';
const object=(digest:string)=>'history/metric-artifacts/objects/'+digest+'.json';
const json=(x:unknown)=>Buffer.from(JSON.stringify(x));
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const counts={groupDefinitions:2,groupReceipts:1,pairDefinitions:1,pairReceipts:2};

describe('preview.7 迁入证据 · 隔离 SQLite 与实际 ZIP',()=>{
  let rt:TestRuntime, root:string,seed:Seed;
  beforeEach(async()=>{
    root=mkdtempSync(path.join(repoRoot,'evidence','codex','checks','metric-artifacts-fixture-'));
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
    seed=await helpers.seedMetricHistory(api,repoRoot);
  });
  afterEach(async()=>{if(rt)await rt.close();});

  function packet(url:string,payload?:object,key:string=randomUUID()) {
    const zip=url.startsWith(projects+'restores');
    return rt.app.inject({url,method:payload===undefined?'GET':'POST',payload,
      headers:{'idempotency-key':key,...(Buffer.isBuffer(payload)?{'content-type':zip?'application/zip':'application/octet-stream'}:{})}});
  }
  async function api(url:string,payload?:object,code?:number,key?:string) {
    const response=await packet(url,payload,key);
    const message=url+' '+response.body.slice(0,280);
    if(code!==undefined)expect(response.statusCode,message).toBe(code);
    else expect(response.statusCode,message).toBeLessThan(300);
    return response.statusCode>=400?response.json().error:response.json().data;
  }
  async function raw(url:string) {
    const r=await packet(url);
    expect(r.statusCode,url).toBe(200);
    return r.rawPayload;
  }
  async function backup(project=seed.p,scope='project'){
    const href=base(project)+'/backups';
    const archive=await api(href+'?scope='+scope,{},201);
    const bytes=await raw(href+'/'+archive.id+'/download');
    expect(sha(bytes)).toBe(archive.sha256);
    return bytes;
  }
  const restore=async(bytes:Buffer,key?:string)=>String((await api(projects+'restores',bytes,201,key)).project.id);
  const checkCopy=async(target:string,proof:Proof):Promise<MetricArtifactSummary[]>=>helpers.verifyReadOnlyCopy(api,raw,target,seed,proof);
  const verify=(b:Buffer):Proof=>helpers.verifyMetricZip(b,seed);
  function expectInactive(target:string) {
    for(const table of ['group_metric_definitions','group_metric_receipts','group_metric_requests','pair_metric_definitions',
      'pair_metric_receipts','metric_registry_definitions','metric_registry_receipts','metric_registry_reviews',
      'metric_local_publications','permission_grants','agent_control_runs','tasks'])
      expect(rt.db.db.prepare('SELECT 1 FROM '+table+' WHERE project_id=? LIMIT 1').get(target),table).toBeUndefined();
  }
  function footprint(){
    return {projects:readdirSync(path.join(root,'projects')).sort(),
      rows:['projects','evidence_records','audit_events','project_events','assets','asset_versions','t4_knowledge_events','t4_relationships']
        .map(t=>rt.db.db.prepare('SELECT count(*) AS n FROM '+t).get()!.n)};
  }
  it('两版单表、两份双表、失效签认及三表归档：逐对象核对原文、坐标、时间和哈希，重启及再迁入不复制',async()=>{
    const preflight=await api(seed.project+'/backups/preflight');
    expect(preflight.completeAllowed).toBe(true);
    expect(preflight.limits).toMatchObject({zipBytes:64*1024**2,totalBytes:80*1024**2,objects:1450});
    expect(preflight.estimatedArchiveBytes).toBeGreaterThan(0);
    expect((await api(seed.project+'/backups')).items).toHaveLength(0);
    const bytes=await backup(),proof=verify(bytes);
    const preview=await api(projects+'restores/preview',bytes,200);
    expect(preview.metricArtifacts).toEqual(counts);
    for(const item of proof.index.items){
      expect(item.mapped).toEqual(item.origin.inputs);
      const audit=rt.db.db.prepare('SELECT occurred_at FROM audit_events WHERE id=? AND project_id=?');
      expect(audit.get(item.origin.audit.id,seed.p)!.occurred_at).toBe(item.origin.audit.at);
      for(const r of item.receipts){
        const t=item.kind==='pair'?'pair_metric_receipts':'group_metric_receipts';
        const row=rt.db.db.prepare('SELECT report_json,created_at FROM '+t+' WHERE id=? AND project_id=?').get(r.id,seed.p)!;
        expect(row.created_at).toBe(r.createdAt);
        expect(audit.get(r.audit.id,seed.p)!.occurred_at).toBe(r.audit.at);
        expect(proof.objects.get(r.sha256)?.equals(Buffer.from(String(row.report_json)))).toBe(true);
      }
    }
    const key=randomUUID(),target=await restore(bytes,key);
    const replay=await packet(projects+'restores',bytes,key);
    expect(replay.json().data.project.id).toBe(target);
    const imported=await checkCopy(target,proof);
    expectInactive(target);
    expect((await api(list(seed.p))).items).toEqual([]);
    for(const x of imported){
      await api(list(seed.p)+'/'+x.id,undefined,404);
      await api(list(seed.p)+'/'+x.id+'/download',undefined,404);
    }
    const pair=imported.find(x=>x.kind==='pair')!,other=imported.find(x=>x.kind==='group')!;
    await api(list(target)+'/'+other.id+'/receipts/'+pair.receipts[0]!.id+'/download',undefined,404);
    await api(base(target)+'/metrics/pair-definitions/'+seed.pair.id+'/execute',
      {requestId:randomUUID(),definitionHash:seed.pair.definitionHash},404);
    expectInactive(target);
    let cursor='',n=0;
    const ids=new Set<string>();
    do{
      const page=await api(base(target)+'/metrics/catalog?kind=history&limit=1'+(cursor?'&cursor='+cursor:''));
      ids.add(page.items[0].id);cursor=page.nextCursor;
    }while(cursor&&++n<5);
    expect(ids.size).toBe(4);
    await rt.close();
    rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
    expect(await checkCopy(target,proof)).toEqual(imported);
    const next=await backup(target);
    expect(verify(next).objects).toEqual(proof.objects);
    const again=await restore(next);
    expect(again).not.toBe(target);
    const second=await checkCopy(again,proof);
    expect(second.map(x=>x.mapped)).not.toEqual(imported.map(x=>x.mapped));
    expectInactive(again);
    expect(await api(seed.project+'/metrics/catalog')).toEqual(seed.old);
    expect(rt.db.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('主动精简保留资产、逐项标明省略的原始版本与回执；配置包不含任何正文',async()=>{
    const full=verify(await backup());
    const light=await backup(seed.p,'project-light');
    const preview=await api(projects+'restores/preview',light);
    expect(preview.omittedMetricArtifacts).toHaveLength(3);
    for(const item of full.index.items){
      const row=preview.omittedMetricArtifacts.find((v:MetricArtifactSummary)=>v.kind===item.kind&&v.revision===item.revision);
      expect(row).toMatchObject({projectId:seed.p,definitionId:item.origin.definitionId});
      expect([...row.receiptIds].sort()).toEqual(item.receipts.map(r=>r.id).sort());
    }
    const lightZip=new AdmZip(light);
    expect(lightZip.getEntry(index)).toBeNull();
    expect(lightZip.getEntries().every(x=>!x.entryName.includes('metric-artifacts/objects/'))).toBe(true);
    const target=await restore(light);
    expect((await api(base(target)+'/assets')).total).toBe(3);
    expect((await api(list(target))).items).toHaveLength(0);
    expectInactive(target);
    const config=await backup(seed.p,'configuration');
    const configZip=new AdmZip(config);
    expect(configZip.getEntry(index)).toBeNull();
    expect(configZip.getEntries().every(x=>!x.entryName.includes('metric-artifacts/objects/'))).toBe(true);
    expect((await api(projects+'restores/preview',config)).assetCount).toBe(0);
  });

  it('缺件、重名异哈希、错项目映射、重新散列的伪造坐标及超容量均在恢复创建项目前拒绝',async()=>{
    const bytes=await backup(),proof=verify(bytes);
    const before=footprint();
    const pair=proof.index.items.find(x=>x.kind==='pair')!;
    async function reject(mutate:(zip:AdmZip,body:Index,manifest:any)=>void,status=400){
      const zip=new AdmZip(bytes);
      const m=JSON.parse(zip.readAsText(manifest)),body:Index=JSON.parse(zip.readAsText(index));
      mutate(zip,body,m);
      if(zip.getEntry(index)){
        const out=json(body);zip.updateFile(index,out);
        m.metricArtifacts.sha256=sha(out);m.metricArtifacts.sizeBytes=out.length;
      }
      zip.updateFile(manifest,json(m));
      const modified=zip.toBuffer();
      for(const path of ['restores/preview','restores']){
        const r=await api(projects+path,modified,status);
        expect(r.code).toBe(status===413?'BACKUP_TOO_LARGE':'BACKUP_INVALID');
        expect(r.message.length).toBeGreaterThan(4);
      }
      expect(footprint()).toEqual(before);
    }
    await reject(z=>z.deleteFile(index));
    await reject(z=>z.deleteFile(object(pair.receipts[0]!.sha256)));
    await reject(z=>{
      const body=Buffer.from(proof.objects.get(pair.definition.sha256)!);
      body[0]=0x20;
      z.updateFile(object(pair.definition.sha256),body);
    });
    await reject(z=>z.updateFile(object(pair.definition.sha256),proof.objects.get(pair.receipts[1]!.sha256)!),413);
    await reject((_,d)=>{d.items.push(d.items[0]!);});
    await reject((_,d)=>{d.items.find(x=>x.kind==='pair')!.receipts[0]!.id=pair.receipts[1]!.id;});
    await reject((_,d)=>{d.projectId=randomUUID();});
    await reject((_,d)=>{d.items[0]!.mapped[0]!.versionId=randomUUID();});
    await reject((_,d)=>{d.items.find(x=>x.kind==='pair')!.receipts[0]!.audit.id=randomUUID();});
    await reject((z,d,m)=>{
      const receipt=d.items.find(x=>x.kind==='pair')!.receipts[0]!;
      const old=object(receipt.sha256),body=JSON.parse(z.readAsText(old));
      body.trace[0].details[0].row+=10;
      const changed=json(body);z.deleteFile(old);
      m.metricArtifacts.totalBytes+=changed.length-receipt.sizeBytes;
      receipt.sha256=sha(changed);receipt.sizeBytes=changed.length;z.addFile(object(receipt.sha256),changed);
    });
    await reject((_,__,m)=>{m.metricArtifacts.totalBytes=80*1024**2+1;},413);
    await reject((_,__,m)=>{m.metricArtifacts.objectCount=1451;},413);
    expect(await api(seed.project+'/metrics/catalog')).toEqual(seed.old);
  });

  it('恢复中途索引落库故障完整回滚，未留下目录、幂等键或半项目，同一请求可重试',async()=>{
    const bytes=await backup(),key=randomUUID(),before=footprint();
    rt.db.db.exec("CREATE TEMP TRIGGER abort_import BEFORE INSERT ON main.evidence_records "+
      "WHEN NEW.kind='backup.metric-artifacts.v1' BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END;");
    const failed=await packet(projects+'restores',bytes,key);
    expect(failed.statusCode).toBeGreaterThanOrEqual(400);
    expect(footprint()).toEqual(before);
    rt.db.db.exec('DROP TRIGGER temp.abort_import');
    const target=await restore(bytes,key);
    await checkCopy(target,verify(bytes));
    expectInactive(target);
    expect(await api(seed.project+'/metrics/catalog')).toEqual(seed.old);
  });

  async function sign(target:string,pin:MetricArtifactPin,key:string,prior:number){
    const prefix=base(target)+'/knowledge/';
    const scope={assetId:pin.assetId,assetVersionId:pin.versionId,fieldKey:key};
    const row=await api(prefix+'candidates',{...scope,definition:'复核 '+key,unit:key==='col_amount'?'元':'',
      expectedRevision:prior,sourceRef:'合成新验收'});
    const candidateId=row.candidates.at(-1).id;
    await api(prefix+'decisions',{...scope,candidateId,expectedRevision:prior+1,reason:'按新项目字段重签'});
    return {key,revision:prior+2,knowledgeId:candidateId};
  }
  it('从历史新建需逐字段重新签认、双表重新确认 1:N；重试不重复写，明确复算后才有新回执和可追溯链接',async()=>{
    const bytes=await backup(),target=await restore(bytes);
    const items=await checkCopy(target,verify(bytes));
    const group=items.find(x=>x.kind==='group'&&x.revision===2)!,pair=items.find(x=>x.kind==='pair')!;
    const meta=(x:MetricArtifactSummary)=>api(list(target)+'/'+x.id);
    const metric=base(target)+'/metrics/',g=metric+'group-definitions',p=metric+'pair-definitions';
    const [a,b]=[pair.mapped[0]!,pair.mapped[1]!];
    expect(group.mapped[0]!.assetId).toBe(a.assetId);
    const initial=await meta(pair);
    expect(initial.rebind.relationshipIds).toEqual([]);
    expect(initial.rebind.fields.map((x:{ready:boolean})=>x.ready)).toEqual([false,false,false]);
    async function groupDraft(revision:number) {
      const query={assetId:a.assetId,versionId:a.versionId,group:{key:'col_subject_id',revision},amount:null};
      const trial=await api(metric+'group-check',query);
      return {name:'重建名册',meaning:'新项目主体覆盖数',definitionId:null,expectedDefinitionHash:null,expectedRevision:0,
        requestId:randomUUID(),query,historyId:group.id,expectedFingerprint:trial.fingerprint};
    }
    await api(g,await groupDraft(2),409);
    const master=await sign(target,a,'col_subject_id',2);
    expect(master.knowledgeId).not.toBe(seed.pair.query.master.knowledgeId);
    const fresh=await groupDraft(master.revision);
    await api(g,{...fresh,historyId:pair.id},409);
    const created=(await api(g,fresh,201)).definition;
    expect((await api(g,fresh,200)).definition).toEqual(created);
    expect(created.id).not.toBe(seed.group.id);
    expect(created.revision).toBe(1);
    expect((await api(g+'/'+created.id)).receipts).toHaveLength(0);
    await api(g+'/'+created.id+'/execute',{definitionHash:created.definitionHash,revision:1,requestId:randomUUID()},201);
    const detail=await sign(target,b,'col_subject_id',2),amount=await sign(target,b,'col_amount',4);
    const rel=base(target)+'/relationships';
    const inherited=(await api(rel)).items.find((x:{leftVersionId:string})=>x.leftVersionId===a.versionId);
    expect(inherited.id).not.toBe(seed.pair.query.relationId);
    const query=(relationId:string)=>({relationId,leftVersionId:a.versionId,rightVersionId:b.versionId,master,detail,amount});
    const input={historyId:pair.id,query:query(inherited.id),requestId:randomUUID(),name:'重建合同汇总',
      originAuditId:seed.pair.originAuditId,expectedFingerprint:seed.pair.expectedFingerprint};
    await api(p,input,409);
    const relation=await api(rel,{leftAssetId:a.assetId,leftVersionId:a.versionId,leftKeys:['col_subject_id'],
      rightAssetId:b.assetId,rightVersionId:b.versionId,rightKeys:['col_subject_id'],cardinality:'1:N'});
    await api(rel+'/'+relation.id+'/confirm',{reason:'重新确认主从关系'});
    const eligibility=(await meta(pair)).rebind;
    expect(eligibility.relationshipIds).toEqual([relation.id]);
    expect(eligibility.fields.map((x:{ready:boolean})=>x.ready)).toEqual([true,true,true]);
    const trial=await api(metric+'pair-check',query(relation.id));
    const saved={...input,requestId:randomUUID(),query:trial.query,expectedFingerprint:trial.fingerprint,originAuditId:trial.auditId};
    const def=(await api(p,saved,201)).definition;
    expect((await api(p,saved,200)).definition).toEqual(def);
    expect(def.id).not.toBe(seed.pair.id);
    expect((await api(p)).items[0].receipts).toHaveLength(0);
    const run=await api(p+'/'+def.id+'/execute',{requestId:randomUUID(),definitionHash:def.definitionHash},201);
    expect(run.receipt.report.rows[0].sumYuan).toBe('150.00');
    expect(run.receipt.report.query.amount.knowledgeId).toBe(amount.knowledgeId);
    expect(run.receipt.report.query.amount.knowledgeId).not.toBe(seed.pair.query.amount.knowledgeId);
    await rt.close();rt=await createTestRuntime({}, {dataRoot:root,cleanup:false});
    expect((await meta(group)).derived).toEqual([{id:created.id,revision:1,definitionHash:created.definitionHash}]);
    expect((await meta(pair)).derived).toEqual([{id:def.id,revision:null,definitionHash:def.definitionHash}]);
    const updated=(await api(metric+'catalog')).counts;
    expect(updated).toMatchObject({definitions:2,history:4,assistant:0,receipts:2});
    expect((await api(list(target))).items).toEqual(items);
    expect(await api(seed.project+'/metrics/catalog')).toEqual(seed.old);
  });

  it('历史对象本地损坏后不可下载或再归档；源项目与已生成证据仍完好',async()=>{
    const bytes=await backup(),target=await restore(bytes);
    const verified=verify(bytes),items=await checkCopy(target,verified);
    const item=items.find(x=>x.kind==='pair')!,r=item.receipts[0]!;
    const location=path.join(root,'projects','project-'+target,'backup-metric-artifacts-v1',r.sha256+'.json');
    const before=readFileSync(location);
    expect(before.equals(verified.objects.get(r.sha256)!)).toBe(true);
    const damaged=Buffer.from(before);
    damaged[0]=0;
    try{
      writeFileSync(location,damaged);
      await api(list(target)+'/'+item.id+'/receipts/'+r.id+'/download',undefined,400);
      await api(base(target)+'/backups',{},400);
      expect((await api(base(target)+'/backups')).items).toEqual([]);
    }finally{writeFileSync(location,before);}
    await checkCopy(target,verified);
    expect(await api(seed.project+'/metrics/catalog')).toEqual(seed.old);
  });

  it('活动输入换版不能把归档强行指向新数据；原映射、封存版本和行号仍能恢复',async()=>{
    const a=seed.group.query.assetId,v=seed.group.query.versionId;
    const source=rt.db.db.prepare('SELECT source_id FROM assets WHERE project_id=? AND id=?').get(seed.p,a)!;
    const b=seed.project+'/ingest/batches/'+(await api(seed.project+'/ingest/batches',{sourceId:source.source_id})).id;
    const next=readFileSync(path.join(repoRoot,'fixtures/synthetic/a03-workbench/hosts.csv'),'utf8').replace('企业 A','合成新名称 A');
    const uploaded=await api(b+'/files?name=hosts.csv',Buffer.from(next),201);
    const imported=await api(b+'/commit',{groups:[{groupId:uploaded.groups[0].id,targetAssetId:a}]});
    expect(imported.assets[0].versionId).not.toBe(v);
    const archive=await backup(),target=await restore(archive);
    const items=await checkCopy(target,verify(archive));
    for(const item of items){
      const detail=await api(list(target)+'/'+item.id);
      expect(detail.rebind.inputsActive).toBe(false);
      const old=item.mapped.find((_,i)=>item.origin.inputs[i]?.versionId===v)!;
      const active=rt.db.db.prepare('SELECT active_version_id FROM assets WHERE project_id=? AND id=?').get(target,old.assetId)!;
      expect(old.versionId).not.toBe(active.active_version_id);
    }
    expectInactive(target);
  });
});
