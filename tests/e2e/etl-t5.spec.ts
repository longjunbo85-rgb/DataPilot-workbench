import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { screenshotPath } from './capture.js';

async function makeProject(request: APIRequestContext) {
  const created = await request.post('/api/v1/projects', {
    data:{name:'数据加工 '+randomUUID().slice(0,8),templateId:'blank'},
    headers:{'idempotency-key':randomUUID()}
  });
  expect(created.status()).toBe(201);
  const base='/projects/'+(await created.json()).data.id;
  const api='/api/v1'+base;
  const source = await request.post(api+'/data-sources',{data:{name:'示范回款'}});
  expect(source.status()).toBe(201);
  const sourceId=(await source.json()).data.id;
  const batch=await request.post(api+'/ingest/batches',{data:{sourceId}});
  expect(batch.ok()).toBeTruthy();
  const here=api+'/ingest/batches/'+(await batch.json()).data.id;
  const data='客户编号,城市,金额,经办部门,回款日期\n0007,重庆,150.00,运营一组,2026-12-01\n'+
    '0012,上海,60.50,运营二组,2026-12-01\n0021,重庆,100.00,运营一组,2026-12-02\n';
  const uploaded=await request.post(here+'/files?name='+encodeURIComponent('门店回款.csv'),
    {headers:{'content-type':'application/octet-stream'},data:Buffer.from(data)});
  expect(uploaded.ok()).toBeTruthy();
  const commit=await request.post(here+'/commit',{data:{}});
  expect(commit.ok()).toBeTruthy();
  const pin=(await commit.json()).data.assets[0];
  const list=async()=>(await (await request.get(api+'/assets?limit=100&offset=0')).json()).data;
  return {base,api,pin,sourceId,list};
}
async function fits(page:Page,width:number) {
  await page.setViewportSize({width,height:900});
  await expect.poll(()=>page.evaluate(()=>{
    const main=document.querySelector('.etl-page');
    return !!main && document.documentElement.scrollWidth<=innerWidth+1 &&
      main.scrollWidth<=main.clientWidth+1;
  })).toBe(true);
}

test('加工台 · 单表选列与筛选，二次确认后才落库，刷新可查版本血缘',async({page,request})=>{
  const errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  const fixture=await makeProject(request);
  await page.goto(fixture.base+'/etl');
  await expect(page.getByTestId('etl-asset')).toHaveValue(fixture.pin.assetId);
  await page.getByTestId('etl-name').fill('重庆回款明细');
  await page.getByTestId('etl-layer').fill('DWD');
  await page.getByRole('checkbox',{name:/经办部门/}).uncheck();
  await page.getByRole('textbox',{name:'金额 的输出列名'}).fill('实收金额');
  await page.getByTestId('etl-filter-field').selectOption('col_城市');
  await page.getByTestId('etl-value').fill('重庆');
  await fits(page,1440);
  await page.screenshot({path:screenshotPath('etl-task-desktop.png'),animations:'disabled'});
  await fits(page,390);
  await page.screenshot({path:screenshotPath('etl-task-mobile.png'),animations:'disabled',fullPage:true});
  await page.getByTestId('etl-preview').click();
  const result=page.getByTestId('etl-result');
  await expect(result).toContainText('实收金额');
  await expect(result).toContainText('0007');
  await expect(result).toContainText('100.00');
  await expect(result).not.toContainText('上海');
  await expect(result).not.toContainText('经办部门');
  await expect(result.getByRole('row')).toHaveCount(3);
  await fits(page,390);
  await fits(page,1024);
  await page.screenshot({path:screenshotPath('etl-actual-preview.png'),animations:'disabled'});
  expect((await fixture.list()).total).toBe(1);
  await page.getByTestId('etl-execute').click();
  await page.getByRole('button',{name:'返回预览'}).click();
  expect((await fixture.list()).total).toBe(1);
  await page.getByTestId('etl-execute').click();
  await page.getByTestId('etl-confirm').click();
  await expect(page.getByTestId('etl-output')).toBeVisible();
  const records=page.getByTestId('etl-history');
  await expect(records).toContainText('已生成');
  const task=await page.getByTestId('etl-saved').inputValue();
  const assets=await fixture.list();
  expect(assets.total).toBe(2);
  expect(assets.items.find((a:{id:string})=>a.id===fixture.pin.assetId).activeVersionId).toBe(fixture.pin.versionId);
  const out=assets.items.find((a:{id:string})=>a.id!==fixture.pin.assetId);
  expect(out).toMatchObject({recordCount:2,fieldCount:4,completeness:'complete'});
  await page.reload();
  await page.getByTestId('etl-saved').selectOption(task);
  await records.getByText('版本血缘与执行回执').click();
  await expect(records).toContainText(out.activeVersionId);
  await expect(records).toContainText(fixture.pin.versionId);
  await records.getByRole('button',{name:'查看完整上游'}).click();
  const chain=records.getByRole('list', {name:'执行版本链'});
  await expect(chain.getByRole('listitem')).toHaveCount(2);
  await expect(chain.getByRole('link',{name:/门店回款/})).toBeVisible();
  await expect(chain.getByRole('link',{name:/重庆回款明细/})).toBeVisible();
  await fits(page,390);
  await fits(page,1440);
  await page.screenshot({path:screenshotPath('etl-receipt-desktop.png'),animations:'disabled'});
  await page.getByRole('button',{name:'复制后调整'}).click();
  await expect(page.getByTestId('etl-value')).toHaveValue('重庆');
  await expect(page.getByRole('textbox',{name:'金额 的输出列名'})).toHaveValue('实收金额');
  await expect(page.getByRole('checkbox',{name:/经办部门/})).not.toBeChecked();
  expect(errors).toEqual([]);
});

test('加工台 · 预览后停用数据源，点击执行不发布资产，失败记录持久可查',async({page,request})=>{
  const fixture=await makeProject(request);
  await page.goto(fixture.base+'/etl');
  await page.getByTestId('etl-preview').click();
  await expect(page.getByTestId('etl-result')).toBeVisible();
  const disabled=await request.patch(fixture.api+'/data-sources/'+fixture.sourceId,{data:{status:'disabled'}});
  expect(disabled.ok()).toBeTruthy();
  await page.getByTestId('etl-execute').click();
  await page.getByTestId('etl-confirm').click();
  await expect(page.getByTestId('etl-history')).toContainText('已停用');
  await expect(page.getByTestId('etl-output')).toHaveCount(0);
  expect((await fixture.list()).total).toBe(1);
});

test('加工台 · 按城市分组，预览精确合计后生成真实资产，复制任务保留维度',async({page,request})=>{
  const fixture=await makeProject(request);
  await page.goto(fixture.base+'/etl');
  await page.getByTestId('etl-name').fill('各地回款汇总');
  await page.getByTestId('etl-layer').fill('ADS');
  await page.getByTestId('etl-sum').selectOption('col_金额');
  await page.getByRole('checkbox',{name:/客户编号/}).uncheck();
  await page.getByRole('checkbox',{name:/城市/}).check();
  await page.getByTestId('etl-preview').click();
  const result=page.getByTestId('etl-result');
  await expect(result.getByRole('row')).toHaveCount(3);
  await expect(result.getByRole('row').nth(1).getByRole('cell')).toHaveText(['重庆','2','250.00']);
  await expect(result.getByRole('row').nth(2).getByRole('cell')).toHaveText(['上海','1','60.50']);
  await fits(page,390);
  await fits(page,1440);
  await page.screenshot({path:screenshotPath('etl-grouped.png'),animations:'disabled'});
  await page.getByTestId('etl-execute').click();
  await page.getByTestId('etl-confirm').click();
  await expect(page.getByTestId('etl-output')).toBeVisible();
  const out=(await fixture.list()).items.find((a:{id:string})=>a.id!==fixture.pin.assetId);
  expect(out).toMatchObject({recordCount:2,fieldCount:3});
  await page.getByRole('button',{name:'复制后调整'}).click();
  await expect(page.getByTestId('etl-sum')).toHaveValue('col_金额');
  await expect(page.getByRole('checkbox',{name:/城市/})).toBeChecked();
  await expect(page.getByRole('checkbox',{name:/客户编号/})).not.toBeChecked();
});
