import {expect,test,type Page} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import type {A07Evidence,A07State} from '@datapilot/contracts';
import {screenshotPath} from './capture.js';

// The original labelled shortcuts and original header belong to the professional workbench.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => localStorage.setItem('datapilot.workspaceMode', 'professional'));
});

const api='/api/v1/training/a07';
const at=(p:Page,k:string)=>p.getByTestId('a07-'+k);
async function home(p:Page){
  await p.goto('/professional');
  await p.getByRole('main').locator('a[href="/training/a07"]').click();
  await expect(p.getByRole('heading',{name:'A07 科研资助实训',exact:true})).toBeVisible();
}
async function create(p:Page){
  await expect(at(p,'create')).toBeDisabled();
  await at(p,'create-confirm').check();
  await p.keyboard.press('Tab');await expect(at(p,'create')).toBeFocused();
  const pending=p.waitForResponse(x=>x.request().method()==='POST'&&new URL(x.url()).pathname===api+'/sessions');
  await p.keyboard.press('Enter');
  const r=await pending;expect(r.status()).toBe(201);
  return (await r.json()).data.state as A07State;
}
async function step(p:Page,key:string){
  const pending=p.waitForResponse(x=>x.request().method()==='POST'&&new URL(x.url()).pathname.startsWith(api+'/sessions/')&&new URL(x.url()).pathname.endsWith('/steps'));
  await at(p,key).click();
  const r=await pending;expect(r.status()).toBe(200);
  const value=(await r.json()).data.state as A07State;
  return value;
}
async function shot(p:Page,key:string,name:string){
  const e=at(p,key);await e.waitFor();
  await e.evaluate(el=>{const main=el.closest('main');if(main)main.scrollTop+=el.getBoundingClientRect().top-main.getBoundingClientRect().top-12;});
  await p.evaluate(()=>document.fonts.ready);
  const overflow=await p.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll('.workspace-scroll,.a7-page,.a7-card'),e=>e.scrollWidth-e.clientWidth)));
  expect(overflow,name).toBeLessThanOrEqual(1);
  await p.screenshot({path:screenshotPath('a07-'+name+'.png'),animations:'disabled'});
}
test('A07 从首页导入两片、只去重、签认、错例与两期核验，持久保存匿名凭据',async({page})=>{
  test.setTimeout(60_000);
  await page.setViewportSize({width:1440,height:940});
  await home(page);await shot(page,'current','start-1440');
  const opened=await create(page);
  expect(opened.phase).toBe('start');
  await expect(at(page,'import')).toBeDisabled();
  await at(page,'step-confirm').check();
  expect((await step(page,'import')).phase).toBe('imported');
  await expect(at(page,'lineage')).toContainText('4 行 · 2 片');
  const plan=await step(page,'preview');
  expect(plan.preview?.drop).toEqual({part:2,row:2});
  await expect(at(page,'clean-preview')).toContainText('4 → 3');
  await expect(at(page,'clean')).toBeDisabled();
  await page.reload();await expect(at(page,'clean-preview')).toContainText('4 → 3');
  await page.setViewportSize({width:390,height:860});
  await shot(page,'current','preview-390');
  await at(page,'step-confirm').check();
  const clean=await step(page,'clean');expect(clean.phase).toBe('cleaned');
  await expect(at(page,'relationships')).toContainText('1:N');
  await at(page,'unit').selectOption('万元');await at(page,'step-confirm').check();
  await at(page,'sign').click();await expect(page.getByText(/本样例清楚标注为元/)).toBeVisible();
  await at(page,'unit').selectOption('元');await at(page,'step-confirm').check();
  expect((await step(page,'sign')).phase).toBe('signed');
  await at(page,'compare').click();await expect(at(page,'comparison')).toContainText('250.00 元');
  await expect(at(page,'comparison')).toContainText('33.33%');
  await expect(at(page,'comparison')).toContainText('40.00%');
  await expect(at(page,'zero')).toContainText('一份 0 元合同');
  await at(page,'comparison').getByText('查看错例与来源行').press('Enter');
  for(const width of [1440,720,390,320]){
    await page.setViewportSize({width,height:910});
    await shot(page,'comparison','comparison-'+width);
  }
  await at(page,'step-confirm').check();await page.keyboard.press('Tab');await expect(at(page,'seal')).toBeFocused();
  const d=await step(page,'seal');
  expect(d.phase).toBe('completed');
  await expect(at(page,'evidence')).toContainText('本机回执 · 非评分');
  const dl=page.waitForEvent('download');await at(page,'download').click();
  const bytes=await readFile(await (await dl).path());
  const doc=JSON.parse(bytes.toString()) as A07Evidence;
  expect(doc).toEqual(d.evidence);expect(bytes.toString()).not.toContain(opened.projectId);
  await page.reload();await expect(at(page,'evidence')).toContainText('核验已封存');
  await page.setViewportSize({width:390,height:870});
  await shot(page,'evidence','receipt-390');
  await expect(at(page,'comparison')).toContainText('不重算');
});
test('A07 首次导入响应丢失后读取真实保存点，避免盲目再次导入',async({page,request})=>{
  await home(page);const started=await create(page);
  const received:string[]=[];
  await page.route('**'+api+'/sessions/'+started.projectId+'/steps',async r=>{
    const upstream=await r.fetch();expect(upstream.status()).toBe(200);received.push(r.request().postDataJSON().requestId);await r.abort('failed');
  },{times:1});
  await at(page,'step-confirm').check();await at(page,'import').click();
  await expect(page.getByText(/不会自动重发/)).toBeVisible();
  await expect(at(page,'import')).toBeDisabled();await at(page,'lookup').click();
  await expect(at(page,'lineage')).toContainText('4 行 · 2 片');
  const r=await request.get('/api/v1/projects/'+started.projectId+'/assets');
  expect((await r.json()).data.total).toBe(3);expect(received).toHaveLength(1);
});
