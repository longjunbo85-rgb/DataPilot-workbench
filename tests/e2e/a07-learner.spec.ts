import {expect,test,type Page} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import type {A07LearnerView,A07State} from '@datapilot/contracts';
import {screenshotPath} from './capture.js';

// The original labelled shortcuts and original header belong to the professional workbench.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => localStorage.setItem('datapilot.workspaceMode', 'professional'));
});

const base='/api/v1/training/a07';
const ui=(p:Page,key:string)=>p.getByTestId('a07-'+key);
const sql='SELECT col_receipt_id, col_amount FROM input WHERE col_contract_id = ? ORDER BY col_receipt_id DESC ';
const keys=['contractCount','contractAmount','receiptCount','receiptAmount','ratePct'] as const;
const b=['1','0.00','0','0.00',''];
async function pick(p:Page,period:'june'|'july',side:number,values:string[]){
  for(const [i,k] of keys.entries())await ui(p,'guess-'+period+'-'+side+'-'+k).fill(values[i]!);
}
async function shot(p:Page,anchor:string,file:string){
  await ui(p,anchor).evaluate(el=>{
    const main=el.closest('main');if(main)main.scrollTop+=el.getBoundingClientRect().top-main.getBoundingClientRect().top-10;
  });
  await p.evaluate(()=>document.fonts.ready);
  expect(await p.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll('.a7-page,.a7-learner,.a7-learner-period'),el=>el.scrollWidth-el.clientWidth)))).toBeLessThanOrEqual(1);
  await p.screenshot({path:screenshotPath('a07-learner-'+file+'.png'),animations:'disabled'});
}
async function push(p:Page,key:string,end:string,status:number){
  const [r]=await Promise.all([p.waitForResponse(x=>x.request().method()==='POST'&&new URL(x.url()).pathname===end),ui(p,key).click()]);
  expect(r.status(),(await r.text()).slice(0,270)).toBe(status);return (await r.json()).data.state as A07State;
}

test('A07 先作答：真实 SQL 与两期预测先留存，丢回复只回查，答复有差异不能封存',async({page,request})=>{
  test.setTimeout(60_000);
  await page.setViewportSize({width:1440,height:900});
  await page.goto('/professional');
  await page.getByRole('main').locator('a[href="/training/a07"]').press('Enter');
  await expect(ui(page,'create-learner')).toBeDisabled();
  await ui(page,'create-confirm').check();
  await shot(page,'current','choice-1440');
  const s=await push(page,'create-learner',base+'/sessions',201);
  expect(s.learner?.attemptCount).toBe(0);
  const route=base+'/sessions/'+s.projectId;
  await ui(page,'step-confirm').check();await push(page,'import',route+'/steps',200);
  await push(page,'preview',route+'/steps',200);
  await ui(page,'step-confirm').check();await push(page,'clean',route+'/steps',200);
  await ui(page,'unit').selectOption('元');await ui(page,'step-confirm').check();await push(page,'sign',route+'/steps',200);
  await expect(ui(page,'learner-sql')).toBeEnabled();
  await expect(ui(page,'compare')).toHaveCount(0);
  await expect(ui(page,'seal')).toHaveCount(0);
  expect((await request.get(route+'/comparison')).status()).toBe(409);
  await page.setViewportSize({width:390,height:875});
  await ui(page,'learner-sql').fill(sql);
  await pick(page,'june',0,['3','250.00','2','50.00','20.00']);
  await pick(page,'july',0,['2','150.0','3','60.00','40']);
  await pick(page,'june',1,b);await pick(page,'july',1,b);
  await shot(page,'learner','draft-390');

  let dispatched=0;
  await page.route('**'+route+'/attempts',async r=>{
    if(r.request().method()!=='POST')return r.continue();
    dispatched++;
    if(dispatched===1){const seen=await r.fetch();expect(seen.status()).toBe(201);await r.abort('failed');}
    else await r.continue();
  });
  await ui(page,'learner-submit').press('Enter');
  await expect(page.getByText(/先读取保存点，不会自动重发/)).toBeVisible();
  await expect(ui(page,'learner-submit')).toBeDisabled();
  await ui(page,'learner-read').press('Enter');
  await expect(ui(page,'learner-feedback')).toContainText('已保存 · 尚有差异');
  await expect(ui(page,'learner-feedback')).toContainText('P02 · 30.00 元 · 分片 1 / 行 3');
  await expect(ui(page,'learner-sql')).toHaveValue(sql);
  expect(dispatched).toBe(1);
  await shot(page,'learner-feedback','feedback-390');
  await page.reload();
  await expect(ui(page,'learner-feedback')).toBeVisible();
  await expect(ui(page,'learner-sql')).toHaveValue(sql);
  await ui(page,'compare').press('Enter');
  await expect(ui(page,'comparison')).toContainText('250.00 元');
  await expect(ui(page,'seal')).toHaveCount(0);

  await pick(page,'june',0,['2','150.0','2','50','33.33']);
  await ui(page,'learner-submit').press('Enter');
  await expect(ui(page,'learner-feedback')).toContainText('查询来源和两期预测均与封存证据一致');
  expect(dispatched).toBe(2);
  const view=(await (await request.get(route+'/attempts')).json()).data as A07LearnerView;
  expect(view.progress.canSeal).toBeTruthy();expect(view.attempts.map(a=>a.passed)).toEqual([false,true]);
  const download=page.waitForEvent('download');await ui(page,'learner-summary').click();
  const text=await readFile(await (await download).path(),'utf8');
  expect(JSON.parse(text).format).toBe('datapilot.a07.learner-summary.v1');
  for(const key of [s.projectId,'requestId','queryRows','col_amount','predicted'])expect(text).not.toContain(key);
  await ui(page,'step-confirm').check();
  await push(page,'seal',route+'/steps',200);
  await expect(ui(page,'evidence')).toContainText('核验已封存');
  await page.reload();await expect(ui(page,'evidence')).toBeVisible();
  await shot(page,'evidence','sealed-390');
});

