import { createHash,randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test,expect,type Page,type APIRequestContext } from '@playwright/test';
import { screenshotPath } from './capture.js';

type Asset={assetId:string;versionId:string};
async function sample(request:APIRequestContext,kind:'a03'|'bad'|'status'|'unit'|'signed'='a03') {
  const project=await request.post('/api/v1/projects',{
    data:{name:'回款核验 · '+randomUUID().slice(0,6),templateId:'blank'},headers:{'idempotency-key':randomUUID()}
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
  async function table(name:string,file:string,content?:string):Promise<Asset> {
    const batch='/ingest/batches/'+(await post('/ingest/batches',{sourceId})).id;
    const upload=await request.post(base+batch+'/files?name='+encodeURIComponent(name+'.csv'),{
      headers:{'content-type':'text/csv'},
      data:content?Buffer.from(content):await readFile('fixtures/synthetic/a03-workbench/'+file+'.csv')
    });
    expect(upload.status()).toBe(201);
    return (await post(batch+'/commit',{})).assets[0];
  }
  const hosts=await table('企业名册','hosts');
  const custom=kind==='bad' || kind==='status';
  const contracts=await table('合同台账','contracts',custom?
    'contract_id,subject_id,amount,start_day,state\nC1,001,80.00,2026-06-01,生效\nC2,001,20.00,2026-06-03,撤销\n':undefined);
  const payments=await table('回款流水','receipts',custom?
    'receipt_id,contract_id,amount,paid_day\nR1,C1,60.00,2026-06-01\nR2,C1,-10.00,2026-06-30\n'+
    (kind==='bad'?'R1,C2,20.00,2026-07-01\n':'R3,C2,20.00,2026-06-15\n'):undefined);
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
  await sign(payments,'col_amount',kind==='unit'?'万元':'元');
  if(kind==='signed') {
    await sign(hosts,'col_subject_id','');
    for(const key of ['col_subject_id','col_contract_id','col_start_day']) await sign(contracts,key,'');
    for(const key of ['col_receipt_id','col_contract_id','col_paid_day']) await sign(payments,key,'');
  }
  return {id,base,first,second,sign,payments,contracts,hosts,table};
}
async function open(page:Page,id:string) {
  await page.goto('/projects/'+id+'/metrics');
  await expect(page.getByRole('heading',{name:'回款指标核验'})).toBeVisible();
}
async function dates(page:Page) {
  await page.getByLabel('起始日（含）').fill('2026-06-01');
  await page.getByLabel('截止日（含）').fill('2026-06-30');
}
async function all(page:Page) {
  await dates(page);
  await page.getByLabel('合同生效规则').selectOption('all-effective');
  await expect(page.getByTestId('mt-run')).toBeDisabled();
  await page.getByLabel('我确认所有合同均已生效且未撤销').check();
}
async function fit(page:Page,width:number) {
  await page.setViewportSize({width,height:width>1000?900:844});
  expect(await page.evaluate(()=>{
    const main=document.querySelector<HTMLElement>('.workspace-scroll')!;
    return Math.max(main.scrollWidth-main.clientWidth,document.documentElement.scrollWidth-innerWidth);
  }),'宽度 '+width).toBeLessThanOrEqual(1);
}
async function shot(page:Page,stem:string) {
  await page.screenshot({path:screenshotPath('metrics-'+stem+'.png'),animations:'disabled'});
}
const output=(page:Page)=>page.getByTestId('mt-outcome');
const rows=(page:Page)=>page.getByTestId('mt-rows').locator('tbody tr');


test('双表主从核对：签认、逐键溯源、空项筛选、下载、七档屏宽与过期拦截',async({request,page})=>{
  const s=await sample(request,'signed');
  const errors:string[]=[];page.on('pageerror',err=>errors.push(err.message));
  await open(page,s.id);
  await page.getByRole('button',{name:'双表主从核对'}).press('Enter');
  await expect(page.getByRole('heading',{name:'双表主从核对'})).toBeVisible();
  const check=page.getByRole('button',{name:'按主键汇总并复算'});
  await expect(check).toBeDisabled();
  await page.getByLabel('双表签认关系').selectOption(s.first);
  await page.getByLabel('双表明细金额').selectOption('col_amount');
  await check.click();
  const proof=page.getByTestId('pair-proof');
  await expect(proof).toContainText('双表复算一致 · 未发布');
  await expect(proof).toContainText('180.00 元');
  const lines=proof.locator('tbody tr');
  await expect(lines).toHaveCount(3);
  await expect(lines.nth(0).locator('strong')).toHaveText(['2','2','150.00']);
  await expect(lines.nth(1).locator('strong')).toHaveText(['0','0','无明细']);
  await expect(lines.nth(2).locator('small')).toHaveText(['2','2','30.00']);
  await lines.nth(0).locator('summary').click();
  await expect(lines.nth(0).locator('details')).toContainText('分片 / 行号');
  await lines.nth(0).locator('summary').click();
  await page.getByLabel('只看无明细或缺金额').check();
  await expect(lines).toHaveCount(1);await expect(lines.first().locator('bdi')).toHaveText('002');
  await page.getByLabel('只看无明细或缺金额').uncheck();
  await page.getByLabel('搜索主键').fill('003');
  await expect(lines).toHaveCount(1);
  const download=page.waitForEvent('download');
  await proof.getByRole('button',{name:'下载双表回执'}).click();
  const {fingerprint,auditId,...rest}=JSON.parse(await readFile(await (await download).path(),'utf8'));
  expect(auditId).toHaveLength(36);expect(rest.rows).toHaveLength(3);
  expect(rest.reference).toEqual(rest.rows);
  expect(rest.query.relationId).toBe(s.first);
  expect(fingerprint).toBe(createHash('sha256').update(JSON.stringify(rest)).digest('hex'));
  await page.getByLabel('搜索主键').clear();
  for(const w of [1920,1440,1366,1280,768,390,320]){
    await fit(page,w);
    expect(await proof.getByRole('region',{name:'逐键核对'}).evaluate(x=>x.scrollWidth<=x.clientWidth+1)).toBeTruthy();
    if([1440,390,320].includes(w)){
      await page.evaluate(d=>document.documentElement.setAttribute('data-theme',d),w===390?'dark':'light');
      await proof.evaluate(el=>el.scrollIntoView({block:'nearest'}));await shot(page,'094-pair-'+w);
    }
  }
  await s.sign(s.contracts,'col_amount','元',2);
  await check.click();
  await expect(page.getByText('未生成双表回执')).toBeVisible();
  await expect(proof).toHaveCount(0);
  await page.getByRole('button',{name:'刷新来源后重选'}).click();
  await page.getByLabel('双表签认关系').selectOption(s.second);
  await page.getByLabel('双表明细金额').selectOption('col_amount');
  await check.click();await expect(proof).toContainText('62.00 元'); // Full snapshot includes the July 8 payment of 10.
  await page.getByLabel('双表签认关系').selectOption(s.first);
  await expect(proof).toHaveCount(0);await expect(check).toBeDisabled();
  expect(errors).toEqual([]);
});

test('双表主从核对：缺少签认不可执行，篡改双路数值再重算摘要也拒绝',async({request,page})=>{
  const s=await sample(request);
  await page.goto('/projects/'+s.id+'/metrics?view=pair');
  await page.getByLabel('双表签认关系').selectOption(s.first);
  await expect(page.getByText('请先核实关联字段和金额')).toBeVisible();
  const check=page.getByRole('button',{name:'按主键汇总并复算'});await expect(check).toBeDisabled();
  await s.sign(s.hosts,'col_subject_id','');await s.sign(s.contracts,'col_subject_id','');
  await page.reload();
  await page.getByLabel('双表签认关系').selectOption(s.first);
  await page.getByLabel('双表明细金额').selectOption('col_amount');
  await page.route('**/metrics/pair-check',async route=>{
    const response=await route.fetch(),json=await response.json();
    const {auditId,fingerprint:_,...doc}=json.data;
    doc.rows[0].sumYuan='150.01';doc.reference[0].sumYuan='150.01';
    json.data={...doc,auditId,fingerprint:createHash('sha256').update(JSON.stringify(doc)).digest('hex')};
    await route.fulfill({response,json});
  });
  await check.click();await expect(page.getByText('未生成双表回执')).toBeVisible();
  await expect(page.getByTestId('pair-proof')).toHaveCount(0);
});

test('单表分组：两路逐组核对、原文筛选、下载回执、七档宽度与签认过期拦截',async({request,page})=>{
  const s=await sample(request);
  const errors:string[]=[];page.on('pageerror',err=>errors.push(err.message));
  await open(page,s.id);
  const enter=page.getByRole('button',{name:'单表分组核验'});
  await enter.focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('heading',{name:'单表分组核验'})).toBeVisible();
  const check=page.getByRole('button',{name:'分组并复算'});
  await expect(check).toBeDisabled();
  await page.getByLabel('分组数据表').selectOption(s.contracts.assetId);
  await page.getByLabel('分组字段').selectOption('col_subject_id');
  await check.click();
  const out=page.getByTestId('gm-result');
  await expect(out).toContainText('4 条记录 · 2 组');
  await expect(out.locator('tbody tr').first().locator('td')).toHaveCount(1);
  await page.getByLabel('统计内容').selectOption('col_amount');
  await expect(out).toHaveCount(0);
  await check.click();
  await expect(out).toContainText('逐组复算一致');
  const rows=out.locator('tbody tr');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator('th')).toHaveText('"001"');
  await expect(rows.nth(0).locator('strong')).toHaveText(['2','2','150.00']);
  await expect(rows.nth(1).locator('small')).toHaveText(['2','2','30.00']);
  await page.getByLabel('筛选分组').fill('003');
  await expect(rows).toHaveCount(1);
  const file=page.waitForEvent('download');
  await out.getByRole('button',{name:'下载分组回执'}).click();
  const report=JSON.parse(await readFile(await (await file).path(),'utf8'));
  expect(report).toMatchObject({published:false,verified:true,projectId:s.id,query:{assetId:s.contracts.assetId,
    versionId:s.contracts.versionId},source:{inputRows:4},differences:0});
  expect(report.rows).toHaveLength(2);
  expect(report.rows).toEqual(report.reference);
  const {fingerprint,...rest}=report;
  expect(fingerprint).toBe(createHash('sha256').update(JSON.stringify(rest)).digest('hex'));
  await page.getByLabel('筛选分组').clear();
  for (const w of [1920,1440,1366,1280,768,390,320]) {
    await fit(page,w);
    expect(await out.getByRole('region',{name:'逐组核对'}).evaluate(x=>x.scrollWidth<=x.clientWidth+1)).toBeTruthy();
    if([1440,390,320].includes(w)){
      await page.evaluate(d=>document.documentElement.setAttribute('data-theme',d),w===390?'dark':'light');
      await out.evaluate(el=>el.scrollIntoView({block:'nearest'}));
      await shot(page,'094-group-'+w);
    }
  }
  await s.sign(s.contracts,'col_amount','元',2);
  await check.click();
  await expect(page.getByText(/所选字段口径已变化/)).toBeVisible();
  await expect(out).toHaveCount(0);
  await page.getByRole('button',{name:'返回回款核验'}).click();
  await expect(page.getByTestId('mt-run')).toBeVisible();
  expect(errors).toEqual([]);
});

test('单表分组：服务返回内容错误时不展示伪核验成功或下载入口',async({request,page})=>{
  const s=await sample(request);
  await open(page,s.id);
  await page.getByRole('button',{name:'单表分组核验'}).click();
  await page.getByLabel('分组数据表').selectOption(s.contracts.assetId);
  await page.getByLabel('分组字段').selectOption('col_subject_id');
  await page.route('**/metrics/group-check',async r=>{
    const response=await r.fetch();
    const json=await response.json();
    json.data.rows[0].count++;
    await r.fulfill({response,json});
  });
  await page.getByRole('button',{name:'分组并复算'}).click();
  await expect(page.getByText('本次未通过核验')).toBeVisible();
  await expect(page.getByTestId('gm-result')).toHaveCount(0);
  await expect(page.getByText('下载分组回执')).toHaveCount(0);
});

async function prepareRatio(request:APIRequestContext,page:Page) {
  const s=await sample(request);
  const a=await s.table('应收比率','',await readFile('fixtures/synthetic/group-ratio.csv','utf8'));
  await s.sign(a,'col_agency','');
  await s.sign(a,'col_received','元');
  await s.sign(a,'col_billed','元');
  await open(page,s.id);
  await page.getByRole('button',{name:'单表分组核验'}).click();
  await page.getByLabel('分组数据表').selectOption(a.assetId);
  await page.getByLabel('分组字段').selectOption('col_agency');
  await page.getByLabel('统计内容').selectOption({label:'成对金额比率（%）'});
  const check=page.getByRole('button',{name:'分组并复算'});
  await expect(check).toBeDisabled();
  await page.getByLabel('分子字段').selectOption('col_received');
  await expect(page.getByLabel('分母字段').locator('option[value="col_received"]')).toHaveCount(0);
  await expect(check).toBeDisabled();
  await page.getByLabel('分母字段').selectOption('col_billed');
  await expect(check).toBeEnabled();
  return {s,a,check};
}
test('成对金额比率：成对总和、缺值和零分母、七档宽度、签认过期与历史回执',async({request,page})=>{
  const {s,a,check}=await prepareRatio(request,page);
  const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  await check.click();
  const out=page.getByTestId('gm-result');
  await expect(out).toContainText('6 笔成对 · 2 笔缺值未计入比率');
  await expect(out.locator('tbody tr').first().locator('strong')).toHaveText(['2 / 3','75.00','150.00','50.00%']);
  const rates=['50.00%','分母为零','无成对记录','3.13%','-3.13%','0.00%'];
  await expect(out.locator('tbody td:last-child strong')).toHaveText(rates);
  await expect(out.locator('tbody td:last-child small')).toHaveText(rates);
  for(const w of [1920,1440,1366,1280,768,390,320]){
    await fit(page,w);
    expect(await out.getByRole('region',{name:'逐组核对'}).evaluate(x=>x.scrollWidth<=x.clientWidth+1)).toBeTruthy();
    if([1440,390,320].includes(w)){
      await page.evaluate(d=>document.documentElement.setAttribute('data-theme',d),w===390?'dark':'light');
      await out.evaluate(el=>el.scrollIntoView({block:'center'}));
      await shot(page,'094-ratio-'+w);
    }
  }
  await fit(page,1440);
  await page.getByLabel('分组指标名称').fill('单位实收率');
  await page.getByLabel('业务含义').fill('按单位统计成对记录实收合计占应收合计的比率');
  await page.getByRole('button',{name:'保存分组指标',exact:true}).click();
  const def=page.getByTestId('gm-definition'),rec=page.getByTestId('gm-saved-receipt');
  await expect(def).toContainText('received 合计 ÷ billed 合计 × 100%');
  await def.getByRole('button',{name:'执行独立复算'}).click();
  await expect(rec).toContainText('本次复算一致，已保存回执');
  await page.reload();
  await def.getByRole('button',{name:'查看回执 v1'}).click();
  await expect(rec.locator('tbody td:last-child strong')).toHaveText(rates);
  await s.sign(a,'col_billed','万元',2);
  await def.getByRole('button',{name:'执行独立复算'}).click();
  await expect(def.getByText(/所选字段口径已变化/)).toBeVisible();
  await expect(rec).toHaveCount(0);
  await def.getByRole('button',{name:'采用新口径修订'}).click();
  await expect(page.getByLabel('分子字段')).toHaveValue('col_received');
  await expect(check).toBeDisabled();
  expect(errors).toEqual([]);
});

test('成对金额比率：两路同错且重算指纹仍拒绝错误百分比',async({request,page})=>{
  const {check}=await prepareRatio(request,page);
  await page.route('**/metrics/group-check',async route=>{
    const response=await route.fetch();
    const json=await response.json();
    const {fingerprint:old,...rest}=json.data;
    expect(old).toHaveLength(64);
    rest.rows[0].ratio.percent='62.50';
    rest.reference[0].ratio.percent='62.50';
    json.data.fingerprint=createHash('sha256').update(JSON.stringify(rest)).digest('hex');
    await route.fulfill({response,json});
  });
  await check.click();
  await expect(page.getByText('本次未通过核验')).toBeVisible();
  await expect(page.getByTestId('gm-result')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'保存分组指标',exact:true})).toHaveCount(0);
});

test('已存分组指标：刷新不计算，重签阻断，修订和独立复算不覆盖旧回执',async({request,page})=>{
  const s=await sample(request,'signed');
  const errors:string[]=[];page.on('pageerror',err=>errors.push(err.message));
  await open(page,s.id);
  await page.getByRole('button',{name:'单表分组核验'}).click();
  const choose=async()=>{
    await page.getByLabel('分组数据表').selectOption(s.contracts.assetId);
    await page.getByLabel('分组字段').selectOption('col_subject_id');
    await page.getByLabel('统计内容').selectOption('col_amount');
    await page.getByRole('button',{name:'分组并复算'}).click();
    await expect(page.getByTestId('gm-result')).toContainText('逐组复算一致');
  };
  await choose();
  await page.getByLabel('分组指标名称').fill('单位合同金额');
  await page.getByLabel('业务含义').fill('按单位编号统计合同笔数和金额');
  await page.getByRole('button',{name:'保存分组指标',exact:true}).click();
  const def=page.getByTestId('gm-definition'), rec=page.getByTestId('gm-saved-receipt');
  await expect(def.getByRole('heading',{name:'单位合同金额'})).toBeVisible();
  await expect(def).toContainText('未执行');
  const execs:string[]=[];
  page.on('request',r=>{if(r.method()==='POST'&&r.url().includes('/metrics/group-definitions/')&&r.url().endsWith('/execute'))execs.push(r.url());});
  const deep=page.url();
  expect(deep).toContain('pane=saved');
  await page.reload();
  await expect(def).toContainText('未执行');
  expect(execs).toHaveLength(0);
  await def.getByRole('button',{name:'执行独立复算'}).click();
  await expect(rec).toContainText('本次复算一致，已保存回执');
  await expect(rec.getByText('150.00').first()).toBeVisible();
  expect(execs).toHaveLength(1);
  const download=page.waitForEvent('download');
  await rec.getByRole('button',{name:'下载复算回执'}).click();
  const old=JSON.parse(await readFile(await (await download).path(),'utf8'));
  expect(old).toMatchObject({revision:1,published:false,report:{verified:true,published:false,source:{inputRows:4}}});
  await s.sign(s.contracts,'col_amount','元',2);
  await def.getByRole('button',{name:'执行独立复算'}).click();
  await expect(def.getByText(/所选字段口径已变化/)).toBeVisible();
  await expect(rec).toHaveCount(0);
  await def.getByRole('button',{name:'采用新口径修订'}).click();
  await expect(page.getByText('修订 单位合同金额 · v1')).toBeVisible();
  await page.getByRole('button',{name:'分组并复算'}).click();
  await expect(page.getByTestId('gm-result')).toContainText('逐组复算一致');
  await page.getByRole('button',{name:'保存分组指标新版'}).click();
  await expect(def).toContainText('v2 · 仅本地');
  await def.getByRole('button',{name:'执行独立复算'}).click();
  await expect(rec).toContainText('定义 v2');
  expect(execs).toHaveLength(3);
  await def.getByRole('button',{name:'查看回执 v1'}).click();
  await expect(rec).toContainText('历史核验回执 · 不代表当前数据');
  await expect(rec).toContainText('定义 v1');
  const reread=page.waitForEvent('download');
  await rec.getByRole('button',{name:'下载复算回执'}).click();
  expect(JSON.parse(await readFile(await (await reread).path(),'utf8'))).toEqual(old);
  expect(execs).toHaveLength(3);
  for(const w of [1920,1440,1366,1280,768,390,320]){
    await fit(page,w);
    if(w===1440||w===390){
      await page.evaluate(d=>document.documentElement.setAttribute('data-theme',d),w===390?'dark':'light');
      await def.evaluate(el=>el.scrollIntoView({block:'nearest'}));
      await shot(page,'094-registry-'+w);
    }
  }
  expect(errors).toEqual([]);
});

test('已存分组指标：未签认时仅试算；回执被篡改时不呈现历史成功或下载入口',async({request,page})=>{
  const s=await sample(request);
  await page.goto('/projects/'+s.id+'/metrics?view=group');
  await page.getByLabel('分组数据表').selectOption(s.contracts.assetId);
  await page.getByLabel('分组字段').selectOption('col_subject_id');
  await page.getByRole('button',{name:'分组并复算'}).click();
  await expect(page.getByText('试算已完成，暂不能保存定义')).toBeVisible();
  await expect(page.getByRole('button',{name:'保存分组指标',exact:true})).toHaveCount(0);
  await s.sign(s.contracts,'col_subject_id','');
  await page.getByRole('button',{name:'刷新来源'}).click();
  await page.getByLabel('分组数据表').selectOption(s.contracts.assetId);
  await page.getByLabel('分组字段').selectOption('col_subject_id');
  await page.getByRole('button',{name:'分组并复算'}).click();
  await page.getByLabel('分组指标名称').fill('合同记录数');
  await page.getByLabel('业务含义').fill('计数测试');
  await page.getByRole('button',{name:'保存分组指标',exact:true}).click();
  await page.getByRole('button',{name:'执行独立复算'}).click();
  const receipt=page.getByTestId('gm-saved-receipt');
  await expect(receipt).toContainText('本次复算一致，已保存回执');
  await page.reload();
  await page.route('**/metrics/group-definitions/*/receipts/*',async route=>{
    const response=await route.fetch(),json=await response.json();
    json.data.receipt.report.rows[0].count=123;
    await route.fulfill({response,json});
  });
  await page.getByRole('button',{name:'查看回执 v1'}).click();
  await expect(page.getByText('操作未完成，未发布任何结果')).toBeVisible();
  await expect(receipt).toHaveCount(0);
  await expect(page.getByRole('button',{name:'下载复算回执'})).toHaveCount(0);
});

test('回款指标：真实三表，错例差异回源、独立合同口径、等额异单、分母为零、跨月及布局',async({request,page})=>{
  const errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  const s=await sample(request);
  await open(page,s.id);
  await fit(page,1440);
  await expect(page.getByTestId('mt-run')).toBeDisabled();
  await expect(page.getByLabel('合同金额',{exact:true})).toHaveValue('col_amount');
  await expect(page.getByLabel('回款日期',{exact:true})).toHaveValue('col_paid_day');
  await all(page);
  await shot(page,'setup');
  const submitted=page.waitForRequest(r=>r.url().endsWith('/metrics/verify'));
  await page.getByTestId('mt-teach').click();
  expect((await submitted).postDataJSON()).toMatchObject({
    relationshipIds:[s.first,s.second],status:'all-effective',mode:'detail-join',
    from:'2026-06-01',asOf:'2026-06-30',contractAmount:'col_amount',receiptAmount:'col_amount'
  });
  await expect(page.getByTestId('mt-summary').locator('dd')).toHaveText(['280.00','180.00','+100.00','1 / 3']);
  await expect(rows(page).nth(0).locator('strong')).toHaveText(['3','250.00','2','50.00','20.00%']);
  await expect(rows(page).nth(0).locator('small')).toHaveText(['2','150.00','2','50.00','33.33%']);
  await page.getByLabel('只看差异').check();
  await expect(rows(page)).toHaveCount(1);
  await page.getByRole('button',{name:'追溯主体 001'}).click();
  await expect(page.getByTestId('mt-trace')).toContainText('P002');
  await output(page).evaluate(el=>el.scrollIntoView({block:'start'}));
  await shot(page,'difference');
  await page.getByRole('button',{name:/P002 · 分片/}).click();
  await expect(page.getByTestId('mt-source-record')).toContainText('30.00');
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'改按合同重算'}).click();
  await page.getByRole('button',{name:'确认并同源复算'}).click();
  await expect(output(page)).toContainText('两路计算一致');
  await expect(output(page)).toContainText('另有 7 个非金额字段未签认');
  await expect(page.getByTestId('mt-summary').locator('dd')).toHaveText(['180.00','180.00','0.00','0 / 3']);
  await expect(rows(page)).toHaveCount(3);
  await expect(rows(page).nth(0).locator('strong')).toHaveText(['2','150.00','2','50.00','33.33%']);
  await expect(rows(page).nth(1)).toContainText('合同额为零，不计算');
  await expect(rows(page).nth(1)).not.toContainText('0.00%');
  await expect(rows(page).nth(2).locator('strong')).toHaveText(['2','30.00','1','2.00','6.67%']);
  await output(page).evaluate(el=>el.scrollIntoView({block:'start'}));
  await shot(page,'verified');
  await page.getByLabel('搜索主体编号').fill('003');
  await expect(rows(page)).toHaveCount(1);
  await page.getByLabel('搜索主体编号').clear();
  for(const width of [1920,1440,1366,1280,768,390,320]) await fit(page,width);
  await fit(page,390);
  await page.evaluate(()=>document.documentElement.setAttribute('data-theme','dark'));
  await output(page).evaluate(el=>el.scrollIntoView({block:'start'}));
  await shot(page,'390-dark');
  await page.getByLabel('截止日（含）').fill('2026-07-31');
  await expect(output(page)).toHaveCount(0);
  await page.getByTestId('mt-run').click();
  await expect(rows(page).nth(0).locator('strong')).toHaveText(['2','150.00','3','60.00','40.00%']);
  expect(errors).toEqual([]);
});

test('知识来源检索：查阅三类真实证据、直接打开历史、冲突提醒与窄屏',async({request,page})=>{
  const s=await sample(request);
  async function post(path:string,data:object) {
    const r=await request.post(s.base+path,{data});
    expect(r.ok(),await r.text()).toBe(true);
    return (await r.json()).data;
  }
  const assessment=await post('/metrics/verify',{relationshipIds:[s.first,s.second],from:'2026-06-01',asOf:'2026-06-30',
    contractAmount:'col_amount',contractDate:'col_start_day',receiptId:'col_receipt_id',receiptAmount:'col_amount',
    receiptDate:'col_paid_day',status:'all-effective',mode:'contract-grain'});
  const {definition}=await post('/metrics/definitions',{name:'人工核验回款率',query:assessment.query,
    expectedFingerprint:assessment.fingerprint,expectedRevision:0,requestId:randomUUID()});
  const {receipt}=await post('/metrics/definitions/'+definition.id+'/execute',{
    definitionHash:definition.definitionHash,revision:1,requestId:randomUUID()});
  const out:string[]=[];
  page.on('request',r=>{if(new URL(r.url()).hostname!=='127.0.0.1') out.push(r.url());});
  await page.goto('/projects/'+s.id+'/knowledge');
  await page.getByRole('tab',{name:'依赖与血缘'}).focus();
  await page.keyboard.press('ArrowRight');
  const lab=page.getByTestId('knowledge-provenance');
  const find=lab.getByRole('button',{name:'检索知识'});
  const listing=lab.getByTestId('knowledge-search-results');
  await expect(lab).toBeVisible();
  await find.click();
  await expect(listing.getByRole('listitem')).toHaveCount(5);
  await expect(listing).toContainText('签认字段');
  await expect(listing).toContainText('签认关系');
  await expect(listing).toContainText('已验指标');
  for(const w of [1440,390,320]){
    await fit(page,w);
    await listing.evaluate(el=>el.scrollIntoView({block:'start'}));
    await shot(page,'provenance-'+w);
  }
  await listing.getByRole('link',{name:'查阅原始引用 人工核验回款率'}).click();
  await expect(page).toHaveURL(new RegExp('ref='+receipt.id+'$'));
  const source=page.getByTestId('knowledge-reference-source');
  await expect(source).toContainText('不是本次检索重算的结果');
  await page.reload();
  await expect(source).toContainText('人工核验回款率');
  await expect(source.getByRole('link',{name:/打开资产/})).toHaveCount(3);
  await shot(page,'provenance-source-320');
  await page.getByRole('button',{name:'返回知识检索'}).click();
  const term=lab.getByLabel('检索关键词');
  await term.fill('合同台账');
  await lab.getByLabel('证据类别').selectOption('field');
  await term.press('Enter');
  const original=listing.getByRole('link',{name:'查阅原始引用 合同台账 · amount'});
  await expect(original).toBeVisible();
  const prior=(await original.getAttribute('href'))!;
  await post('/knowledge/candidates',{assetId:s.contracts.assetId,assetVersionId:s.contracts.versionId,fieldKey:'col_amount',
    expectedRevision:2,definition:'另一个口径',unit:'万元',sourceRef:'新合成来源'});
  await page.goto(prior);
  await expect(source).toContainText('口径冲突');
  await expect(source).toContainText('原定义暂停使用');
  const other=await request.post('/api/v1/projects',{data:{name:'另一检索空间'+randomUUID().slice(0,6)},headers:{'idempotency-key':randomUUID()}});
  expect(other.status()).toBe(201);
  await page.goto(prior.replace(s.id,(await other.json()).data.id));
  await expect(page.getByRole('alert')).toContainText('找不到此项目的引用');
  expect(out).toEqual([]);
});

test('同源重计修复：阅读证据、拒绝会后改口径、独立复算和导出',async({request,page})=>{
  const s=await sample(request);
  await open(page,s.id);await all(page);
  const executed:string[]=[];
  page.on('request',r=>{if(r.method()==='POST' && r.url().includes('/metrics/repair/verify')) executed.push(r.url());});
  const start=async()=>{
    await page.getByTestId('mt-teach').click();
    await expect(page.getByTestId('mt-summary').locator('dd').first()).toHaveText('280.00');
    await page.getByRole('button',{name:'改按合同重算'}).click();
    await expect(page.getByTestId('mr-proposal')).toContainText('合同额多计 100.00 元');
  };
  const modal=page.getByRole('dialog',{name:'审阅合同重计修复'});
  const proposal=page.getByTestId('mr-proposal');
  const confirm=modal.getByRole('button',{name:'确认并同源复算'});
  const result=page.getByTestId('mr-result');
  await start();
  await expect(proposal).toContainText('C001');
  await expect(proposal).toContainText('2 笔回款');
  expect(executed).toEqual([]);
  await modal.getByRole('button',{name:'返回原结果'}).click();
  await expect(modal).not.toBeVisible();
  await expect(result).toHaveCount(0);
  expect(executed).toEqual([]);
  await page.getByRole('button',{name:'改按合同重算'}).click();
  await expect(proposal).toBeVisible();
  await s.sign(s.payments,'col_amount','元',2);
  await confirm.click();
  await expect(modal.getByRole('alert')).toContainText('口径已变更');
  await expect(result).toHaveCount(0);
  expect(executed).toHaveLength(1);
  await modal.getByRole('button',{name:'返回原结果'}).click();
  await page.getByRole('button',{name:'刷新来源'}).click();
  await all(page);await start();
  await fit(page,390);
  await shot(page,'repair-proposal-390');
  await confirm.click();
  await expect(result).toContainText('独立复算一致');
  await expect(result.locator('dd')).toHaveText(['280.00 元','180.00 元']);
  await expect(result).toContainText('回款总额仍为 52.00 元');
  await expect(rows(page).nth(2).locator('strong')).toHaveText(['2','30.00','1','2.00','6.67%']);
  for(const width of [1440,390,320]){
    await fit(page,width);
    await result.evaluate(el=>el.scrollIntoView({block:'center'}));
    await shot(page,'repair-result-'+width);
  }
  const ready=page.waitForEvent('download');
  await result.getByRole('button',{name:'下载比对回执'}).click();
  const download=await ready;
  const r=JSON.parse(await readFile(await download.path(),'utf8'));
  expect(r.proofHash).toBe(createHash('sha256').update(JSON.stringify(r.proof)).digest('hex'));
  expect(r.proof).toMatchObject({sameSources:true,appliedWrites:0,evidence:'local-deterministic',after:{contractAmount:'180.00',differences:0}});
  expect(executed).toHaveLength(2);
  expect((await (await request.get(s.base+'/metrics/definitions')).json()).data.items).toEqual([]);
});

test('回款指标：必须签认元，状态原值、末日退款、撤销扣除、不同字段不可混用',async({request,page})=>{
  const unit=await sample(request,'unit');
  await open(page,unit.id);
  await expect(page.getByText(/回款缺少已签认/)).toBeVisible();
  await expect(page.getByTestId('mt-run')).toHaveCount(0);
  await unit.sign(unit.payments,'col_amount','元',2);
  await page.getByRole('button',{name:'刷新来源'}).click();
  await expect(page.getByTestId('mt-run')).toBeDisabled();
  const status=await sample(request,'status');
  await open(page,status.id);
  await dates(page);
  await page.getByLabel('合同生效规则').selectOption('col_state');
  await page.getByLabel('生效状态原值').fill('生效');
  await page.getByLabel('回款编号',{exact:true}).selectOption('col_paid_day');
  await expect(page.getByTestId('mt-run')).toBeDisabled();
  await page.getByLabel('回款编号',{exact:true}).selectOption('col_receipt_id');
  await page.getByTestId('mt-run').click();
  await expect(rows(page).nth(0).locator('strong')).toHaveText(['1','80.00','2','50.00','62.50%']);
  await page.getByLabel('起始日（含）').fill('2026-07-01');
  await expect(output(page)).toHaveCount(0);
  await expect(page.getByTestId('mt-run')).toBeDisabled();
});

test('回款指标：截止日以后的重复流水仍阻断，不显示伪零结果，并核对真实记录',async({request,page})=>{
  const s=await sample(request,'bad');
  await open(page,s.id);
  await dates(page);
  await page.getByLabel('合同生效规则').selectOption('col_state');
  await page.getByLabel('生效状态原值').fill('生效');
  await page.getByTestId('mt-run').click();
  await expect(output(page)).toContainText('编号重复');
  await expect(page.getByTestId('mt-rows')).toHaveCount(0);
  await expect(page.getByTestId('mt-summary')).toHaveCount(0);
  await shot(page,'blocked');
  await page.getByRole('button',{name:'第 3 条记录'}).click();
  await expect(page.getByTestId('mt-source-record')).toContainText('2026-07-01');
});

test('本地指标：保存定义、复算回执、主动签认、修订后旧签认失效、刷新后仍可回看',async({request,page})=>{
  const errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  const s=await sample(request,'signed');
  await open(page,s.id);
  await fit(page,1440);
  await all(page);
  await page.getByTestId('mt-run').click();
  const save=page.getByTestId('mr-save');
  const archive=page.getByTestId('mr-archive');
  const receipt=page.getByTestId('mr-receipt');
  const sign=page.getByTestId('mr-review');
  await save.getByLabel('指标名称').fill('企业回款率');
  const created=page.waitForResponse(r=>r.url().endsWith('/metrics/definitions') && r.request().method()==='POST');
  await page.getByTestId('mr-submit').click();
  const definition=(await (await created).json()).data.definition;
  expect(definition.revision).toBe(1);
  await expect(archive.getByTestId('mr-v1')).toContainText('尚未执行');
  await expect(receipt).toHaveCount(0);
  await page.getByTestId('mr-execute').click();
  await expect(receipt).toContainText('33.33%');
  await expect(receipt).toContainText('已核对当前版本');
  await expect(sign).toBeDisabled();
  await receipt.getByLabel('本地签认依据').fill('合成样本逐笔核对，按合同先汇总并保留零分母。');
  await expect(sign).toBeDisabled();
  await receipt.getByRole('checkbox').check();
  await expect(sign).toBeEnabled();
  await receipt.getByLabel('本地签认依据').fill('逐笔复核合成回款；合同只计一次，零分母不计算。');
  await expect(sign).toBeDisabled();
  await receipt.getByRole('checkbox').check();
  const review=page.waitForResponse(r=>r.url().endsWith('/review'));
  await sign.click();
  const signed=(await (await review).json()).data.receipt;
  expect(signed).toMatchObject({current:true,reviewCurrent:true,published:false,canReview:false});
  await expect(receipt).toContainText('已完成本地签认');
  await expect(sign).toHaveCount(0);
  await fit(page,320);
  await fit(page,1440);
  await receipt.evaluate(el=>el.scrollIntoView({block:'end'}));
  await shot(page,'reviewed');
  await page.getByLabel('截止日（含）').fill('2026-07-31');
  await page.getByTestId('mt-run').click();
  await expect(rows(page).nth(0)).toContainText('40.00%');
  await save.getByLabel('保存方式').selectOption('append');
  await save.getByLabel('更新已有指标').selectOption(definition.id);
  await expect(save.getByLabel('指标名称')).toHaveValue('企业回款率');
  await page.getByTestId('mr-submit').click();
  await expect(archive.getByTestId('mr-v2')).toContainText('2026-07-31');
  await archive.getByTestId('mr-v1').getByRole('button',{name:'核对并打开回执'}).click();
  await expect(receipt).toContainText('历史签认，不代表当前口径');
  await expect(receipt).toContainText('33.33%');
  await expect(sign).toHaveCount(0);
  await receipt.evaluate(el=>el.scrollIntoView({block:'end'}));
  await shot(page,'stale-review');
  await page.reload();
  await archive.locator('summary').first().click();
  await archive.getByLabel('查看指标定义').selectOption(definition.id);
  await archive.getByTestId('mr-v2').getByRole('button',{name:'执行并保存回执'}).click();
  await expect(receipt).toContainText('40.00%');
  await expect(sign).toBeDisabled();
  await expect(page.getByRole('button',{name:'发布到生产'})).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('本地指标：教学错例和缺少签认的试算均不能代签，输入变动使回执失效',async({request,page})=>{
  const s=await sample(request);
  await open(page,s.id);
  await all(page);
  const receipt=page.getByTestId('mr-receipt');
  await page.getByTestId('mt-teach').click();
  await page.getByTestId('mr-submit').click();
  await page.getByTestId('mr-execute').click();
  await expect(receipt).toContainText('教学错例不能签认');
  await expect(receipt.getByRole('checkbox')).toHaveCount(0);
  await page.getByRole('button',{name:'改按合同重算'}).click();
  await page.getByRole('button',{name:'确认并同源复算'}).click();
  await expect(output(page)).toContainText('两路计算一致');
  await page.getByTestId('mr-save').getByLabel('指标名称').fill('合同核算');
  await page.getByTestId('mr-submit').click();
  await page.getByTestId('mr-execute').click();
  await expect(receipt).toContainText('还有 7 个参与字段未签认');
  await expect(page.getByTestId('mr-review')).toHaveCount(0);
  await s.sign(s.hosts,'col_subject_id','');
  await receipt.getByRole('button',{name:'重新核对来源'}).click();
  await expect(receipt).toContainText('回执已失效');
  await expect(receipt).toContainText('仅历史快照');
  await expect(receipt).toContainText('失效回执不能签认');
});

async function reviewed(request:APIRequestContext,page:Page) {
  const s=await sample(request,'signed');
  await open(page,s.id);
  await fit(page,1440);
  await all(page);
  await page.getByTestId('mt-run').click();
  await expect(page.getByTestId('pu-prepare')).toHaveCount(0);
  await page.getByTestId('mr-submit').click();
  await page.getByTestId('mr-execute').click();
  const receipt=page.getByTestId('mr-receipt');
  await expect(receipt).toContainText('33.33%');
  await expect(page.getByTestId('pu-prepare')).toHaveCount(0);
  await receipt.getByLabel('本地签认依据').fill('已核对合成三表及合同粒度，零分母无比率。');
  await receipt.getByRole('checkbox').check();
  const review=page.waitForResponse(r=>r.url().endsWith('/review'));
  await page.getByTestId('mr-review').click();
  const signed=await review;
  const record=(await signed.json()).data.receipt;
  expect(record).toMatchObject({current:true,reviewCurrent:true,published:false});
  await expect(page.getByTestId('pu-panel')).toContainText('已签认，尚未发布');
  const list=s.base+'/metrics/publications';
  expect((await (await request.get(list)).json()).data.items).toHaveLength(0);
  return {...s,record,list,signedId:signed.request().postDataJSON().requestId};
}

test('项目内发布：签认不是发布，二次确认、丢失回执防重复、重新打开与历史失效',async({request,page})=>{
  const errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  const s=await reviewed(request,page);
  const confirm=page.getByTestId('pu-confirm');
  await page.getByTestId('pu-prepare').click();
  const modal=page.getByRole('dialog');
  await expect(confirm).toBeDisabled();
  await modal.getByLabel('本次发布依据').fill('留作六月合成样本核对基准');
  await expect(confirm).toBeDisabled();
  await modal.getByRole('checkbox').check();
  await expect(confirm).toBeEnabled();
  await modal.getByLabel('本次发布依据').fill('冻结六月合成练习基准，保留核验快照。');
  await expect(confirm).toBeDisabled();
  await modal.getByRole('checkbox').check();
  await shot(page,'publication-confirm');
  let body:unknown;
  let originalId='';
  await page.route('**/metrics/definitions/*/receipts/*/publish',async route=>{
    body=route.request().postDataJSON();
    const accepted=await route.fetch();
    expect(accepted.status()).toBe(201);
    originalId=(await accepted.json()).data.publication.id;
    await route.abort('failed');
  },{times:1});
  await confirm.click();
  await expect(confirm).toHaveText('用原请求重试');
  expect(body).toMatchObject({
    expectedReviewHash:s.record.review.reviewHash,expectedFingerprint:s.record.fingerprint,
    reason:'冻结六月合成练习基准，保留核验快照。',confirm:true
  });
  expect(body).not.toHaveProperty('requestId',s.signedId);
  const replay=page.waitForResponse(r=>r.url().endsWith('/publish'));
  await confirm.click();
  const response=await replay;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toEqual(body);
  expect((await response.json()).data).toMatchObject({created:false,replayed:true,publication:{
    id:originalId,current:true,scope:'project-local',externalPublished:false,localPublished:true
  }});
  await expect(modal).toHaveCount(0);
  await expect(page.getByTestId('pu-panel')).toContainText('仅项目内发布，未向外部发送');
  await expect(page.getByTestId('pu-prepare')).toHaveCount(0);
  expect((await (await request.get(s.list)).json()).data.items).toHaveLength(1);
  expect((await (await request.get(s.base+'/assets')).json()).data.total).toBe(3);
  await page.reload();
  const archive=page.getByTestId('pu-archive');
  await archive.locator('summary').first().click();
  await archive.getByRole('button',{name:'打开发布快照'}).click();
  const snapshot=page.getByTestId('pu-snapshot');
  await expect(snapshot).toContainText('33.33%');
  await expect(snapshot).toContainText('合同额为零，不计算');
  await expect(snapshot).toContainText('冻结六月合成练习基准');
  await expect(snapshot).toContainText('已核对合成三表');
  await fit(page,320);
  await fit(page,390);
  await fit(page,1440);
  await archive.evaluate(el=>el.scrollIntoView({block:'end'}));
  await shot(page,'publication');
  await snapshot.getByLabel('搜索已发布主体编号').fill('003');
  await expect(snapshot.locator('tbody tr')).toHaveCount(1);
  await expect(snapshot.locator('tbody')).toContainText('30.00');
  await s.sign(s.hosts,'col_subject_id','',2);
  await archive.getByRole('button',{name:'刷新发布记录'}).click();
  await expect(snapshot).toContainText('历史快照，不代表当前指标');
  await expect(snapshot).toContainText('33.33%');
  await archive.evaluate(el=>el.scrollIntoView({block:'end'}));
  await shot(page,'publication-stale');
  expect(errors).toEqual([]);
});

test('备份恢复：原指标发布仅显示于新项目只读历史，可以下载核验原始数据',async({request,page})=>{
  const s=await reviewed(request,page);
  await page.getByTestId('pu-prepare').click();
  const modal=page.getByRole('dialog');
  await modal.getByLabel('本次发布依据').fill('经签认生成备份的历史核验样本');
  await modal.getByRole('checkbox').check();
  await page.getByTestId('pu-confirm').click();
  await expect(modal).toHaveCount(0);
  const items=(await (await request.get(s.list)).json()).data.items;
  expect(items).toHaveLength(1);
  const p=s.base.split('/').at(-1)!;
  await page.goto('/projects/'+p+'/backups');
  await page.getByTestId('create-backup').click();
  const row=page.locator('[data-testid^="backup-row-"]').first();
  const href=await row.locator('a[download]').getAttribute('href');
  expect(href).not.toBeNull();
  const zip=await request.get(href!);
  await page.getByTestId('backup-file-input').setInputFiles({
    name:'合成指标项目.zip',mimeType:'application/zip',buffer:await zip.body()
  });
  await expect(page.getByTestId('restore-preview')).toContainText('将恢复 1 份指标发布历史');
  await page.getByTestId('confirm-restore-upload').click();
  await expect(page).toHaveURL(/\/projects\/[a-f0-9-]{36}$/);
  const restored=new URL(page.url()).pathname.split('/').at(-1)!;
  expect(restored).not.toBe(p);
  await page.goto('/projects/'+restored+'/backups');
  const history=page.getByTestId('backup-publication-history');
  await expect(history).toContainText('不是本项目的有效签认或发布');
  await expect(history).toContainText('3 条结果');
  const url=await history.getByRole('link',{name:'下载原始证据 JSON'}).getAttribute('href');
  const original=await (await request.get(url!)).json();
  expect(original).toMatchObject({id:items[0].id,projectId:p,publicationHash:items[0].publicationHash});
  expect(JSON.parse(original.archiveJson).report.rows[0].ratePct).toBe('33.33');
  await fit(page,390);
  await history.scrollIntoViewIfNeeded();
  await shot(page,'backups-publication-history');
});

test('项目内发布：打开确认框后字段口径改变，执行时阻断，不产生发布记录',async({request,page})=>{
  const s=await reviewed(request,page);
  await page.getByTestId('pu-prepare').click();
  const modal=page.getByRole('dialog');
  await modal.getByLabel('本次发布依据').fill('只允许使用已核对的当前版本。');
  await modal.getByRole('checkbox').check();
  await expect(page.getByTestId('pu-confirm')).toBeEnabled();
  await s.sign(s.hosts,'col_subject_id','',2);
  const response=page.waitForResponse(r=>r.url().endsWith('/publish'));
  await page.getByTestId('pu-confirm').click();
  expect((await response).status()).toBe(409);
  await expect(modal).toContainText('未能发布');
  await expect(page.getByTestId('pu-confirm')).toBeDisabled();
  expect((await (await request.get(s.list)).json()).data.items).toHaveLength(0);
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'重新核对来源'}).click();
  await expect(page.getByTestId('pu-panel')).toContainText('历史签认不能用于新发布');
  await expect(page.getByTestId('pu-prepare')).toHaveCount(0);
});

async function savePair(page:Page,request:APIRequestContext) {
  const sampleData=await sample(request,'signed');
  const url='/projects/'+sampleData.id+'/metrics?view=pair';
  await page.goto(url);
  await page.getByLabel('双表签认关系').selectOption(sampleData.first);
  await page.getByLabel('双表明细金额').selectOption('col_amount');
  await page.getByRole('button',{name:'按主键汇总并复算'}).click();
  const name=page.getByLabel('双表口径名称');
  await name.fill('');
  await expect(page.getByRole('button',{name:'保存双表口径'})).toBeDisabled();
  await name.fill('企业合同逐户核对');
  await page.getByRole('button',{name:'保存双表口径'}).press('Enter');
  await expect(page.getByTestId('pair-library')).toContainText('口径已保存，尚未留档');
  const root=sampleData.base+'/metrics/pair-definitions';
  const read=async()=>(await (await request.get(root)).json()).data.items[0];
  return {s:sampleData,url,root,read,run:page.getByRole('button',{name:'按原口径复算并留档'}),
    proof:page.getByTestId('pair-proof'),history:page.getByRole('button',{name:'查看历史回执'})};
}
test('双表归档：保存不执行，刷新后手动复算、逐次留档、完整下载；重签阻断而历史可读',async({request,page})=>{
  const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  const {s,read,run,proof,history}=await savePair(page,request);
  const {definition,receipts}=await read();
  expect(definition.query.relationId).toBe(s.first);expect(receipts).toEqual([]);
  const download=async(name:string)=>{
    const pending=page.waitForEvent('download');
    await page.getByRole('button',{name,exact:true}).click();
    return JSON.parse(await readFile(await (await pending).path(),'utf8'));
  };
  expect(await download('下载双表口径')).toEqual(definition);
  await page.reload();
  await page.getByRole('button',{name:'已存双表口径'}).press('Enter');
  await expect(page.getByLabel('选择双表口径')).toHaveValue(definition.id);
  await expect(proof).toHaveCount(0);
  expect((await read()).receipts).toEqual([]);
  await run.click();
  await expect(proof).toContainText('复算一致 · 已留档');
  await expect(proof).toContainText('180.00 元');
  const first=await download('下载归档回执');
  expect(first.definition).toEqual(definition);
  expect(first.report.rows).toEqual(first.report.reference);
  expect(first.report.fingerprint).toEqual(definition.expectedFingerprint);
  const {receiptHash,...summary}=first.summary;
  expect(receiptHash).toBe(createHash('sha256').update(JSON.stringify(summary)).digest('hex'));
  await run.click();await expect(page.getByLabel('双表历史回执').locator('option')).toHaveCount(2);
  expect((await read()).receipts[0].id).not.toBe(first.summary.id);
  await page.getByLabel('双表历史回执').selectOption(first.summary.id);
  await expect(proof).toHaveCount(0);
  await history.press('Enter');await expect(proof).toContainText('历史回执 · 未重新执行');
  expect(await download('下载归档回执')).toEqual(first);
  for(const w of [1920,1440,1366,1280,768,390,320]){
    await fit(page,w);
    if([1440,390,320].includes(w)){
      await page.evaluate(d=>document.documentElement.setAttribute('data-theme',d),w===390?'dark':'light');
      await page.getByTestId('pair-library').evaluate(el=>el.scrollIntoView({block:'start'}));
      await shot(page,'094-pair-archive-'+w);
    }
  }
  await s.sign(s.contracts,'col_amount','元',2);
  await run.click();
  await expect(page.getByText('未能完成双表操作')).toBeVisible();await expect(proof).toHaveCount(0);
  await history.click();await expect(proof).toContainText('历史回执 · 未重新执行');
  expect(await download('下载归档回执')).toEqual(first);
  expect((await read()).receipts).toHaveLength(2);
  await page.getByRole('button',{name:'返回双表试算'}).click();await expect(proof).toHaveCount(0);
  expect(errors).toEqual([]);
});
test('双表归档：篡改归档金额或跨项目口径，拒绝显示与下载',async({request,page})=>{
  const {run,proof,history}=await savePair(page,request);
  await run.click();await expect(proof).toContainText('复算一致 · 已留档');
  await page.route('**/metrics/pair-definitions/*/receipts/*',async route=>{
    const response=await route.fetch(),json=await response.json();
    json.data.receipt.report.rows[0].sumYuan='199.00';
    await route.fulfill({response,json});
  });
  await history.click();await expect(page.getByText('未能完成双表操作')).toBeVisible();
  await expect(proof).toHaveCount(0);await expect(page.getByRole('button',{name:'下载归档回执'})).toHaveCount(0);
  await page.route('**/metrics/pair-definitions',async route=>{
    const response=await route.fetch(),json=await response.json();
    const {definitionHash:_,...definition}=json.data.items[0].definition;
    definition.projectId=randomUUID();
    json.data.items[0].definition={...definition,definitionHash:createHash('sha256').update(JSON.stringify(definition)).digest('hex')};
    await route.fulfill({response,json});
  });
  await page.getByRole('button',{name:'刷新口径'}).click();
  await expect(page.getByText('未能完成双表操作')).toBeVisible();
  await expect(run).toHaveCount(0);await expect(page.getByRole('button',{name:'下载双表口径'})).toHaveCount(0);
});
test('双表归档：多口径切换清除旧结果；冻结金额重签后需重新试算另存',async({request,page})=>{
  const {s,run,proof,read}=await savePair(page,request);
  const {definition:d}=await read();
  await run.click();await expect(proof).toContainText('180.00 元');
  await page.getByRole('button',{name:'返回双表试算'}).click();
  await page.getByLabel('双表签认关系').selectOption(s.second);
  await page.getByLabel('双表明细金额').selectOption('col_amount');
  await page.getByRole('button',{name:'按主键汇总并复算'}).click();
  await page.getByLabel('双表口径名称').fill('合同回款核对');
  await page.getByRole('button',{name:'保存双表口径'}).click();
  await expect(page.getByLabel('选择双表口径').locator('option')).toHaveCount(2);
  await expect(proof).toHaveCount(0);
  await run.click();await expect(proof).toContainText('62.00 元');
  await page.getByLabel('选择双表口径').selectOption(d.id);
  await expect(proof).toHaveCount(0);await page.getByRole('button',{name:'查看历史回执'}).click();
  await expect(proof).toContainText('180.00 元');
  await page.getByRole('button',{name:'返回双表试算'}).click();
  await page.getByLabel('双表签认关系').selectOption(s.first);
  await page.getByLabel('双表明细金额').selectOption('col_amount');
  await page.getByRole('button',{name:'按主键汇总并复算'}).click();
  await expect(proof).toContainText('180.00 元');
  await s.sign(s.contracts,'col_amount','元',2);
  await page.getByRole('button',{name:'保存双表口径'}).click();
  await expect(page.getByText('未能保存双表口径')).toBeVisible();
  await expect(proof).toContainText('字段签认已变化');
  await expect(page.getByTestId('pair-library')).toHaveCount(0);
});
