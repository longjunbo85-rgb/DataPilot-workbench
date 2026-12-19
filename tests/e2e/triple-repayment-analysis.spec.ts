import {expect,test,type APIRequestContext,type Page,type Locator} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {TripleRepaymentReport,TripleRepaymentSeries} from '@datapilot/contracts';
import {seedTripleAnalysis,triplePeriod} from '../../scripts/triple-repayment-seed.mjs';
import {screenshotPath} from './capture.js';

function apiFor(request:APIRequestContext){
  return async(url:string,data?:object|Buffer,status?:number)=>{
    const reply=data===undefined?await request.get(url):await request.post(url,{data,headers:{
      'idempotency-key':randomUUID(),'content-type':Buffer.isBuffer(data)?'application/octet-stream':'application/json'}});
    const message=url+' '+(await reply.text()).slice(0,260);
    if(status!==undefined)expect(reply.status(),message).toBe(status);else expect(reply.ok(),message).toBeTruthy();
    return (await reply.json()).data;
  };
}
async function open(p:Page,id:string){
  await p.goto('/projects/'+id+'/metrics');
  await p.getByRole('button',{name:'分析与报告',exact:true}).press('Enter');
  await p.getByRole('link',{name:'三表累计分析',exact:true}).press('Enter');
  await expect(p.getByRole('heading',{name:'三表累计回款分析',exact:true})).toBeVisible();
}
async function choose(p:Page){
  await p.getByRole('checkbox',{name:/选择三表截止日 2026-06-30 v1/}).press('Space');
  await p.getByRole('checkbox',{name:/选择三表截止日 2026-07-31 v2/}).press('Space');
  await p.getByRole('button',{name:'核对口径并选主体',exact:true}).press('Enter');
  await expect(p.getByText('先选择主体。三表回执不含全体汇总，分析不补造总数。',{exact:true})).toBeVisible();
}
async function subject(p:Page,id:string){
  await p.getByLabel('查看主体',{exact:true}).selectOption({label:id});
  await p.getByRole('button',{name:'应用主体',exact:true}).press('Enter');
}
async function photo(p:Page,target:Locator,name:string){
  await p.evaluate(()=>document.fonts.ready);
  await target.evaluate(e=>{
    const parent=e.closest('.workspace-scroll');if(parent)parent.scrollTop+=e.getBoundingClientRect().top-parent.getBoundingClientRect().top-10;
    else e.scrollIntoView({block:'nearest'});
  });
  const overflow=await p.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll('.workspace-scroll,.ra-panel,.ra-chart,.ra-drill,.ra-dual'),e=>e.scrollWidth-e.clientWidth)));
  expect(overflow,name).toBeLessThanOrEqual(1);
  await p.screenshot({path:screenshotPath('triple-analysis-'+name+'.png'),animations:'disabled'});
}
async function report(p:Page,kind:'json'|'html'){
  await p.getByRole('button',{name:'导出三表分析报告'}).click();
  const waited=p.waitForEvent('download');
  await p.getByRole('button',{name:kind==='json'?'下载 JSON':'下载可打印 HTML',exact:true}).click();
  return (await readFile(await (await waited).path())).toString('utf8');
}

test('三表同定义 v1/v2：真实主体趋势、双路下钻、可打印报告、封存来源与键盘屏宽',async({page,request})=>{
  test.setTimeout(45000);
  const api=apiFor(request),s=await seedTripleAnalysis(api,process.cwd());
  const paths:string[]=[],errors:string[]=[],outside:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{
    const url=new URL(r.url());
    if(r.method()==='POST'&&url.pathname!==s.project+'/open')paths.push(url.pathname);
    if(url.protocol.startsWith('http')&&url.hostname!=='127.0.0.1')outside.push(url.hostname);
  });
  await open(page,s.p);
  await choose(page);await subject(page,'001');
  const result=page.getByTestId('ta-result'),rows=page.getByTestId('ta-point'),chart=page.getByTestId('ra-plot-point');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('旧修订 · v1');
  await expect(rows.nth(0)).toContainText('33.33%');await expect(chart.nth(0)).toHaveAttribute('data-value','33.33');
  await expect(rows.nth(1)).toContainText('40.00%');await expect(chart.nth(1)).toHaveAttribute('data-value','40.00');
  await photo(page,result,'1440');
  const to=rows.nth(1).getByRole('button',{name:'主体下钻',exact:true});
  await to.press('Enter');
  const detail=page.getByTestId('ta-detail');
  await expect(detail.getByText('SQLite 合同预汇总')).toBeVisible();await expect(detail.getByText('TypeScript 逐合同台账')).toBeVisible();
  await expect(detail.getByText('3 笔回款 · 60.00 元',{exact:true})).toHaveCount(2);
  await expect(detail.getByTestId('ta-provenance')).toContainText('不能用这些信息还原');
  await detail.getByText('回款表 · 封存 4 行',{exact:true}).click();
  await expect(detail.getByText(s.assets.receipts.versionId,{exact:true})).toBeVisible();
  await page.setViewportSize({width:390,height:850});
  await photo(page,detail,'drill-390');
  await page.getByRole('button',{name:'关闭主体下钻'}).press('Enter');
  await expect(to).toBeFocused();
  await photo(page,result,'390');
  await page.setViewportSize({width:320,height:780});await photo(page,result,'320');
  const json=JSON.parse(await report(page,'json')) as TripleRepaymentReport;
  const {subjects:_,subjectCount:_n,...expected}=await api(s.analysis+'/series',s.series) as TripleRepaymentSeries;
  expect(json).toEqual(expected);
  const html=await report(page,'html');
  expect(html).toContain(json.viewHash);
  for(const x of json.points){expect(html).toContain(x.ref.fingerprint);expect(html).toContain(x.value?.percent+'%');}
  expect(html).toContain('不读取或推断参与行');expect(html).not.toContain('<script');
  expect(paths).toEqual(['series','series','detail','report','report'].map(x=>s.analysis+'/'+x));
  expect(errors).toEqual([]);expect(outside).toEqual([]);
});

test('三表未运行和教学值不入图；零分母不是零比率；改签后旧导出拒绝、历史结果不改',async({page,request})=>{
  test.setTimeout(45000);
  const api=apiFor(request),s=await seedTripleAnalysis(api,process.cwd());
  await triplePeriod(api,s,{asOf:'2026-06-29'},null,'仅定义',false);
  await triplePeriod(api,s,{mode:'detail-join',asOf:'2026-06-19'},null,'故意教学');
  await open(page,s.p);
  await expect(page.getByRole('checkbox',{name:/选择三表截止日 2026-06-29/})).toBeDisabled();
  await expect(page.getByText('未核验 · 无回执',{exact:true})).toBeVisible();
  await choose(page);await subject(page,'002');
  await expect(page.getByTestId('ta-last-percent')).toHaveText('—');
  await expect(page.getByTestId('ra-plot-point')).toHaveCount(0);
  await expect(page.getByTestId('ta-point').nth(0)).toContainText('零分母 · 不出比率');
  await subject(page,'001');
  const last=page.getByTestId('ta-last-percent');
  await expect(last).toHaveText('40.00%');
  await s.sign(s.assets.contracts,'col_amount','万元',2);
  await page.getByRole('button',{name:'导出三表分析报告'}).click();
  const waited=page.waitForResponse(r=>new URL(r.url()).pathname===s.analysis+'/report');
  await page.getByRole('button',{name:'下载 JSON',exact:true}).click();
  expect((await waited).status()).toBe(409);
  await expect(page.getByRole('button',{name:'导出三表分析报告'})).toBeDisabled();
  await page.getByRole('button',{name:'重新核对三表视图'}).click();
  await expect(page.getByText('原签认已变化或当前来源不可用',{exact:true})).toBeVisible();
  await expect(last).toHaveText('40.00%');
  const json=JSON.parse(await report(page,'json')) as TripleRepaymentReport;
  expect(json.points.every(x=>x.basis==='drift')).toBe(true);
  await photo(page,page.getByTestId('ta-result'),'history-1440');
});
