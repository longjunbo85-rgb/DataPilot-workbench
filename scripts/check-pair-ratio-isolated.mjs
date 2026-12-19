// Isolated verification only. Never bundled in the application.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { seedRatio, verifyRatioMath } from './ratio-seed.mjs';
import { check, directory, freshFile, hash, under } from './isolated-tools.mjs';

const json=x=>Buffer.from(JSON.stringify(x));
const extension='history/metric-artifacts/';
const counts={groupDefinitions:0,groupReceipts:0,pairDefinitions:0,pairReceipts:0,ratioDefinitions:1,ratioReceipts:2};

export function verifyRatioZip(bytes,seed,saved,schema=23) {
  const zip=new AdmZip(bytes),manifest=JSON.parse(zip.readAsText('manifest.json')),desc=manifest.metricArtifacts;
  assert.equal(manifest.schemaVersion,schema);
  assert.deepEqual(desc.counts,counts);
  assert.equal(desc.path,extension+'index.json');
  const raw=zip.readFile(desc.path);
  assert.equal(hash(raw),desc.sha256);
  assert.equal(raw.length,desc.sizeBytes);
  const index=JSON.parse(raw);
  assert.equal(index.projectId,manifest.projectId);
  assert.equal(index.formatVersion,1);
  assert.equal(index.items.length,1);
  const [item]=index.items,{definition,receipts}=saved;
  assert.equal(item.kind,'ratio');
  assert.equal(item.revision,null);
  assert.equal(item.origin.projectId,seed.p);
  assert.equal(item.origin.definitionId,definition.id);
  assert.equal(item.origin.definitionHash,definition.definitionHash);
  assert.equal(item.origin.createdAt,definition.createdAt);
  assert.equal(item.origin.rule,'pair-ratio-v1');
  assert.ok(item.origin.audit.id&&item.origin.audit.at);
  assert.equal(item.receipts.length,2);
  const objects=new Map();
  function verify(desc,expected) {
    assert.equal(desc.sizeBytes,expected.length);
    assert.equal(desc.sha256,hash(expected));
    assert(zip.readFile(extension+'objects/'+desc.sha256+'.json').equals(expected));
    objects.set(desc.sha256,expected);
  }
  verify(item.definition,json(definition));
  for(const body of receipts){
    const r=item.receipts.find(x=>x.id===body.summary.id);
    assert.equal(r.audit.id,body.summary.auditId);
    assert.equal(r.createdAt,body.summary.createdAt);
    assert.equal(r.fingerprint,body.summary.fingerprint);
    assert.equal(r.receiptHash,body.summary.receiptHash);
    assert.equal(r.coverageComplete,body.summary.coverageComplete);
    assert.equal(r.coverageComplete,body.report.coverageComplete);
    verify(r,json(body.report));
  }
  // Different receipt/audit IDs refer to the same immutable report payload.
  assert.equal(item.receipts[0].sha256,item.receipts[1].sha256);
  assert.notEqual(item.receipts[0].audit.id,item.receipts[1].audit.id);
  assert.notEqual(item.receipts[0].receiptHash,item.receipts[1].receiptHash);
  assert.equal(desc.objectCount,objects.size);
  assert.equal(desc.totalBytes,[...objects.values()].reduce((n,v)=>n+v.length,0));
  const entries=zip.getEntries().filter(e=>e.entryName.startsWith(extension+'objects/'));
  assert.equal(entries.length,objects.size);
  assert.equal(objects.size,2);
  return {index,item,objects};
}

export async function verifyRatioReadOnly(api,raw,project,seed,saved,proof) {
  const endpoint=project+'/backup-metric-artifacts';
  assert.notEqual(project,seed.project);
  const {items}=await api(endpoint);
  assert.equal(items.length,1);
  const [item]=items;
  assert.equal(item.id,proof.item.id);
  assert.deepEqual(item.origin,proof.item.origin);
  assert.deepEqual(item.definition,proof.item.definition);
  assert.deepEqual(item.receipts,proof.item.receipts);
  assert.equal(item.mapped.length,2);
  for(const [i,pin] of item.mapped.entries()) {
    assert.notEqual(pin.assetId,item.origin.inputs[i].assetId);
    assert.notEqual(pin.versionId,item.origin.inputs[i].versionId);
    assert.equal(pin.contentHash,item.origin.inputs[i].contentHash);
    assert.equal(pin.schemaHash,item.origin.inputs[i].schemaHash);
    assert.deepEqual(pin.fields,item.origin.inputs[i].fields);
  }
  const url=endpoint+'/'+item.id,detail=await api(url);
  assert.deepEqual(detail.item,item);
  assert.equal(detail.readOnly,true);
  assert.deepEqual(detail.derived,[]);
  assert.deepEqual(detail.definition,saved.definition);
  assert((await raw(url+'/download')).equals(proof.objects.get(item.definition.sha256)));
  for(const x of item.receipts)
    assert((await raw(url+'/receipts/'+x.id+'/download')).equals(proof.objects.get(x.sha256)));
  const metrics=project+'/metrics/';
  assert.deepEqual(await api(metrics+'pair-ratio-definitions'),{items:[]});
  assert.deepEqual(await api(metrics+'pair-definitions'),{items:[]});
  assert.deepEqual((await api(metrics+'group-definitions')).items,[]);
  const catalog=await api(metrics+'catalog');
  assert.equal(catalog.counts.definitions,0);assert.equal(catalog.counts.receipts,0);
  assert.equal(catalog.counts.history,1);assert.equal(catalog.counts.assistant,0);
  assert.equal(catalog.items[0].kind,'history');
  assert.equal(catalog.items[0].archive,'foreign');
  return item;
}

function coldCli(dir,...args){
  const child=spawnSync(process.execPath,[under(dir,'cold-backup.mjs'),...args],{windowsHide:true,timeout:40000,encoding:'utf8'});
  assert.equal(child.status,0,(child.stderr||child.error?.message||'').slice(-650));
  return JSON.parse(child.stdout);
}
function inactive(dbFile,project) {
  const db=new DatabaseSync(dbFile,{readOnly:true});
  try{
    const id=project.split('/').at(-1);
    for(const t of ['pair_ratio_definitions','pair_ratio_receipts','pair_metric_definitions','pair_metric_receipts',
      'group_metric_definitions','group_metric_receipts','permission_grants','tasks','metric_local_publications'])
      assert.equal(db.prepare('SELECT count(*) AS n FROM '+t+' WHERE project_id=?').get(id).n,0,t);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{db.close();}
}
function assetState(dbFile,project) {
  const db=new DatabaseSync(dbFile,{readOnly:true});
  try{
    return JSON.stringify(db.prepare('SELECT id,active_version_id FROM assets WHERE project_id=? ORDER BY id')
      .all(project));
  }finally{db.close();}
}

export async function verifyPairRatioPackage(dir,recoveryFolder) {
  const {launch}=await import('./check-isolated.mjs'),{chromium}=await import('playwright');
  const output=path.dirname(dir),capsule=under(output,'双表比率冷备');
  assert.equal(output,path.dirname(recoveryFolder));
  for(const x of [dir,recoveryFolder]){check(x,true);assert(!existsSync(under(x,'workspace')));}
  const source=under(dir,'workspace'),target=under(recoveryFolder,'workspace'),sourceDb=under(source,'db/datapilot.db');
  const tmp=directory(output,'playwright-pr',true);
  let service, browser, seed, saved, proof, copy, state, zipSha, desktopSha, narrowSha;
  const errors=[],external=[],writes=[];
  async function read(url,payload,status=200){
    assert(url.startsWith('/api/v1/'));
    const r=await fetch('http://127.0.0.1:'+service.port+url,{method:payload?'POST':'GET',redirect:'error',
      headers:payload?{'content-type':'application/zip','idempotency-key':randomUUID()}:{},
      signal:AbortSignal.timeout(15000),body:payload});
    const bytes=Buffer.from(await r.arrayBuffer());
    assert.equal(r.status,status,url+' '+bytes.toString('utf8',0,250));
    return bytes;
  }
  async function snapshot(project) {
    const present=await service.api(project+'/backups',{},201),bytes=await read(project+'/backups/'+present.id+'/download');
    assert.equal(hash(bytes),present.sha256);
    return bytes;
  }
  const stop=async()=>{const instance=service;service=null;await instance?.stop();};
  try{
    service=await launch(dir);
    seed=await seedRatio(service.api,dir);
    state=assetState(sourceDb,seed.p);
    const origin='http://127.0.0.1:'+service.port;
    const env={SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec,
      PATH:path.join(process.env.SystemRoot,'System32'),TEMP:tmp,TMP:tmp};
    browser=await chromium.launch({executablePath:process.env.DP_CHROME||'C:/Program Files/Google/Chrome/Application/chrome.exe',
      headless:true,env,args:['--disable-background-networking','--disable-component-update','--disable-sync',
        '--no-pings','--disable-default-apps','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context=await browser.newContext({serviceWorkers:'block',locale:'zh-CN',viewport:{width:1440,height:960}});
    await context.route('**/*',route=>{
      if(new URL(route.request().url()).origin===origin)return route.continue();
      external.push('blocked');return route.abort('blockedbyclient');
    });
    const page=await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('response',r=>{if(r.status()>=400)errors.push(r.status());});
    page.on('request',r=>{
      const url=new URL(r.url()).pathname;
      if(r.method()==='POST'&&url!==seed.project+'/open')writes.push(url);
    });
    const button=name=>page.getByRole('button',{name,exact:true}),field=name=>page.getByLabel(name,{exact:true});
    const result=page.getByTestId('pr-proof'),total=result.getByTestId('pr-total');
    const send=(url,code)=>page.waitForResponse(r=>r.status()===code&&r.request().method()==='POST'&&r.url()===origin+url)
      .then(async r=>(await r.json()).data);
    async function shot(name){
      await page.evaluate(()=>document.fonts.ready);
      const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
      assert(overflow<=1,'ratio screen overflows at '+name);
      const png=await page.screenshot({animations:'disabled'});
      freshFile(output,'packaged-pair-ratio-'+name+'.png',png);
      return hash(png);
    }
    const entry=origin+'/projects/'+seed.p+'/metrics?view=ratio';
    await page.goto(entry);
    await page.getByTestId('pr-draft').waitFor();
    await field('回款率签认关系').selectOption(seed.query.relationId);
    for(const [name,pin] of [
      ['合同金额字段','contractAmount'],['合同生效日期','contractDate'],['按合同字段分组','group'],
      ['流水业务编号','receiptId'],['到账金额字段','receiptAmount'],['流水到账日期','receiptDate']
    ]) await field(name).selectOption(seed.query[pin].key);
    await field('开始日期').fill(seed.query.from);
    await field('截至日期').fill(seed.query.asOf);
    const missing=send(seed.check,200);
    await button('试算并独立复算').click();
    assert.equal((await missing).total.percent,null);
    await total.getByText('金额覆盖不完整',{exact:false}).first().waitFor();
    await page.getByRole('radio',{name:/确认无流水即未到账/}).check();
    const tested=send(seed.check,200);
    await button('试算并独立复算').click();
    const trial=verifyRatioMath(await tested);
    await total.getByText('28.89%',{exact:true}).waitFor();
    desktopSha=await shot('desktop');
    await page.setViewportSize({width:390,height:844});
    await button('逐合同查证').click();
    const trace=result.getByTestId('pr-trace').first();
    await trace.getByText('来源行',{exact:true}).click();
    await trace.getByText('P001',{exact:true}).waitFor();
    narrowSha=await shot('390');
    await field('回款率口径名称').fill('Windows 实包回款率 · 合成');
    const creating=send(seed.archive,201);
    await button('保存回款率口径').click();
    const {definition}=await creating;
    await page.getByTestId('pr-library').waitFor();
    assert.deepEqual((await service.api(seed.archive)).items,[{definition,receipts:[]}]);
    const execute=seed.archive+'/'+definition.id+'/execute',verifying=send(execute,201);
    await button('按原口径复算并留档').click();
    const first=(await verifying).receipt;
    verifyRatioMath(first.report);
    await result.getByRole('heading',{name:'复算回执 · 已留档'}).waitFor();
    assert.deepEqual(writes,[seed.check,seed.check,seed.archive,execute]);
    const next=(await service.api(execute,{requestId:randomUUID(),definitionHash:definition.definitionHash},201)).receipt;
    assert.deepEqual(first.report,next.report);
    saved={definition,trial,receipts:[first,next]};
    assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
    await browser.close();browser=null;
    assert.equal(assetState(sourceDb,seed.p),state);
    await seed.sign(seed.right,'col_amount','元',seed.query.receiptAmount.revision);
    const drift=(await service.api(seed.catalog)).items[0];
    assert.equal(drift.source,'drift');
    const bytes=await snapshot(seed.project);zipSha=hash(bytes);
    proof=verifyRatioZip(bytes,seed,saved);
    const preview=JSON.parse(await read('/api/v1/projects/restores/preview',bytes)).data;
    assert.equal(preview.metricArtifacts.ratioReceipts,2);
    copy='/api/v1/projects/'+JSON.parse(await read('/api/v1/projects/restores',bytes,201)).data.project.id;
    await verifyRatioReadOnly(service.api,read,copy,seed,saved,proof);
    const copyZip=verifyRatioZip(await snapshot(copy),seed,saved);
    assert.deepEqual(copyZip.objects,proof.objects);
    await stop();
    service=await launch(dir);
    await verifyRatioReadOnly(service.api,read,copy,seed,saved,proof);
    const existing=await service.api(seed.archive+'/'+definition.id+'/receipts/'+first.summary.id);
    assert.deepEqual(existing.receipt,first);
    assert.equal(existing.snapshotOnly,true);
    const old=await service.api(execute,{requestId:randomUUID(),definitionHash:definition.definitionHash},409);
    assert.equal(old.error.code,'CONFLICT');
    // Check read-only SQLite state before shutdown; even a read-only handle opened
    // afterwards can create empty WAL sidecars and invalidate a valid cold capsule.
    inactive(sourceDb,copy);
    assert.equal(assetState(sourceDb,seed.p),state);
  }finally{await browser?.close();await stop();}
  for(const suffix of ['-wal','-shm','-journal'])assert.equal(existsSync(sourceDb+suffix),false);
  const original=hash(readFileSync(sourceDb)),cold=coldCli(dir,'create',source,capsule,'--local-sensitive');
  const plan=coldCli(recoveryFolder,'rehearse-new',capsule,target,'--data-only');
  assert.equal(cold.schema,23);assert.equal(plan.activation,false);
  assert.equal(plan.manifestSha256,cold.manifestSha256);assert.equal(existsSync(target),false);
  const recovered=coldCli(recoveryFolder,'recover-new',capsule,target,'--data-only','--expect-manifest',plan.manifestSha256);
  assert.equal(recovered.schema,23);assert.deepEqual(recovered.coverage,plan.coverage);
  assert.deepEqual([recovered.tasksRestored,recovered.activeApprovalsRestored,recovered.authorizationsRestored],[false,false,false]);
  assert.equal(recovered.coverage.evidence.ratioMetricDefinitions,2);
  assert.equal(recovered.coverage.evidence.ratioMetricReceipts,4);
  assert.equal(recovered.coverage.assets,4);
  try{
    service=await launch(recoveryFolder);
    for(const r of recovered.results){
      const pid='/api/v1/projects/'+r.targetProjectId;
      inactive(under(target,'db/datapilot.db'),pid);
      await verifyRatioReadOnly(service.api,read,pid,seed,saved,proof);
      assert.deepEqual((await service.api(pid+'/relationships')).items,[]);
      const again=verifyRatioZip(await snapshot(pid),seed,saved);
      assert.deepEqual(again.objects,proof.objects);
    }
  }finally{await stop();}
  assert.equal(hash(readFileSync(sourceDb)),original);
  const result={rule:'pair-ratio-v1',windowsLaunches:3,desktopSha,narrowSha,rawReportDedup:true,individualReceiptIds:true,
    total:[saved.trial.total.contractYuan,saved.trial.total.receiptYuan,saved.trial.total.percent],
    traces:saved.trial.trace,zipSha,archivedObjectHashes:[...proof.objects.keys()].sort(),
    coverage:recovered.coverage,readOnly:true,restart:true,driftBlocked:true,studioAssetVersionsUnchanged:true,
    sourceDbUnchangedByRecovery:true,externalRequests:0,errors:0};
  freshFile(output,'packaged-pair-ratio.json',Buffer.from(JSON.stringify(result,null,2)+'\n'));
  return result;
}
