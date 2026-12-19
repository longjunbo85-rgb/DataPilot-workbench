import {expect,test,type APIRequestContext,type Page,type Locator} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {RepaymentSeries} from '@datapilot/contracts';
import {seedRepaymentAnalysis,saveAnalysisPeriod} from '../../scripts/repayment-seed.mjs';
import {screenshotPath} from './capture.js';

function apiFor(request:APIRequestContext){
  return async(url:string,data?:object|Buffer,status?:number)=>{
    const resp=data===undefined?await request.get(url):await request.post(url,{data,headers:{
      'idempotency-key':randomUUID(),'content-type':Buffer.isBuffer(data)?'application/octet-stream':'application/json'}});
    if(status)expect(resp.status(),url+' '+(await resp.text()).slice(0,220)).toBe(status);
    expect(resp.ok(),url+' '+(await resp.text()).slice(0,220)).toBeTruthy();
    return (await resp.json()).data;
  };
}
async function enter(page:Page,p:string){
  await page.goto('/projects/'+p+'/metrics');
  await page.getByRole('button',{name:'分析与报告',exact:true}).press('Enter');
  await expect(page.getByRole('heading',{name:'分析与报告',exact:true})).toBeVisible();
}
const june=(p:Page)=>p.getByRole('checkbox',{name:/选择截止日 2026-06-30/});
const july=(p:Page)=>p.getByRole('checkbox',{name:/选择截止日 2026-07-31/});
const make=(p:Page)=>p.getByRole('button',{name:'生成分析'});
const exportReport=(p:Page)=>p.getByRole('button',{name:'导出带来源报告'});
async function photo(page:Page,anchor:Locator,name:string){
  await anchor.evaluate(el=>{
    const scroller=el.closest('.workspace-scroll');
    if(scroller)scroller.scrollTop+=el.getBoundingClientRect().top-scroller.getBoundingClientRect().top-10;
    else el.scrollIntoView({block:'nearest'});
  });
  await page.evaluate(()=>document.fonts.ready);
  const overflow=await page.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll('.workspace-scroll,.ra-panel,.ra-choices,.ra-chart,.ra-drill'),el=>el.scrollWidth-el.clientWidth)));
  expect(overflow,name+' 横向溢出').toBeLessThanOrEqual(1);
  await page.screenshot({path:screenshotPath('repayment-'+name+'.png'),animations:'disabled'});
}
async function download(page:Page,format:'JSON'|'可打印 HTML'){
  const wait=page.waitForEvent('download');
  await page.getByRole('button',{name:format==='JSON'?'下载 JSON':'下载可打印 HTML',exact:true}).click();
  return (await readFile(await (await wait).path())).toString('utf8');
}

test('累计回款：选择两期，核对表图、键盘下钻、同一视图导出和 1440/390/320 排版',async({page,request})=>{
  test.setTimeout(45000);
  const api=apiFor(request),s=await seedRepaymentAnalysis(api,process.cwd());
  const changes:string[]=[],errors:string[]=[],external:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{
    const url=new URL(r.url());
    if(url.protocol.startsWith('http')&&url.hostname!=='127.0.0.1')external.push(url.hostname);
    if(r.method()==='POST')changes.push(url.pathname);
  });
  await enter(page,s.p);
  await expect(make(page)).toBeDisabled();
  await june(page).press('Space');
  await july(page).press('Space');
  await make(page).press('Enter');
  const result=page.getByTestId('ra-result'),rows=page.getByTestId('ra-point'),plot=page.getByTestId('ra-plot-point');
  await expect(result).toBeFocused();
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('28.89%');
  await expect(rows.nth(1)).toContainText('34.44%');
  await expect(plot.nth(0)).toHaveAttribute('data-value','28.89');
  await expect(plot.nth(1)).toHaveAttribute('data-value','34.44');
  await photo(page,result,'analysis-1440');
  await page.getByLabel('查看范围').selectOption({label:'001'});
  await page.getByRole('button',{name:'应用范围'}).press('Enter');
  await expect(rows.nth(0)).toContainText('33.33%');
  await expect(rows.nth(1)).toContainText('40.00%');
  const open=rows.nth(1).getByRole('button',{name:'下钻',exact:true});
  await open.press('Enter');
  const proof=page.getByTestId('ra-drill');
  await expect(proof).toContainText('独立台账：合计合同额 150.00 元');
  const contract=proof.getByTestId('ra-contract').filter({hasText:'C002'});
  await contract.locator('summary').press('Enter');
  const position=contract.getByRole('button',{name:'到账流水 · P003 · 分片 1 / 行 4'});
  await position.press('Enter');
  const raw=proof.getByTestId('ra-raw');
  await expect(raw).toContainText('col_amount10.00');
  await page.setViewportSize({width:390,height:860});await photo(page,raw,'source-390');
  await page.getByRole('button',{name:'关闭查证'}).press('Enter');
  await expect(open).toBeFocused();
  await photo(page,result,'analysis-390');
  await page.setViewportSize({width:320,height:800});await photo(page,result,'analysis-320');
  await exportReport(page).press('Enter');
  const json=JSON.parse(await download(page,'JSON')) as RepaymentSeries;
  const canon:RepaymentSeries=await api(s.analysis+'/series',{receipts:s.series.receipts,group:'001'});
  const {groups:_choices,groupCount:_count,...selected}=canon;
  expect(json).toEqual(selected);
  expect(json).not.toHaveProperty('groups');
  await exportReport(page).press('Enter');
  const html=await download(page,'可打印 HTML');
  expect(html).toContain(json.viewHash);
  for(const p of json.points){expect(html).toContain(p.value?.percent+'%');expect(html).toContain(p.ref.receiptHash);}
  expect(html).not.toContain('P003');
  const readEndpoints=changes.filter(x=>x!==s.project+'/open');
  expect(readEndpoints).toEqual(['series','series','drill','rows','report','report'].map(x=>s.analysis+'/'+x));
  expect(errors).toEqual([]);expect(external).toEqual([]);
});

test('未运行不冒充趋势，旧依据变化时中止导出、明确保留历史，不换成其他项目',async({page,request})=>{
  test.setTimeout(45000);
  const api=apiFor(request),s=await seedRepaymentAnalysis(api,process.cwd());
  await saveAnalysisPeriod(api,s,'2026-06-28','仅定义 · 未运行',{},false);
  await enter(page,s.p);
  const unrun=page.getByRole('checkbox',{name:/选择截止日 2026-06-28/});
  await expect(unrun).toBeDisabled();await expect(page.getByText('未核验 · 无回执',{exact:true})).toBeVisible();
  await june(page).check();await july(page).check();await make(page).click();
  const last=page.getByTestId('ra-last-percent');
  await expect(last).toHaveText('34.44%');
  await s.sign(s.left,'col_amount','万元',2);
  await exportReport(page).click();
  const wait=page.waitForResponse(r=>new URL(r.url()).pathname===s.analysis+'/report');
  await page.getByRole('button',{name:'下载 JSON'}).click();
  expect((await wait).status()).toBe(409);
  await expect(exportReport(page)).toBeDisabled();
  await expect(page.getByText(/请重新打开分析/)).toBeVisible();
  await page.getByRole('button',{name:'重新核对视图'}).click();
  await expect(last).toHaveText('34.44%');
  await expect(page.getByText('至少一份回执的原绑定不再有效')).toBeVisible();
  await exportReport(page).click();
  const history=JSON.parse(await download(page,'JSON')) as RepaymentSeries;
  expect(history.points.every(x=>x.basis==='drift')).toBe(true);
  await photo(page,page.getByTestId('ra-result'),'history-1440');
  const empty=(await api('/api/v1/projects',{name:'仅用于分析隔离的合成项目'},201)).id;
  await enter(page,empty);
  await expect(page.getByText('还没有比较依据',{exact:true})).toBeVisible();
  await expect(last).toHaveCount(0);
});
