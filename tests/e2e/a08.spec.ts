
import {expect,test,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {A08Evidence,A08Run} from '@datapilot/contracts';
import {screenshotPath} from './capture.js';

// The original labelled shortcuts and original header belong to the professional workbench.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => localStorage.setItem('datapilot.workspaceMode', 'professional'));
});

const root='/api/v1/engineering/a08';
const suite='/engineering/a08';
const checked=(p:Page)=>p.getByTestId('a08-confirm-create');
const code=(g:number,metric:'COUNT'|'AMOUNT')=>'A08-G0'+g+'-'+metric;
const status=(p:Page,g:number,k:'COUNT'|'AMOUNT')=>p.getByTestId('a08-task-'+code(g,k));
const runPath=(p:Page)=>{
  const u=new URL(p.url()),id=u.searchParams.get('run'),match=/^\/projects\/([^/]+)\/training$/.exec(u.pathname);
  if(!id||!match)throw Error('没有隔离运行的精确路径');
  return {id,projectId:match[1]!,path:root+'/runs/'+id};
};
async function get<T>(api:APIRequestContext,path:string):Promise<T>{
  const r=await api.get(path);
  expect(r.ok(),path+' '+(await r.text()).slice(0,350)).toBeTruthy();
  return (await r.json()).data;
}
async function download(page:Page,where:Locator){
  const pending=page.waitForEvent('download');
  await where.click(); const f=await pending;
  return {bytes:await readFile(await f.path()),name:f.suggestedFilename()};
}
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
async function newRun(p:Page, fault?:string, view?:string) {
  if(view)await p.goto(view);
  else {
    await p.goto('/professional');
    await p.getByRole('main').locator('a[href="/engineering/a08"]').click();
    await expect(p).toHaveURL(/\/engineering\/a08$/);
  }
  const create=p.getByTestId('a08-create');
  await expect(create).toBeDisabled();
  if(fault) await p.getByRole('combobox',{name:'演练情形'}).selectOption(fault);
  await checked(p).check();
  await create.click();
  await expect(p).toHaveURL(/\/projects\/[-a-f\d]+\/training\?view=a08&run=[-a-f\d]+$/);
  await expect(p.getByTestId('a08-progress')).toContainText('0 / 12');
  return runPath(p);
}
async function move(p:Page,action:string,id:string) {
  const btn=p.getByTestId('a08-'+action);
  const route=action==='advance'?'advance':action==='cancel'?'cancel':action==='revoke'?'revoke':'resume';
  const watch=p.waitForResponse(r=>r.url().endsWith('/runs/'+id+'/'+route) && r.request().method()==='POST');
  await btn.click();
  const r=await watch;
  expect(r.ok(),(await r.text()).slice(0,400)).toBeTruthy();
  return (await r.json()).data.run as A08Run;
}
async function image(p:Page,anchor:Locator,label:string) {
  await p.evaluate(()=>document.fonts.ready);
  await anchor.evaluate(e=>{
    const main=e.closest('main');
    if(main && !e.closest('dialog')) main.scrollTop+=e.getBoundingClientRect().top-main.getBoundingClientRect().top-12;
  });
  expect(await p.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll('main,.a08,.modal-body')).map(e=>e.scrollWidth-e.clientWidth)))).toBeLessThanOrEqual(1);
  await p.screenshot({path:screenshotPath('a08-'+label+'.png'),animations:'disabled'});
}

test('A08 空工作台可直接新建；准备、双回执、参考文件、停止与原 JSON 同源',async({page,request})=>{
  await page.setViewportSize({width:1440,height:940});
  await page.goto('/professional');
  const launch=page.getByRole('main').locator('a[href="/engineering/a08"]');
  await launch.focus();await page.keyboard.press('Enter');
  await expect(page.getByRole('heading',{name:'A08 工程验收'})).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>document.activeElement?.closest('main')?.id)).toBe('main-content');
  const files=page.getByTestId('a08-materials');
  await files.locator('summary').click();
  const materials=await get<{items:{key:string;sha256:string}[]}>(request,root+'/materials');
  expect(materials.items).toHaveLength(6);
  const ddl=await download(page,page.getByRole('link',{name:'下载DDL 定义'}));
  expect(ddl.name).toBe('schema.sql');
  expect(ddl.bytes.toString()).toMatch(/CREATE TABLE\s+dim_g01/i);
  expect(hash(ddl.bytes)).toBe(materials.items.find(m=>m.key==='ddl')?.sha256);
  const create=page.getByTestId('a08-create');
  await expect(create).toBeDisabled();
  await checked(page).focus();await page.keyboard.press('Space');await expect(checked(page)).toBeChecked();
  await page.keyboard.press('Tab');await expect(create).toBeFocused();await page.keyboard.press('Enter');
  await expect(page.getByTestId('a08-progress')).toContainText('0 / 12');
  const run=runPath(page);
  expect((await move(page,'advance',run.id)).next).toEqual({group:1,action:'verify',metrics:['count','amount']});
  const verified=await move(page,'advance',run.id);
  expect(verified.passed).toBe(2);expect(verified.scans).toBe(1);
  const count=status(page,1,'COUNT'),amount=status(page,1,'AMOUNT');
  await expect(count).toHaveAttribute('data-status','passed');
  await expect(count).toContainText('1,000 行 · 预期 1,000 行');
  await expect(amount).toContainText('50,051,000 分 · 预期 50,051,000 分');
  const enter=amount.getByRole('button');
  await enter.focus();await page.keyboard.press('Enter');
  const proof=page.getByRole('dialog',{name:'G01 · 金额指标'});
  await expect(proof.getByRole('table',{name:'金额按类核对'})).toContainText('12,475,250');
  await proof.getByText('规则、实际扫描和行位摘要').click();
  await expect(proof).toContainText('已核对 1,004 个行位');
  await page.keyboard.press('Escape');await expect(proof).toHaveCount(0);await expect(enter).toBeFocused();

  const frozen=await move(page,'cancel',run.id);
  expect(frozen.state).toBe('cancelled');
  expect(frozen.next?.group).toBe(2);
  const writes:string[]=[];
  page.on('request',r=>{if(r.method()==='POST'&&r.url().startsWith(new URL(page.url()).origin+root)) writes.push(r.url());});
  await page.reload();await expect(page.getByTestId('a08-resume')).toBeEnabled();await expect(amount).toHaveAttribute('data-status','passed');
  await page.getByTestId('a08-refresh').click();
  await expect(page.getByTestId('a08-refresh')).toBeEnabled();
  expect(writes).toEqual([]);
  const reply=await request.get(run.path+'/evidence/download');expect(reply.ok()).toBeTruthy();
  const exportRun=await download(page,page.getByTestId('a08-evidence-download'));
  expect(hash(exportRun.bytes)).toBe(reply.headers()['x-content-sha256']);
  const file=JSON.parse(exportRun.bytes.toString()) as A08Evidence;
  expect(file.run.revision).toBe(frozen.revision);expect(file.run.tasks[0]?.receipt?.receiptHash).toBe(frozen.tasks[0]?.receipt?.receiptHash);
  expect(file.totals).toEqual({expectedRows:6000,expectedAmountFen:'300321000',passedRows:1000,passedAmountFen:'50051000',independentPass:false});
  await image(page,page.getByRole('heading',{name:/批量核验.*已停止/}),'checkpoint-desktop');

  const remaining=await move(page,'resume',run.id);
  expect(remaining.passed).toBe(2);expect(remaining.scans).toBe(1);expect(remaining.next).toEqual(frozen.next);
  expect(remaining.tasks[1]?.receipt?.receiptHash).toBe(verified.tasks[1]?.receipt?.receiptHash);
});

test('A08 390px：总额相同却分类错误被拒，未受影响组和 G06 两份来源可独立回看',async({page,request})=>{
  test.setTimeout(60_000);
  await page.setViewportSize({width:390,height:860});
  const run=await newRun(page,'same-total-wrong-group');
  await page.getByTestId('a08-run-series').click();
  await expect(page.getByTestId('a08-progress')).toContainText('10 / 12',{timeout:45_000});
  const outcome=await get<A08Run>(request,run.path);
  expect(outcome.state).toBe('completed-with-issues');expect(outcome.passed).toBe(10);expect(outcome.failed).toBe(2);
  expect(outcome.groups[0]?.diagnostic?.assessment?.actualAmountFen).toBe('50051000');
  expect(outcome.groups[0]?.diagnostic?.assessment?.actualRows).toBe(1000);
  expect(outcome.groups[0]?.diagnostic?.assessment?.mismatchedCategories.length).toBeGreaterThan(0);
  await expect(status(page,1,'COUNT')).toHaveAttribute('data-status','failed');
  await expect(status(page,1,'AMOUNT')).toHaveAttribute('data-status','failed');
  await expect(status(page,2,'COUNT')).toHaveAttribute('data-status','passed');
  await expect(status(page,6,'AMOUNT')).toHaveAttribute('data-status','passed');
  await image(page,page.getByTestId('a08-group-1'),'blocked-390');
  await status(page,1,'AMOUNT').getByRole('button').click();
  const proof=page.getByTestId('a08-group-proof');
  await expect(proof).toContainText('总数或总额相同也不算通过');
  await expect(proof).toContainText('50,051,000 分');await expect(proof).toContainText('不计入通过结果');
  await image(page,proof,'difference-390');
  await page.getByRole('button',{name:'返回验收'}).click();

  await page.getByRole('button',{name:'查看 G06 分组证据'}).click();
  await proof.getByText('事实表 · 2 分片').click();
  await expect(proof).toContainText('2026-01 · 500 行');await expect(proof).toContainText('2026-02 · 500 行');
  const g6=outcome.groups[5]!;
  for(const p of g6.fact?.parts??[]) await expect(proof).toContainText(p.sha256);
  await expect(proof).toContainText('50,056,000 分');
  await expect(proof.getByRole('link',{name:'打开本组资产与原始数据'}).last()).toHaveAttribute('href',
    '/projects/'+run.projectId+'/assets/'+g6.fact!.assetId);
});

test('A08 从 A03 可达；逐指标隔离回执、断线只读对账、撤权后不隐式复算',async({page,request})=>{
  const created=await request.post('/api/v1/projects',{data:{name:'A08 无关工程 '+randomUUID().slice(0,6)},
    headers:{'idempotency-key':randomUUID()}});
  expect(created.ok(),await created.text()).toBeTruthy();
  const base=(await created.json()).data.id as string;
  const projects='/projects/'+base;
  await page.goto(projects+'/training');
  await expect(page.getByRole('button',{name:'开始练习'})).toBeVisible();
  await page.getByRole('main').getByRole('link',{name:'A08 工程验收',exact:true}).click();
  await page.getByRole('radio',{name:/逐指标核验/}).check();
  await checked(page).check();await page.getByTestId('a08-create').click();
  await expect(page.getByTestId('a08-progress')).toContainText('0 / 12');
  const run=runPath(page);
  expect(run.projectId).not.toBe(base);
  const setup=await move(page,'advance',run.id);
  expect(setup.next).toEqual({group:1,action:'verify',metrics:['count']});
  let dropped=0;
  await page.route('**/engineering/a08/runs/'+run.id+'/advance',async route=>{
    const delivered=await route.fetch();
    if(!delivered.ok()) return route.fulfill({response:delivered});
    dropped++;
    await route.abort('failed');
  },{times:1});
  await page.getByTestId('a08-advance').click();
  await expect(status(page,1,'COUNT')).toHaveAttribute('data-status','passed');
  await expect(page.getByText('已读取服务端较新的保存点。未重发上次请求，请按当前记录继续。')).toBeVisible();
  expect(dropped).toBe(1);
  await expect(status(page,1,'AMOUNT')).toHaveAttribute('data-status','pending');
  const once=await get<A08Run>(request,run.path);
  expect(once.scans).toBe(1);expect(once.revision).toBe(setup.revision+1);

  const revoked=await move(page,'revoke',run.id);
  expect(revoked.authority).toBe('revoked');expect(revoked.scans).toBe(1);
  await page.reload();await expect(page.getByTestId('a08-advance')).toHaveCount(0);
  await page.getByTestId('a08-resume').click();
  const reallow=page.getByRole('dialog',{name:'重新授权本轮 A08'});
  const submit=reallow.getByRole('button',{name:'确认重新授权'});
  await expect(submit).toBeDisabled();
  await reallow.getByRole('checkbox').check();
  await submit.click();
  await expect(page.getByTestId('a08-advance')).toBeEnabled();
  const still=await get<A08Run>(request,run.path);
  expect(still.pending).toBe(11);expect(still.scans).toBe(1);expect(still.authority).toBe('granted');
  const separate=await move(page,'advance',run.id);
  expect(separate.scans).toBe(2);expect(separate.passed).toBe(2);
  expect(separate.tasks[0]?.receipt?.receiptHash).toBe(once.tasks[0]?.receipt?.receiptHash);
  expect(separate.tasks[1]?.receipt?.scanId).not.toBe(once.tasks[0]?.receipt?.scanId);
  const before=await get<A08Evidence>(request,run.path+'/evidence');
  await page.goto(projects+'/training?view=a08&run='+run.id);
  await expect(page.getByRole('alert')).toContainText('无法读取本项目下的这次验收');
  await expect(page.getByTestId('a08-group-1')).toHaveCount(0);
  await expect(page.getByTestId('a08-advance')).toHaveCount(0);
  expect(await get(request,run.path+'/evidence')).toEqual(before);
});
