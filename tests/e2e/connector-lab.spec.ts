import {expect,test,type Page} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import type {ConnectorSnapshotResult} from '@datapilot/contracts';
import {screenshotPath} from './capture.js';

// The original labelled shortcuts and original header belong to the professional workbench.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => localStorage.setItem('datapilot.workspaceMode', 'professional'));
});

const api='/api/v1/connector-lab';
const at=(p:Page,x:string)=>p.getByTestId('connector-'+x);
async function open(p:Page){
  await p.goto('/professional');
  await p.getByRole('main').locator('a[href="/connector-lab"]').click();
  await expect(p.getByRole('heading',{name:'连接预演',exact:true})).toBeVisible();
  await expect(at(p,'run')).toBeEnabled();
}
async function shot(p:Page,file:string,anchor?:string){
  await p.evaluate(()=>document.fonts.ready);
  if(anchor)await at(p,anchor).evaluate(e=>{
    const s=e.closest('main');
    if(s)s.scrollTop+=e.getBoundingClientRect().top-s.getBoundingClientRect().top-12;
  });
  const overflow=await p.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll('.workspace-scroll,.cl-page,.cl-card'),e=>e.scrollWidth-e.clientWidth)));
  expect(overflow,file).toBeLessThanOrEqual(1);
  await p.screenshot({path:screenshotPath('connector-'+file+'.png'),animations:'disabled'});
}
test('从工作台预演合成源，拒绝不完整读取，人工封存后使用同一资产记录',async({page,request})=>{
  await page.setViewportSize({width:1440,height:960});
  await open(page);await shot(page,'empty-1440');
  await at(page,'case-short-read').focus();await page.keyboard.press('Space');
  await at(page,'run').click();
  await expect(at(page,'fail')).toContainText('实读 1 行');
  await expect(page.getByText('数据不完整',{exact:true})).toBeVisible();
  await expect(at(page,'seal')).toHaveCount(0);
  await shot(page,'short-1440');
  await at(page,'case-ready').check();
  await at(page,'run').click();
  await expect(at(page,'result')).toContainText('145.00 元');
  await expect(at(page,'seal')).toBeDisabled();
  for(const width of [1440,720,390,320]){
    await page.setViewportSize({width,height:890});
    await shot(page,'ready-'+width,width<=720?'result':undefined);
  }
  await at(page,'confirm').check();
  await page.keyboard.press('Tab');await expect(at(page,'seal')).toBeFocused();
  const newSnap=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===api+'/snapshots');
  await page.keyboard.press('Enter');
  const resp=await newSnap;expect(resp.status()).toBe(201);
  const {snapshot:s}=(await resp.json()).data as ConnectorSnapshotResult;
  await expect(at(page,'receipt')).toContainText('已封存');
  await expect(at(page,'receipt').getByRole('heading')).toBeFocused();
  const download=page.waitForEvent('download');await at(page,'download').click();
  const bytes=await readFile(await (await download).path());
  expect(JSON.parse(bytes.toString())).toEqual(s.receipt);
  await page.reload();await expect(at(page,'receipt')).toContainText('已封存');
  await page.setViewportSize({width:390,height:860});
  await shot(page,'receipt-390','receipt');
  await at(page,'open-asset').click();
  await expect(page.getByTestId('asset-title')).toHaveText('合成回款快照');
  await expect(page.getByTestId('preview-table')).toContainText('校园,现场');
  expect((await request.get(api+'/snapshots/'+s.id)).ok()).toBeTruthy();
});
test('封存回执丢失时不自动重发，从保存点恢复同一版本',async({page})=>{
  await open(page);
  await at(page,'run').click();await at(page,'confirm').check();
  const calls:number[]=[];
  await page.route('**'+api+'/snapshots',async route=>{
    if(route.request().method()!=='POST')return await route.continue();
    const res=await route.fetch();calls.push(res.status());await route.abort('failed');
  },{times:1});
  await at(page,'seal').click();
  await expect(page.getByText(/先读取保存点，不自动再发导入命令/)).toBeVisible();
  await expect(at(page,'seal')).toBeDisabled();
  await at(page,'recover').click();
  await expect(at(page,'receipt')).toContainText('已封存');
  expect(calls).toEqual([201]);
  await page.reload();await expect(at(page,'receipt')).toContainText('已封存');
});
