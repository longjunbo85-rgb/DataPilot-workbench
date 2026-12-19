import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test,expect,type Page,type APIRequestContext } from '@playwright/test';
import { screenshotPath } from './capture.js';
import { seedProfessional } from './workspace-mode.js';

test.beforeEach(({ context }) => seedProfessional(context));

type Asset={assetId:string;versionId:string};
async function sample(request:APIRequestContext,mode:'contract-grain'|'detail-join'='contract-grain') {
  const project=await request.post('/api/v1/projects',{
    data:{name:'流程验收 · '+randomUUID().slice(0,6),templateId:'blank'},headers:{'idempotency-key':randomUUID()}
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
  const runs=base+'/workflows/runs';
  return {id,definition,base,runs,fingerprint,change:()=>sign(payments,'col_amount','元',2)};
}

type Seed=Awaited<ReturnType<typeof sample>>;
const button=(page:Page,name:string)=>page.getByRole('button',{name,exact:true});
const graph=(page:Page)=>page.getByTestId('wf-dag');
const resources=(page:Page)=>page.getByTestId('wf-resources');
const summary=(page:Page)=>page.getByTestId('wf-summary');
const execute=(page:Page,name:string)=>button(page,'执行 · '+name);
async function open(page:Page,s:Seed) {
  await page.goto('/projects/'+s.id);
  await page.locator('#app-navigation').getByRole('link',{name:'工作流',exact:true}).click();
  await expect(page.getByRole('heading',{name:'本地核验工作流'})).toBeVisible();
  await expect(graph(page).getByRole('listitem')).toHaveCount(3);
  await expect(resources(page)).toContainText('外部未授权');
  await expect(resources(page)).toContainText('DolphinScheduler');
}
async function create(page:Page,s:Seed) {
  await expect(button(page,'保存流程')).toBeDisabled();
  await page.getByLabel('选择指标版本').selectOption(s.definition.id);
  const out=page.waitForResponse(r=>r.url().endsWith(s.base+'/workflows') && r.request().method()==='POST');
  await button(page,'保存流程').click();
  const saved=(await (await out).json()).data.workflow;
  expect(saved.metric).toEqual({definitionId:s.definition.id,revision:1,definitionHash:s.definition.definitionHash});
  expect(saved.nodes).toEqual([{tool:'project.counts',dependsOn:[]},{tool:'metric.verify',dependsOn:['project.counts']},
    {tool:'reference.summary',dependsOn:['metric.verify']}]);
  await expect(button(page,'展开运行')).toBeDisabled();
  await expect(execute(page,'项目盘点')).toHaveCount(0);
  return saved;
}
async function expand(page:Page,s:Seed) {
  const saved=await create(page,s);
  await page.getByRole('checkbox',{name:/我已核对指标版本/}).check();
  const req=page.waitForRequest(r=>r.url().endsWith('/workflows/'+saved.id+'/expand'));
  await button(page,'展开运行').click();
  expect((await req).postDataJSON()).toMatchObject({planHash:saved.planHash,confirmRead:true});
  await expect(page.getByRole('list',{name:'执行回执'}).getByRole('listitem')).toHaveCount(1);
  await expect(execute(page,'项目盘点')).toBeVisible();
  return await page.getByLabel('选择历史运行').inputValue();
}
async function run(request:APIRequestContext,s:Seed,id:string) {
  const result=await request.get(s.runs+'/'+id);
  expect(result.status()).toBe(200);
  return (await result.json()).data.run;
}
async function fit(page:Page,width:number) {
  await page.setViewportSize({width,height:width>=1000?960:780});
  await expect.poll(()=>page.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll<HTMLElement>('.workspace-scroll,.wf,.wf-layout,.wf-main,.wf-dag,.wf-resource,.wf-actions'),
      x=>x.scrollWidth-x.clientWidth))),{message:'工作流不能横向溢出 '+width}).toBeLessThanOrEqual(1);
}
async function shot(page:Page,name:string){
  await page.screenshot({path:screenshotPath('workflow-'+name+'.png'),animations:'disabled'});
}

test('本机只读工作流：从导航进入，三个节点分别确认，独立汇总、回执链、重载与七种宽度',async({page,request})=>{
  const s=await sample(request);
  const failed:string[]=[];
  const sent:string[]=[];
  page.on('pageerror',e=>failed.push(e.message));
  page.on('request',r=>{
    if(new URL(r.url()).hostname!=='127.0.0.1') failed.push('external');
    if(r.url().includes('/workflows') && r.method()==='POST') sent.push(new URL(r.url()).pathname.split('/').at(-1)!);
  });
  await fit(page,1440);
  await open(page,s);
  await expect(resources(page)).toContainText('本机真实');
  const id=await expand(page,s);
  expect(sent).toEqual(['workflows','expand']);
  await expect(graph(page)).toContainText('等待前置');
  await expect(execute(page,'指标复算')).toHaveCount(0);
  await shot(page,'ready');
  await execute(page,'项目盘点').click();
  await expect(graph(page)).toContainText('3 项可用资产 · 1 个指标');
  await execute(page,'指标复算').click();
  await expect(graph(page)).toContainText('3 个主体 · 0 项差异');
  await expect(summary(page)).toHaveCount(0);
  await page.reload();
  await button(page,'运行记录').click();
  await page.getByLabel('选择历史运行').selectOption(id);
  await expect(execute(page,'独立汇总')).toBeEnabled();
  await execute(page,'独立汇总').click();
  await expect(summary(page).locator('dd')).toHaveText(['180.00','52.00','28.89%']);
  await expect(summary(page)).toContainText('合同额为零的主体：1 个');
  await expect(page.getByText('有 7 个字段未签认',{exact:false})).toBeVisible();
  await expect(page.getByRole('list',{name:'执行回执'}).getByRole('listitem')).toHaveCount(4);
  const actual=await run(request,s,id);
  expect(actual.state).toBe('completed');
  expect(actual.timeline[2].dependencyHash).toBe(actual.timeline[1].receiptHash);
  expect(actual.timeline[3].dependencyHash).toBe(actual.timeline[2].receiptHash);
  for(const item of actual.timeline.slice(1)) expect(item.gate).toMatchObject({source:'local',state:'fresh',allowed:true});
  expect(sent).toEqual(['workflows','expand','execute','execute','execute']);
  await shot(page,'completed');
  const entry=page.getByRole('list',{name:'执行回执'}).getByRole('listitem').first();
  await entry.locator('summary').click();
  await expect(entry).toContainText(actual.timeline[2].receiptHash);
  await expect(entry).toContainText(s.fingerprint.slice(0,12));
  for(const width of [1920,1440,1280,1024,768,390,320]) await fit(page,width);
  await page.getByTestId('theme-toggle').click();
  await summary(page).evaluate(x=>x.scrollIntoView({block:'start'}));
  await shot(page,'320-dark');
  expect(failed).toEqual([]);
  expect((await (await request.get(s.base+'/metrics/definitions/'+s.definition.id)).json()).data.receipts).toEqual([]);
  expect((await (await request.get(s.base+'/metrics/publications')).json()).data.items).toEqual([]);
});

test('工作流：真实展开与派发后丢失回执，只查询恢复、重复保存复用同一流程',async({request,page})=>{
  const s=await sample(request);
  await open(page,s);
  const calls:string[]=[];
  for(const suffix of ['expand','execute']) {
    await page.route('**/workflows/**/'+suffix,async route=>{
      const saved=await route.fetch();
      expect(saved.status()).toBe(201);
      calls.push(suffix);
      await route.abort('failed');
    });
  }
  const id=await expand(page,s);
  await expect(page.getByText('已重新读取服务端进度，没有重复派发。')).toBeVisible();
  await execute(page,'项目盘点').click();
  await expect(execute(page,'指标复算')).toBeEnabled();
  await expect(page.getByText('已重新读取服务端进度，没有重复派发。')).toBeVisible();
  expect(calls).toEqual(['expand','execute']);
  expect((await run(request,s,id)).timeline).toHaveLength(2);
  await button(page,'停止运行').click();
  await button(page,'返回').click();
  await button(page,'停止运行').click();
  await button(page,'确认停止').click();
  await expect(page.getByText(/运行已停止/)).toBeVisible();
  await expect(execute(page,'指标复算')).toHaveCount(0);
  await button(page,'新建流程').click();
  await create(page,s);
  expect((await (await request.get(s.base+'/workflows')).json()).data.items).toHaveLength(1);
  expect((await (await request.get(s.runs)).json()).data.items).toHaveLength(1);
});

test('工作流：教学错例与签认失效阻断，不显示伪造的独立汇总',async({request,page})=>{
  const wrong=await sample(request,'detail-join');
  await fit(page,1440);
  await open(page,wrong);
  const first=await expand(page,wrong);
  await execute(page,'项目盘点').click();
  await execute(page,'指标复算').click();
  await expect(page.getByText('运行已阻断')).toBeVisible();
  await expect(page.getByRole('alert').getByText(/独立复算有差异/)).toBeVisible();
  await expect(execute(page,'独立汇总')).toHaveCount(0);
  await expect(summary(page)).toHaveCount(0);
  expect((await run(request,wrong,first)).timeline.at(-1).reason).toBe('mismatch');
  await shot(page,'blocked');
  const stale=await sample(request);
  await open(page,stale);
  const second=await expand(page,stale);
  await execute(page,'项目盘点').click();
  await stale.change();
  await execute(page,'指标复算').click();
  await expect(page.getByRole('alert').getByText(/签认已变化/)).toBeVisible();
  await expect(summary(page)).toHaveCount(0);
  expect((await run(request,stale,second)).timeline.at(-1)).toMatchObject({reason:'stale',result:null});
});

test('资源栏：合成、未知和过期样本不派发，真实重新采样后才允许手动执行',async({page,request})=>{
  const s=await sample(request);
  await page.clock.install();
  let mock:'synthetic'|'unknown'|'off'='synthetic';
  // Intercept only the browser's GET view. These states are neither live pressure
  // measurements nor proof of server-side override; no POST response is mocked.
  await page.route('**/workflows/gate',async route=>{
    if(mock==='off'){await route.continue();return;}
    const res=await route.fetch();
    const json=await res.json();
    for(const gate of json.data.gates) {
      Object.assign(gate,{source:mock,allowed:false,reason:mock,parallelism:2,
        freeMemoryMiB:100,freeDiskMiB:800,rssMiB:70,sampledAt:Date.now(),state:'fresh'});
      if(mock==='unknown') Object.assign(gate,{state:'unknown',parallelism:null,freeMemoryMiB:null,
        freeDiskMiB:null,rssMiB:null,sampledAt:null});
    }
    await route.fulfill({response:res,json});
  });
  await fit(page,1440);
  await open(page,s);
  const id=await expand(page,s);
  await expect(resources(page)).toContainText('合成测试不可派发');
  await expect(execute(page,'项目盘点')).toBeDisabled();
  await shot(page,'synthetic-only');
  mock='unknown';
  await button(page,'重新采样').click();
  await expect(resources(page)).toContainText('读数未知');
  await expect(execute(page,'项目盘点')).toBeDisabled();
  mock='off';
  await button(page,'重新采样').click();
  await expect(resources(page)).toContainText('本机真实');
  await expect(execute(page,'项目盘点')).toBeEnabled();
  await page.clock.fastForward(17000);
  await expect(resources(page)).toContainText('采样已过期');
  await expect(execute(page,'项目盘点')).toBeDisabled();
  expect((await run(request,s,id)).timeline).toHaveLength(1);
});
