// Synthetic-only fixture and acceptance of the newly extracted Windows program.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { archiveRatio, seedRatio, verifyRatioMath } from './ratio-seed.mjs';
import { check, directory, freshFile, hash, under } from './isolated-tools.mjs';

export const projectRoot='/api/v1/projects';
export const docMime='application/x-datapilot-knowledge-text';
export const docName='蓝桥合成回款口径.md';
export const note1=Buffer.from('\uFEFF# 合同治理手册 · 合成\r\n## 待对齐的期间口径\r\n蓝桥规则：仅纳入本期生效合同。\r\n到账对照采用上海自然日的业务日期。\r\n\r\n## 复算示例\r\n蓝桥规则：合计后统一相除。\r\n到账对照保留源行供人工复核。\r\n');
export const note2=Buffer.from('# 新版口径说明 · 合成\n## 复核条件\n蓝桥复核口径：修订记录不变更已存公式。\n这里明确记录新增的到账检查步骤。\n');
export const proofQuery='蓝桥规则 到账对照';
export const offsets=['蓝桥规则：仅纳入本期生效合同。','到账对照采用上海自然日的业务日期。'];
export const rangeUrl=(project,pointer)=>project+'/knowledge/documents/'+pointer.id+'/revisions/'+pointer.revision+
  '/range?from='+pointer.fromLine+'&to='+pointer.toLine+'&sha256='+pointer.sha256;
export const linkUrl=(project,m)=>project+'/knowledge/metric-doc-links?kind='+m.kind+'&definitionId='+m.definitionId+
  '&definitionHash='+m.definitionHash+'&revision='+String(m.revision??'fixed');

export async function seedEvidence(api,root){
  const seed=await seedRatio(api,root),archived=await archiveRatio(api,seed,'六月数据治理双表回款率');
  const {p,project}=seed,knowledge=project+'/knowledge/';
  const first=archived.receipts[0];
  const target={kind:'ratio',origin:'receipt',definitionId:archived.definition.id,
    receiptId:first.summary.id,fingerprint:first.summary.fingerprint};
  const metric={kind:'ratio',definitionId:archived.definition.id,definitionHash:archived.definition.definitionHash,revision:null};
  const draft={kind:'ratio',origin:'trial',query:archived.trial.query,fingerprint:archived.trial.fingerprint};
  const definition={kind:'ratio',origin:'definition',definitionId:metric.definitionId,definitionHash:metric.definitionHash,revision:null};
  return {seed,archived,p,project,knowledge,target,metric,draft,definition};
}

export async function documentAndLink(api,upload,fixture) {
  const {knowledge,metric}=fixture,docs=knowledge+'documents';
  const v1=(await upload(docs,docName,note1,{},201)).document;
  assert.equal(v1.latest.sha256,hash(note1));
  assert.equal(v1.latest.revision,1);
  const pointer={id:v1.id,revision:1,sha256:v1.latest.sha256,fromLine:3,toLine:4};
  const core={metric,document:pointer,reason:'人工确认这些段落用于回看业务期间，不替代字段签认',confirm:true,requestId:randomUUID()};
  const {link}=await api(knowledge+'metric-doc-links',core,201);
  const replay=await api(knowledge+'metric-doc-links',core,200);
  assert.equal(replay.replayed,true);
  assert.deepEqual(replay.link,link);
  assert.equal(link.status,'current');
  assert.equal(link.usedForExecution,false);
  assert.deepEqual(link.document,pointer);
  return {v1,docs,pointer,core,link};
}
function sorted(items){return [...items].sort((a,b)=>a.coordinate.row-b.coordinate.row);}
export async function verifyParticipation(api,fixture,expectRaw=true) {
  const {knowledge,target,seed}=fixture;
  const evidence=await api(knowledge+'evidence/resolve',{target},200);
  assert(Array.isArray(evidence.coordinates));
  const contracts=evidence.coordinates.filter(x=>x.assetId===seed.left.assetId&&x.versionId===seed.left.versionId);
  const payments=evidence.coordinates.filter(x=>x.assetId===seed.right.assetId&&x.versionId===seed.right.versionId);
  assert.deepEqual(contracts.map(x=>[x.part,x.row]).sort(),[[1,2],[1,3],[1,4],[1,5]]);
  assert.deepEqual(payments.map(x=>[x.part,x.row]).sort(),[[1,2],[1,3],[1,5]]);
  assert(!payments.some(x=>x.row===4),'July receipt was not part of the June proof');
  assert(evidence.coordinates.length<=64);
  const selected=[contracts.find(x=>x.row===2),payments.find(x=>x.row===2),payments.find(x=>x.row===3)];
  const actual=await api(knowledge+'evidence/rows',{target,selection:selected},200);
  const a=actual.items.find(x=>x.coordinate.assetId===seed.left.assetId);
  const b=sorted(actual.items.filter(x=>x.coordinate.assetId===seed.right.assetId));
  assert.deepEqual(a.coordinate,selected[0]);
  assert.equal(b.length,2);
  if(expectRaw) {
    for(const row of actual.items) {
      assert.equal(row.status,'present');
      assert.equal(row.reason,null);
      assert(row.values.every(x=>!x.truncated));
    }
    assert.deepEqual(Object.fromEntries(a.values.map(v=>[v.field,v.raw])),{
      col_contract_id:'C001',col_subject_id:'001',col_amount:'100.00',col_start_day:'2026-06-01'
    });
    assert.deepEqual(b.map(row=>Object.fromEntries(row.values.map(v=>[v.field,v.raw]))),[
      {col_receipt_id:'P001',col_contract_id:'C001',col_amount:'20.00',col_paid_day:'2026-06-10'},
      {col_receipt_id:'P002',col_contract_id:'C001',col_amount:'30.00',col_paid_day:'2026-06-18'}
    ]);
  }
  return {evidence,selected,rows:actual.items};
}

function requestFactory(service) {
  const origin='http://127.0.0.1:'+service.port;
  async function raw(url,payload,status=200,headers={}) {
    assert(url.startsWith('/api/v1/')&&!url.includes('\r')&&!url.includes('\n'));
    const bytes=payload===undefined?undefined:Buffer.isBuffer(payload)?payload:Buffer.from(JSON.stringify(payload));
    const r=await fetch(origin+url,{method:bytes?'POST':'GET',redirect:'error',body:bytes,signal:AbortSignal.timeout(15000),
      headers:bytes?{'content-type':Buffer.isBuffer(payload)?'application/octet-stream':'application/json',
        'idempotency-key':randomUUID(),...headers}:headers});
    const data=Buffer.from(await r.arrayBuffer());
    if(status!==undefined)assert.equal(r.status,status,url+' '+data.toString('utf8',0,220));
    else assert(r.ok,url+' '+r.status+' '+data.toString('utf8',0,220));
    return {r,data};
  }
  const api=service.api;
  async function upload(url,filename,body,extra={},status=201) {
    const {r,data}=await raw(url,body,status,{'content-type':docMime,'x-datapilot-file-name':encodeURIComponent(filename),...extra});
    return r.ok?JSON.parse(data).data:JSON.parse(data).error;
  }
  return {api,raw,upload,origin};
}
function cli(dir,...args) {
  const child=spawnSync(process.execPath,[under(dir,'cold-backup.mjs'),...args],
    {windowsHide:true,timeout:45000,encoding:'utf8'});
  assert.equal(child.status,0,(child.stderr||child.error?.message||'').slice(-600));
  return JSON.parse(child.stdout);
}
function assertNoDocumentFiles(archive,pointer,fixture) {
  const zip=new AdmZip(archive),members=zip.getEntries();
  assert(members.every(x=>!x.entryName.includes('knowledge-documents/')&&!x.entryName.includes('metric-document')));
  for(const entry of members){
    if(entry.header.size>128*1024||!/\.(?:json|md|txt)$/.test(entry.entryName))continue;
    const text=entry.getData().toString('utf8');
    assert(!text.includes(pointer.id)&&!text.includes(hash(note1))&&!text.includes(offsets[0])&&!text.includes(fixture.link.reason));
  }
}
export async function verifyMissingInNewProject(api,raw,project,old,pointer,proof,seed) {
  assert.notEqual(project,old);
  assert.equal((await api(project+'/knowledge/documents')).documents.length,0);
  assert.equal((await api(project+'/knowledge/project-search',{query:'蓝桥规则',kind:'document'})).items.length,0);
  await raw(rangeUrl(project,pointer),undefined,404);
  const history=(await api(project+'/backup-metric-artifacts')).items;
  const migrated=history.find(x=>x.kind==='ratio');
  assert(migrated);
  const original=proof.archived.receipts[0],receipt=migrated.receipts.find(x=>x.id===original.summary.id);
  assert.equal(receipt.receiptHash,original.summary.receiptHash);
  const body=(await raw(project+'/backup-metric-artifacts/'+migrated.id+'/receipts/'+receipt.id+'/download')).data;
  assert(body.equals(Buffer.from(JSON.stringify(original.report))));
  const input=seed?.target??proof.target;
  const r=await raw(project+'/knowledge/evidence/resolve',{target:input},404);
  assert(!r.data.toString('utf8').includes('P001'));
  assert.deepEqual((await api(project+'/metrics/pair-ratio-definitions')).items,[]);
  return migrated;
}

export async function verifyProjectKnowledgePackage(folder,recoveryFolder) {
  const { launch }=await import('./check-isolated.mjs'),{ chromium }=await import('playwright');
  check(folder,true);
  assert(!existsSync(under(folder,'workspace')));
  if(recoveryFolder){check(recoveryFolder,true);assert(!existsSync(under(recoveryFolder,'workspace')));}
  const output=path.dirname(folder),workspace=under(folder,'workspace'),dbFile=under(workspace,'db/datapilot.db'),
    annex=under(workspace,'knowledge-documents/library.sqlite');
  let service,browser,f,signed,received,snapshotSha, desktopSha,narrowSha;
  const external=[],errors=[],browserPosts=[];
  async function stop(){const r=service;service=null;await r?.stop();}
  try{
    service=await launch(folder);
    const {api,raw,upload,origin}=requestFactory(service);
    f=await seedEvidence(api,folder);
    signed=await documentAndLink(api,upload,f);
    const scoped=await api(f.knowledge+'project-search',{query:proofQuery,kind:'document'});
    assert.equal(scoped.usedForExecution,false);
    assert.equal(scoped.projectId,f.p);
    assert(scoped.items.length>=2,'expected two separate nearby line passages from the same valid synthetic note');
    assert(scoped.items.every(r=>r.kind==='document'&&r.state==='current'&&r.ref.sha256===signed.pointer.sha256));
    assert(scoped.items.some(r=>r.ref.fromLine===3&&r.ref.toLine===4));
    const detail=await api(f.knowledge+'project-search/reference',{reference:scoped.items.find(r=>r.ref.fromLine===3).ref},200);
    assert.equal(detail.usedForExecution,false);
    assert(detail.facts.join('\n').includes(offsets[0]));
    assert(detail.facts.join('\n').includes(offsets[1]));
    assert.deepEqual((await api(f.knowledge+'project-search',{query:'无此证据专用虚构字串'})).items,[]);
    const other='/api/v1/projects/'+(await api('/api/v1/projects',{name:'独立合成项目 · 不得串引用'},201)).id;
    assert.deepEqual((await api(other+'/knowledge/project-search',{query:proofQuery,kind:'document'})).items,[]);
    await raw(rangeUrl(other,signed.pointer),undefined,404);
    await raw(other+'/knowledge/evidence/resolve',{target:f.target},404);
    const earlier=await verifyParticipation(api,f);
    const forbidden=await raw(f.knowledge+'evidence/rows',{target:f.target,selection:[{...earlier.selected[1],row:4}]},400);
    assert(!forbidden.data.toString('utf8').includes('P003'));
    const tmp=directory(output,'playwright-project-knowledge',true);
    const env={SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec,
      PATH:path.join(process.env.SystemRoot,'System32'),TEMP:tmp,TMP:tmp};
    browser=await chromium.launch({executablePath:process.env.DP_CHROME||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,env,
      args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-pings',
        '--disable-default-apps','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context=await browser.newContext({serviceWorkers:'block',locale:'zh-CN',viewport:{width:1440,height:960}});
    await context.route('**/*',route=>{
      if(new URL(route.request().url()).origin===origin)return route.continue();
      external.push('blocked');return route.abort('blockedbyclient');
    });
    const page=await context.newPage();page.setDefaultTimeout(12000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('response',r=>{if(r.status()>=400)errors.push(r.status());});
    page.on('request',r=>{if(r.method()==='POST')browserPosts.push(new URL(r.url()).pathname);});
    const button=(name,zone=page)=>zone.getByRole('button',{name,exact:typeof name==='string'});
    async function shot(name){
      await page.evaluate(()=>document.fonts.ready);
      assert((await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth))<=1,'evidence view overflows');
      const png=await page.screenshot({animations:'disabled'});
      freshFile(output,'packaged-project-knowledge-'+name+'.png',png);
      return hash(png);
    }
    const base=origin+'/projects/'+f.p;
    await page.goto(base+'/knowledge?view=project-search');
    await page.getByLabel('搜索本项目',{exact:true}).fill(proofQuery);
    await button('查找证据').click();
    const results=page.getByTestId('project-search-results');
    await results.waitFor();
    const exactHit=results.locator('.ps-hit').filter({hasText:'第 3–4 行'});
    await exactHit.getByRole('button',{name:/查看引用.*蓝桥合成回款口径/}).click();
    const excerpt=page.getByTestId('exact-doc-range');
    await excerpt.waitFor();
    await excerpt.getByText(offsets[0],{exact:true}).waitFor();
    await excerpt.getByText(offsets[1],{exact:true}).waitFor();
    desktopSha=await shot('desktop');
    await page.goto(base+'/metrics?view=ratio&pane=saved&metric='+f.metric.definitionId);
    const archive=page.getByTestId('pr-library');
    await archive.waitFor();
    await page.getByLabel('回款率历史回执').selectOption(f.target.receiptId);
    await button('查看历史回执',archive).click();
    await button('查看依据',page.getByTestId('pr-proof')).click();
    const side=page.getByTestId('metric-evidence');
    await side.waitFor();
    await page.setViewportSize({width:390,height:844});
    await side.getByText('参与行',{exact:true}).click();
    await side.getByLabel('选择参与行').selectOption({index:1});
    await button('读取所选原文行',side).click();
    await side.getByTestId('evidence-record').first().waitFor();
    narrowSha=await shot('390');
    const allowed=new Set([f.project+'/open',...['project-search','project-search/reference','evidence/resolve','evidence/rows'].map(k=>f.knowledge+k)]);
    assert(browserPosts.every(u=>allowed.has(u)));
    for(const key of ['project-search','project-search/reference','evidence/resolve','evidence/rows'])assert(browserPosts.includes(f.knowledge+key));
    assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
    await browser.close();browser=null;
    const rev2=(await upload(signed.docs+'/'+signed.v1.id+'/revisions',docName,note2,{'if-match':'"'+signed.v1.generation+'"'},201)).document;
    assert.equal(rev2.latest.revision,2);
    const looked=(await api(linkUrl(f.project,f.metric))).items;
    assert.equal(looked.length,1);
    assert.equal(looked[0].status,'review-needed');
    assert.equal(looked[0].document.sha256,signed.pointer.sha256);
    assert.equal(looked[0].usedForExecution,false);
    const oldRange=JSON.parse((await raw(rangeUrl(f.project,signed.pointer))).data).data;
    assert.deepEqual(oldRange.lines,[{number:3,text:offsets[0]},{number:4,text:offsets[1]}]);
    const old=(await raw(signed.docs+'/'+signed.v1.id+'/revisions/1/original')).data;
    assert(old.equals(note1));
    const execute=await api(f.seed.archive+'/'+f.metric.definitionId+'/execute',{definitionHash:f.metric.definitionHash,requestId:randomUUID()},201);
    verifyRatioMath(execute.receipt.report);
    assert.deepEqual(execute.receipt.report,f.archived.trial);
    const frozen=await verifyParticipation(api,f);
    assert.deepEqual(frozen.rows,earlier.rows);
    const ready=await api(f.project+'/backups',{},201);
    const {data:backup}=await raw(f.project+'/backups/'+ready.id+'/download');
    snapshotSha=hash(backup);assert.equal(snapshotSha,ready.sha256);
    assertNoDocumentFiles(backup,signed.pointer,signed);
    const preview=JSON.parse((await raw(projectRoot+'/restores/preview',backup,200,{'content-type':'application/zip'})).data).data;
    assert.equal(preview.metricArtifacts.ratioDefinitions,1);
    assert.equal(preview.metricArtifacts.ratioReceipts,3);
    received=projectRoot+'/'+JSON.parse((await raw(projectRoot+'/restores',backup,201,{'content-type':'application/zip'})).data).data.project.id;
    await verifyMissingInNewProject(api,raw,received,f.project,signed.pointer,f);
    const localDb=new DatabaseSync(dbFile,{readOnly:true});
    try{
      assert.equal(localDb.prepare('SELECT count(*) AS n FROM metric_document_links WHERE project_id=?').get(f.p).n,1);
      assert.equal(localDb.prepare('SELECT count(*) AS n FROM metric_document_links WHERE project_id=?').get(received.split('/').at(-1)).n,0);
      assert.equal(localDb.prepare('SELECT count(*) AS n FROM metric_document_links WHERE project_id=?').get(other.split('/').at(-1)).n,0);
    }finally{localDb.close();}
    await stop();
    service=await launch(folder);
    const restarted=requestFactory(service);
    assert.equal((await restarted.api(linkUrl(f.project,f.metric))).items[0].status,'review-needed');
    await verifyParticipation(restarted.api,f);
  }finally{await browser?.close();await stop();}
  const snapshotAnnex=hash(readFileSync(annex)),snapshotDb=hash(readFileSync(dbFile));
  let completedCold=null;
  if(recoveryFolder){
    const target=under(recoveryFolder,'workspace'),capsule=under(output,'项目知识冷备');
    const exported=cli(folder,'create',workspace,capsule,'--local-sensitive');
    assert.equal(exported.schema,23);
    assert.equal(exported.includesLocalDocuments,false);
    const manifest=JSON.parse(readFileSync(under(capsule,'manifest.json'),'utf8'));
    assert(manifest.files.every(x=>!x.path.includes('knowledge-documents')&&!x.path.endsWith('library.sqlite')));
    const preview=cli(recoveryFolder,'rehearse-new',capsule,target,'--data-only');
    assert.equal(preview.activation,false);assert.equal(preview.canRestore,true);assert(!existsSync(target));
    const outputVerified=cli(recoveryFolder,'recover-new',capsule,target,'--data-only','--expect-manifest',preview.manifestSha256);
    assert.equal(outputVerified.schema,23);
    assert.deepEqual(outputVerified.coverage,preview.coverage);
    assert.deepEqual([outputVerified.activeApprovalsRestored,outputVerified.authorizationsRestored],[false,false]);
    assert(!existsSync(under(target,'knowledge-documents')));
    try{
      service=await launch(recoveryFolder);
      const {api,raw}=requestFactory(service);
      const copies=outputVerified.results.filter(r=>[f.p,received.split('/').at(-1)].includes(r.sourceProjectId));
      assert.equal(copies.length,2);
      assert.equal(outputVerified.coverage.evidence.ratioMetricDefinitions,2);
      assert.equal(outputVerified.coverage.evidence.ratioMetricReceipts,6);
      for(const row of copies)
        await verifyMissingInNewProject(api,raw,projectRoot+'/'+row.targetProjectId,f.project,signed.pointer,f);
      const checked=new DatabaseSync(under(target,'db/datapilot.db'),{readOnly:true});
      try{assert.equal(checked.prepare('SELECT count(*) AS n FROM metric_document_links').get().n,0);}
      finally{checked.close();}
    }finally{await stop();}
    completedCold=outputVerified.coverage;
  }
  assert.equal(hash(readFileSync(annex)),snapshotAnnex);
  assert.equal(hash(readFileSync(dbFile)),snapshotDb);
  const result={windowsLauncher:true,desktopSha,narrowSha,sourceReceiptRowsVerified:true,historyCoordinatesPreserved:true,
    storedResultUnchangedAfterDocumentRevision:true,requiresReviewOfDocumentOnly:true,crossProjectLeakage:0,
    noFalseCitationOnMissingArchive:true,linkAndRawDocumentNotRestored:true,openReadOnlyPostRequests:browserPosts.length,
    externalRequests:0,browserErrors:0,originalAnnexUnchangedByRecovery:true,archiveSha256:snapshotSha,cold:completedCold};
  freshFile(output,'packaged-project-knowledge.json',Buffer.from(JSON.stringify(result,null,2)+'\n'));
  return result;
}
