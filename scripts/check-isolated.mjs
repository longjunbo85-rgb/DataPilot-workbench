// Invoked by pack-isolated.mjs only, in a newly extracted synthetic workspace.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { request as localRequest } from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { freshFile,check,launcher,review,safe,under,repo,hash } from './isolated-tools.mjs';

const host='127.0.0.1';
const docName='中文验证手册.md', docOriginal=Buffer.from('\uFEFF# 合成口径档案\r\n\r\n## 回款说明\r\n蓝桥回款单位为元。\r\n');
const docNext=Buffer.from('# 新版合成口径\n\n## 审阅说明\n当期回款单位为人民币元。\n');
const docMime='application/x-datapilot-knowledge-text';
function get(port,url,payload,extra={}) {
  assert(Number.isInteger(port) && port>0 && port<=65535 && /^\/[^/]/.test(url+'x'));
  const bytes=payload===undefined?null:Buffer.isBuffer(payload)?payload:Buffer.from(JSON.stringify(payload));
  return new Promise((resolve,reject)=>{
    const req=localRequest({hostname:host,port,method:bytes?'POST':'GET',path:url,
      agent:false,headers:{...(bytes?{'Content-Type':Buffer.isBuffer(payload)?'application/octet-stream':'application/json',
        'Content-Length':bytes.length,'idempotency-key':randomUUID()}:{}),...extra},
      signal:AbortSignal.timeout(12000)},res=>{
        const parts=[];
        res.on('data',p=>parts.push(p));
        res.on('error',reject);
        res.on('end',()=>resolve({code:res.statusCode,headers:res.headers,body:Buffer.concat(parts)}));
      });
    req.on('error',reject);
    req.end(bytes??undefined);
  });
}
export async function launch(directory) {
  const env={SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec,PATH:path.dirname(process.execPath)+';'+
    path.join(process.env.SystemRoot,'System32'),PATHEXT:'.COM;.EXE;.BAT;.CMD',
    DATAPILOT_DB_FILE:'outside.db',DATAPILOT_DATA_ROOT:'outside',DATAPILOT_CONFIG:'must-not-open.json',
    DATAPILOT_HOST:'0.0.0.0',DATAPILOT_ALLOW_NON_LOOPBACK:'1',DATAPILOT_LOG_TO_FILE:'true',
    DATAPILOT_LLM_MODEL:'offline-test-sentinel',DATAPILOT_LLM_URL:'invalid-local-sentinel',DATAPILOT_LLM_CALLS:'5',
    DATAPILOT_LLM_KEY:'synthetic-test-only',NODE_OPTIONS:'--no-warnings'};
  const child=spawn(path.join(process.env.SystemRoot,'System32','cmd.exe'),['/d','/s','/c',launcher],{
    cwd:directory,env,windowsHide:true,stdio:['pipe','pipe','pipe']});
  const exited=once(child,'exit');
  let logs='';
  const ready=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('startup timeout: '+logs.slice(-400))),20000);
    child.on('error',reject);
    child.on('exit',()=>{clearTimeout(timer);reject(Error('launcher exited: '+logs.slice(-400)));});
    const onData=s=>{
      logs+=s;
      const m=logs.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {clearTimeout(timer);resolve(Number(m[1]));}
      if (logs.includes('Check Node.js') || logs.includes('Node.js 24.x required.')) child.stdin.end('\r\n');
    };
    child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
    child.stdout.on('data',onData);child.stderr.on('data',onData);
  });
  const port=await ready.catch(err=>{if(!child.stdin.destroyed)child.stdin.end('\r\n');throw err;});
  const api=async(url,payload,expected)=>{
    const r=await get(port,url,payload);
    if(expected!==undefined) assert.equal(r.code,expected,url);
    else assert(r.code>=200&&r.code<300,url+' status '+r.code+' '+r.body.toString().slice(0,220));
    const decoded=JSON.parse(r.body.toString('utf8'));
    return decoded.data??decoded;
  };
  const stop=async()=>{
    child.stdin.end('\r\n');
    const [code]=await exited;
    assert.equal(code,0,'graceful shutdown');
    assert(!logs.includes('synthetic-test-only')&&!logs.includes('offline-test-sentinel'));
    assert(!existsSync(path.join(directory,'outside.db')) && !existsSync(path.join(directory,'outside')));
    check(path.join(directory,'workspace','db','datapilot.db'),false);
  };
  return {port,api,stop};
}
/** Verify the packaged CLI and the normal Windows launcher on a separate restored bundle. */
export async function verifyColdRecoveryPackage(sourceDir,targetDir,checkDir,repeated) {
  const source=path.join(sourceDir,'workspace');
  const sourceSql=path.join(source,'db','datapilot.db');
  const original=hash(readFileSync(sourceSql));
  const cold=path.join(checkDir,'合成冷备份');
  const target=path.join(targetDir,'workspace');
  function cli(dir,cmd,args,expected=0) {
    const child=spawnSync(process.execPath,[path.join(dir,'cold-backup.mjs'),cmd,...args],
      {windowsHide:true,timeout:30000,encoding:'utf8'});
    assert.equal(child.status,expected,(child.stderr||child.error?.message||'').slice(-500));
    return expected===0?JSON.parse(child.stdout):null;
  }
  const docFile=path.join(source,'knowledge-documents','library.sqlite');
  const originalDocs=hash(readFileSync(docFile));
  const verified=cli(sourceDir,'create',[source,cold,'--local-sensitive']);
  assert.equal(verified.status,'verified-read-only');
  assert.equal(verified.includesLocalDocuments,false);
  const coldFiles=JSON.parse(readFileSync(path.join(cold,'manifest.json'),'utf8')).files;
  assert(coldFiles.every(f=>!f.path.includes('knowledge-documents')&&!f.path.endsWith('library.sqlite')));
  const trial=cli(targetDir,'rehearse-new',[cold,target,'--data-only']);
  assert(trial.excluded.includes('本地文档库、原文字节与文档版本历史'));
  assert.equal(trial.mode,'recovery-rehearsal');
  assert.equal(trial.activation,false);
  assert.equal(trial.canRestore,true);
  assert.equal(trial.manifestSha256,verified.manifestSha256);
  assert.equal(trial.coverage.assets,4);
  assert.equal(trial.coverage.assetVersions,5);
  assert(trial.coverage.localDataSources>=4);
  assert.equal(trial.coverage.evidence.metricVerifications,1);
  assert.equal(trial.coverage.evidence.qualityAndCleaning,3);
  assert.equal(trial.coverage.evidence.qualityRuleTemplates,1);
  assert.equal(trial.coverage.evidence.etlDraftDesigns,1);
  assert.equal(trial.coverage.evidence.trainingCompletions,1);
  assert.equal(trial.coverage.evidence.workflowCompletions,1);
  assert.equal(existsSync(target),false);
  cli(targetDir,'recover-new',[cold,target,'--data-only','--expect-manifest','0'.repeat(64)],1);
  assert.equal(existsSync(target),false);
  const recovered=cli(targetDir,'recover-new',[cold,target,'--data-only','--expect-manifest',trial.manifestSha256]);
  assert.deepEqual(recovered.coverage,trial.coverage);
  assert.equal(recovered.mode,'fresh-data-only');
  assert.equal(recovered.tasksRestored,false);
  assert.equal(recovered.activeApprovalsRestored,false);
  assert.equal(recovered.authorizationsRestored,false);
  assert.equal(recovered.results.length,1);
  assert.equal(recovered.results[0].assets,4);
  const newDb=path.join(target,'db','datapilot.db'),before=hash(readFileSync(newDb));
  cli(targetDir,'recover-new',[cold,target,'--data-only'],1);
  assert.equal(hash(readFileSync(newDb)),before);
  assert.equal(hash(readFileSync(sourceSql)),original);
  const service=await launch(targetDir);
  let qualityBrowser;
  try {
    const id=recovered.results[0].targetProjectId;
    assert.notEqual(id,recovered.results[0].sourceProjectId);
    const api='/api/v1/projects/'+id;
    const docs=await service.api(api+'/knowledge/documents');
    assert.equal(docs.includedInColdBackup,false);
    assert.deepEqual(docs.documents,[]);
    assert(!existsSync(path.join(target,'knowledge-documents')));
    assert.equal(hash(readFileSync(docFile)),originalDocs);
    const sources=(await service.api(api+'/data-sources')).items;
    const directory=sources.find(s=>s.name==='hosts');
    assert(directory&&directory.kind==='local_directory'&&directory.scope==='');
    assert(sources.some(s=>s.name==='未使用本地目录'&&s.assetCount===0&&s.scope===''));
    assert.equal((await service.api(api+'/assets?sourceId='+directory.id)).total,1);
    const assets=await service.api(api+'/assets');
    assert.equal(assets.total,4);
    const status=assets.items.find(a=>a.name==='status');
    assert(status);
    const restoredStatus=(await service.api(api+'/assets/'+status.id)).activeVersion.version;
    assert.equal(restoredStatus.coverage.scannedRows,12000);
    assert.equal(restoredStatus.contentHash,repeated.contentHash);
    const one=assets.items.find(a=>a.name==='hosts');
    assert(one);
    const rows=await service.api(api+'/assets/'+one.id+'/preview');
    assert(JSON.stringify(rows).includes('001'));
    const metric=await service.api(api+'/backup-metric-history');
    assert.equal(metric.items.length,1);
    const historical=metric.items[0];
    assert.equal(historical.original.projectId,recovered.results[0].sourceProjectId);
    assert.equal(historical.original.revision,1);
    assert.equal(historical.original.status,'matched');
    assert.equal(historical.mapped.projectId,id);
    assert.equal(historical.original.inputs.length,3);
    assert(historical.original.inputs.every((p,i)=>p.versionId!==historical.mapped.inputs[i].versionId&&
      p.contentHash===historical.mapped.inputs[i].contentHash));
    assert.equal((await service.api(api+'/metrics/definitions')).items.length,0);
    const flow=await service.api(api+'/backup-workflow-history');
    assert.equal(flow.items.length,1);
    assert.equal(flow.items[0].original.projectId,recovered.results[0].sourceProjectId);
    assert.equal(flow.items[0].original.nodes.length,3);
    assert.equal(flow.items[0].original.subjectCount,3);
    assert.equal((await service.api(api+'/workflows/runs')).items.length,0);
    assert.equal((await service.api(api+'/workflows')).items.length,0);
    assert(!JSON.stringify(flow).includes('contractAmount'));
    const training=await service.api(api+'/backup-training-history');
    assert.equal(training.items.length,1);
    const completed=training.items[0];
    assert.equal(completed.projectId,recovered.results[0].sourceProjectId);
    assert.equal(completed.attemptCount,4);
    assert.equal((await service.api(api+'/training/a03/sessions')).items.length,0);
    assert(!Object.hasOwn(completed,'answer'));
    const drafts=await service.api(api+'/backup-etl-drafts');
    assert.equal(drafts.items.length,1);
    assert.deepEqual(drafts.items[0].original.design.filter,{field:'col_subject_id',op:'eq'});
    assert.notEqual(drafts.items[0].mapped.input.versionId,drafts.items[0].original.input.versionId);
    assert.equal((await service.api(api+'/etl/tasks')).items.length,0);
    const rules=await service.api(api+'/backup-quality-rules');
    assert.equal(rules.items.length,1);
    assert.deepEqual(rules.items[0].original.args.fieldKeys,['col_subject_id']);
    assert.notEqual(rules.items[0].mapped.inputs[0].versionId,rules.items[0].original.bindings[0].input.versionId);
    assert(!(await service.api(api+'/quality/rules')).items.some(r=>r.id===rules.items[0].original.ruleId));
    const archive=await service.api(api+'/backup-quality-history');
    assert.equal(archive.items.length,3);
    const cleaning=archive.items.find(i=>i.original.kind==='clean');
    assert(cleaning&&cleaning.original.projectId===recovered.results[0].sourceProjectId);
    assert.equal(cleaning.original.afterReport.scanned,3);
    assert.notEqual(cleaning.original.output.versionId,cleaning.mapped.output.versionId);
    assert.equal(cleaning.mapped.output.assetId,one.id);
    const rels=await service.api(api+'/relationships');
    assert.equal(rels.items.length,0);
    const models=await service.api('/api/v1/ledger/assistant');
    assert.equal(models.enabled,false);
    qualityBrowser=await browserResume(service.port,api,null,targetDir);
  } finally {await service.stop();}
  const nextCold=path.join(checkDir,'合成冷备份再备份');
  const nextSnapshot=cli(targetDir,'create',[target,nextCold,'--local-sensitive']);
  assert.equal(nextSnapshot.status,'verified-read-only');
  const nextFiles=JSON.parse(readFileSync(path.join(nextCold,'manifest.json'),'utf8')).files;
  assert(nextFiles.some(f=>f.path.endsWith('/backup-quality-history-v1.json')));
  assert(nextFiles.some(f=>f.path.endsWith('/backup-quality-rules-v1.json')));
  assert(nextFiles.some(f=>f.path.endsWith('/backup-etl-drafts-v1.json')));
  assert(nextFiles.some(f=>f.path.endsWith('/backup-training-completions-v1.json')));
  assert(nextFiles.some(f=>f.path.endsWith('/backup-workflow-completions-v1.json')));
  assert(nextFiles.some(f=>f.path.endsWith('/backup-metric-verifications-v1.json')));
  return {verified,trial,trialCreatedNoWorkspace:true,rejectedMismatchedManifest:true,restoredProjects:1,restoredAssets:4,repeatedRowsRecovered:12000,startsInWindows:true,oldApprovalsRestored:0,
    duplicateTargetRejected:true,restoredQualitySummaries:3,qualityArchivePreservedInSecondColdBackup:true,
    restoredTrainingCompletions:1,trainingArchivePreservedInSecondColdBackup:true,
    restoredWorkflowCompletions:1,workflowArchivePreservedInSecondColdBackup:true,
    restoredMetricVerifications:1,metricArchivePreservedInSecondColdBackup:true,
    localDocumentsExcluded:true,localDocumentsSourceUnchanged:true,qualityBrowser};
}

async function ingestAndQuery(api,project,dir) {
  async function ingest(name) {
    const src=await api(project+'/data-sources',{name,kind:name==='hosts'?'local_directory':'local_file'});
    const batch=await api(project+'/ingest/batches',{sourceId:src.id});
    const b=project+'/ingest/batches/'+batch.id;
    const csv=readFileSync(under(dir,'fixtures/synthetic/a03-workbench/'+name+'.csv'));
    await api(b+'/files?name='+name+'.csv',csv);
    return (await api(b+'/commit',{})).assets[0];
  }
  async function relate(a,b,key) {
    const r=await api(project+'/relationships',{leftAssetId:a.assetId,leftVersionId:a.versionId,leftKeys:[key],
      rightAssetId:b.assetId,rightVersionId:b.versionId,rightKeys:[key],cardinality:'1:N'});
    await api(project+'/relationships/'+r.id+'/confirm',{reason:'合成教学案例'});
    return r.id;
  }
  await api(project+'/data-sources',{name:'未使用本地目录',kind:'local_directory'});
  const a=await ingest('hosts'),b=await ingest('contracts'),c=await ingest('receipts');
  const quality=project+'/quality';
  const rule=await api(quality+'/rules',{name:'主持单位编号不能为空',kind:'not_null',args:{fieldKeys:['col_subject_id']},severity:'blocking'});
  await api(quality+'/mappings',{ruleId:rule.id,assetVersionId:a.versionId});
  const batch=await api(quality+'/batches',{assetVersionId:a.versionId});
  for(let i=0;i<100;i++){
    const done=await api(quality+'/batches/'+batch.id);
    if(done.status==='completed')break;
    assert(['running','queued'].includes(done.status)&&i<99,'package quality batch did not complete');
    await new Promise(r=>setTimeout(r,25));
  }
  const plan=await api(quality+'/cleaning-plans',{assetVersionId:a.versionId,batchId:batch.id,
    keyFields:['col_subject_id'],options:{actions:[],removeExactDuplicates:true}});
  const ran=await api(quality+'/cleaning-plans/'+plan.id+'/execute',{expectedVersionId:a.versionId});
  assert.equal(ran.status,'executed');
  // Use the latest data version for signed relationships and SQL work below.
  a.versionId=ran.resultVersionId;
  const draft=await api(project+'/etl/tasks',{name:'公开合成草稿测试',layer:'DWD',assetId:a.assetId,assetVersionId:a.versionId,
    columns:[{source:'col_subject_id',as:'主体'}],filter:{field:'col_subject_id',op:'eq',value:'SYNTHETIC_DRAFT_VALUE'}});
  assert.equal(draft.state,'draft');
  const single=await api(project+'/sql/pilots',{assetId:a.assetId,assetVersionId:a.versionId,
    sql:'SELECT col_subject_id FROM input WHERE col_subject_id = ? LIMIT 5',params:['001']});
  assert(single.rows.length===1 && JSON.stringify(single.rows).includes('001'));
  const one=await relate(a,b,'col_subject_id'),two=await relate(b,c,'col_contract_id');
  const left={side:'left',key:'col_amount'};
  const pair=await api(project+'/sql/multi-pilots',{relationshipId:two,joinType:'LEFT',
    columns:[left,{side:'right',key:'col_receipt_id'}],amount:left});
  assert.equal(pair.rows.length,5);
  assert.equal(pair.diagnostics.amount.joined,'280');
  const middle={side:'middle',key:'col_amount'};
  const chain=await api(project+'/sql/chain-pilots',{relationshipIds:[one,two],joinType:'LEFT',
    columns:[{side:'left',key:'col_subject_id'},middle,{side:'right',key:'col_receipt_id'}],amount:middle});
  assert.equal(chain.rows.length,6);
  assert.equal(chain.diagnostics.amount.uniqueFiltered,'180');
  for(const asset of [b,c]) {
    const identity={assetId:asset.assetId,assetVersionId:asset.versionId,fieldKey:'col_amount'};
    const saved=await api(project+'/knowledge/candidates',{...identity,expectedRevision:0,
      definition:'合成口径核对',unit:'元',sourceRef:'包内合成 CSV'});
    await api(project+'/knowledge/decisions',{...identity,candidateId:saved.candidates.at(-1).id,
      expectedRevision:1,reason:'合成核对'});
  }
  const assessment=await api(project+'/metrics/verify',{relationshipIds:[one,two],from:'2026-01-01',asOf:'2026-06-30',
    contractAmount:'col_amount',contractDate:'col_start_day',receiptId:'col_receipt_id',
    receiptAmount:'col_amount',receiptDate:'col_paid_day',status:'all-effective',mode:'contract-grain'});
  const saved=await api(project+'/metrics/definitions',{name:'合成回款率实测',query:assessment.query,
    expectedFingerprint:assessment.fingerprint,expectedRevision:0,requestId:randomUUID()});
  const definition=saved.definition, wf=project+'/workflows';
  const verified=(await api(project+'/metrics/definitions/'+definition.id+'/execute',{
    requestId:randomUUID(),revision:definition.revision,definitionHash:definition.definitionHash})).receipt;
  assert.equal(verified.fingerprint,assessment.fingerprint);
  assert.equal(verified.status,'matched');
  const metric={definitionId:definition.id,revision:definition.revision,definitionHash:definition.definitionHash};
  const flow=(await api(wf,{requestId:randomUUID(),template:'metric-check-v1',metric})).workflow;
  let run=(await api(wf+'/'+flow.id+'/expand',{requestId:randomUUID(),planHash:flow.planHash,confirmRead:true})).run;
  for(const tool of ['project.counts','metric.verify','reference.summary']) {
    assert.equal(run.nextTool,tool);
    run=(await api(wf+'/runs/'+run.id+'/execute',{requestId:randomUUID(),revision:run.revision,tool,confirm:true})).run;
  }
  assert.equal(run.state,'completed');
  assert.equal(run.timeline.at(-1).result.ratePct,'28.89');
  return {singleRows:single.rows.length,pairRows:pair.rows.length,tripleRows:chain.rows.length,
    joined:chain.diagnostics.amount.joined,byContract:chain.diagnostics.amount.uniqueFiltered,workflowThreeNodes:true};
}


function refusedStartup(dir,reason) {
  check(dir,true);
  const result=spawnSync(process.execPath,['--no-global-search-paths','--no-addons','--no-warnings','start.mjs'],{
    cwd:dir,env:{SystemRoot:process.env.SystemRoot},windowsHide:true,
    input:'\r\n',timeout:15000,encoding:'utf8',maxBuffer:8192
  });
  assert.equal(result.status,1,'startup should refuse '+reason);
  assert(result.stderr.includes(reason) && !result.stdout.includes('http://127.0.0.1:'));
}
function refusalControls(dir,manifest) {
  const other=under(path.dirname(dir),'isolation-control');
  mkdirSync(other);check(other,true);
  for(const item of manifest.files) {
    const p=under(dir,item.name);
    check(p,false);
    const b=readFileSync(p);assert.equal(hash(b),item.sha256);
    freshFile(other,item.name,b);
  }
  freshFile(other,'manifest.json',readFileSync(under(dir,'manifest.json')));
  const sentinel=Buffer.from('isolated synthetic sentinel, not a database');
  freshFile(other,'workspace/db/datapilot.db',sentinel);
  refusedStartup(other,'未接管旧库');
  assert.equal(hash(readFileSync(under(other,'workspace/db/datapilot.db'))),hash(sentinel));
  assert(!existsSync(under(other,'workspace/.isolated-v1')));
  freshFile(other,'unlisted.txt',Buffer.from('unexpected file control'));
  refusedStartup(other,'请完整解压');
  assert.equal(hash(readFileSync(under(other,'workspace/db/datapilot.db'))),hash(sentinel));
}

async function confirmOverLimit({api,port},project) {
  const count=async()=>(await api(project+'/assets')).items.length;
  const before=await count();
  assert.equal(before,3);
  const source=await api(project+'/data-sources',{name:'合成上限反例'});
  const batch=await api(project+'/ingest/batches',{sourceId:source.id});
  const prefix=project+'/ingest/batches/'+batch.id;
  const rows=200001;
  const csv=Buffer.from('id\n'+Array.from({length:rows},(_,i)=>String(i+1)).join('\n')+'\n');
  const res=await get(port,prefix+'/files?name=limit.csv',csv);
  assert.equal(res.code,413,'refuse over-limit CSV instead of silently truncating');
  const commit=await get(port,prefix+'/commit',{});
  assert([400,409].includes(commit.code),'a rejected upload must not be committable');
  const after=await count();
  assert.equal(after,before);
  const {error}=JSON.parse(res.body.toString('utf8'));
  assert.equal(error.code,'FILE_TOO_LARGE');
  assert(/200000/.test(error.message) && /拆分/.test(error.message));
  return {rows,bytes:csv.length,uploadHttp:res.code,commitHttp:commit.code,code:error.code,message:error.message,assetsBefore:before,assetsAfter:after};
}


// Native dialog close is asynchronous. Reopening here must not inherit a stale
// close event. Only the Cancel button is activated; no archive is committed.
async function keyboardDismiss(page) {
  const archive=page.getByTestId('archive-project');
  const dialog=page.getByRole('dialog',{name:'归档项目',exact:true});
  const dismiss=dialog.getByRole('button',{name:'关闭弹窗',exact:true});
  const cancel=dialog.getByRole('button',{name:'取消',exact:true});
  const focused=locator=>locator.and(page.locator(':focus')).waitFor({state:'visible',timeout:2500});
  await archive.waitFor();
  await page.locator('.event-row').first().waitFor();
  await page.keyboard.press('Tab');
  await focused(page.getByRole('link',{name:'跳到主内容',exact:true}));
  await page.keyboard.press('Enter');
  await focused(page.getByRole('main'));
  for(let i=0;i<20;i++) {
    await page.keyboard.press('Tab');
    if(await archive.evaluate(el=>el===document.activeElement)) break;
  }
  await focused(archive);
  const rounds=5;
  for(let i=0;i<rounds;i++) {
    await page.keyboard.press('Enter');
    await focused(dismiss);
    await page.keyboard.press('Escape');
    await focused(archive);
    await page.keyboard.press('Enter');
    await focused(dismiss);
    await page.keyboard.press('Tab');
    await focused(cancel);
    await page.keyboard.press('Enter');
    await focused(archive);
    await dialog.waitFor({state:'hidden'});
  }
  return rounds;
}

// Browser here is for the builder's QA only. No browser automation or profile
// is part of the ZIP; never open an existing user browser or session.
async function browserResume(port,project,session,dir) {
  const origin='http://'+host+':'+port;
  const output=path.dirname(dir);
  check(output,true);
  const tmp=under(output,session?'isolated-browser':'isolated-quality-browser');
  mkdirSync(tmp);check(tmp,true);
  const env={SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec,PATH:path.join(process.env.SystemRoot,'System32'),
    TEMP:tmp,TMP:tmp};
  const programFiles=['C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'];
  const executablePath=programFiles.find(p=>existsSync(p))??chromium.executablePath();
  const prior=[process.env.TEMP,process.env.TMP];
  process.env.TEMP=tmp;process.env.TMP=tmp;
  let browser;
  try {
    browser=await chromium.launch({executablePath,headless:true,env,
      args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-pings',
        '--disable-default-apps','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  } finally {
    for(const [i,key] of ['TEMP','TMP'].entries()) {
      if(prior[i]===undefined) delete process.env[key];
      else process.env[key]=prior[i];
    }
  }
  try {
    const context=await browser.newContext({serviceWorkers:'block',locale:'zh-CN',
      viewport:{width:1440,height:960}});
    let local=0,external=0,failed=0;
    await context.route('**/*',route=>{
      if(new URL(route.request().url()).origin===origin) {local++;return route.continue();}
      external++;return route.abort('blockedbyclient');
    });
    const page=await context.newPage();
    page.setDefaultTimeout(10000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.name));
    page.on('response',r=>{if(r.status()>=400)failed++;});
    if(!session) {
      await page.goto(origin+'/projects/'+project.split('/').at(-1)+'/backups');
      const archive=page.getByTestId('backup-quality-history');
      await archive.getByRole('heading',{name:'恢复的质检与清洗历史',exact:true}).waitFor();
      assert.equal(await archive.locator('summary').count(),3);
      const one=archive.locator('summary').filter({hasText:'清洗回执'});
      await one.focus();
      await page.keyboard.press('Enter');
      await archive.getByText('清洗输出版本：',{exact:false}).waitFor();
      const training=page.getByTestId('backup-training-history');
      await training.getByRole('heading',{name:'恢复的实训完成回执'}).waitFor();
      assert.equal(await training.locator('summary').count(),1);
      await training.locator('summary').focus();
      await page.keyboard.press('Enter');
      await training.getByText('原回执校验值',{exact:false}).waitFor();
      const workflow=page.getByTestId('backup-workflow-history');
      await workflow.getByRole('heading',{name:'恢复的工作流完成回执'}).waitFor();
      assert.equal(await workflow.locator('summary').count(),1);
      await workflow.locator('summary').focus();
      await page.keyboard.press('Enter');
      await workflow.getByText('独立汇总',{exact:true}).waitFor();
      assert.equal(await workflow.locator('li').count(),3);
      await archive.getByText('旧版未保留全量计数',{exact:false}).count().then(n=>assert.equal(n,0));
      await page.setViewportSize({width:390,height:800});
      const drafts=page.getByTestId('backup-etl-drafts');
      await drafts.getByRole('heading',{name:'恢复的加工草稿设计'}).waitFor();
      await drafts.locator('summary').focus();
      await page.keyboard.press('Enter');
      await drafts.getByText('值未迁移',{exact:false}).waitFor();
      assert((await drafts.evaluate(el=>el.scrollWidth-el.clientWidth))<=1,'draft archive overflows at 390 px');
      await drafts.scrollIntoViewIfNeeded();
      freshFile(output,'packaged-etl-drafts-390.png',await page.screenshot({animations:'disabled'}));
      const rules=page.getByTestId('backup-quality-rules');
      await rules.getByRole('heading',{name:'恢复的质检规则模板'}).waitFor();
      await rules.locator('summary').focus();
      await page.keyboard.press('Enter');
      await rules.getByRole('link',{name:'打开资产'}).waitFor();
      assert((await rules.evaluate(el=>el.scrollWidth-el.clientWidth))<=1,'rule archive overflows at 390 px');
      await rules.scrollIntoViewIfNeeded();
      freshFile(output,'packaged-quality-rules-390.png',await page.screenshot({animations:'disabled'}));
      const metric=page.getByTestId('backup-metric-history');
      await metric.getByRole('heading',{name:'恢复的指标核验历史'}).waitFor();
      await metric.locator('summary').focus();
      await page.keyboard.press('Enter');
      await metric.getByText('原核验指纹',{exact:false}).waitFor();
      assert.equal(await metric.getByRole('link',{name:'打开资产'}).count(),3);
      assert((await metric.evaluate(el=>el.scrollWidth-el.clientWidth))<=1,'metric archive overflows at 390 px');
      await metric.scrollIntoViewIfNeeded();
      freshFile(output,'packaged-metric-history-390.png',await page.screenshot({animations:'disabled'}));
      const fallsOff=await archive.evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,
        document.documentElement.scrollWidth-innerWidth));
      assert(fallsOff<=1,'quality archive overflows at 390 px');
      assert((await training.evaluate(el=>el.scrollWidth-el.clientWidth))<=1,'training archive overflows at 390 px');
      assert((await workflow.evaluate(el=>el.scrollWidth-el.clientWidth))<=1,'workflow archive overflows at 390 px');
      await workflow.scrollIntoViewIfNeeded();
      const screenshot=await page.screenshot({animations:'disabled'});
      const filename='packaged-quality-history-390.png';
      freshFile(output,filename,screenshot);
      assert.deepEqual(errors,[]);assert.equal(external,0);assert.equal(failed,0);
      return {width:390,summaries:3,openedCleaningByKeyboard:true,openedTrainingByKeyboard:true,openedWorkflowByKeyboard:true,openedMetricByKeyboard:true,openedRuleTemplateByKeyboard:true,openedDraftByKeyboard:true,externalPageRequests:external,
        pageErrors:errors.length,httpErrors:failed,screenshot:{filename,sha256:hash(screenshot)}};
    }
    await page.goto(origin+'/projects/'+project.split('/').at(-1));
    const escapeReopenCancelCycles=await keyboardDismiss(page);
    const toggle=page.getByRole('button',{name:'切换 AI 面板'});
    await toggle.click();
    const probe=page.getByTestId('pa-probe');
    await probe.locator('summary').focus();
    await page.keyboard.press('Enter');
    const simulate=page.waitForResponse(r=>r.url().endsWith('/agent/offline-probe'));
    await probe.getByRole('button',{name:'运行 4 项自检'}).click();
    const {data:simulation}=await (await simulate).json();
    assert.equal(simulation.liveModel,false);
    assert.equal(simulation.synthetic,true);
    assert.equal(simulation.executedTools,0);
    assert.deepEqual(simulation.checks.map(x=>[x.scenario,x.reason,x.httpRequests,x.chargedTokens]),[
      ['suggestion',null,1,17],['illegal-tool','illegal-tool',1,1120],
      ['timeout','timeout',1,1120],['budget','budget',0,0]
    ]);
    assert(simulation.checks.every(c=>c.replayed && c.passed && c.evidence==='simulated' && c.provider==='ollama'));
    await probe.getByText('模拟服务 · 4/4 通过',{exact:true}).waitFor();
    const fallback=page.waitForResponse(r=>r.url().endsWith('/agent/offline-probe'));
    await probe.getByRole('button',{name:'演练本地规则'}).click();
    const {data:rules}=await (await fallback).json();
    await probe.getByText('本地规则演练 · 1/1 通过',{exact:true}).waitFor();
    assert.equal(rules.checks.length,1);
    assert(rules.checks[0].passed && rules.checks[0].evidence==='local' && rules.checks[0].httpRequests===0);
    await probe.getByTestId('pa-probe-local').scrollIntoViewIfNeeded();
    const image=await page.screenshot({animations:'disabled'});
    freshFile(output,'packaged-ollama-probe.png',image);
    const offlineProbe={simulation,rules,screenshot:{filename:'packaged-ollama-probe.png',sha256:hash(image)}};
    await probe.getByRole('button',{name:'回到核对计划'}).click();
    const lab=page.getByTestId('model-lab');
    await lab.locator('summary').focus();await page.keyboard.press('Enter');
    await lab.getByRole('button',{name:'新增模拟预设'}).click();
    await lab.getByRole('button',{name:'保存预设'}).click();
    await lab.getByRole('button',{name:'选择 Ollama · #1 用于预演'}).click();
    const labResponse=page.waitForResponse(r=>r.url().endsWith('/agent/model-lab/test')&&r.ok());
    await lab.getByRole('button',{name:'运行模拟验证'}).click();
    await lab.getByTestId('ml-result').getByText('模拟验证通过',{exact:true}).waitFor();
    const {data:{settings}}=await (await labResponse).json();
    const labProof=settings.profiles[0].lastTest;
    assert.equal(settings.execution,'local-rules');assert.equal(settings.liveModel,false);
    assert.equal(labProof.evidence,'simulated');assert.equal(labProof.transport,'loopback-fixture');
    assert.equal(labProof.usedTokens,34);assert.equal(labProof.usedCalls,2);
    assert.equal(labProof.transportCalls,2);assert.equal(labProof.realCalls,0);assert.equal(labProof.executedTools,0);
    await lab.getByTestId('ml-result').scrollIntoViewIfNeeded();
    const labScreenshot=await page.screenshot({animations:'disabled'});
    freshFile(output,'packaged-model-lab.png',labScreenshot);
    const modelLab={receipt:labProof,taskExecution:settings.execution,
      screenshot:{filename:'packaged-model-lab.png',sha256:hash(labScreenshot)}};
    await page.getByRole('button',{name:'受控只读',exact:true}).click();
    const planner=page.getByTestId('pa-prompt-plan');
    await planner.locator('summary').focus();await page.keyboard.press('Enter');
    await planner.getByRole('textbox').fill('盘点当前项目的数据表');
    for(let turn=0;turn<3;turn++){
      await planner.getByRole('button',{name:'生成本地草案'}).click();
      await planner.getByRole('button',{name:'调整需求'}).click();
      const field=planner.getByRole('textbox');
      await field.waitFor();
      assert.equal(await field.inputValue(),'盘点当前项目的数据表');
      assert.equal(await field.evaluate(el=>el===document.activeElement),true);
    }
    const drafted=page.waitForResponse(r=>r.ok() && r.url().endsWith('/agent/plan-drafts'));
    await planner.getByRole('button',{name:'生成本地草案'}).click();
    const {data:{draft}}=await (await drafted).json();
    assert.equal(draft.source,'local-rules');assert.equal(draft.assetCount,4);
    assert.equal(draft.steps.length,1);assert.equal(draft.steps[0].tool,'project.counts');
    await planner.getByText('盘点当前项目可用资产',{exact:true}).waitFor();
    const draftButton=planner.getByRole('button',{name:'确认草案并创建任务'});
    assert(await draftButton.isDisabled());
    const draftImage=await page.screenshot({animations:'disabled'});
    freshFile(output,'packaged-local-plan-draft.png',draftImage);
    const accepted=page.waitForResponse(r=>r.status()===201 && r.url().endsWith('/plan-drafts/confirm'));
    await planner.getByRole('checkbox',{name:'我同意按这份草案只读核对'}).check();
    await draftButton.click();
    const {data:{run}}=await (await accepted).json();
    assert.equal(run.state,'planned');assert.equal(run.draftScope,draft.scopeHash);assert.equal(run.budget.calls,0);
    const agent=page.getByTestId('project-agent');
    assert.equal(await agent.getByRole('button',{name:'确认执行这一步'}).count(),0);
    await agent.getByRole('button',{name:'获取建议',exact:true}).click();
    await agent.getByRole('button',{name:'确认执行这一步',exact:true}).click();
    await agent.getByText('可用资产 4 项 · 指标定义 1 个',{exact:true}).waitFor();
    const verified=await get(port,project+'/agent/control-runs/'+run.id);
    const done=JSON.parse(verified.body.toString('utf8')).data.run;
    assert.equal(done.state,'completed');assert.equal(done.calls.length,1);assert.equal(done.calls[0].evidence,'local');
    assert.equal(done.calls[0].chargedTokens,0);assert.equal(done.draftScope,draft.scopeHash);
    const receipt=agent.getByTestId('pa-evidence');
    await receipt.locator('summary').click();
    await receipt.getByText('已核对 4 条事件',{exact:true}).waitFor();
    const proofPacket=JSON.parse((await get(port,project+'/agent/control-runs/'+run.id+'/evidence')).body.toString('utf8')).data;
    assert.equal(proofPacket.digest,hash(Buffer.from(JSON.stringify(proofPacket.record))));
    const toolEvidence=proofPacket.record.entries.at(-1);
    assert.equal(toolEvidence.proof.scope.total,4);assert.equal(toolEvidence.proof.scope.versions.length,4);
    assert.equal(toolEvidence.actor,'local-user');assert.equal(toolEvidence.proof.status,'checked');
    await receipt.getByRole('button',{name:'导出回执 JSON'}).scrollIntoViewIfNeeded();
    freshFile(output,'packaged-control-evidence.png',await page.screenshot({animations:'disabled'}));
    const languageDraft={scopeBound:true,manualConsent:true,manualStep:true,editFocusCycles:3,
      evidenceVerified:true,inputVersions:toolEvidence.proof.scope.versions.length,
      inputAssets:draft.assetCount,completedSteps:1,evidence:'local',modelTokens:0,
      screenshot:{filename:'packaged-local-plan-draft.png',sha256:hash(draftImage)}};
    await agent.getByLabel('项目任务记录').selectOption('');
    await agent.getByLabel('核对范围').selectOption({index:1});
    await planner.locator('summary').click();
    await planner.getByRole('textbox').fill('复算回款率');
    const awaitingBasis=page.waitForResponse(r=>r.ok() && r.url().endsWith('/agent/plan-drafts'));
    await planner.getByRole('button',{name:'生成本地草案'}).click();
    const {data:{draft:metricDraft}}=await (await awaitingBasis).json();
    assert.equal(metricDraft.context.v,2);
    assert.equal(metricDraft.scopeHash,hash(Buffer.from(JSON.stringify(metricDraft.context))));
    assert.equal(metricDraft.context.totalFields,9);
    assert.deepEqual(metricDraft.context.items.map(i=>i.kind),['field','field','relationship','relationship']);
    const basis=planner.getByTestId('pa-basis');
    await basis.getByRole('button',{name:/签认依据/}).click();
    assert.equal(await basis.getByRole('link').count(),4);
    assert(await draftButton.isDisabled());
    await basis.evaluate(el=>el.scrollIntoView({block:'center'}));
    const basisImage=await page.screenshot({animations:'disabled'});
    freshFile(output,'packaged-signed-context.png',basisImage);
    await planner.getByRole('button',{name:'取消草案'}).click();
    await planner.getByRole('textbox').waitFor();
    assert.equal(await planner.locator('summary').first().evaluate(el=>el===document.activeElement),true);
    const signedContext={cancelFocusRestored:true,matched:true,sourceLinks:4,signedFields:2,signedRelationships:2,totalFields:9,cancelled:true,
      screenshot:{filename:'packaged-signed-context.png',sha256:hash(basisImage)}};
    await toggle.click();
    const training=page.getByRole('link',{name:'实训',exact:true});
    await training.focus();
    await page.keyboard.press('Enter');
    await page.getByRole('heading',{name:/合同与回款：一笔钱算几次/}).waitFor();
    await page.getByLabel('选择练习记录').selectOption(session.split('/').at(-1));
    await page.getByRole('heading',{name:/第 2 关/}).waitFor();
    assert.equal(await page.getByTestId('tr-reference').count(),0);
    await page.getByTestId('tr-source').getByRole('table').waitFor();
    const screenshots=[];
    for(const width of [1440,1024,390,320]) {
      await page.setViewportSize({width,height:width===1440?960:800});
      const over=await page.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
        ...Array.from(document.querySelectorAll('.workspace-scroll,.tr,.tr-layout,.tr-material,.tr-exercise'),
          el=>el.scrollWidth-el.clientWidth)));
      assert(over<=1,'browser overflow '+width);
      const filename='packaged-training-'+width+'.png';
      const capture=await page.screenshot({animations:'disabled'});
      freshFile(output,filename,capture);
      screenshots.push({filename,sha256:hash(capture),width});
    }
    await page.setViewportSize({width:1440,height:960});
    await page.goto(origin+'/projects/'+project.split('/').at(-1)+'/activity');
    await page.getByRole('heading',{name:'项目活动',exact:true}).waitFor();
    const activity=page.getByRole('list',{name:'活动记录'});
    await activity.locator('li').first().waitFor();
    await page.getByLabel('活动类别').selectOption('training');
    const onFilter=page.waitForResponse(r=>r.ok()&&r.url().includes('/activity?')&&r.url().includes('category=training'));
    await page.getByRole('button',{name:'应用筛选'}).focus();
    await page.keyboard.press('Enter');
    await onFilter;
    await activity.getByText('实训 · 完成四关',{exact:true}).waitFor();
    await page.setViewportSize({width:390,height:800});
    assert((await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth))<=1,'activity viewport overflows');
    const activityImage=await page.screenshot({animations:'disabled'});
    freshFile(output,'packaged-project-activity-390.png',activityImage);
    await page.setViewportSize({width:1440,height:960});
    await page.goto(origin+'/projects/'+project.split('/').at(-1)+'/metrics');
    await page.getByLabel('起始日（含）').fill('2026-06-01');
    await page.getByLabel('截止日（含）').fill('2026-06-30');
    await page.getByLabel('合同生效规则').selectOption('all-effective');
    await page.getByLabel('我确认所有合同均已生效且未撤销').check();
    await page.getByTestId('mt-teach').click();
    await page.getByRole('button',{name:'改按合同重算'}).click();
    const proposal=page.getByTestId('mr-proposal');
    await proposal.getByText(/合同额多计 100.00 元/).waitFor();
    const fixed=page.waitForResponse(r=>r.url().endsWith('/metrics/repair/verify')&&r.ok());
    await page.getByRole('button',{name:'确认并同源复算'}).click();
    const {data:repair}=await (await fixed).json();
    const repaired=page.getByTestId('mr-result');
    await repaired.getByText('独立复算一致',{exact:true}).waitFor();
    assert.equal(repair.plan.before.contractAmount,'280.00');
    assert.equal(repair.proof.after.contractAmount,'180.00');
    assert.equal(repair.proof.after.receiptAmount,'52.00');
    assert.equal(repair.proof.sameSources,true);assert.equal(repair.proof.appliedWrites,0);
    assert.equal(repair.proofHash,hash(Buffer.from(JSON.stringify(repair.proof))));
    const repairScreenshot=await page.screenshot({animations:'disabled'});
    freshFile(output,'packaged-metric-repair.png',repairScreenshot);
    const metricRepair={before:repair.plan.before,after:repair.proof.after,sameSources:true,confirmed:true,
      writes:0,screenshot:{filename:'packaged-metric-repair.png',sha256:hash(repairScreenshot)}};
    await page.getByRole('button',{name:'单表分组核验'}).click();
    await page.getByLabel('分组数据表').selectOption(repair.plan.source.find(x=>x.table==='contracts').assetId);
    await page.getByLabel('分组字段').selectOption('col_subject_id');
    await page.getByLabel('统计内容').selectOption('col_amount');
    const checkGroup=page.waitForResponse(r=>r.ok()&&r.url().endsWith('/metrics/group-check'));
    await page.getByRole('button',{name:'分组并复算'}).click();
    const {data:groups}=await (await checkGroup).json();
    await page.getByTestId('gm-result').getByText('逐组复算一致').waitFor();
    assert(groups.verified&&!groups.published);
    assert.equal(groups.source.inputRows,4);
    assert.deepEqual(groups.rows,groups.reference);
    assert.deepEqual(groups.rows.map(x=>[x.key,x.count,x.sumYuan]),[['001',2,'150.00'],['003',2,'30.00']]);
    const {fingerprint,...certificate}=groups;
    assert.equal(fingerprint,hash(Buffer.from(JSON.stringify(certificate))));
    const groupImage=await page.screenshot({animations:'disabled'});
    freshFile(output,'packaged-group-check.png',groupImage);
    const groupedMetric={inputRows:groups.source.inputRows,rows:groups.rows,verified:groups.verified,
      published:groups.published,fingerprint,screenshot:{filename:'packaged-group-check.png',sha256:hash(groupImage)}};
    await page.goto(origin+'/projects/'+project.split('/').at(-1)+'/knowledge?view=search');
    const knowledge=page.getByTestId('knowledge-provenance');
    const scan=page.waitForResponse(r=>r.ok()&&r.url().endsWith('/knowledge/search'));
    await knowledge.getByRole('button',{name:'检索知识'}).click();
    const {data:lookup}=await (await scan).json();
    assert.equal(lookup.usedForExecution,false);assert.equal(lookup.source,'local-metadata');
    const selectedMetric=lookup.items.find(h=>h.kind==='metric' && h.title==='合成回款率实测');
    assert(selectedMetric && selectedMetric.state==='current');
    assert(lookup.items.some(h=>h.kind==='field') && lookup.items.some(h=>h.kind==='relationship'));
    await knowledge.getByRole('link',{name:'查阅原始引用 合成回款率实测'}).click();
    const source=page.getByTestId('knowledge-reference-source');
    await source.getByText('合成回款率实测',{exact:true}).waitFor();
    assert.equal(await source.getByRole('link',{name:/打开资产/}).count(),3);
    const knowledgeScreenshot=await page.screenshot({animations:'disabled'});
    freshFile(output,'packaged-knowledge-provenance.png',knowledgeScreenshot);
    const knowledgeSearch={kinds:[...new Set(lookup.items.map(h=>h.kind))],sourceState:selectedMetric.state,
      source:'local-metadata',usedForExecution:false,proofLink:true,
      screenshot:{filename:'packaged-knowledge-provenance.png',sha256:hash(knowledgeScreenshot)}};
    await page.keyboard.press('Escape');
    await page.getByRole('tab',{name:'本地文档',exact:true}).click();
    const documents=page.getByTestId('knowledge-documents');
    await documents.getByRole('heading',{name:docName}).waitFor(); // exact document round-trip after native restart
    const originalLib=await (await get(port,project+'/knowledge/documents')).body;
    const persisted=JSON.parse(originalLib.toString()).data.documents[0];
    assert.equal(persisted.latest.sha256,hash(docOriginal));
    assert.equal(persisted.latest.revision,1);
    await documents.getByRole('button',{name:'上传新版本'}).click();
    const edit=page.getByRole('dialog');
    await edit.getByLabel('选择 UTF-8 TXT 或 Markdown').setInputFiles({name:docName,mimeType:'text/markdown',buffer:docNext});
    assert.equal(JSON.parse((await get(port,project+'/knowledge/documents')).body.toString()).data.retainedRevisions,1);
    await edit.getByRole('button',{name:'上传新版本'}).click();
    await documents.getByText('已保存版本 2。',{exact:true}).waitFor();
    await documents.getByRole('searchbox',{name:'文档关键词'}).fill('回款 人民币元');
    const docSearch=page.waitForResponse(r=>r.ok()&&r.url().endsWith('/knowledge/documents/search'));
    await documents.getByRole('button',{name:'检索文档'}).click();
    const docs=(await (await docSearch).json()).data;
    assert.equal(docs.projectId,project.split('/').at(-1));
    assert.equal(docs.usedForExecution,false);
    assert.equal(docs.includedInProjectBackup,false);
    assert.equal(docs.items.length,1);
    assert.equal(docs.items[0].line,4);
    assert.equal(docs.items[0].section,'审阅说明');
    assert.equal(docs.items[0].revision.sha256,hash(docNext));
    await documents.getByRole('link',{name:'查阅原文行'}).click();
    const docsSource=page.getByTestId('local-document-reference');
    await docsSource.locator('[aria-current=true]').getByText('当期回款单位为人民币元。',{exact:true}).waitFor();
    const oldBytes=await get(port,project+'/knowledge/documents/'+persisted.id+'/revisions/1/original');
    assert.equal(oldBytes.code,200);
    assert.deepEqual(oldBytes.body,docOriginal);
    const documentsImage=await page.screenshot({animations:'disabled'});
    freshFile(output,'packaged-knowledge-documents.png',documentsImage);
    const localDocuments={documents:1,revisions:2,restarted:true,sourceLine:4,sourceSection:docs.items[0].section,
      oldOriginalBytesVerified:true,usedForExecution:false,backupIncluded:false,
      screenshot:{filename:'packaged-knowledge-documents.png',sha256:hash(documentsImage)}};
    await page.goto(origin+'/system');
    await page.getByText('./workspace/db/datapilot.db',{exact:true}).waitFor();
    const diagnostic=await page.locator('body').innerText();
    assert(!diagnostic.includes(dir) && !diagnostic.includes('PID null') && diagnostic.includes('仅回环'));
    assert.deepEqual(errors,[]);assert.equal(external,0);assert.equal(failed,0);
    assert(local>5);
    return {chromiumVersion:browser.version(),localRequests:local,externalPageRequests:external,
      pageErrors:errors.length,httpErrors:failed,resumedStep:2,diagnosticsRelativePaths:true,keyboardTrainingEntry:true,keyboardActivityFilter:true,escapeReopenCancelCycles,offlineProbe,languageDraft,signedContext,modelLab,metricRepair,groupedMetric,knowledgeSearch,localDocuments,screenshots};
  } finally {await browser.close();}
}

export async function verifyPackage(dir,manifest) {
  const rel=path.relative(repo,dir).split(path.sep).join('/');
  assert(/^evidence\/codex\/checks\/isolated-win-\d{13}-[a-zA-Z0-9]{6}\/中文 解压验证$/.test(rel));
  check(dir,true);assert(!existsSync(path.join(dir,'workspace')));
  // Synthetic refusal controls only; no protected or existing data are inputs.
  for(const bad of ['../outside','C:/elsewhere','/absolute','test/CON','..\\escape','a/b:stream','a//b','bad.']) {
    assert.throws(()=>safe(bad));
  }
  for(const candidate of ['workspace/db/datapilot.db','old.env','config/datapilot.json','secret.pem','apps/web/dist/assets/x.js.map']) {
    assert.throws(()=>review(candidate,Buffer.from('excluded')));
  }
  for(const t of ['sk-'+'X'.repeat(32),'Bearer '+'q'.repeat(32),'-----BEGIN PRIVATE KEY-----',
      'C:'+String.fromCharCode(92)+'Users'+String.fromCharCode(92)+'sample','api_key="'+'z'.repeat(16)+'"']) {
    assert.throws(()=>review('service.mjs',Buffer.from(t)));
  }
  refusalControls(dir,manifest);
  let run=await launch(dir),project,session,query,boundary,browser,repeated,files=0;
  try {
    const {api,port}=run;
    refusedStartup(dir,'工作区已在使用');
    const health=await api('/api/v1/health');
    assert.equal(health.status,'ok');
    assert.equal(health.checks.database.schemaVersion,manifest.schemaVersion);
    assert.equal(health.checks.storage.dataRoot,'./workspace');
    const info=await api('/api/v1/system/info');
    assert.deepEqual(info.server,{host,port,loopbackOnly:true});
    assert.equal(info.paths.repoRoot,'.');
    assert.equal(info.paths.databaseFile,'./workspace/db/datapilot.db');
    assert.equal(info.version,manifest.version);
    assert.equal(info.configSource,'default');assert.deepEqual(info.configOverrides,[]);
    assert(Number.isInteger(info.pid) && info.pid>0);
    assert(!JSON.stringify([health,info]).includes('outside'));
    assert.equal((await get(port,'/api/v1/health',undefined,{Host:'test.invalid'})).code,403);
    assert.equal((await get(port,'/api/v1/system/info',undefined,{Origin:'http://other.invalid'})).code,403);
    const assistant=await api('/api/v1/ledger/assistant');
    assert.deepEqual(assistant,{enabled:false,model:'',remaining:0});
    assert.equal((await get(port,'/api/v1/ledger/assistant',{question:'合成测试'},{'x-datapilot-confirm':'once'})).code,409);
    const html=await get(port,'/');
    assert.equal(html.code,200);assert(html.headers['content-security-policy'].includes("connect-src 'self'"));
    for(const item of manifest.files.filter(item=>item.name.startsWith('apps/web/dist/'))) {
      const r=await get(port,'/'+item.name.slice('apps/web/dist/'.length));
      assert.equal(r.code,200,item.name);assert.equal(hash(r.body),item.sha256,item.name);files++;
    }
    const empty=await api('/api/v1/projects');
    assert.equal(empty.items.length,0,'unexpected existing project');
    project='/api/v1/projects/'+(await api('/api/v1/projects',{name:'中文 体验验证'},201)).id;
    const gate=await api(project+'/workflows/gate');
    assert(gate.capabilities.slice(1).every(c=>!c.tools.length && c.state==='authorization-required'));
    const course=project+'/training/a03';
    const lesson=(await api(course)).lesson;
    assert(lesson.synthetic && lesson.files.length===3);
    const opening=await api(course+'/sessions',{requestId:randomUUID(),lessonHash:lesson.lessonHash});
    session=course+'/sessions/'+opening.session.id;
    const recorded=await api(session+'/submit',{requestId:randomUUID(),lessonHash:lesson.lessonHash,revision:1,
      step:'grain',answer:{detailAmount:'000250.0',preAggregateBy:'contract'}});
    assert.equal(recorded.session.completedSteps,1);
    let certificate=(await api(course+'/sessions',{requestId:randomUUID(),lessonHash:lesson.lessonHash})).session;
    for(const [step,answer] of [
      ['grain',{detailAmount:'250',preAggregateBy:'contract'}],
      ['june',{contractAmount:'150',receiptAmount:'50',ratePct:'33.33'}],
      ['july',{contractAmount:'150',receiptAmount:'60',ratePct:'40'}],
      ['edges',{emptyRatePct:null,equalContractsAmount:'30'}]
    ]){
      assert.equal(certificate.nextStep,step);
      certificate=(await api(course+'/sessions/'+certificate.id+'/submit',{
        requestId:randomUUID(),lessonHash:lesson.lessonHash,revision:certificate.revision,step,answer})).session;
    }
    assert.equal(certificate.state,'completed');
    const completed=(await api(course+'/sessions/'+certificate.id+'/receipt')).receipt;
    assert.equal(completed.attemptCount,4);
    query=await ingestAndQuery(api,project,dir);
    boundary=await confirmOverLimit(run,project);
    const source=await api(project+'/data-sources',{name:'合成状态'});
    const batch=await api(project+'/ingest/batches',{sourceId:source.id});
    const b=project+'/ingest/batches/'+batch.id;
    const csv=Buffer.from('status,region\n'+'active,central\n'.repeat(12000));
    await api(b+'/files?name=status.csv',csv);
    const asset=(await api(b+'/commit',{})).assets[0];
    const status=(await api(project+'/assets/'+asset.assetId)).activeVersion.version;
    assert.equal(status.coverage.scannedRows,12000);
    assert.deepEqual((await api(project+'/knowledge/documents')).documents,[]);
    assert(!existsSync(path.join(dir,'workspace','knowledge-documents')));
    const docUpload=await get(port,project+'/knowledge/documents',docOriginal,{
      'Content-Type':docMime,'x-datapilot-file-name':encodeURIComponent(docName)});
    assert.equal(docUpload.code,201);
    assert.equal(JSON.parse(docUpload.body.toString()).data.document.latest.sha256,hash(docOriginal));
    const backup=await api(project+'/backups',{},201);
    const saved=await get(port,project+'/backups/'+backup.id+'/download');
    assert.equal(saved.code,200);
    const seen=await get(port,'/api/v1/projects/restores/preview',saved.body,{'Content-Type':'application/zip'});
    assert.equal(seen.code,200);
    repeated={rows:status.coverage.scannedRows,bytes:csv.length,contentHash:status.contentHash,projectZipPreview:true};
  } finally { await run.stop(); }
  run=await launch(dir);
  try {
    const history=await run.api(session);
    assert.equal(history.session.attempts[0].answer.detailAmount,'000250.0');
    assert.equal(history.session.nextStep,'june');
    assert.equal((await run.api('/api/v1/projects')).items.length,1);
    assert.equal((await run.api(project+'/assets')).items.length,4);
    browser=await browserResume(run.port,project,session,dir);
  } finally { await run.stop(); }
  const db=new DatabaseSync(path.join(dir,'workspace','db','datapilot.db'),{readOnly:true});
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
    const calls=db.prepare('SELECT provider,evidence,state,tool,charged_tokens FROM agent_provider_calls').all();
    assert.equal(calls.length,1);
    assert.deepEqual({...calls[0]},{provider:'local',evidence:'local',state:'succeeded',tool:'project.counts',charged_tokens:0});
    assert.equal(db.prepare('SELECT count(*) AS n FROM metric_local_publications').get().n,0);
  } finally {db.close();}
  return {windowsCmdBoots:2,gracefulStops:2,projectAfterRestart:true,attemptAfterRestart:true,assetCount:4,
    loopbackOnly:true,rejectedForeignHost:true,rejectedForeignOrigin:true,realModelDisabled:true,
    inheritedConfigIgnored:true,unmarkedWorkspaceRejected:true,unlistedFileRejected:true,
    concurrentStartupRejected:true,staticHashedResponses:files,syntheticSqlWorkers:query,
    boundary,browser,repeated,sqliteIntegrity:'ok',foreignKeyErrors:0,providerLedgerEntries:1,realModelLedgerEntries:0,publications:0};
}
