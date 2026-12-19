import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test,expect,type Page,type APIRequestContext } from '@playwright/test';
import { screenshotPath } from './capture.js';

type Asset={assetId:string;versionId:string};
async function sample(request:APIRequestContext,mode:'contract-grain'|'detail-join'='contract-grain') {
  const project=await request.post('/api/v1/projects',{
    data:{name:'助手验收 · '+randomUUID().slice(0,6),templateId:'blank'},headers:{'idempotency-key':randomUUID()}
  });
  expect(project.status()).toBe(201);
  const id:string=(await project.json()).data.id;
  const base='/api/v1/projects/'+id;
  async function post(path:string,data:object) {
    const response=await request.post(base+path,{data});
    expect(response.ok(),path).toBeTruthy();
    return (await response.json()).data;
  }
  const {id:sourceId}=await post('/data-sources',{name:'合成台账'});
  async function table(name:string,file:string):Promise<Asset> {
    const batch='/ingest/batches/'+(await post('/ingest/batches',{sourceId})).id;
    const upload=await request.post(base+batch+'/files?name='+encodeURIComponent(name+'.csv'),{
      headers:{'content-type':'text/csv'},
      data:await readFile('fixtures/synthetic/a03-workbench/'+file+'.csv')
    });
    expect(upload.status()).toBe(201);
    return (await post(batch+'/commit',{})).assets[0];
  }
  const hosts=await table('企业名册','hosts');
  const contracts=await table('合同台账','contracts');
  const payments=await table('回款流水','receipts');
  async function relation(left:Asset,right:Asset,key:string) {
    const relation=await post('/relationships',{
      leftAssetId:left.assetId,leftVersionId:left.versionId,leftKeys:[key],
      rightAssetId:right.assetId,rightVersionId:right.versionId,rightKeys:[key],cardinality:'1:N'
    });
    await post('/relationships/'+relation.id+'/confirm',{reason:'合成样本按唯一业务编号关联'});
    return relation.id;
  }
  const first=await relation(hosts,contracts,'col_subject_id');
  const second=await relation(contracts,payments,'col_contract_id');
  async function sign(asset:Asset,fieldKey:string,unit:string,expectedRevision=0) {
    const identity={assetId:asset.assetId,assetVersionId:asset.versionId,fieldKey};
    const c=await post('/knowledge/candidates',{...identity,expectedRevision,definition:'合成字段 '+fieldKey,unit,sourceRef:'合成口径 '+expectedRevision});
    await post('/knowledge/decisions',{...identity,expectedRevision:expectedRevision+1,
      candidateId:c.candidates.at(-1).id,reason:'已按合成字典核对'});
  }
  await sign(contracts,'col_amount','元');
  await sign(payments,'col_amount','元');
  const query={relationshipIds:[first,second],from:'2026-06-01',asOf:'2026-06-30',status:'all-effective',mode,
    contractAmount:'col_amount',contractDate:'col_start_day',receiptAmount:'col_amount',receiptDate:'col_paid_day',receiptId:'col_receipt_id'};
  const {fingerprint}=await post('/metrics/verify',query);
  const {definition}=await post('/metrics/definitions',{name:'六月应收回款率',expectedRevision:0,
    requestId:randomUUID(),expectedFingerprint:fingerprint,query});
  const runs=base+'/agent/runs';
  return {id,definition,base,runs,fingerprint,change:()=>sign(payments,'col_amount','元',2)};
}

type Seed=Awaited<ReturnType<typeof sample>>;
const panel=(page:Page)=>page.getByTestId('project-agent');
const button=(page:Page,name:string)=>panel(page).getByRole('button',{name,exact:true});
const log=(page:Page)=>panel(page).getByRole('list',{name:'操作时间线'});
const history=(page:Page)=>panel(page).getByLabel('项目任务记录');
async function open(page:Page,s:Seed) {
  await page.goto('/projects/'+s.id);
  await page.getByRole('button',{name:'切换 AI 面板'}).click();
  await expect(panel(page)).toBeVisible();
  await expect(page.getByRole('link',{name:'前往核对助手'})).toHaveAttribute('href','/ledger.html');
  await expect(panel(page)).toContainText('不改数据、不签认、不发布、不外发');
}
async function plan(page:Page,s:Seed,limit=2) {
  await panel(page).getByLabel('核对范围').selectOption(s.definition.id);
  await expect(panel(page)).toContainText('六月应收回款率');
  await panel(page).getByLabel('建议次数上限').selectOption(String(limit));
  if(limit===1) await expect(panel(page)).toContainText('只够盘点');
  const out=page.waitForResponse(r=>r.url().endsWith(s.runs) && r.request().method()==='POST');
  await button(page,'创建计划').click();
  const r=(await (await out).json()).data.run;
  expect(r).toMatchObject({provider:'local',state:'planned',metric:{definitionId:s.definition.id,
    definitionHash:s.definition.definitionHash,revision:1},budget:{calls:0,callLimit:limit}});
  await expect(button(page,'获取建议')).toBeEnabled();
  await expect(button(page,'确认执行这一步')).toHaveCount(0);
  return r.id as string;
}
async function first(page:Page) {
  await button(page,'获取建议').click();
  await expect(page.getByTestId('pa-action')).toContainText('建议执行：盘点项目');
  await expect(log(page)).not.toContainText('可用资产');
  await button(page,'确认执行这一步').click();
  await expect(log(page)).toContainText('可用资产 3 项 · 指标定义 1 个');
}
async function second(page:Page) {
  await button(page,'获取建议').click();
  await expect(page.getByTestId('pa-action')).toContainText('建议执行：复算指标');
  await expect(page.getByTestId('pa-verification')).toHaveCount(0);
}
async function fit(page:Page,width:number) {
  await page.setViewportSize({width,height:width>1000?900:760});
  await expect.poll(()=>page.evaluate(()=>{
    const els=document.querySelectorAll<HTMLElement>('.ai-panel, .ai-panel-body, .pa, .pa-stack, .pa-action, .pa-log');
    return Math.max(document.documentElement.scrollWidth-innerWidth,...Array.from(els,e=>e.scrollWidth-e.clientWidth));
  }),{message:'助手不能横向溢出 '+width}).toBeLessThanOrEqual(1);
}
async function shot(page:Page,stem:string) {
  await page.locator('.ai-panel-body').evaluate(el=>{el.scrollTop=0;});
  await page.screenshot({path:screenshotPath('project-agent-'+stem+'.png'),animations:'disabled'});
}

test('只读助手：顶部面板、手动分步、回执丢失补读、重载继续与七种宽度',async({request,page})=>{
  const s=await sample(request);
  const errors:string[]=[];
  const outgoing:string[]=[];
  const posts:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',req=>{
    if(new URL(req.url()).hostname!=='127.0.0.1') outgoing.push('unexpected');
    if(req.method()==='POST' && req.url().includes('/agent/')) posts.push(new URL(req.url()).pathname);
  });
  await open(page,s);
  await fit(page,1440);
  const id=await plan(page,s);
  const target=s.runs+'/'+id;
  expect(posts).toEqual([s.runs]);
  await button(page,'获取建议').click();
  await expect(page.getByTestId('pa-action')).toContainText('建议执行：盘点项目');
  expect(posts).toEqual([s.runs,target+'/suggest']);
  await shot(page,'suggested');
  await page.reload();
  await page.getByRole('button',{name:'切换 AI 面板'}).click();
  await history(page).selectOption(id);
  await expect(button(page,'确认执行这一步')).toBeEnabled();
  expect(posts).toHaveLength(2);
  await page.route('**'+target+'/execute',async route=>{
    const committed=await route.fetch();
    expect(committed.status()).toBe(201);
    await route.abort('failed');
  },{times:1});
  await button(page,'确认执行这一步').click();
  await expect(log(page)).toContainText('可用资产 3 项 · 指标定义 1 个');
  await expect(panel(page)).toContainText('已从服务重新取得任务进度');
  await second(page);
  const req=page.waitForRequest(r=>r.url().endsWith(target+'/execute'));
  await button(page,'确认执行这一步').click();
  expect((await req).postDataJSON()).toMatchObject({tool:'metric.verify',revision:6,confirm:true});
  await expect(page.getByTestId('pa-verification')).toContainText('两路计算一致 · 3 个主体');
  await expect(page.getByTestId('pa-verification')).toContainText('还有 7 个字段未签认');
  await expect(page.getByTestId('pa-verification')).toContainText(s.fingerprint.slice(0,12));
  await expect(page.getByTestId('pa-budget')).toContainText('已用建议 2 / 2 次');
  await expect(log(page).getByRole('listitem')).toHaveCount(7);
  await expect(button(page,'确认执行这一步')).toHaveCount(0);
  expect(posts).toEqual([s.runs,target+'/suggest',target+'/execute',target+'/suggest',target+'/execute']);
  const data=(await (await request.get(s.base+'/metrics/definitions/'+s.definition.id)).json()).data;
  expect(data.receipts).toEqual([]);
  expect((await (await request.get(s.base+'/metrics/publications')).json()).data.items).toEqual([]);
  await shot(page,'completed');
  for(const width of [1920,1440,1280,1024,768,390,320]) await fit(page,width);
  await page.getByRole('button',{name:'关闭 AI 面板'}).click();
  await page.getByTestId('theme-toggle').click();
  await page.getByRole('button',{name:'切换 AI 面板'}).click();
  await expect(page.getByRole('button',{name:'关闭 AI 面板'})).toBeFocused();
  await history(page).selectOption(id);
  await expect(log(page)).toContainText('核验指纹');
  await shot(page,'320-dark');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button',{name:'切换 AI 面板'})).toBeFocused();
  expect(outgoing).toEqual([]);expect(errors).toEqual([]);
});

test('只读助手：预算只有一次，先完成项目盘点，随后明确阻断复算',async({request,page})=>{
  const s=await sample(request);
  await open(page,s);
  const id=await plan(page,s,1);
  await first(page);
  await expect(page.getByTestId('pa-budget')).toContainText('剩余 0 次');
  await button(page,'检查预算限制').click();
  await expect(page.getByTestId('pa-action')).toContainText('未执行下一步');
  await expect(button(page,'确认执行这一步')).toHaveCount(0);
  const actual=(await (await request.get(s.runs+'/'+id)).json()).data.run;
  expect(actual).toMatchObject({state:'blocked',budget:{calls:1,spentTokens:0}});
  expect(actual.timeline.at(-1)).toMatchObject({kind:'blocked',reason:'budget',result:null});
  await shot(page,'blocked');
});

test('只读助手：只做盘点、停止后不能派发，其他项目不显示旧任务',async({request,page})=>{
  const s=await sample(request);
  await open(page,s);
  await fit(page,320);
  await button(page,'创建计划').click();
  await first(page);
  await expect(page.getByTestId('pa-action')).toContainText('已完成只读核对');
  await history(page).selectOption('');
  const id=await plan(page,s);
  await button(page,'获取建议').click();
  await expect(button(page,'确认执行这一步')).toBeVisible();
  await fit(page,320);
  await shot(page,'320-confirm');
  await button(page,'停止任务').click();
  await expect(log(page)).toContainText('手动停止');
  await expect(button(page,'确认执行这一步')).toHaveCount(0);
  await page.reload();
  await page.getByRole('button',{name:'切换 AI 面板'}).click();
  await history(page).selectOption(id);
  await expect(log(page)).not.toContainText('可用资产');
  await expect(log(page)).toContainText('手动停止');
  await open(page,await sample(request));
  await expect(panel(page).getByLabel('核对范围').locator('option')).toHaveCount(2);
  await expect(history(page).locator('option')).toHaveCount(1);
  await expect(log(page)).toHaveCount(0);
});

test('只读助手：教学错例和签认变动均被拦截，不显示无依据的成功结果',async({request,page})=>{
  const bad=await sample(request,'detail-join');
  await open(page,bad);
  await plan(page,bad);await first(page);await second(page);
  await button(page,'确认执行这一步').click();
  await expect(page.getByTestId('pa-action')).toContainText('逐主体结果不一致');
  await expect(page.getByTestId('pa-verification')).toContainText('未通过核验');
  await expect(page.getByTestId('pa-verification')).not.toContainText('差异 0 项');
  await shot(page,'mismatch');
  const stale=await sample(request);
  await open(page,stale);
  const id=await plan(page,stale);
  await first(page);await second(page);await stale.change();
  await button(page,'确认执行这一步').click();
  await expect(page.getByTestId('pa-action')).toContainText('签认已变化');
  await expect(page.getByTestId('pa-verification')).toHaveCount(0);
  const current=(await (await request.get(stale.runs+'/'+id)).json()).data.run;
  expect(current.timeline.at(-1)).toMatchObject({kind:'blocked',reason:'stale',result:null});
});

test('只读助手：创建响应丢失重用原请求，领取建议时可停止，迟到回执不再执行',async({request,page})=>{
  const s=await sample(request);
  await open(page,s);
  const ids:string[]=[];
  page.on('request',r=>{
    if(r.url().endsWith(s.runs) && r.method()==='POST') ids.push(r.postDataJSON().requestId);
  });
  await page.route('**'+s.runs,async route=>{
    const saved=await route.fetch();
    expect(saved.status()).toBe(201);
    await route.abort('failed');
  },{times:1});
  await button(page,'创建计划').click();
  await expect(button(page,'重试原请求')).toBeEnabled();
  await expect(button(page,'创建计划')).toBeDisabled();
  await button(page,'重试原请求').click();
  await expect(button(page,'获取建议')).toBeEnabled();
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
  const list=(await (await request.get(s.runs)).json()).data.items;
  expect(list).toHaveLength(1);
  const path=s.runs+'/'+list[0].id;
  // Hold the successful response, not the backend: a concurrent stop must
  // reread the authoritative state and ignore the late suggestion.
  let resume!:()=>void, committed!:()=>void;
  const sent=new Promise<void>(resolve=>{committed=resolve;});
  const blocked=new Promise<void>(resolve=>{resume=resolve;});
  await page.route('**'+path+'/suggest',async route=>{
    const response=await route.fetch();
    committed();
    await blocked;
    await route.fulfill({response}).catch(()=>{ /* Client has cancelled this request. */ });
  },{times:1});
  await button(page,'获取建议').click();
  try {
    await sent;
    await button(page,'停止任务').click();
    await expect(log(page)).toContainText('手动停止');
  } finally { resume(); }
  await button(page,'刷新任务状态').click();
  await expect(log(page)).toContainText('手动停止');
  await expect(button(page,'确认执行这一步')).toHaveCount(0);
  const state=(await (await request.get(path)).json()).data.run;
  expect(state.state).toBe('stopped');
  expect(state.timeline.map((x:{kind:string})=>x.kind)).toEqual(['planned','selecting','suggested','stopped']);
});


async function controlled(page:Page,seed:Seed) {
  await open(page,seed);
  await page.getByRole('button',{name:'受控只读'}).click();
  await expect(panel(page)).toContainText('可暂停、撤回授权');
  return {...seed,runs:seed.base+'/agent/control-runs'};
}
async function grantAndPlan(page:Page,s:Seed,limit=4) {
  const consent=panel(page).getByRole('checkbox',{name:/我授权本任务/});
  await expect(button(page,'创建计划')).toBeDisabled();
  await consent.check();
  await panel(page).getByLabel('核对范围').selectOption(s.definition.id);
  await expect(consent).not.toBeChecked();
  await panel(page).getByLabel('建议次数上限').selectOption(String(limit));
  await consent.check();
  const request=page.waitForRequest(r=>r.url().endsWith(s.runs) && r.method()==='POST');
  await button(page,'创建计划').click();
  expect((await request).postDataJSON()).toMatchObject({confirmRead:true,callLimit:limit,
    metric:{definitionId:s.definition.id,definitionHash:s.definition.definitionHash}});
  await expect(page.getByTestId('pa-rights')).toContainText('只读授权有效');
  await expect(log(page).getByRole('listitem')).toHaveCount(1);
  return await history(page).inputValue();
}
async function readSession(request:APIRequestContext,path:string) {
  const response=await request.get(path);
  expect(response.status()).toBe(200);
  return (await response.json()).data.run;
}
async function inactive(page:Page) {
  await expect(button(page,'获取建议')).toBeDisabled();
  await expect(button(page,'确认执行这一步')).toHaveCount(0);
  await expect(page.getByTestId('pa-action')).toHaveCount(0);
}

test('受控助手：明确授权、刷新后恢复，不重跑已完成的步骤，不复用暂停前的建议',async({request,page})=>{
  const seed=await sample(request);
  const s=await controlled(page,seed);
  const events:string[]=[];
  page.on('request',r=>{
    if(r.url().includes('/agent/') && r.method()==='POST') events.push(new URL(r.url()).pathname.split('/').at(-1)!);
  });
  await fit(page,1440);
  const id=await grantAndPlan(page,s);
  const path=s.runs+'/'+id;
  await first(page);await second(page);
  const before=await readSession(request,path);
  expect(before).toMatchObject({state:'suggested',revision:6,lease:{generation:1,canDispatch:true},budget:{calls:2}});
  await button(page,'暂停任务').click();
  await expect(page.getByTestId('pa-rights')).toContainText('保留 1 个已完成步骤');
  await inactive(page);
  await expect(log(page)).toContainText('建议 · 复算指标 · 已作废');
  await shot(page,'control-paused');
  await page.reload();
  await page.getByRole('button',{name:'切换 AI 面板'}).click();
  await expect(history(page).locator('option')).toHaveCount(1);
  await page.getByRole('button',{name:'受控只读'}).click();
  await history(page).selectOption(id);
  await inactive(page);
  await button(page,'恢复任务').click();
  await expect(button(page,'获取建议')).toBeEnabled();
  await expect(button(page,'确认执行这一步')).toHaveCount(0);
  const resumed=await readSession(request,path);
  expect(resumed).toMatchObject({state:'planned',nextTool:'metric.verify',suggestionId:null,lease:{generation:3},budget:{calls:2}});
  expect(events).toEqual(['control-runs','suggest','execute','suggest','pause','resume']);
  await second(page);
  expect((await readSession(request,path)).suggestionId).not.toBe(before.suggestionId);
  await button(page,'确认执行这一步').click();
  await expect(page.getByTestId('pa-verification')).toContainText('两路计算一致');
  const final=await readSession(request,path);
  expect(final).toMatchObject({state:'completed',lease:{canDispatch:false},budget:{calls:3,spentTokens:0}});
  expect(final.timeline.filter((e:{kind:string})=>e.kind==='executed')
    .map((e:{tool:string})=>e.tool)).toEqual(['project.counts','metric.verify']);
  await expect(page.getByTestId('pa-rights')).toHaveCount(0);
  await shot(page,'control-completed');
  expect((await (await request.get(seed.runs)).json()).data.items).toEqual([]);
  expect((await (await request.get(seed.base+'/metrics/definitions/'+seed.definition.id)).json()).data.receipts).toEqual([]);
});

test('受控助手：跨标签撤回后旧确认失效，再次授权仍暂停，恢复后仍需获取新建议',async({request,page,context})=>{
  const seed=await sample(request);
  const s=await controlled(page,seed);
  const id=await grantAndPlan(page,s);
  const path=s.runs+'/'+id;
  await first(page);await second(page);
  const other=await context.newPage();
  await controlled(other,seed);
  await history(other).selectOption(id);
  await expect(button(other,'确认执行这一步')).toBeEnabled();
  await button(page,'撤回授权').click();
  await expect(page.getByTestId('pa-rights')).toContainText('只读权限已撤回');
  await inactive(page);
  await expect(button(page,'恢复任务')).toHaveCount(0);
  await expect(button(page,'重新授权')).toBeDisabled();
  const denied=other.waitForResponse(r=>r.url().endsWith(path+'/execute'));
  await button(other,'确认执行这一步').click();
  expect((await denied).status()).toBe(409);
  await inactive(other);
  await expect(other.getByTestId('pa-rights')).toContainText('只读权限已撤回');
  await other.close();
  for(const width of [1920,1440,1280,1024,768,390,320]) await fit(page,width);
  await shot(page,'control-revoked-320');
  await fit(page,1440);await shot(page,'control-revoked');
  await panel(page).getByRole('checkbox',{name:/我重新授权本任务/}).check();
  const granted=page.waitForRequest(r=>r.url().endsWith(path+'/grant'));
  await button(page,'重新授权').click();
  expect((await granted).postDataJSON()).toMatchObject({confirmRead:true,generation:2,revision:7});
  await expect(page.getByTestId('pa-rights')).toContainText('已授权 · 暂停中');
  await inactive(page);
  await shot(page,'control-regranted');
  const state=await readSession(request,path);
  expect(state).toMatchObject({state:'paused',suggestionId:null,pending:null,lease:{granted:true,generation:3,canDispatch:false},budget:{calls:2}});
  await button(page,'恢复任务').click();
  await expect(button(page,'获取建议')).toBeEnabled();
  await expect(button(page,'确认执行这一步')).toHaveCount(0);
  await second(page);await button(page,'确认执行这一步').click();
  await expect(page.getByTestId('pa-verification')).toContainText('两路计算一致');
  await expect(log(page).getByText('执行 · 盘点项目',{exact:true})).toHaveCount(1);
  await expect(log(page).getByText('执行 · 复算指标',{exact:true})).toHaveCount(1);
});

test('受控助手：暂停不退回建议次数；撤回后可真正停止且不能再恢复',async({request,page})=>{
  const seed=await sample(request);
  const s=await controlled(page,seed);
  const id=await grantAndPlan(page,s,2);
  await first(page);await second(page);
  await button(page,'暂停任务').click();
  await button(page,'恢复任务').click();
  await button(page,'检查预算限制').click();
  await expect(page.getByTestId('pa-action')).toContainText('建议次数已用完');
  const old=await readSession(request,s.runs+'/'+id);
  expect(old).toMatchObject({state:'blocked',budget:{calls:2,remainingCalls:0}});
  expect(old.timeline.at(-1).reason).toBe('budget');
  await history(page).selectOption('');
  const stopId=await grantAndPlan(page,s);
  await button(page,'暂停任务').click();
  await button(page,'撤回授权').click();
  await inactive(page);
  await button(page,'停止任务').click();
  await expect(page.getByTestId('pa-rights')).toContainText('停止后不能恢复');
  await button(page,'返回').click();
  expect((await readSession(request,s.runs+'/'+stopId)).state).toBe('paused');
  await button(page,'停止任务').click();
  await button(page,'确认停止').click();
  await expect(page.getByTestId('pa-action')).toContainText('已终止后续步骤');
  await expect(button(page,'恢复任务')).toHaveCount(0);
  await expect(button(page,'重新授权')).toHaveCount(0);
  await expect(button(page,'获取建议')).toHaveCount(0);
  const stopped=await readSession(request,s.runs+'/'+stopId);
  expect(stopped).toMatchObject({state:'stopped',lease:{stopped:true,canDispatch:false},budget:{calls:0}});
});

test('受控助手：领取建议途中暂停，迟到回复不能重启步骤，丢失的暂停回执只补读',async({request,page})=>{
  const s=await controlled(page,await sample(request));
  const id=await grantAndPlan(page,s);
  const path=s.runs+'/'+id;
  let resume!:()=>void,suggested!:()=>void;
  const sent=new Promise<void>(resolve=>{suggested=resolve;});
  const held=new Promise<void>(resolve=>{resume=resolve;});
  await page.route('**'+path+'/suggest',async route=>{
    const response=await route.fetch();
    suggested();await held;
    await route.fulfill({response}).catch(()=>{ /* Browser cancelled the old action. */ });
  },{times:1});
  let pauseCount=0;
  await page.route('**'+path+'/pause',async route=>{
    pauseCount++;
    const saved=await route.fetch();
    expect(saved.status()).toBe(201);
    await route.abort('failed');
  });
  await button(page,'获取建议').click();
  try {
    await sent;
    await button(page,'暂停任务').click();
    await expect(page.getByTestId('pa-rights')).toContainText('旧建议已失效');
  } finally { resume(); }
  await expect(panel(page)).toContainText('已从服务重新取得任务进度');
  await inactive(page);
  await button(page,'刷新任务状态').click();
  await expect(page.getByTestId('pa-rights')).toContainText('保留 0 个已完成步骤');
  expect(pauseCount).toBe(1);
  const actual=await readSession(request,path);
  expect(actual).toMatchObject({state:'paused',suggestionId:null,pending:null,budget:{calls:1},lease:{generation:2,canDispatch:false}});
  expect(actual.timeline.map((e:{kind:string})=>e.kind)).toEqual(['planned','selecting','suggested','paused']);
});


test('Ollama 离线自检：明确点击、4 类回执、单独演练本地规则，不创建任务或签认',async({request,page})=>{
  const seed=await sample(request);
  const actions:string[]=[];
  const errors:string[]=[];
  page.on('request',r=>{
    if(new URL(r.url()).hostname!=='127.0.0.1') errors.push('unexpected network');
    if(r.method()==='POST' && r.url().includes('/agent/')) actions.push(r.url().split('/').at(-1)!);
  });
  page.on('pageerror',e=>errors.push(e.message));
  await open(page,seed);
  const probe=panel(page).getByTestId('pa-probe');
  await expect(probe).toContainText('真实模型未启用');
  await probe.locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(probe).toContainText('合成数据');
  expect(actions).toEqual([]);
  const packet=page.waitForRequest(r=>r.url().endsWith('/agent/offline-probe'));
  await button(page,'运行 4 项自检').click();
  expect((await packet).postDataJSON()).toEqual({mode:'ollama',confirmSimulation:true});
  const result=probe.getByTestId('pa-probe-results');
  await expect(result).toContainText('模拟服务 · 4/4 通过');
  await expect(result.getByRole('listitem')).toHaveCount(4);
  await expect(result).toContainText('越权发布已拒绝，未执行');
  await expect(result).toContainText('响应超时保留额度，不重试');
  await expect(result).toContainText('预算不足发送前拦截');
  await expect(result).toContainText('替身请求 0 次');
  await expect(probe.getByTestId('pa-probe-local')).toHaveCount(0);
  expect(actions).toEqual(['offline-probe']);
  await button(page,'演练本地规则').click();
  await expect(probe.getByTestId('pa-probe-local')).toContainText('本地规则演练 · 1/1 通过');
  await expect(history(page).locator('option')).toHaveCount(1);
  await expect(button(page,'确认执行这一步')).toHaveCount(0);
  for(const width of [1440,390,320]) {
    await fit(page,width);
    await probe.getByTestId('pa-probe-local').scrollIntoViewIfNeeded();
    await page.screenshot({path:screenshotPath('offline-ollama-'+width+'.png'),animations:'disabled'});
  }
  expect(actions).toEqual(['offline-probe','offline-probe']);
  expect((await (await request.get(seed.runs)).json()).data.items).toEqual([]);
  expect((await (await request.get(seed.base+'/agent/control-runs')).json()).data.items).toEqual([]);
  await button(page,'回到核对计划').click();
  await expect(panel(page).getByLabel('核对范围')).toBeFocused();
  await plan(page,seed);
  await first(page);
  expect(errors).toEqual([]);
});

test('模型预演：配置持久、模拟预算可追溯、移除不影响本地核对',async({request,page})=>{
  const s=await sample(request);
  const outgoing:string[]=[];
  page.on('request',r=>{if(new URL(r.url()).hostname!=='127.0.0.1') outgoing.push(r.url());});
  await open(page,s);
  const lab=panel(page).getByTestId('model-lab');
  const expand=async()=>{
    await lab.locator('summary').first().focus();await page.keyboard.press('Enter');
    await expect(lab.getByRole('button',{name:'新增模拟预设'})).toBeEnabled();
  };
  await expand();
  await expect(lab).toContainText('业务执行始终用本地规则');
  await lab.getByRole('button',{name:'新增模拟预设'}).click();
  const form=lab.getByRole('form',{name:'编辑模拟预设'});
  await expect(form.getByLabel('模拟协议')).toBeFocused();
  await form.getByLabel('模拟协议').selectOption('deepseek');
  await form.getByRole('button',{name:'保存预设'}).click();
  await lab.getByRole('button',{name:'选择 DeepSeek · #1 用于预演'}).click();
  const result=lab.getByTestId('ml-result');
  await lab.getByRole('button',{name:'运行模拟验证'}).click();
  await expect(result).toContainText('模拟验证通过');
  await expect(result).toContainText('使用 2 次 · 模拟令牌 34 · 替身请求 2 次');
  await result.locator('summary').click();
  await expect(result).toContainText('预算阻断，未发送');
  for(const width of [1440,390,320]){
    await fit(page,width);
    await result.evaluate(el=>el.scrollIntoView({block:'center'}));
    await page.screenshot({path:screenshotPath('model-lab-'+width+'.png'),animations:'disabled'});
  }
  await open(page,s);await expand();
  await expect(result).toContainText('模拟验证通过');
  await lab.getByRole('button',{name:'编辑 DeepSeek · #1'}).click();
  await form.getByLabel('每轮令牌上限').fill('1119');
  await form.getByRole('button',{name:'保存预设'}).click();
  await expect(result).toHaveCount(0);
  await lab.getByRole('button',{name:'运行模拟验证'}).click();
  await expect(result).toContainText('预算不足，未发送');
  await expect(result).toContainText('使用 0 次 · 模拟令牌 0 · 替身请求 0 次');
  await lab.getByRole('button',{name:'删除 DeepSeek · #1'}).click();
  await lab.getByRole('button',{name:'确认删除预设'}).click();
  await expect(lab).toContainText('尚无模拟预设');
  await expect(result).toHaveCount(0);
  await plan(page,s);await first(page);
  expect(outgoing).toEqual([]);
});

test('受控回执：键盘打开、三表执行证据、脱敏导出、摘要校验失败非可用及窄屏',async({request,page})=>{
  const s=await controlled(page,await sample(request));
  const id=await grantAndPlan(page,s);
  await first(page);await second(page);
  await button(page,'确认执行这一步').click();
  await expect(page.getByTestId('pa-verification')).toContainText('两路计算一致');
  const block=panel(page).getByTestId('pa-evidence');
  const display=block.getByTestId('pa-evidence-body');
  await block.locator('summary').focus();await page.keyboard.press('Enter');
  await expect(display).toContainText('已核对 7 条事件');
  await expect(display).toContainText('复算指标');
  await expect(display).toContainText('本机用户');
  await expect(display).toContainText('合同 · v1');
  await expect(display).toContainText('回款 · v1');
  for(const width of [1440,390,320]){
    await fit(page,width);
    await display.locator('.pa-evidence-entry').last().evaluate(el=>el.scrollIntoView({block:'center'}));
    await page.screenshot({path:screenshotPath('tool-evidence-'+width+'.png'),animations:'disabled'});
  }
  const ready=page.waitForEvent('download');
  await display.getByRole('button',{name:'导出回执 JSON'}).click();
  const download=await ready;
  expect(download.suggestedFilename()).toContain(id);
  const text=await readFile(await download.path(),'utf8');
  const output=JSON.parse(text);
  expect(output.digest).toBe(createHash('sha256').update(JSON.stringify(output.record)).digest('hex'));
  expect(output.record).toMatchObject({projectId:s.id,source:'local-rules',runId:id,revision:7,state:'completed'});
  expect(output.record.entries.at(-1).proof.scope.total).toBe(3);
  expect(text).not.toMatch(/合同台账|回款流水|六月应收回款率|col_amount|rawPrompt|apiKey/);
  await block.locator('summary').click();
  await expect(display).toHaveCount(0);
  await page.route('**/control-runs/'+id+'/evidence',async route=>{
    const res=await route.fetch();
    const json=await res.json();
    json.data.record.entries[0].actor='spoofed';
    await route.fulfill({response:res,json});
  });
  await block.locator('summary').click();
  await expect(block.getByRole('alert')).toContainText('无法核对');
  await expect(block.getByRole('button',{name:'导出回执 JSON'})).toHaveCount(0);
});

test('受控中文草案：不直接执行，调整后重建，人工确认、实际三表复算与窄屏',async({request,page})=>{
  const s=await controlled(page,await sample(request));
  const outgoing:string[]=[];
  page.on('request',r=>{if(new URL(r.url()).hostname!=='127.0.0.1') outgoing.push(r.url());});
  const entry=panel(page).getByTestId('pa-prompt-plan');
  await entry.locator('summary').focus();
  await page.keyboard.press('Enter');
  await entry.getByRole('button',{name:'盘点项目',exact:true}).click();
  const text=entry.getByRole('textbox',{name:'这次想核对什么？'});
  await expect(text).toBeFocused();
  await entry.getByRole('button',{name:'生成本地草案'}).click();
  const card=entry.getByTestId('pa-plan-card');
  await expect(card).toContainText('盘点当前项目可用资产');
  await expect(history(page).locator('option')).toHaveCount(1);
  await expect(entry.getByRole('button',{name:'确认草案并创建任务'})).toBeDisabled();
  await entry.getByRole('button',{name:'调整需求'}).click();
  await expect(text).toBeFocused();
  await expect(card).toHaveCount(0);
  await panel(page).getByLabel('核对范围').selectOption(s.definition.id);
  await text.fill('检查当前指标结果是否可信？');
  await entry.getByRole('button',{name:'生成本地草案'}).click();
  await expect(card).toContainText('检查已保存回款指标是否可信');
  await card.locator('summary').click();
  await expect(card).toContainText('合同：合同台账 · v1');
  await expect(card).toContainText('回款：回款流水 · v1');
  await expect(card.getByRole('list',{name:'草案步骤'}).getByRole('listitem')).toHaveCount(2);
  for(const width of [1440,390,320]) {
    await fit(page,width);
    await card.getByText('检查已保存回款指标是否可信').scrollIntoViewIfNeeded();
    await page.screenshot({path:screenshotPath('local-language-draft-'+width+'.png'),animations:'disabled'});
  }
  const sent=page.waitForRequest(r=>r.url().endsWith('/plan-drafts/confirm') && r.method()==='POST');
  await entry.getByRole('checkbox',{name:'我同意按这份草案只读核对'}).check();
  await entry.getByRole('button',{name:'确认草案并创建任务'}).click();
  expect((await sent).postDataJSON()).toEqual({draftId:expect.any(String),planHash:expect.any(String),confirmRead:true});
  await expect(button(page,'获取建议')).toBeEnabled();
  await expect(button(page,'确认执行这一步')).toHaveCount(0);
  const path=s.runs+'/'+await history(page).inputValue();
  expect(await readSession(request,path)).toMatchObject({state:'planned',draftScope:expect.stringMatching(/^[a-f0-9]{64}$/),
    budget:{calls:0,tokenLimit:0}});
  await first(page);await second(page);
  await button(page,'确认执行这一步').click();
  await expect(page.getByTestId('pa-verification')).toContainText('两路计算一致');
  expect((await (await request.get(s.base+'/metrics/definitions/'+s.definition.id)).json()).data.receipts).toEqual([]);
  expect(outgoing).toEqual([]);
});

async function signedPlan(page:Page,s:Seed) {
  await panel(page).getByLabel('核对范围').selectOption(s.definition.id);
  const entry=panel(page).getByTestId('pa-prompt-plan');
  await entry.locator('summary').click();
  await entry.getByRole('button',{name:'核验回款指标'}).click();
  await entry.getByRole('button',{name:'生成本地草案'}).click();
  return entry;
}
test('签认引用：逐条开来源、窄屏键盘、人工确认、重签后不展示旧依据或取建议',async({request,page})=>{
  const s=await controlled(page,await sample(request));
  const traffic:string[]=[];
  page.context().on('request',r=>{
    if(new URL(r.url()).hostname!=='127.0.0.1' || r.url().includes('/knowledge/documents') ||
       (r.method()==='POST' && r.postData()?.includes('合成字段'))) traffic.push(r.url());
  });
  const entry=await signedPlan(page,s);
  const basis=entry.getByTestId('pa-basis');
  const reveal=basis.getByRole('button',{name:/签认依据/});
  await expect(reveal).toContainText('2 个字段 / 2 条关系');
  await expect(basis).toContainText('其余 7 个未签认');
  await reveal.focus();await page.keyboard.press('Enter');
  await expect(basis.getByRole('link')).toHaveCount(4);
  await expect(basis).toContainText('合成字段 col_amount');
  for(const i of [0,3]) {
    const opened=page.waitForEvent('popup');
    await basis.getByRole('link').nth(i).click();
    const tab=await opened;
    await expect(tab.getByTestId('knowledge-reference-source')).toContainText(i===0?'合成字段 col_amount':'合同台账');
    await tab.close();
  }
  for(const width of [1440,390,320]) {
    await fit(page,width);
    await basis.evaluate(el=>el.scrollIntoView({block:'center'}));
    await page.screenshot({path:screenshotPath('093-signed-'+width+'.png'),animations:'disabled'});
  }
  await expect(entry.getByRole('button',{name:'确认草案并创建任务'})).toBeDisabled();
  await entry.getByRole('checkbox',{name:'我同意按这份草案只读核对'}).check();
  await entry.getByRole('button',{name:'确认草案并创建任务'}).click();
  await expect(button(page,'获取建议')).toBeEnabled();
  const path=s.runs+'/'+await history(page).inputValue();
  await panel(page).getByTestId('pa-basis').getByRole('button',{name:/签认依据/}).click();
  await expect(panel(page).getByTestId('pa-basis').getByRole('link')).toHaveCount(4);
  await s.change();
  await button(page,'刷新任务状态').click();
  await expect(panel(page).getByTestId('pa-basis-stale')).toContainText('请重新生成草案');
  await expect(panel(page).getByTestId('pa-basis')).toHaveCount(0);
  await expect(button(page,'获取建议')).toBeDisabled();
  await expect(panel(page)).not.toContainText('合成字段');
  expect(await readSession(request,path)).toMatchObject({state:'planned',budget:{calls:0}});
  expect(traffic).toEqual([]);
});

test('签认引用：不接受被替换的草案依据，不开放授权或创建任务',async({request,page})=>{
  const s=await controlled(page,await sample(request));
  await page.route('**/agent/plan-drafts',async route=>{
    const response=await route.fetch();
    const json=await response.json();
    json.data.draft.context.items[0].summary='未经确认的替换口径';
    await route.fulfill({response,json});
  });
  const entry=await signedPlan(page,s);
  await expect(entry).toContainText('未取得草案');
  await expect(entry).not.toContainText('未经确认的替换口径');
  await expect(entry.getByRole('checkbox')).toHaveCount(0);
  await expect(history(page).locator('option')).toHaveCount(1);
});

test('受控中文草案：连续调整保留输入和焦点，取消后清空并返回入口，不创建任务',async({request,page})=>{
  await controlled(page,await sample(request));
  const entry=panel(page).getByTestId('pa-prompt-plan');
  const title=entry.locator('summary').first();
  const field=entry.getByRole('textbox',{name:'这次想核对什么？'});
  const confirm=entry.getByRole('button',{name:'生成本地草案'});
  const phrase='盘点当前项目的数据表';
  await title.click();await field.fill(phrase);
  for(let i=0;i<6;i++){
    await confirm.press('Enter');
    const edit=entry.getByRole('button',{name:'调整需求'});
    await expect(edit).toBeEnabled();
    if(i%2)await edit.click();else await edit.press('Enter');
    await expect(field).toBeFocused();
    await expect(field).toHaveValue(phrase);
    await expect(entry.getByTestId('pa-plan-card')).toHaveCount(0);
  }
  await confirm.click();
  await entry.getByRole('button',{name:'取消草案'}).press('Enter');
  await expect(title).toBeFocused();
  await expect(field).toHaveValue('');
  await expect(history(page).locator('option')).toHaveCount(1);
});
