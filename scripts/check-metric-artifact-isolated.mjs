// Build-time regression. This file is never added to the distributed application.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { request } from 'node:http';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { chromium } from 'playwright';
import { seedCatalog } from './catalog-seed.mjs';
import { check, freshFile, hash, under } from './isolated-tools.mjs';

const counts={groupDefinitions:2,groupReceipts:1,pairDefinitions:1,pairReceipts:2};
const zipPath='history/metric-artifacts/';
const projects='/api/v1/projects/';
const json=x=>Buffer.from(JSON.stringify(x));

/** Real signed synthetic fixtures, shared by API regressions and the extracted Windows build. */
export async function seedMetricHistory(api,dir) {
  const {p,project,group,pair,triple,result,catalog,change}=await seedCatalog(api,dir);
  const metrics=project+'/metrics/';
  const ref=metrics+'definitions/'+triple.id+'/receipts/'+result.items.find(x=>x.kind==='triple').latest.id;
  const confirm=()=>({expectedFingerprint:triple.expectedFingerprint,requestId:randomUUID(),confirm:true,reason:'合成数据迁移前核查'});
  const review=await api(ref+'/review',confirm(),201);
  const {publication}=await api(ref+'/publish',{...confirm(),expectedReviewHash:review.receipt.review.reviewHash},201);
  assert.equal(publication.current,true);
  const pairs=metrics+'pair-definitions/'+pair.id,groups=metrics+'group-definitions/'+group.id;
  await api(pairs+'/execute',{requestId:randomUUID(),definitionHash:pair.definitionHash},201);
  const saved=await api(groups),logged=(await api(metrics+'pair-definitions')).items[0];
  assert.deepEqual(saved.versions.map(v=>v.revision),[2,1]);
  assert.equal(saved.receipts.length,1);
  const groupProof=(await api(groups+'/receipts/'+saved.receipts[0].id)).receipt;
  const pairProofs=[];
  for(const r of logged.receipts)pairProofs.push((await api(pairs+'/receipts/'+r.id)).receipt);
  assert.equal(pairProofs.length,2);
  assert.notEqual(pairProofs[0].summary.auditId,pairProofs[1].summary.auditId);
  assert.notEqual(pairProofs[0].summary.receiptHash,pairProofs[1].summary.receiptHash);
  assert.deepEqual(pairProofs[0].report.rows.map(r=>r.sumYuan),['150.00',null,'30.00']);
  assert.deepEqual(pairProofs[0].report.trace.map(r=>r.details.length),[2,0,2]);
  assert.deepEqual(pairProofs[1].report.trace,pairProofs[0].report.trace);
  await change();
  const old=await api(catalog);
  assert.deepEqual(old.items.map(r=>r.source),['valid','drift','drift']);
  assert.equal((await api(ref)).receipt.current,false);
  assert.equal(old.counts.assistant,0);
  return {p,project,pair,group,groups:saved.versions,groupProof,pairProofs,publication,old};
}

/** Check the actual archive entries rather than trusting HTTP counters. */
export function verifyMetricZip(bytes,seed) {
  const zip=new AdmZip(bytes),manifest=JSON.parse(zip.readAsText('manifest.json'));
  const desc=manifest.metricArtifacts;
  assert.deepEqual(desc.counts,counts);
  assert.equal(desc.path,zipPath+'index.json');
  assert.equal(desc.objectCount,6);
  const data=zip.readFile(desc.path);
  assert.equal(data.length,desc.sizeBytes);assert.equal(hash(data),desc.sha256);
  const index=JSON.parse(data);
  assert.equal(index.projectId,manifest.projectId);assert.equal(index.formatVersion,1);
  assert.equal(index.items.length,3);
  const objects=new Map();
  for(const item of index.items){
    assert.equal(item.origin.projectId,seed.p);
    assert.match(item.id,/^[a-f0-9]{64}$/);
    const original=item.kind==='group'?seed.groups.find(d=>d.revision===item.revision):seed.pair;
    assert.equal(item.origin.definitionId,original.id);
    assert.equal(item.origin.definitionHash,original.definitionHash);
    assert.equal(item.origin.createdAt,original.createdAt);
    assert.ok(item.origin.audit.id&&item.origin.audit.at);
    const expected=json(original);
    assert.equal(hash(expected),item.definition.sha256);
    assert.equal(expected.length,item.definition.sizeBytes);
    objects.set(hash(expected),expected);
    const receipts=item.kind==='pair'?seed.pairProofs:item.revision===2?[seed.groupProof]:[];
    assert.equal(item.receipts.length,receipts.length);
    for(const proof of receipts){
      const meta=proof.summary??proof,receipt=item.receipts.find(r=>r.id===meta.id);
      assert.equal(receipt.createdAt,meta.createdAt);
      assert.equal(receipt.fingerprint,meta.fingerprint);
      assert.equal(receipt.receiptHash,meta.receiptHash??null);
      assert.ok(receipt.audit.id&&receipt.audit.at);
      if(proof.summary)assert.equal(receipt.audit.id,meta.auditId);
      const raw=json(proof.report);
      assert.equal(hash(raw),receipt.sha256);assert.equal(raw.length,receipt.sizeBytes);
      objects.set(hash(raw),raw);
    }
  }
  assert.equal(objects.size,6);
  const entries=zip.getEntries().filter(e=>e.entryName.startsWith(zipPath+'objects/'));
  assert.equal(entries.length,objects.size);
  let total=0;
  for(const [digest,expected] of objects){
    const body=zip.readFile(zipPath+'objects/'+digest+'.json');
    assert.ok(body?.equals(expected),'archived definition or report bytes differ');
    assert.doesNotMatch(body.toString(),/"(?:token|requestId|password|actorId|permissionGrants|credentials)"\s*:/i);
    total+=body.length;
  }
  assert.equal(desc.totalBytes,total);
  return {index,objects};
}

export async function verifyReadOnlyCopy(api,raw,target,seed,proof) {
  assert.notEqual(seed.p,target);
  const base=projects+target,root=base+'/backup-metric-artifacts';
  const items=(await api(root)).items;
  assert.equal(items.length,3);
  for(const item of items){
    const original=proof.index.items.find(i=>i.id===item.id);
    assert.deepEqual(item.origin,original.origin);
    assert.deepEqual(item.definition,original.definition);
    assert.deepEqual(item.receipts,original.receipts);
    assert.equal(item.mapped.length,item.origin.inputs.length);
    for(const [i,m] of item.mapped.entries()){
      assert.notEqual(m.assetId,item.origin.inputs[i].assetId);
      assert.notEqual(m.versionId,item.origin.inputs[i].versionId);
      assert.equal(m.contentHash,item.origin.inputs[i].contentHash);
      assert.equal(m.schemaHash,item.origin.inputs[i].schemaHash);
    }
    const url=root+'/'+item.id,detail=await api(url);
    assert.equal(detail.readOnly,true);
    assert.deepEqual(detail.derived,[]);
    assert.deepEqual(detail.item,item);
    assert.deepEqual(detail.definition,JSON.parse(proof.objects.get(item.definition.sha256)));
    assert((await raw(url+'/download')).equals(proof.objects.get(item.definition.sha256)));
    for(const r of item.receipts)
      assert((await raw(url+'/receipts/'+r.id+'/download')).equals(proof.objects.get(r.sha256)));
  }
  const summary=await api(base+'/metrics/catalog');
  assert.deepEqual(summary.counts,{definitions:0,versions:0,receipts:0,history:4,assistant:0,group:0,pair:0,triple:0});
  assert(summary.items.every(r=>r.archive==='foreign'&&!r.assistant));
  for(const path of ['group-definitions','pair-definitions','definitions','publications'])
    assert.deepEqual((await api(base+'/metrics/'+path)).items,[]);
  const pub=(await api(base+'/backup-history')).items;
  assert.equal(pub.length,1);
  assert.equal(pub[0].sourceProjectId,seed.p);
  assert.equal(pub[0].publicationHash,seed.publication.publicationHash);
  return items;
}

function binary(port,url,payload,status=200) {
  assert(Number.isInteger(port)&&port>0&&port<65536&&url.startsWith('/api/v1/projects/'));
  return new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port,path:url,method:payload?'POST':'GET',agent:false,
      headers:payload?{'content-type':'application/zip','content-length':payload.length,'idempotency-key':randomUUID()}:{},
      signal:AbortSignal.timeout(15000)},res=>{
      const chunks=[];res.on('data',b=>chunks.push(b));res.on('error',reject);
      res.on('end',()=>{
        const body=Buffer.concat(chunks);
        if(res.statusCode!==status)reject(Error(url+' '+res.statusCode+' '+body.toString('utf8',0,260)));
        else resolve(body);
      });
    });
    req.on('error',reject);req.end(payload);
  });
}

function cli(dir,...args) {
  const child=spawnSync(process.execPath,[under(dir,'cold-backup.mjs'),...args],
    {windowsHide:true,timeout:40000,encoding:'utf8'});
  assert.equal(child.status,0,(child.stderr||child.error?.message||'').slice(-650));
  return JSON.parse(child.stdout);
}
function unchanged(db,seed) {
  const original=new DatabaseSync(db,{readOnly:true});
  try {
    const group=original.prepare('SELECT report_json FROM group_metric_receipts WHERE project_id=? AND id=?');
    const pair=original.prepare('SELECT report_json FROM pair_metric_receipts WHERE project_id=? AND id=?');
    assert.equal(group.get(seed.p,seed.groupProof.id).report_json,JSON.stringify(seed.groupProof.report));
    for(const r of seed.pairProofs)assert.equal(pair.get(seed.p,r.summary.id).report_json,JSON.stringify(r.report));
  } finally {original.close();}
}


async function browserArchive(service,output,project,item) {
  const tmp=under(output,'isolated-metric-artifact-browser');mkdirSync(tmp);check(tmp,true);
  const origin='http://127.0.0.1:'+service.port,blocked=[],errors=[];
  const env={SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec,
    PATH:path.join(process.env.SystemRoot,'System32'),TEMP:tmp,TMP:tmp};
  const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,env,
    args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-pings','--disable-default-apps',
      '--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  try{
    const context=await browser.newContext({locale:'zh-CN',serviceWorkers:'block',viewport:{width:1440,height:960}});
    await context.route('**/*',r=>{
      if(new URL(r.request().url()).origin===origin)return r.continue();
      blocked.push('external');return r.abort('blockedbyclient');
    });
    const page=await context.newPage();page.setDefaultTimeout(10000);
    page.on('pageerror',e=>errors.push(e.name));
    page.on('response',r=>{if(r.status()>=400)errors.push(r.status());});
    await page.goto(origin+'/projects/'+project+'/backups#metric-history-'+item.id);
    const panel=page.getByTestId('metric-artifacts');
    const detail=panel.getByTestId('am-detail');
    await detail.waitFor();assert((await detail.innerText()).includes(item.name));
    await panel.getByRole('button',{name:'查看原回执',exact:true}).press('Enter');
    const receipt=panel.getByTestId('am-report');
    await receipt.waitFor();assert((await receipt.innerText()).includes('150.00'));
    await receipt.getByText('来源行',{exact:true}).first().click();
    assert((await receipt.innerText()).includes('1 / 2'));
    const shot=async(n,element)=>{
      await element.scrollIntoViewIfNeeded();await page.evaluate(()=>document.fonts.ready);
      assert((await page.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
        ...Array.from(document.querySelectorAll('.workspace-scroll,.am-card,.am-report'),x=>x.scrollWidth-x.clientWidth))))<=1);
      freshFile(output,'packaged-metric-artifacts-'+n+'.png',await page.screenshot({animations:'disabled'}));
    };
    await shot('1440',receipt);
    await page.setViewportSize({width:390,height:844});await shot('390',detail);
    assert.deepEqual(errors,[]);assert.deepEqual(blocked,[]);
    return {viewport:[1440,390],originalRowsChecked:true,scriptErrors:0,externalRequests:0};
  }finally{await browser.close();}
}

export async function verifyMetricArtifactsPackage(dir,recoveryBundle) {
  const {launch}=await import('./check-isolated.mjs');
  assert.equal(path.dirname(dir),path.dirname(recoveryBundle));
  for(const x of [dir,recoveryBundle]){check(x,true);assert(!existsSync(under(x,'workspace')));}
  const output=path.dirname(dir),source=under(dir,'workspace'),target=under(recoveryBundle,'workspace');
  const capsule=under(output,'指标证据冷备'),sourceDb=under(source,'db/datapilot.db');
  let service,proof,seed,copyId,zipHash,browser;
  const raw=(url,payload,expected)=>binary(service.port,url,payload,expected);
  const zipFor=async(project)=>{
    const task=await service.api(project+'/backups',{},201);
    const bytes=await raw(project+'/backups/'+task.id+'/download');
    assert.equal(hash(bytes),task.sha256);
    return bytes;
  };
  try {
    service=await launch(dir);
    seed=await seedMetricHistory(service.api,dir);
    const bytes=await zipFor(seed.project);
    zipHash=hash(bytes);proof=verifyMetricZip(bytes,seed);
    const preview=JSON.parse(await raw(projects+'restores/preview',bytes)).data;
    assert.deepEqual(preview.metricArtifacts,counts);
    copyId=JSON.parse(await raw(projects+'restores',bytes,201)).data.project.id;
    await verifyReadOnlyCopy(service.api,raw,copyId,seed,proof);
    assert.deepEqual(await service.api(seed.project+'/metrics/catalog'),seed.old);
    const damaged=new AdmZip(bytes);
    damaged.deleteFile(zipPath+'objects/'+proof.index.items[0].definition.sha256+'.json');
    await raw(projects+'restores/preview',damaged.toBuffer(),400);
    assert.equal((await service.api('/api/v1/projects')).items.length,2);
    const again=verifyMetricZip(await zipFor(projects+copyId),seed);
    assert.deepEqual(again.objects,proof.objects);
    const active=service;service=null;await active.stop();
    service=await launch(dir);
    const items=await verifyReadOnlyCopy(service.api,raw,copyId,seed,proof);
    browser=await browserArchive(service,output,copyId,items.find(x=>x.kind==='pair'));
  } finally {await service?.stop();service=null;}
  unchanged(sourceDb,seed);
  const before=hash(readFileSync(sourceDb));
  const cold=cli(dir,'create',source,capsule,'--local-sensitive');
  const trial=cli(recoveryBundle,'rehearse-new',capsule,target,'--data-only');
  assert.equal(trial.manifestSha256,cold.manifestSha256);
  assert.equal(trial.activation,false);assert.equal(existsSync(target),false);
  const restored=cli(recoveryBundle,'recover-new',capsule,target,'--data-only','--expect-manifest',trial.manifestSha256);
  assert.deepEqual(restored.coverage,trial.coverage);
  assert.deepEqual([restored.tasksRestored,restored.activeApprovalsRestored,restored.authorizationsRestored],[false,false,false]);
  const cover=restored.coverage.evidence;
  assert.equal(cover.groupMetricDefinitions,4);assert.equal(cover.groupMetricReceipts,2);
  assert.equal(cover.pairMetricDefinitions,2);assert.equal(cover.pairMetricReceipts,4);
  assert.equal(cover.metricPublications,2);assert.equal(cover.metricVerifications,2);
  assert.equal(restored.results.length,2);
  const ids=restored.results.map(x=>x.sourceProjectId).sort();
  assert.deepEqual(ids,[seed.p,copyId].sort());
  try {
    service=await launch(recoveryBundle);
    for(const row of restored.results){
      const targetId=row.targetProjectId;
      const artifacts=await verifyReadOnlyCopy(service.api,raw,targetId,seed,proof);
      assert.equal(artifacts.length,3);
      assert.deepEqual((await service.api(projects+targetId+'/relationships')).items,[]);
      const again=verifyMetricZip(await zipFor(projects+targetId),seed);
      assert.deepEqual(again.objects,proof.objects);
    }
  } finally {await service?.stop();}
  assert.equal(hash(readFileSync(sourceDb)),before);
  const result={windowsLauncher:true,restart:true,counts,originalZipSha256:zipHash,
    archivedObjectHashes:[...proof.objects.keys()].sort(),originalReportBytesMatched:true,
    signedSourceChanged:true,missingObjectRefused:true,readOnly:true,originalWorkspaceHashUnchanged:true,
    historyReexportedWithoutDuplication:true,oldAuthorizationsRestored:false,cold:restored.coverage,browser};
  freshFile(output,'packaged-metric-artifacts.json',Buffer.from(JSON.stringify(result,null,2)+'\n'));
  return result;
}
