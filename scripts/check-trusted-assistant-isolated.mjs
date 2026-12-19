// Synthetic acceptance. Not distributed or called by the application.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { seedCatalog } from './catalog-seed.mjs';
import { check,directory,freshFile,hash,under } from './isolated-tools.mjs';

export const expectedQuestion='为什么是 150 元，我查出来是 250 元？';
const req=()=>randomUUID();
const ruleBase='/api/v1/projects';
export async function seedTrustedAssistant(api,root){
  const s=await seedCatalog(api,root);
  const met=s.project+'/metrics/',knowledge=s.project+'/knowledge/',qa=knowledge+'trusted-qa';
  const tools=s.project+'/agent/trusted-tool-runs',legacy=s.project+'/agent/control-runs';
  const query={...s.triple.query,mode:'detail-join'};
  const before=await api(met+'verify',query);
  const subject=before.rows.find(x=>x.subjectId==='001');
  assert.equal(subject.contractAmount,'250.00');
  assert.equal(before.reference.find(x=>x.subjectId==='001').contractAmount,'150.00');
  const proofRequest={query:before.query,beforeFingerprint:before.fingerprint};
  const diagnostic=await api(met+'repair/diagnose',proofRequest);
  const repair={...proofRequest,planHash:diagnostic.planHash,confirmRead:true};
  const latest=s.result.items.find(x=>x.kind==='triple').latest;
  const target={kind:'triple',origin:'receipt',definitionId:s.triple.id,receiptId:latest.id,fingerprint:latest.fingerprint};
  return {...s,met,knowledge,qa,tools,legacy,before,diagnostic,repair,target};
}

export async function captureTrustedRepair(api,s) {
  const existing=await api(s.met+'repair/verify',s.repair,200);
  assert.equal(existing.evidence,undefined);
  assert.equal((await api(s.qa+'/repairs')).items.length,0);
  const withEvidence={...s.repair,recordEvidence:true};
  const corrected=await api(s.met+'repair/verify',withEvidence);
  assert.equal(corrected.proof.appliedWrites,0); // No source modification; an explicit evidence record is separate.
  assert.equal(corrected.report.rows.find(x=>x.subjectId==='001').contractAmount,'150.00');
  assert.equal(corrected.report.rows.find(x=>x.subjectId==='001').receiptAmount,'50.00');
  const repair=corrected.evidence;
  assert(repair&&/^[a-f0-9]{64}$/.test(repair.sha256));
  const list=await api(s.qa+'/repairs');
  assert.equal(list.readOnly,true);assert.equal(list.items.length,1);
  assert.deepEqual(list.items.map(x=>({id:x.id,sha256:x.sha256})),[repair]);
  assert(list.items[0].subjects.includes('001'));
  assert.deepEqual((await api(s.met+'repair/verify',withEvidence)).evidence,repair);
  assert.equal((await api(s.qa+'/repairs')).items.length,1);
  const url=s.qa+'/repairs/'+repair.id+'?sha256='+repair.sha256;
  const detail=await api(url);
  assert.deepEqual(detail.reference,repair);assert.equal(detail.state,'historical');
  assert.equal(detail.unit,'元');assert.equal(detail.timezone,'Asia/Shanghai');
  assert.equal(detail.beforeFingerprint,s.before.fingerprint);
  assert.equal(detail.afterFingerprint,corrected.report.fingerprint);
  const x=detail.subjects.find(x=>x.subjectId==='001');
  assert(x);
  assert.equal(x.before.contractAmount,'250.00');assert.equal(x.after.contractAmount,'150.00');assert.equal(x.extraAmount,'100.00');
  assert.deepEqual(x.contracts.map(c=>[c.id,c.contractAmount,c.receiptCount,c.extraCopies]),[
    ['C001','100.00',2,1],['C002','50.00',0,0]
  ]);
  assert.deepEqual(x.contracts[0].receipts.map(r=>r.id),['P001','P002']);
  assert.deepEqual(x.contracts[0].receipts.map(r=>[r.coordinate.part,r.coordinate.row]),[[1,2],[1,3]]);
  assert.deepEqual(x.contracts.map(c=>[c.coordinate.part,c.coordinate.row]),[[1,2],[1,3]]);
  return {repair,detail,url,x,corrected};
}

function pointer(root,name){
  assert(name.startsWith('/'),name);
  return name.slice(1).split('/').reduce((x,key)=>x[key.replaceAll('~1','/').replaceAll('~0','~')],root);
}
export async function verifyTrustedRepairAnswer(api,s,proof,entry='explain'){
  const data=await api(s.qa,{entry,question:expectedQuestion,subjectId:'001',repair:proof.repair},200);
  assert.equal(data.projectId,s.p);assert.equal(data.models,false);assert.equal(data.usedForExecution,false);
  assert.equal(data.state,'historical');
  const facts=data.statements.filter(x=>x.kind==='fact');
  assert(facts.length>0);
  const all=facts.flatMap(r=>r.values);
  const money=all.filter(v=>v.unit==='元').map(r=>r.value);
  for(const n of ['250.00','100.00','150.00'])assert(money.includes(n),n+' was not backed by the old-corrected comparison');
  const text=facts.map(x=>x.text).join('\n');
  assert.match(text,/C001/);assert.match(text,/C002/);
  for(const v of all){
    assert.equal(v.basis.type,'repair');
    assert.equal(v.basis.id,proof.repair.id);assert.equal(v.basis.sha256,proof.repair.sha256);
    assert.equal(v.value,String(pointer(proof.detail,v.field)));
  }
  const matching=data.coordinates.filter(c=>['C001','C002','P001','P002'].includes(c.label));
  assert.equal(matching.length,4);
  const source=await api(s.qa+'/repair-rows',{repair:proof.repair,selection:matching},200);
  assert(source.items.every(r=>r.status==='present'));
  assert.deepEqual(source.items.map(r=>r.coordinate),matching);
  const map=new Map(source.items.map(r=>[r.coordinate.label,r.values]));
  for(const [id,value] of [['C001','100.00'],['C002','50.00'],['P001','20.00'],['P002','30.00']])
    assert(map.get(id)?.some(v=>v.raw===value),id+' raw amount not matched');
  return {data,source};
}

export async function freshGroupForTrusted(api,s){
  const group=s.met+'group-definitions',old=s.group;
  const g=await api(s.met+'group-check',old.query);
  const {definition}=await api(group,{name:'同一主体范围 · 合成新签口径',meaning:'供可信助手人工授权的独立核验',
    definitionId:old.id,expectedRevision:old.revision,expectedDefinitionHash:old.definitionHash,query:old.query,
    expectedFingerprint:g.fingerprint,requestId:req()},201);
  assert.equal(definition.revision,old.revision+1);
  assert((await api(group+'/'+definition.id)).receipts.every(x=>x.revision!==definition.revision));
  return definition;
}
export const metricTarget=(tool,kind,def)=>({tool,definition:{kind,definitionId:def.id,definitionHash:def.definitionHash,
  revision:kind==='group'?def.revision:null}});
export const commandBody=(runs,fields={})=>({requestId:req(),expectedRev:runs.revision,planHash:runs.planHash,...fields});
export const updateTool=async(api,s,run,action,body={})=>(await api(s.tools+'/'+run.id+'/'+action,
  commandBody(run,body))).run;
export async function createTrustedTool(api,s,target,callLimit=1) {
  const {run}=await api(s.tools,{requestId:req(),target,callLimit});
  assert.equal(run.protocol,2);assert.equal(run.plan.toolPolicy,2);assert.equal(run.plan.callLimit,callLimit);
  assert.deepEqual(run.plan.target,target);
  assert.equal(run.state,'planned');assert.equal(run.calls,0);assert.equal(run.nonce,null);
  return run;
}
export async function prepareTrustedTool(api,s,target,callLimit=1) {
  const created=await createTrustedTool(api,s,target,callLimit);
  const granted=await updateTool(api,s,created,'grant',{confirm:true});
  assert.equal(granted.state,'authorized');assert.equal(granted.calls,0);assert.equal(granted.nonce,null);
  const ready=await updateTool(api,s,granted,'prepare');
  assert.equal(ready.state,'confirmation');assert.equal(ready.calls,0);
  assert(ready.nonce&&ready.nonceExpiresAt);
  return ready;
}
export async function launchTrustedTool(api,s,target) {
  const prepared=await prepareTrustedTool(api,s,target),path=s.tools+'/'+prepared.id+'/execute';
  const request=commandBody(prepared,{confirm:true,nonce:prepared.nonce});
  const result=await api(path,request);
  assert.equal(result.run.state,'completed');assert.equal(result.run.calls,1);
  assert.equal(result.run.nonce,null);assert.equal(result.replayed,false);
  const replay=await api(path,request);
  assert.equal(replay.replayed,true);assert.deepEqual(replay.run.result,result.run.result);
  return {prepared,result:result.run,request,path};
}

function measure(file,p){
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    const rows=t=>Number(db.prepare('SELECT count(*) AS n FROM '+t+' WHERE project_id=?').get(p).n);
    return {repairs:rows('trusted_metric_repair_receipts'),v2:rows('trusted_tool_runs'),steps:rows('trusted_tool_steps'),
      group:rows('group_metric_receipts'),pair:rows('pair_metric_receipts'),ratio:rows('pair_ratio_receipts'),
      triple:rows('metric_registry_receipts'),assets:rows('asset_versions'),publications:rows('metric_local_publications'),
      provider:rows('agent_provider_calls'),grants:rows('permission_grants'),events:rows('project_events'),audits:rows('audit_events')};
  }finally{db.close();}
}

export async function verifyTrustedAssistantPackage(folder){
  const {launch}=await import('./check-isolated.mjs'),{chromium}=await import('playwright');
  check(folder,true);assert(!existsSync(under(folder,'workspace')));
  const output=path.dirname(folder),tmp=directory(output,'playwright-trusted',true);
  const dbFile=under(folder,'workspace/db/datapilot.db');
  let service,browser,s,proof,pair,group,noEvidence,shown,desktopSha,narrowSha,confirmedToolSha,oldRun;
  const external=[],errors=[],browserPosts=[];
  async function stop(){const r=service;service=null;await r?.stop();}
  try{
    service=await launch(folder);
    const {api,port}=service,origin='http://127.0.0.1:'+port;
    s=await seedTrustedAssistant(api,folder);
    const missing=await api(s.qa,{entry:'explain',question:expectedQuestion,subjectId:'001'},200);
    assert.equal(missing.state,'missing');
    assert.equal(missing.models,false);assert.equal(missing.usedForExecution,false);
    assert.deepEqual(missing.statements.flatMap(x=>x.values),[]);
    assert(missing.statements.some(x=>x.kind==='missing'&&x.text.includes('没有足够证据')));
    noEvidence=missing.statements.length>0;
    proof=await captureTrustedRepair(api,s);
    const readOnly=measure(dbFile,s.p);
    await verifyTrustedRepairAnswer(api,s,proof);
    assert.deepEqual(measure(dbFile,s.p),readOnly);
    const shape={tool:'evidence.read',target:s.target};
    const read=await launchTrustedTool(api,s,shape);
    assert.equal(read.result.result.kind,'evidence');
    assert.equal(measure(dbFile,s.p).triple,readOnly.triple);

    const env={SystemRoot:process.env.SystemRoot,ComSpec:process.env.ComSpec,
      PATH:path.join(process.env.SystemRoot,'System32'),TEMP:tmp,TMP:tmp};
    browser=await chromium.launch({executablePath:process.env.DP_CHROME||'C:/Program Files/Google/Chrome/Application/chrome.exe',
      headless:true,env,args:['--disable-background-networking','--disable-component-update','--disable-sync','--no-pings',
        '--disable-default-apps','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const context=await browser.newContext({locale:'zh-CN',serviceWorkers:'block',viewport:{width:1440,height:960},acceptDownloads:true});
    await context.route('**/*',r=>{
      if(new URL(r.request().url()).origin===origin)return r.continue();
      external.push('blocked');return r.abort('blockedbyclient');
    });
    const page=await context.newPage();
    page.setDefaultTimeout(12000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('response',r=>{if(r.status()>=400)errors.push(r.status());});
    page.on('request',r=>{if(r.method()==='POST')browserPosts.push(new URL(r.url()).pathname);});
    const beforeBrowser=measure(dbFile,s.p);
    const entry=origin+'/projects/'+s.p+'/knowledge?view=trusted';
    await page.goto(entry);
    const assistant=page.getByTestId('trusted-assistant');
    await assistant.waitFor();
    await assistant.getByRole('tab',{name:'解释数字',exact:true}).click();
    await assistant.getByLabel('可信问题',{exact:true}).fill(expectedQuestion);
    await assistant.getByLabel('问答证据来源',{exact:true}).selectOption('repair');
    await assistant.getByLabel('选择已存修复证据',{exact:true}).selectOption(proof.repair.id);
    await assistant.getByLabel('核验主体',{exact:true}).selectOption('001');
    const requested=page.waitForResponse(r=>r.url()===origin+s.qa&&r.request().method()==='POST'&&r.status()===200);
    await assistant.getByRole('button',{name:'查找依据',exact:true}).click();
    shown=(await (await requested).json()).data;
    const answer=assistant.getByTestId('trusted-qa-answer');
    await answer.waitFor();
    assert.equal(shown.state,'historical');
    const money=shown.statements.flatMap(r=>r.values).filter(x=>x.unit==='元').map(x=>x.value);
    for(const amount of ['250.00','100.00','150.00'])assert(money.includes(amount));
    await answer.getByText(/C001/).first().waitFor();
    async function shot(tag){
      await page.evaluate(()=>document.fonts.ready);
      assert((await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth))<=1,'trusted view overflows');
      const png=await page.screenshot({animations:'disabled'});
      freshFile(output,'packaged-trusted-assistant-'+tag+'.png',png);
      return hash(png);
    }
    desktopSha=await shot('1440');
    const savedJson=page.waitForEvent('download');
    await answer.getByRole('button',{name:'下载问答 JSON',exact:true}).click();
    const pathJson=await (await savedJson).path();
    const fs=await import('node:fs');
    assert.deepEqual(JSON.parse(fs.readFileSync(pathJson,'utf8')),shown);
    await page.setViewportSize({width:390,height:844});
    await answer.getByRole('button',{name:'查看原差异证据',exact:true}).first().click();
    const detail=page.getByTestId('trusted-repair-proof');
    await detail.waitFor();
    await detail.getByText('追溯来源行',{exact:true}).click();
    const physical=detail.getByLabel('选择差异来源行',{exact:true});
    await physical.selectOption({label:(await physical.locator('option').allTextContents()).find(x=>x.includes('C001'))});
    await detail.getByRole('button',{name:'读取差异原文行',exact:true}).click();
    await detail.getByTestId('trusted-repair-row').waitFor();
    narrowSha=await shot('390');
    assert(browserPosts.every(x=>[s.project+'/open',s.qa,s.qa+'/repair-rows'].includes(x)));
    const afterBrowser=measure(dbFile,s.p);
    assert.equal(afterBrowser.repairs,beforeBrowser.repairs);
    assert.equal(afterBrowser.pair,beforeBrowser.pair);
    assert.equal(afterBrowser.group,beforeBrowser.group);
    assert.equal(afterBrowser.v2,beforeBrowser.v2);
    const fresh=await freshGroupForTrusted(api,s);
    const draft=await createTrustedTool(api,s,metricTarget('metric.group.verify','group',fresh));
    const control=s.tools+'/'+draft.id;
    await page.goto(entry+'&pane=tools&run='+draft.id);
    const card=page.getByTestId('trusted-tool-run');
    await card.waitFor();
    const pending=(action)=>page.waitForResponse(r=>r.url()===origin+control+'/'+action&&r.request().method()==='POST'&&r.status()===201);
    const say=(name)=>card.getByRole('button',{name,exact:true});
    assert(await say('授权此步骤').isDisabled());
    await card.getByRole('checkbox',{name:/我只授权以上项目/}).check();
    const granting=pending('grant');await say('授权此步骤').click();
    assert.equal((await (await granting).json()).data.run.state,'authorized');
    assert.equal(measure(dbFile,s.p).group,afterBrowser.group);
    const preparing=pending('prepare');await say('生成一次执行确认').click();
    const prepared=(await (await preparing).json()).data.run;
    assert.equal(prepared.state,'confirmation');
    assert.equal(measure(dbFile,s.p).group,afterBrowser.group);
    assert(await say('确认复算并留档').isDisabled());
    await card.getByRole('checkbox',{name:/我确认按原口径复算并记录回执/}).check();
    const executing=pending('execute');await say('确认复算并留档').click();
    const execution=await executing,result=(await execution.json()).data.run;
    const executed=execution.request().postDataJSON();
    group={prepared,result,path:control+'/execute',request:executed};
    assert.equal(result.state,'completed');assert.equal(result.calls,1);
    await card.getByTestId('trusted-tool-result').waitFor();
    confirmedToolSha=await shot('tool-confirmed-390');
    assert(browserPosts.every(x=>[s.project+'/open',s.qa,s.qa+'/repair-rows',
      control+'/grant',control+'/prepare',control+'/execute'].includes(x)));
    assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
    await browser.close();browser=null;
    pair=await launchTrustedTool(api,s,metricTarget('metric.pair.verify','pair',s.pair));
    assert.equal(group.result.result.kind,'verification');
    assert.equal(pair.result.result.kind,'verification');
    assert.equal(group.result.result.reference.kind,'group');assert.equal(pair.result.result.reference.kind,'pair');
    const after=measure(dbFile,s.p);
    assert.equal(after.group,afterBrowser.group+1);
    assert.equal(after.pair,afterBrowser.pair+1);
    assert.equal(after.repairs,1);assert.equal(after.assets,afterBrowser.assets);
    assert.equal(after.provider,0);assert.equal(after.publications,0);
    const limited=await prepareTrustedTool(api,s,metricTarget('metric.pair.verify','pair',s.pair),0);
    const blocked=await updateTool(api,s,limited,'execute',{confirm:true,nonce:limited.nonce});
    assert.equal(blocked.state,'blocked');assert.equal(blocked.block,'budget');
    assert.equal(blocked.calls,0);assert.equal(measure(dbFile,s.p).pair,after.pair);
    oldRun=(await api(s.legacy,{requestId:req(),confirmRead:true,callLimit:1},201)).run;
    assert.deepEqual(oldRun.plan,['project.counts']);
    await api(s.tools+'/'+oldRun.id,undefined,404);
    await api(s.legacy+'/'+pair.result.id,undefined,404);
    await stop();service=await launch(folder);
    const again=service.api;
    for(const x of [group,pair]){
      assert.deepEqual((await again(s.tools+'/'+x.result.id)).run,x.result);
      const replay=await again(x.path,x.request);
      assert.equal(replay.replayed,true);assert.deepEqual(replay.run.result,x.result.result);
    }
    assert.equal(measure(dbFile,s.p).group,after.group);assert.equal(measure(dbFile,s.p).pair,after.pair);
    assert.deepEqual((await again(s.legacy+'/'+oldRun.id)).run.plan,['project.counts']);
    await verifyTrustedRepairAnswer(again,s,proof);
  }finally{await browser?.close();await stop();}
  const results={windowsLauncher:true,desktopSha,narrowSha,confirmedToolSha,noEvidenceRefusesNumbers:noEvidence,
    originalDifference:{subject:'001',wrong:'250.00',repeated:'100.00',right:'150.00',unit:'元',contractIds:['C001','C002']},
    drawingFromStoredProof:true,visibleFactsEqualDownloadJson:true,preciseSourceRead:true,readOnlyBrowsing:true,
    toolProtocol:2,manualGroupReceipt:group.result.result.reference,manualPairReceipt:pair.result.result.reference,
    oneCommitAndReplayAfterRestart:true,zeroBudgetBlocked:true,oldPlanUnexpanded:true,models:false,external:external.length,errors:errors.length};
  freshFile(output,'packaged-trusted-assistant.json',Buffer.from(JSON.stringify(results,null,2)+'\n'));
  return results;
}
