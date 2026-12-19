// Run only on an extracted DataPilot Windows bundle in a new synthetic workspace.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { seedCatalog } from './catalog-seed.mjs';
import { verifyRatioMath } from './ratio-seed.mjs';
import { docMime,docName,note1,rangeUrl,linkUrl } from './check-project-knowledge-isolated.mjs';
import { check,directory,freshFile,hash,under } from './isolated-tools.mjs';

export const sections=['overview','assets','relationships','metrics','history'];
export const wikiPath='knowledge/wiki-portable-v1.json';
export const referenceRule='合成项目唯一正文句子：季度复算按已确认元口径，说明不会授权工具。';
export const heldText='未选择的合成文档内容不应进入任何便携包。';
export const privateNote='未选择的合成概览备注不应被带入 ZIP。';
export const authoredNote='人工备注：复算核对了两份等额合同。保留正文范围及来源，数据口径须另行签认。';
const projects='/api/v1/projects';
export const pick=(wiki,section)=>wiki.pages.find(p=>p.section===section);
const name='按合同回款率 · 六月合成';
const req=()=>randomUUID();

export async function seedWiki(api,root){
  const base=await seedCatalog(api,root);
  const {p,project,group,pair,triple,result,c}=base,metrics=project+'/metrics/',knowledge=project+'/knowledge/';
  const dictionaries=(await api(knowledge.replace(/\/$/,''))).items;
  const relationship=(await api(project+'/relationships')).items.find(r=>r.id===triple.query.relationshipIds[1]);
  assert(relationship&&relationship.status==='confirmed');
  const field=(versionId,key)=>{
    const pin=dictionaries.find(f=>f.assetVersionId===versionId&&f.fieldKey===key);
    assert(pin&&pin.status==='confirmed');
    return {key,revision:pin.revision,knowledgeId:pin.confirmed.id};
  };
  const left=relationship.leftVersionId,right=relationship.rightVersionId;
  const query={rule:'pair-ratio-v1',relationId:relationship.id,leftVersionId:left,rightVersionId:right,
    contractKey:field(left,'col_contract_id'),contractAmount:field(left,'col_amount'),contractDate:field(left,'col_start_day'),
    group:field(left,'col_subject_id'),receiptKey:field(right,'col_contract_id'),receiptId:field(right,'col_receipt_id'),
    receiptAmount:field(right,'col_amount'),receiptDate:field(right,'col_paid_day'),
    from:'2026-06-01',asOf:'2026-06-30',noReceipts:'confirmed-zero'};
  const trial=verifyRatioMath(await api(metrics+'pair-ratio-check',query));
  const archive=metrics+'pair-ratio-definitions';
  const {definition}=await api(archive,{name,query,expectedFingerprint:trial.fingerprint,requestId:req()},201);
  const run=archive+'/'+definition.id+'/execute',action={definitionHash:definition.definitionHash,requestId:req()};
  const {receipt}=await api(run,action,201);
  assert.deepEqual(receipt.report,trial);
  const target={kind:'ratio',origin:'receipt',definitionId:definition.id,receiptId:receipt.summary.id,fingerprint:trial.fingerprint};
  const metric={kind:'ratio',definitionId:definition.id,definitionHash:definition.definitionHash,revision:null};
  const auditReceipt=metrics+'definitions/'+triple.id+'/receipts/'+result.items.find(x=>x.kind==='triple').latest.id;
  const source={kind:'field',assetId:c.assetId,versionId:c.versionId,fieldKey:'col_amount'};
  async function reSign(unit='万元'){
    const old=(await api(project+'/knowledge')).items.find(x=>x.assetId===c.assetId&&x.assetVersionId===c.versionId&&x.fieldKey===source.fieldKey);
    const v={assetId:c.assetId,assetVersionId:c.versionId,fieldKey:source.fieldKey},previousRevision=old.revision;
    const candidate=await api(knowledge+'candidates',{...v,expectedRevision:previousRevision,definition:'合成合同金额 '+unit,unit,
      sourceRef:'人工复核 · 新单位'});
    await api(knowledge+'decisions',{...v,expectedRevision:previousRevision+1,candidateId:candidate.candidates.at(-1).id,
      reason:'合成新签认，不自动转换单位'});
    return {from:old.confirmed.unit,to:unit,before:previousRevision,after:previousRevision+2};
  }
  return {base,p,project,group,pair,triple,metrics,knowledge,wiki:knowledge+'wiki',archive,run,target,metric,
    definition,trial,receipt,source,oldTriple:auditReceipt,reSign};
}

export async function seedWikiDocuments(api,upload,s) {
  const docs=s.knowledge+'documents';
  const firstBody=Buffer.from(note1.toString('utf8').replace('蓝桥规则：仅纳入本期生效合同。',referenceRule));
  const version1=(await upload(docs,docName,firstBody,{},201)).document;
  const pointer=(doc)=>({id:doc.id,revision:doc.latest.revision,sha256:doc.latest.sha256,fromLine:3,toLine:4});
  const attach=async(doc,reason)=>(await api(s.knowledge+'metric-doc-links',
    {metric:s.metric,document:pointer(doc),reason,confirm:true,requestId:req()},201)).link;
  const original=await attach(version1,'旧版只用于核对原条例');
  const version2Body=Buffer.from(firstBody.toString('utf8').replace('# 合同治理手册 · 合成','# 合同治理手册 · 仅修改标题'));
  const v2Name='蓝桥合成回款口径-修订标题.md';
  const version2=(await upload(docs+'/'+version1.id+'/revisions',v2Name,version2Body,{'if-match':'"'+version1.generation+'"'},201)).document;
  const updated=await attach(version2,'新版仅改标题，供人工核对');
  assert.notEqual(version2.latest.sha256,version1.latest.sha256);
  assert.equal(version2.latest.revision,2);
  assert.equal((await api(linkUrl(s.project,s.metric))).items.find(x=>x.id===original.id).status,'review-needed');
  const spare=(await upload(docs,'合成未选资料.txt',Buffer.from(heldText+'\n'),{},201)).document;
  const [previous,current]=[pointer(version1),pointer(version2)];
  const foreignReference={type:'document',id:spare.id,revision:1,sha256:spare.latest.sha256,fromLine:1,toLine:1};
  const refs=[{type:'document',...previous},{type:'document',...current},foreignReference];
  const selection={documents:[{id:current.id,revision:current.revision,sha256:current.sha256}],
    notePages:['metrics'],includeMetricLinks:true};
  return {docs,firstBody,version2Body,version1,version2,original,updated,previous,current,spare,refs,selection,v2Name};
}

export async function writeWikiNotes(api,s,pins) {
  const view=await api(s.wiki);
  assert.deepEqual(view.pages.map(p=>p.section),sections);
  assert.equal(view.usedForExecution,false);
  const page=pick(view,'metrics');
  assert.equal(page.revision,0);
  const created={section:'metrics',expectedRevision:0,requestId:req(),text:authoredNote,references:pins.refs};
  const r=await api(s.wiki+'/notes',created);
  assert.equal(r.page.revision,1);assert.equal(r.page.note.text,authoredNote);
  const replay=await api(s.wiki+'/notes',created);
  assert.equal(replay.replayed,true);
  assert.equal(replay.page.revision,1);
  const o=await api(s.wiki+'/notes',{section:'overview',expectedRevision:0,requestId:req(),text:privateNote,references:[]});
  assert.equal(o.page.revision,1);assert.equal(o.page.note.text,privateNote);
  const refreshed=await api(s.wiki+'/refresh',{section:'metrics',expectedRevision:1,requestId:req()});
  assert.equal(refreshed.page.note.text,authoredNote);assert.equal(refreshed.page.revision,2);
  const history=await api(s.wiki+'/history?section=metrics');
  assert.deepEqual(history.items.map(x=>[x.revision,x.reason,x.state]),[[2,'refresh','history'],[1,'note','history']]);
  return {created,refreshed};
}
export async function wikiValue(api,s,expected='28.89%'){
  const v=await api(s.wiki);
  const m=pick(v,'metrics');
  const fact=m.facts.find(i=>i.reference?.type==='metric'&&i.reference.kind==='ratio'&&i.reference.definitionId===s.metric.definitionId);
  assert(fact,'no original ratio reference in Wiki');
  assert.equal(fact.value,expected);
  const exact=await api(s.knowledge+'project-search/reference',{reference:fact.reference});
  assert.equal(exact.usedForExecution,false);
  assert.deepEqual(exact.item.ref,fact.reference);
  if(expected!==null){
    const target={...s.target,receiptId:fact.reference.receiptId,fingerprint:fact.reference.fingerprint};
    const basis=await api(s.knowledge+'evidence/resolve',{target});
    assert.equal(basis.summary.conclusion.split(' · ')[0],expected);
    assert.equal(basis.metric.definitionHash,s.metric.definitionHash);
    assert.equal(basis.usedForExecution,false);
    assert.equal(basis.inspectedRows,false);
  }
  return {m,fact,exact};
}
const impact=(s)=>s.knowledge+'impact/';
export async function verifyExactImpact(api,s,pins) {
  const doc={kind:'document',id:pins.previous.id,revision:pins.previous.revision,sha256:pins.previous.sha256};
  const d=await api(impact(s)+'used-by',{source:doc});
  assert(d.items.some(x=>x.metric.id===s.metric.definitionId&&x.action==='review-only'));
  assert(d.items.every(x=>x.action!=='recompute'));
  const up=await api(impact(s)+'upstream',{target:s.target});
  assert.equal(up.usedForExecution,false);
  const flatten=(node)=>[node,...node.children.flatMap(flatten)];
  const trail=flatten(up.tree);
  assert(trail.some(x=>x.kind==='receipt'&&x.relation==='execution'));
  assert(trail.some(x=>x.kind==='field'&&x.relation==='signed'));
  assert(trail.some(x=>x.kind==='document'&&x.relation==='history'||x.kind==='document'&&x.relation==='design'));
  const change=await s.reSign();
  assert.deepEqual([change.from,change.to],['元','万元']);
  const amounts=await api(impact(s)+'used-by',{source:s.source});
  assert.equal(amounts.usedForExecution,false);
  assert.deepEqual(amounts.items.filter(x=>x.action==='recompute').map(x=>x.metric.id).sort(),
    [s.pair.id,s.definition.id,s.triple.id].sort());
  assert(!amounts.items.some(x=>x.metric.id===s.group.id));
  const finalPrice=amounts.source.currentUnit??amounts.source.unit;
  assert.equal(finalPrice,'万元');
  const after=(await api(s.base.catalog)).items;
  assert.equal(after.find(x=>x.id===s.group.id).source,'valid');
  for(const id of [s.pair.id,s.definition.id,s.triple.id])
    assert(['drift','unavailable','conflict'].includes(after.find(x=>x.id===id).source));
  await wikiValue(api,s,null);
  return {affected:amounts.items.map(x=>({kind:x.metric.kind,id:x.metric.id,action:x.action})),unrelatedGroup:s.group.id,change};
}

const currentVersion=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
export function verifyPortableZip(bytes,s,pins,scope,version=currentVersion,schema=23) {
  const zip=new AdmZip(bytes),manifest=JSON.parse(zip.readAsText('manifest.json'));
  assert.equal(manifest.appVersion,version);
  assert.equal(manifest.schemaVersion,schema);
  assert.equal(manifest.projectId,s.p);
  const entry=manifest.wikiPortable;
  assert.equal(entry.path,wikiPath);
  assert.deepEqual(entry.counts,{documents:1,docVersions:1,notePages:1,metricLinks:2,missingDocumentLinks:1});
  const raw=zip.readFile(wikiPath);
  assert.equal(hash(raw),entry.sha256);assert.equal(raw.length,entry.sizeBytes);
  const w=JSON.parse(raw);
  assert.equal(w.originProjectId,s.p);
  assert.equal(w.documents.length,1);assert.equal(w.documents[0].id,pins.current.id);
  assert.equal(w.documents[0].revision,2);
  assert.equal(w.documents[0].sha256,pins.current.sha256);
  assert.equal(w.documents[0].filename,pins.v2Name);
  assert(Buffer.from(w.documents[0].bodyBase64,'base64').equals(pins.version2Body));
  assert(w.notes.notes.some(x=>x.section==='metrics'&&x.text===authoredNote));
  assert(w.notes.notes.every(x=>x.section==='metrics'&&x.text!==privateNote));
  assert.equal(w.links.length,2);
  assert.deepEqual(w.links.map(x=>x.document.sha256).sort(),[pins.previous.sha256,pins.current.sha256].sort());
  assert(!raw.includes(Buffer.from(heldText)));
  assert(!raw.includes(Buffer.from(pins.firstBody.toString('base64'))));
  assert(!raw.includes(Buffer.from(privateNote)));
  assert(zip.getEntries().every(x=>!x.entryName.includes('knowledge-documents/')&&!x.entryName.endsWith('library.sqlite')));
  if(scope==='wiki-portable'){
    assert.equal(manifest.scope,'wiki-portable');
    assert.equal(manifest.assets,undefined);
    assert.equal(manifest.metricArtifacts,undefined);
    assert.equal(manifest.knowledge,undefined);
    assert.deepEqual(manifest.files,[]);
  }else{
    assert(manifest.assets?.assets.length===3);
    assert(manifest.metricArtifacts?.counts.ratioDefinitions===1);
  }
  return {zip,manifest,payload:w};
}

export async function verifyPortableRestore(api,raw,project,s,pins,withAssets) {
  const knowledge=project+'/knowledge/',p=project.split('/').at(-1);
  assert.notEqual(project,s.project);
  const history=await api(knowledge+'wiki-portable/history');
  assert.equal(history.originProjectId,s.p);
  assert.deepEqual(history.documents.map(x=>x.source),pins.selection.documents);
  const [mapped]=history.documents;
  assert.notEqual(mapped.target.id,mapped.source.id);
  assert.equal(mapped.target.revision,1);
  assert.equal(mapped.target.sha256,pins.current.sha256);
  const docs=(await api(knowledge+'documents')).documents;
  assert.equal(docs.length,1);
  assert.equal(docs[0].id,mapped.target.id);
  assert.deepEqual(docs[0].revisions.map(x=>x.sha256),[pins.current.sha256]);
  assert.equal(docs[0].latest.filename,pins.v2Name);
  const line=await api(rangeUrl(project,{...mapped.target,fromLine:3,toLine:4}));
  assert.equal(line.lines[0].text,referenceRule);
  const copied=await raw(knowledge+'documents/'+mapped.target.id+'/revisions/1/original');
  assert(copied.equals(pins.version2Body));
  await raw(rangeUrl(project,pins.previous),undefined,404);
  const links=history.links;
  assert.equal(links.length,2);
  const old=links.find(x=>x.document.revision===1),modern=links.find(x=>x.document.revision===2);
  assert.equal(old.status,'missing');assert.equal(old.target,undefined);
  assert.equal(modern.status,'restored');
  assert.deepEqual(modern.target,{...mapped.target,fromLine:3,toLine:4});
  const wiki=await api(knowledge+'wiki');
  const note=pick(wiki,'metrics').note;
  assert.equal(note.text,authoredNote);
  assert.equal(note.importedFrom.projectId,s.p);
  assert.equal(pick(wiki,'metrics').revision,1);
  assert.equal(pick(wiki,'overview').note.text,'');
  const references=note.references;
  assert.equal(references.length,3);
  const good=references.find(x=>x.reference.sha256===pins.current.sha256);
  assert.equal(good.status,'historical');assert.equal(good.projectId,p); // migrated document is archived, not current authority
  assert.deepEqual(good.reference,{type:'document',...mapped.target,fromLine:3,toLine:4});
  for(const missing of references.filter(x=>x.reference.sha256!==pins.current.sha256)){
    assert.equal(missing.status,'missing');assert.equal(missing.projectId,s.p);
  }
  assert.deepEqual((await api(project+'/metrics/pair-ratio-definitions')).items,[]);
  assert.deepEqual((await api(project+'/metrics/pair-definitions')).items,[]);
  if(withAssets){
    assert.equal((await api(project+'/assets')).total,3);
    const migrated=(await api(project+'/backup-metric-artifacts')).items.find(x=>x.kind==='ratio');
    assert(migrated);
    const original=migrated.receipts.find(x=>x.id===s.receipt.summary.id);
    const body=await raw(project+'/backup-metric-artifacts/'+migrated.id+'/receipts/'+original.id+'/download');
    assert(body.equals(Buffer.from(JSON.stringify(s.receipt.report))));
  }else{
    assert.equal((await api(project+'/assets')).total,0);
    assert.deepEqual((await api(project+'/backup-metric-artifacts')).items,[]);
  }
  return {history,note};
}

function requestFactory(service) {
  const origin='http://127.0.0.1:'+service.port,api=service.api;
  async function raw(url,payload,status=200,headers={}) {
    assert(url.startsWith('/api/v1/')&&!/[\r\n]/.test(url));
    const bytes=payload===undefined?undefined:Buffer.isBuffer(payload)?payload:Buffer.from(JSON.stringify(payload));
    const r=await fetch(origin+url,{method:bytes?'POST':'GET',redirect:'error',body:bytes,signal:AbortSignal.timeout(18000),
      headers:bytes?{'content-type':Buffer.isBuffer(payload)?'application/octet-stream':'application/json','idempotency-key':req(),...headers}:headers});
    const returned=Buffer.from(await r.arrayBuffer());
    assert.equal(r.status,status,url+' '+(r.ok?'':returned.toString('utf8',0,260)));
    return returned;
  }
  const upload=async(url,filename,body,extra={},status=201)=>
    JSON.parse(await raw(url,body,status,{'content-type':docMime,'x-datapilot-file-name':encodeURIComponent(filename),...extra})).data;
  return {api,raw,upload,origin};
}

export async function verifyProjectWikiPackage(folder){
  const {launch}=await import('./check-isolated.mjs'),{chromium}=await import('playwright');
  check(folder,true);assert(!existsSync(under(folder,'workspace')));
  const output=path.dirname(folder),tmp=directory(output,'playwright-wiki',true),workspace=under(folder,'workspace');
  let server,browser,s,pins,portable,complete,desktopSha,narrowSha,affected;
  const errors=[],external=[],writes=[];
  const stop=async()=>{const live=server;server=null;await live?.stop();};
  try{
    server=await launch(folder);
    const {api,raw,upload,origin}=requestFactory(server);
    s=await seedWiki(api,folder);
    const before=await wikiValue(api,s);
    assert.equal(before.fact.value,'28.89%');
    pins=await seedWikiDocuments(api,upload,s);
    assert.equal((await wikiValue(api,s)).fact.value,'28.89%');
    const cached=await api(s.archive+'/'+s.metric.definitionId+'/receipts/'+s.target.receiptId);
    assert.deepEqual(cached.receipt,s.receipt);
    await writeWikiNotes(api,s,pins);

    const env={SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec,
      PATH:path.join(process.env.SystemRoot,'System32'),TEMP:tmp,TMP:tmp};
    browser=await chromium.launch({executablePath:process.env.DP_CHROME||'C:/Program Files/Google/Chrome/Application/chrome.exe',
      headless:true,env,args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-pings',
        '--disable-default-apps','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context=await browser.newContext({locale:'zh-CN',serviceWorkers:'block',viewport:{width:1440,height:960}});
    await context.route('**/*',r=>{
      if(new URL(r.request().url()).origin===origin)return r.continue();
      external.push('blocked');return r.abort('blockedbyclient');
    });
    const page=await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('response',r=>{if(r.status()>=400)errors.push(r.status());});
    page.on('request',r=>{if(r.method()==='POST')writes.push(new URL(r.url()).pathname);});
    await page.goto(origin+'/projects/'+s.p+'/knowledge?view=wiki');
    const wiki=page.getByTestId('project-wiki');
    await wiki.waitFor();
    await wiki.getByRole('tab',{name:'指标说明',exact:true}).click();
    await wiki.getByText('28.89%',{exact:true}).waitFor();
    await wiki.getByLabel('备注内容',{exact:true}).waitFor();
    assert.equal(await wiki.getByLabel('备注内容',{exact:true}).inputValue(),authoredNote);
    async function shot(tag){
      await page.evaluate(()=>document.fonts.ready);
      assert((await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth))<=1,'wiki view overflows');
      const png=await page.screenshot({animations:'disabled'});
      freshFile(output,'packaged-project-wiki-'+tag+'.png',png);
      return hash(png);
    }
    desktopSha=await shot('1440');
    await page.setViewportSize({width:390,height:844});
    await wiki.locator('.wk-fact').filter({hasText:'28.89%'}).getByRole('button',{name:/核对依据/}).click();
    await page.getByRole('dialog',{name:'核对项目引用'}).getByRole('button',{name:'查看依据',exact:true}).click();
    await page.getByTestId('metric-evidence').waitFor();
    await page.getByTestId('metric-evidence').getByText(/28\.89%/).first().waitFor();
    narrowSha=await shot('390');
    await page.getByRole('dialog',{name:'计算与业务依据'}).getByRole('button',{name:'关闭依据',exact:true}).click();
    await page.getByRole('button',{name:'返回 Wiki',exact:true}).click();
    await wiki.getByLabel('备注内容',{exact:true}).waitFor();
    assert.equal(await wiki.getByLabel('备注内容',{exact:true}).inputValue(),authoredNote);
    assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
    const allowed=[s.project+'/open',s.knowledge+'project-search/reference',s.knowledge+'evidence/resolve'];
    assert(writes.every(w=>allowed.includes(w)));
    await browser.close();browser=null;

    async function migrate(scope,withAssets) {
      const created=await api(s.project+'/backups?scope='+scope,{wiki:pins.selection},201);
      const bytes=await raw(s.project+'/backups/'+created.id+'/download');
      assert.equal(hash(bytes),created.sha256);verifyPortableZip(bytes,s,pins,scope);
      const envelope={'content-type':'application/zip'};
      const seen=JSON.parse(await raw(projects+'/restores/preview',bytes,200,envelope)).data;
      assert.deepEqual(seen.wikiPortable,{documents:1,docVersions:1,notePages:1,metricLinks:2,missingDocumentLinks:1});
      const made=JSON.parse(await raw(projects+'/restores',bytes,201,envelope)).data;
      const project=projects+'/'+made.project.id;
      const data=await verifyPortableRestore(api,raw,project,s,pins,withAssets);
      return {bytes:created.sizeBytes,sha256:created.sha256,project,data};
    }
    portable=await migrate('wiki-portable',false);
    complete=await migrate('project',true);
    assert.notEqual(portable.data.history.documents[0].target.id,complete.data.history.documents[0].target.id);
    const saved=await api(s.run,{definitionHash:s.definition.definitionHash,requestId:req()},201);
    assert.deepEqual(saved.receipt.report,s.trial);
    affected=await verifyExactImpact(api,s,pins);
    const blocked=await api(s.run,{definitionHash:s.definition.definitionHash,requestId:req()},409);
    assert.equal(blocked.error.code,'CONFLICT');
    const localDb=new DatabaseSync(under(workspace,'db/datapilot.db'),{readOnly:true});
    try{
      for(const target of [portable.project,complete.project]){
        const pid=target.split('/').at(-1);
        assert.equal(localDb.prepare('SELECT count(*) AS n FROM metric_document_links WHERE project_id=?').get(pid).n,0);
        assert.equal(localDb.prepare('SELECT count(*) AS n FROM permission_grants WHERE project_id=?').get(pid).n,0);
      }
    }finally{localDb.close();}
    await stop();server=await launch(folder);
    const after=requestFactory(server);
    assert.equal(pick(await after.api(s.wiki),'metrics').note.text,authoredNote);
    await verifyPortableRestore(after.api,after.raw,portable.project,s,pins,false);
    await verifyPortableRestore(after.api,after.raw,complete.project,s,pins,true);
  }finally{await browser?.close();await stop();}
  const result={windowsLauncher:true,desktopSha,narrowSha,sections,sourceReceiptValue:'28.89%',exactEvidence:true,
    oldTitleChangeDoesNotInvalidate:true,affected,notesPreservedAcrossRefresh:true,restarted:true,externalRequests:0,browserErrors:0,
    portable:{bytes:portable.bytes,sha256:portable.sha256,counts:{documents:1,docVersions:1,notePages:1,missingDocumentLinks:1,metricLinks:2}},
    complete:{bytes:complete.bytes,sha256:complete.sha256,assets:3},activation:false};
  freshFile(output,'packaged-project-wiki.json',Buffer.from(JSON.stringify(result,null,2)+'\n'));
  return result;
}
