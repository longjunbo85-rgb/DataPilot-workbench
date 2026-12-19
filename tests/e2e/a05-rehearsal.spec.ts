import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test,expect } from '@playwright/test';
import { screenshotPath } from './capture.js';

test('A05 主工作台：一次限额、手改错例、保存点重开、原件与独立台账、不向外部发请求',async({request,page})=>{
  const create=await request.post('/api/v1/projects',{headers:{'idempotency-key':randomUUID()},
    data:{name:'A05 隔离测试 '+randomUUID().slice(0,8),templateId:'blank'}});
  expect(create.status()).toBe(201);
  const id=(await create.json()).data.id;
  const requests:string[]=[],external:string[]=[],errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{
    const u=new URL(r.url());
    if(u.hostname!=='127.0.0.1')external.push(u.origin);
    if(u.pathname.endsWith('/agent/a05-rehearsal')&&r.method()==='POST')requests.push(r.postDataJSON().action);
  });
  const panel=page.getByTestId('a05-rehearsal'),phase=panel.getByTestId('a05-phase');
  const click=(name:string)=>panel.getByRole('button',{name,exact:true}).click();
  async function open(){
    await page.goto('/projects/'+id);
    await page.getByRole('button',{name:'切换 AI 面板'}).click();
    const summary=panel.locator(':scope > summary');
    await summary.focus();await page.keyboard.press('Enter');
  }
  await open();
  await click('限额演练 · 1 次');await click('申请复算建议');
  await expect(phase).toHaveText('额度已用完');
  await click('开始接管 · 2 次');await click('申请复算建议');await click('确认试算两期');
  await expect(phase).toHaveText('发现差异');
  await expect(panel.getByText(/250.00 → 20.00%/).first()).toBeVisible();
  await click('暂停并接管');
  const editor=panel.getByRole('textbox',{name:'修改回款 SELECT'});
  await editor.fill('SELECT * FROM other_table');
  await click('预览影响');
  await expect(panel.getByRole('alert')).toContainText('仅接受');
  await expect(editor).toHaveValue('SELECT * FROM other_table');
  await click('填入按合同汇总');
  const sql=await editor.inputValue();
  await editor.fill(sql.toLowerCase());
  await click('预览影响');
  await expect(panel.getByText(/复用盘点/)).toBeVisible();
  await expect(panel.getByRole('button',{name:'恢复到确认点'})).toBeDisabled();
  await click('确认影响并保存');
  await expect(panel.getByText('SQL v2',{exact:true})).toBeVisible();
  await expect(phase).toHaveText('已暂停');
  await page.setViewportSize({width:390,height:820});
  await open();
  await expect(phase).toHaveText('已暂停');
  await expect(editor).toHaveValue(sql);
  expect(await panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await click('恢复到确认点');await click('确认试算两期');
  await expect(phase).toHaveText('两期核对一致');
  await expect(panel.getByText(/50.00 \/ 150.00 → 33.33%/).first()).toBeVisible();
  await expect(panel.getByText(/60.00 \/ 150.00 → 40.00%/).first()).toBeVisible();
  await expect(panel.getByText(/0.00 \/ 0.00 → NULL/).first()).toBeVisible();
  expect(await panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await phase.scrollIntoViewIfNeeded();
  await page.screenshot({path:screenshotPath('a05-matched-390.png'),animations:'disabled'});
  const [dl]=await Promise.all([page.waitForEvent('download'),click('下载演练回执 JSON')]);
  const body=JSON.parse(readFileSync(await dl.path(),'utf8'));
  expect(body).toMatchObject({provider:'local',realCalls:0,published:false,externalWrite:false,
    session:{used:2,head:{planVersion:2,result:{passed:true}}}});
  await panel.getByRole('combobox').selectOption({index:1});
  await expect(phase).toHaveText('额度已用完');
  await expect(panel.getByRole('button',{name:'开始接管 · 2 次'})).toHaveCount(0);
  expect(requests).toEqual(['start','draft','start','draft','verify','pause','edit','resume','verify']);
  expect(external).toEqual([]);expect(errors).toEqual([]);
});

test('撤回授权后重新授权仍暂停，恢复不派发，取消不恢复',async({page,request})=>{
  const r=await request.post('/api/v1/projects',{headers:{'idempotency-key':randomUUID()},
    data:{name:'A05 控制 '+randomUUID().slice(0,8),templateId:'blank'}});
  await page.goto('/projects/'+(await r.json()).data.id);
  await page.getByRole('button',{name:'切换 AI 面板'}).click();
  const panel=page.getByTestId('a05-rehearsal'),phase=panel.getByTestId('a05-phase');
  const click=(name:string)=>panel.getByRole('button',{name,exact:true}).click();
  await panel.locator(':scope > summary').click();
  await click('开始接管 · 2 次');await click('申请复算建议');await click('撤回本次授权');
  await expect(phase).toHaveText('已撤权');
  await expect(panel.getByRole('button',{name:'确认试算两期'})).toHaveCount(0);
  await click('重新授权本次演练');await expect(phase).toHaveText('已暂停');
  await click('恢复到确认点');await expect(phase).toHaveText('待确认试算');
  await click('取消本次演练');await expect(phase).toHaveText('已取消');
  await expect(panel.getByTestId('a05-verdict')).toHaveCount(0);
});
