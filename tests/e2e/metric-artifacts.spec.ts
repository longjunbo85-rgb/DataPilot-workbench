import {expect,test,type APIRequestContext,type Page,type Locator} from '@playwright/test';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {MetricArtifactSummary} from '@datapilot/contracts';
import {seedCatalog} from '../../scripts/catalog-seed.mjs';
import {screenshotPath} from './capture.js';

function apiFor(request:APIRequestContext) {
  return async(url:string,payload?:object|Buffer,status?:number)=>{
    const r=payload===undefined?await request.get(url):await request.post(url,{data:payload,headers:{
      'idempotency-key':randomUUID(),'content-type':Buffer.isBuffer(payload)?'application/octet-stream':'application/json'}});
    if(status)expect(r.status(),url+' '+(await r.text()).slice(0,240)).toBe(status);
    expect(r.ok(),url+' '+(await r.text()).slice(0,240)).toBeTruthy();
    return (await r.json()).data;
  };
}
const digest=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const open=(base:string,x:MetricArtifactSummary)=>base+'/backups#metric-history-'+x.id;
async function setup(request:APIRequestContext){
  const api=apiFor(request);
  const seed=await seedCatalog(api,process.cwd());
  await api(seed.project+'/metrics/pair-definitions/'+seed.pair.id+'/execute',
    {definitionHash:seed.pair.definitionHash,requestId:randomUUID()},201);
  await seed.change(); // frozen old signature: still readable, not executable after restore.
  return {api,seed};
}
async function receiptDownload(page:Page,node:Locator){
  const pending=page.waitForEvent('download');
  await node.click();
  return readFile(await (await pending).path());
}
async function shot(page:Page,element:Locator,name:string){
  await page.evaluate(()=>document.fonts.ready);
  await element.evaluate(e=>{
    const box=e.closest('.workspace-scroll');
    if(box)box.scrollTop+=e.getBoundingClientRect().top-box.getBoundingClientRect().top-14;
  });
  const overflow=await page.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll('.workspace-scroll,.am-card,.am-receipts,.am-report,.am-detail'),
      x=>x.scrollWidth-x.clientWidth)));
  expect(overflow,'horizontal overflow '+name).toBeLessThanOrEqual(1);
  await page.screenshot({path:screenshotPath('artifacts-'+name+'.png'),animations:'disabled'});
}
async function restored(request:APIRequestContext){
  const {seed,api}=await setup(request);
  const backup=await api(seed.project+'/backups',{},201);
  const zip=await (await request.get(seed.project+'/backups/'+backup.id+'/download')).body();
  const r=await request.post('/api/v1/projects/restores',{data:zip,headers:{
    'content-type':'application/zip','idempotency-key':randomUUID()}});
  expect(r.status(),await r.text()).toBe(201);
  const p=(await r.json()).data.project.id,base='/projects/'+p,root='/api/v1'+base;
  const {items}:{items:MetricArtifactSummary[]}=await api(root+'/backup-metric-artifacts');
  const pair=items.find(x=>x.kind==='pair')!,group=items.find(x=>x.kind==='group'&&x.revision===2)!;
  return {seed,api,base,root,pair,group};
}
async function resign(api:ReturnType<typeof apiFor>,root:string,pair:MetricArtifactSummary) {
  const fields=(await api(root+'/knowledge')).items;
  for(const pin of pair.mapped)for(const key of pin.fields) {
    const q={assetId:pin.assetId,assetVersionId:pin.versionId,fieldKey:key};
    const n=fields.find((v:typeof q)=>v.assetId===pin.assetId&&v.assetVersionId===pin.versionId&&v.fieldKey===key).revision;
    const created=await api(root+'/knowledge/candidates',{...q,definition:'重新确认 '+key,unit:key==='col_amount'?'元':'',
      expectedRevision:n,sourceRef:'合成样例 · 迁入后重新核对'});
    await api(root+'/knowledge/decisions',{...q,expectedRevision:n+1,candidateId:created.candidates.at(-1).id,
      reason:'新项目人工签认样例'});
  }
  const a=pair.mapped[0]!,b=pair.mapped[1]!;
  const rel=await api(root+'/relationships',{leftAssetId:a.assetId,leftVersionId:a.versionId,leftKeys:[a.fields[0]],
    rightAssetId:b.assetId,rightVersionId:b.versionId,rightKeys:[b.fields[0]],cardinality:'1:N'});
  await api(root+'/relationships/'+rel.id+'/confirm',{reason:'新项目合成关联重新确认'});
  return rel.id;
}
test('单表和双表历史：创建备份、预览、恢复，逐份校验原文字节、金额和来源行，错误重试与窄屏',async({request,page})=>{
  const {seed,api}=await setup(request);
  const errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.setViewportSize({width:1440,height:960});
  await page.goto('/projects/'+seed.p+'/backups');
  await page.getByTestId('check-backup-capacity').press('Enter');
  const estimate=page.getByTestId('am-preflight');
  await expect(estimate).toContainText('3 个定义版本 · 3 份回执');
  await shot(page,estimate,'capacity');
  await page.getByTestId('create-backup').click();
  await expect(page.getByText(/项目备份已创建/)).toBeVisible();
  const zip=await receiptDownload(page,page.locator('[data-testid^=download-backup-]').first());
  await page.getByTestId('backup-file-input').setInputFiles({name:'含中文 迁入核对.zip',mimeType:'application/zip',buffer:zip});
  const preview=page.getByTestId('restore-preview');
  await expect(preview).toContainText('单表 2 个定义版本、1 份回执；双表 1 个口径、2 份回执');
  await shot(page,preview,'preview');
  await page.getByTestId('confirm-restore-upload').click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/);
  const base=new URL(page.url()).pathname;
  const {items}:{items:MetricArtifactSummary[]}=await api('/api/v1'+base+'/backup-metric-artifacts');
  const pair=items.find(x=>x.kind==='pair')!;
  expect(pair.origin.projectId).toBe(seed.p);
  expect(pair.origin.definitionHash).toBe(seed.pair.definitionHash);
  expect(pair.mapped[0]!.assetId).not.toBe(pair.origin.inputs[0]!.assetId);
  expect(pair.receipts).toHaveLength(2);
  // Workspace entry updates recency at POST /open. No other write is allowed while reading history.
  const writes:string[]=[];page.on('request',r=>{
    if(r.method()!=='GET'&&!(r.method()==='POST'&&new URL(r.url()).pathname==='/api/v1'+base+'/open'))writes.push(r.url());
  });
  await page.goto(base+'/metrics?view=catalog');
  const rows=page.locator('.mc-row[data-kind="history"]');
  await expect(rows).toHaveCount(4);
  await rows.filter({hasText:pair.name}).press('Enter');
  const link=page.getByRole('link',{name:'前往备份与恢复'});
  await expect(link).toHaveAttribute('href',open(base,pair));
  await link.press('Enter');
  const panel=page.getByTestId('metric-artifacts');
  await expect(panel.getByTestId('am-detail')).toContainText(pair.name);
  await expect(panel).toBeFocused();
  await expect(page.locator('.topbar')).toBeInViewport();
  await shot(page,panel,'history');
  const definition=await receiptDownload(page,panel.getByRole('link',{name:'下载原定义'}));
  expect(digest(definition)).toBe(pair.definition.sha256);
  expect(JSON.parse(definition.toString())).toEqual(seed.pair);
  for(const r of pair.receipts){
    await panel.getByLabel('选择迁入回执').selectOption(r.id);
    const bytes=await receiptDownload(page,panel.getByRole('link',{name:/下载原回执/}));
    expect(digest(bytes)).toBe(r.sha256);
    expect(bytes.length).toBe(r.sizeBytes);
    const report=JSON.parse(bytes.toString('utf8'));
    expect(report.auditId).toBe(r.audit.id);
    expect(report.fingerprint).toBe(seed.pair.expectedFingerprint);
  }
  const button=panel.getByRole('button',{name:'查看原回执'});
  await page.route('**/backup-metric-artifacts/*/receipts/*/download',
    r=>r.fulfill({body:'{}',contentType:'application/json'}),{times:1});
  await button.press('Enter');
  await expect(panel).toContainText('回执未通过检查');
  await expect(panel.getByTestId('am-report')).toHaveCount(0);
  await shot(page,panel,'error');
  await button.press('Enter');
  const proof=panel.getByTestId('am-report');
  await expect(proof).toContainText('150.00');
  await proof.getByText('来源行',{exact:true}).first().click();
  await expect(proof).toContainText('1 / 2');
  await shot(page,proof,'pair');
  for(const width of [768,390,320]){
    await page.setViewportSize({width,height:844});
    await shot(page,panel,'history-'+width);
    if(width===390)await shot(page,proof,'pair-390');
  }
  const group=items.find(x=>x.revision===2)!;
  await panel.getByLabel('选择迁入定义').selectOption(group.id);
  await button.click();
  await expect(proof).toContainText('3 条记录 · 3 组');
  await shot(page,proof,'group-320');
  await panel.getByLabel('选择迁入定义').selectOption(items.find(x=>x.revision===1)!.id);
  await expect(panel).toContainText('该版本未附复算回执');
  expect(writes).toEqual([]);expect(errors).toEqual([]);
});
test('基于历史新建草稿：缺少新签认不得沿用，逐字段确认后手动生成本项目定义和回执，跳回衍生定义',async({request,page})=>{
  const {api,base,root,pair,group}=await restored(request);
  const enter=page.getByRole('link',{name:'基于历史新建草稿'});
  const confirm=page.getByRole('button',{name:'确认映射与口径'});
  const form=page.getByTestId('am-rebind');
  await page.goto(open(base,pair));
  await enter.press('Enter');
  await expect(form).toContainText('当前还不能重算');
  await expect(confirm).toBeDisabled();
  await expect(page.getByLabel('双表签认关系')).toHaveCount(0);
  await shot(page,form,'signatures-required');
  const rel=await resign(api,root,pair);
  await page.getByRole('button',{name:'刷新映射'}).click();
  await expect(form.getByText('已重新签认',{exact:true})).toHaveCount(3);
  await page.setViewportSize({width:390,height:844});
  const fields=form.getByRole('checkbox');
  for(let i=0;i<3;i++){
    await expect(confirm).toBeDisabled();
    await fields.nth(i).press('Space');
  }
  await expect(confirm).toBeEnabled();
  await shot(page,form,'rebind-390');
  await confirm.press('Enter');
  await page.getByLabel('双表签认关系').selectOption(rel);
  await expect(page.getByLabel('双表明细金额')).toHaveValue('col_amount');
  const counts=async()=>(await api(root+'/metrics/catalog')).counts;
  expect(await counts()).toMatchObject({definitions:0,receipts:0,assistant:0});
  await page.getByRole('button',{name:'按主键汇总并复算'}).click();
  await expect(page.getByLabel('双表口径名称')).toHaveValue(pair.name);
  await page.getByRole('button',{name:'保存双表口径'}).click();
  await expect(page.getByTestId('pair-library')).toContainText('口径已保存，尚未留档');
  expect(await counts()).toMatchObject({definitions:1,receipts:0});
  await page.getByRole('button',{name:'按原口径复算并留档'}).click();
  await expect(page.getByTestId('pair-proof')).toContainText('150.00');
  await page.setViewportSize({width:1440,height:960});
  await page.goto(open(base,group));
  await enter.press('Enter');
  await expect(fields).toHaveCount(1);
  await fields.first().press('Space');
  await confirm.click();
  await expect(page.getByLabel('分组数据表')).toHaveValue(group.mapped[0]!.assetId);
  await page.getByRole('button',{name:'分组并复算'}).click();
  await expect(page.getByLabel('分组指标名称')).toHaveValue(group.name);
  await page.getByRole('button',{name:'保存分组指标',exact:true}).click();
  const local=page.getByTestId('gm-definition');
  await expect(local).toContainText('v1');
  expect(await counts()).toMatchObject({definitions:2,versions:2,receipts:1});
  await local.getByRole('button',{name:'执行独立复算'}).click();
  await expect(page.getByTestId('gm-saved-receipt')).toContainText('3 条记录 · 3 组');
  expect(await counts()).toMatchObject({definitions:2,versions:2,receipts:2,assistant:0});
  for(const x of [group,pair]){
    await page.goto(open(base,x));
    const jump=page.getByRole('link',{name:/打开新定义/});
    await expect(jump).toBeVisible();
    expect(await jump.getAttribute('href')).not.toContain(x.origin.definitionId);
    if(x===group)await shot(page,page.getByTestId('metric-artifacts'),'derived');
    await jump.press('Enter');
    await expect(page.getByTestId(x.kind==='pair'?'pair-library':'gm-definition')).toContainText(x.name);
  }
});
test('精简备份须明确确认，预览逐一列明省略对象，恢复后无误激活',async({request,page})=>{
  const {seed}=await setup(request);
  await page.setViewportSize({width:390,height:844});
  await page.goto('/projects/'+seed.p+'/backups');
  await page.getByTestId('check-backup-capacity').click();
  const panel=page.getByTestId('am-preflight');
  const submit=panel.getByRole('button',{name:'创建精简包'});
  await expect(submit).toBeDisabled();
  await panel.locator('summary').press('Enter');
  await expect(panel).toContainText(seed.group.id);await expect(panel).toContainText(seed.pair.id);
  await panel.getByRole('checkbox').check();
  await shot(page,panel,'light-390');
  await submit.click();
  await expect(page.getByText(/精简项目备份已创建/)).toBeVisible();
  const restore=page.locator('[data-testid^=restore-backup-]').first();
  await restore.press('Enter');
  const dialog=page.getByRole('dialog',{name:'恢复到新项目'});
  await expect(dialog.getByTestId('stored-restore-preview')).toContainText('精简包省略清单 · 3 个定义版本、3 份回执');
  await expect(dialog.getByRole('button',{name:'确认恢复'})).toBeEnabled();
  await page.screenshot({path:screenshotPath('artifacts-stored-390.png'),animations:'disabled'});
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(restore).toBeFocused();
  const buffer=await receiptDownload(page,page.locator('[data-testid^=download-backup-]').first());
  await page.getByTestId('backup-file-input').setInputFiles({name:'精简.zip',mimeType:'application/zip',buffer});
  const preview=page.getByTestId('restore-preview');
  await expect(preview).toContainText('精简包省略清单 · 3 个定义版本、3 份回执');
  await preview.locator('summary').click();
  await expect(preview).toContainText(seed.pair.id);
  await page.getByTestId('confirm-restore-upload').click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/);
  const base='/api/v1'+new URL(page.url()).pathname;
  const api=apiFor(request);
  expect((await api(base+'/backup-metric-artifacts')).items).toEqual([]);
  expect((await api(base+'/metrics/catalog')).counts).toMatchObject({definitions:0,history:1,receipts:0});
});
