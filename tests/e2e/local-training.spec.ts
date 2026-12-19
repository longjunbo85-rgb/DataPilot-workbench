import { randomUUID,createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect,test,type Page,type APIRequestContext } from '@playwright/test';
import { screenshotPath } from './capture.js';
import { seedProfessional } from './workspace-mode.js';

test.beforeEach(({ context }) => seedProfessional(context));

async function project(request:APIRequestContext){
  const response=await request.post('/api/v1/projects',{data:{name:'合成练习 · '+randomUUID().slice(0,6),
    templateId:'blank'},headers:{'idempotency-key':randomUUID()}});
  expect(response.status()).toBe(201);
  const id:string=(await response.json()).data.id;
  const base='/api/v1/projects/'+id+'/training/a03';
  return {id,base,sessions:base+'/sessions'};
}
type Seed=Awaited<ReturnType<typeof project>>;
const button=(page:Page,name:string)=>page.getByRole('button',{name,exact:true});
const submit=(page:Page)=>button(page,'提交本关');
const next=(page:Page)=>button(page,'继续下一关');
const source=(page:Page)=>page.getByTestId('tr-source');
const reference=(page:Page)=>page.getByTestId('tr-reference');
const feedback=(page:Page)=>page.getByTestId('tr-feedback');
const entry=(page:Page)=>page.getByLabel('选择练习记录');
const field=(page:Page,name:string)=>page.getByRole(['先汇总回款的粒度','主体 002 的回款率'].includes(name)?'combobox':'textbox',{name,exact:true});
async function open(page:Page,s:Seed) {
  await page.goto('/projects/'+s.id);
  await page.locator('#app-navigation').getByRole('link',{name:'实训',exact:true}).click();
  await expect(page.getByRole('heading',{name:/合同与回款：一笔钱算几次/})).toBeVisible();
  await expect(source(page).getByRole('table')).toBeVisible();
  await expect(source(page)).toContainText('合成素材 · 非答案');
  await expect(reference(page)).toHaveCount(0);
}
async function begin(page:Page) {
  await button(page,'开始练习').click();
  await expect(submit(page)).toBeDisabled();
  return await entry(page).inputValue();
}
async function grain(page:Page,x='250') {
  await field(page,'错例合同额（元）').fill(x);
  await field(page,'先汇总回款的粒度').selectOption('contract');
}
async function month(page:Page,total:string,paid:string,rate:string) {
  await field(page,'合同总额（元）').fill(total);
  await field(page,'累计回款（元）').fill(paid);
  await field(page,'回款率（%）').fill(rate);
}
async function pass(page:Page) {
  await expect(reference(page)).toHaveCount(0);
  await submit(page).click();
  await expect(reference(page)).toBeVisible();
  await next(page).click();
  await expect(reference(page)).toHaveCount(0);
}
async function fit(page:Page,width:number) {
  await page.setViewportSize({width,height:width>=1000?960:780});
  await expect.poll(()=>page.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll<HTMLElement>('.workspace-scroll,.tr,.tr-layout,.tr-material,.tr-exercise,.tr-history,.tr-feedback,.tr-completion'),
      el=>el.scrollWidth-el.clientWidth))),{message:'实训内容不能溢出 '+width}).toBeLessThanOrEqual(1);
}
async function shot(page:Page,name:string){
  await page.screenshot({path:screenshotPath('training-'+name+'.png'),animations:'disabled'});
}

test('合成实训：键盘查原始 CSV、逐字节下载、禁用跳关和未答参考、保留错误原文',async({page,request})=>{
  const s=await project(request);await fit(page,1440);await open(page,s);
  await button(page,'追踪 001').focus();
  await page.keyboard.press('Enter');
  const contracts=source(page).getByRole('button',{name:/合同 4/});
  await contracts.focus();await page.keyboard.press('Space');
  await expect(source(page).locator('tr[data-traced=true]')).toHaveCount(2);
  await button(page,'追踪 C001').click();
  await source(page).getByRole('button',{name:/回款 4/}).click();
  await expect(source(page).locator('tr[data-traced=true]')).toHaveCount(2);
  const dl=page.waitForEvent('download');
  await button(page,'下载原始 CSV').click();
  const csv=await dl;
  expect(csv.suggestedFilename()).toBe('receipts.csv');
  const actual=await readFile(await csv.path());
  expect(actual).toEqual(await readFile('fixtures/synthetic/a03-workbench/receipts.csv'));
  await expect(source(page)).toContainText(createHash('sha256').update(actual).digest('hex'));
  await expect(page.getByRole('button',{name:/第 2 关/})).toBeDisabled();
  await begin(page);
  const hint=page.getByText('查看解题提示');
  await hint.press('Enter');
  await expect(page.getByText(/把每份合同/)).toBeVisible();
  await expect(reference(page)).toHaveCount(0);
  await grain(page,'150元');await expect(submit(page)).toBeDisabled();
  await grain(page,' 150');await expect(submit(page)).toBeDisabled();
  await grain(page,'0150.0');
  await page.getByTestId('mode-toggle').click();
  await expect(field(page,'错例合同额（元）')).toHaveValue('0150.0');
  const res=page.waitForResponse(r=>r.url().endsWith('/submit'));
  await field(page,'错例合同额（元）').press('Enter');
  const attempt=(await (await res).json()).data.session.attempts[0];
  expect(attempt).toMatchObject({passed:false,reference:null,answer:{detailAmount:'0150.0',preAggregateBy:'contract'}});
  await expect(feedback(page)).toContainText('再检查一下');
  await expect(feedback(page)).toContainText('0150.0');
  await expect(reference(page)).toHaveCount(0);
  await expect(page.getByTestId('tr-exercise')).not.toContainText('250.00');
  await shot(page,'wrong');
  await grain(page,'00250.0');await submit(page).click();
  await expect(reference(page)).toBeVisible();
  await expect(feedback(page)).toContainText('00250.0');
  await expect(feedback(page)).toContainText('250.00');
  await shot(page,'checked');
  for(const width of [1920,1440,1280,1024,768,390,320]) await fit(page,width);
  await page.getByTestId('theme-toggle').click();
  await feedback(page).evaluate(x=>x.scrollIntoView({block:'center'}));
  await shot(page,'320-dark');
});

test('合成实训：六月与七月口径、支持刷新续作、空分母、两笔等额、复核教学回执',async({page,request})=>{
  const errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(/^https?:/.test(r.url()) && new URL(r.url()).hostname!=='127.0.0.1') errors.push('external');});
  const s=await project(request);await fit(page,1440);await open(page,s);
  const id=await begin(page);
  await grain(page);await pass(page);
  await month(page,'000150','050.0','033.33');await pass(page);
  await page.reload();await entry(page).selectOption(id);
  await expect(page.getByRole('heading',{name:/第 3 关/})).toBeVisible();
  await expect(reference(page)).toHaveCount(0);
  await month(page,'150.00','60','40');await pass(page);
  await field(page,'主体 002 的回款率').selectOption('number');
  await field(page,'主体 002 回款率（%）').fill('0');
  await field(page,'主体 003 合同总额（元）').fill('30');
  await submit(page).click();
  await expect(feedback(page)).toContainText('再检查一下');
  await expect(reference(page)).toHaveCount(0);
  await field(page,'主体 002 的回款率').selectOption('empty');
  const complete=page.waitForResponse(r=>r.url().endsWith('/submit'));
  await submit(page).click();
  const done=(await (await complete).json()).data.session;
  expect(done).toMatchObject({id,state:'completed',attemptCount:5,completedSteps:4,completion:{localOnly:true}});
  expect(done.attempts.at(-1).answer).toEqual({emptyRatePct:null,equalContractsAmount:'30'});
  await expect(feedback(page)).toContainText('空值（NULL）');
  await button(page,'复核本地回执').click();
  await expect(page.getByText('已复核四关记录与三份原始文件')).toBeVisible();
  const dl=page.waitForEvent('download');
  await button(page,'下载复核记录').click();
  const receipt=JSON.parse(await readFile(await (await dl).path(),'utf8'));
  expect(receipt).toMatchObject({receiptHash:done.completion.receiptHash,localOnly:true,rechecked:true,synthetic:true});
  expect(receipt.steps).toHaveLength(4);expect(receipt.files).toHaveLength(3);
  expect(JSON.stringify(receipt)).not.toMatch(/reference|answer|contractAmount|subject_id/);
  await shot(page,'completed');
  await fit(page,320);await fit(page,1440);
  await page.getByRole('button',{name:/第 2 关/}).click();
  await expect(feedback(page)).toContainText('033.33');
  await expect(feedback(page)).not.toContainText('40.00');
  await expect(reference(page)).toHaveCount(1);
  await expect(submit(page)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('合成实训：丢失提交回执不重复提交；旧标签无权覆盖新进度，练习记录按项目隔离',async({page,request,context})=>{
  const s=await project(request);await open(page,s);
  const id=await begin(page);
  const stale=await context.newPage();
  await open(stale,s);await entry(stale).selectOption(id);
  await grain(stale,'150');
  const path=s.sessions+'/'+id;
  let posts=0;
  await page.route('**'+path+'/submit',async route=>{
    const committed=await route.fetch();expect(committed.status()).toBe(201);
    posts++;await route.abort('failed');
  });
  await grain(page);await submit(page).click();
  await expect(page.getByText('已取回本次回执，没有重复提交。')).toBeVisible();
  await expect(reference(page)).toBeVisible();
  expect(posts).toBe(1);
  const rejected=stale.waitForResponse(r=>r.url().endsWith('/submit'));
  await submit(stale).click();
  expect((await rejected).status()).toBe(409);
  await expect(stale.getByText(/当前提交未写入/)).toBeVisible();
  const current=(await (await request.get(path)).json()).data.session;
  expect(current.attemptCount).toBe(1);
  expect(current.attempts[0].answer.detailAmount).toBe('250');
  await stale.close();
  await open(page,await project(request));
  await expect(entry(page)).toBeDisabled();
  await expect(entry(page).locator('option')).toHaveCount(1);
  await expect(feedback(page)).toHaveCount(0);
});
