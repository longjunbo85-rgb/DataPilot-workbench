import {expect,test,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {createHash,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {MetricArtifactSummary,PairRatioReceipt,PairRatioReport} from '@datapilot/contracts';
import {archiveRatio,seedRatio,verifyRatioMath} from '../../scripts/ratio-seed.mjs';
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
async function select(page:Page,seed:Awaited<ReturnType<typeof seedRatio>>){
  const draft=page.getByTestId('pr-draft'),run=page.getByRole('button',{name:'试算并独立复算',exact:true});
  await expect(draft).toBeVisible();
  await expect(run).toBeDisabled();
  await page.getByLabel('回款率签认关系').selectOption(seed.relation.id);
  for(const [name,key] of [['合同金额字段','col_amount'],['合同生效日期','col_start_day'],['按合同字段分组','col_subject_id'],
      ['流水业务编号','col_receipt_id'],['到账金额字段','col_amount'],['流水到账日期','col_paid_day']] as const)
    await page.getByLabel(name,{exact:true}).selectOption(key);
  await page.getByLabel('开始日期',{exact:true}).fill('2026-06-01');
  await page.getByLabel('截至日期',{exact:true}).fill('2026-06-30');
  await expect(run).toBeEnabled();
  return run;
}
async function photo(page:Page,x:Locator,label:string){
  await page.evaluate(()=>document.fonts.ready);
  await x.evaluate(el=>{
    const scroller=el.closest('.workspace-scroll');
    if(scroller)scroller.scrollTop+=el.getBoundingClientRect().top-scroller.getBoundingClientRect().top-12;
  });
  const overflow=await page.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll('.workspace-scroll,.pr-pane,.pr-period,.pr-hero,.pr-table,.pr-input-card'),
      el=>el.scrollWidth-el.clientWidth)));
  expect(overflow,label+' 横向溢出').toBeLessThanOrEqual(1);
  await expect(page.locator('.topbar')).toBeInViewport();
  await page.screenshot({path:screenshotPath('ratio-'+label+'.png'),animations:'disabled'});
}
async function download(page:Page,item:Locator){
  const next=page.waitForEvent('download');await item.click();
  return readFile(await (await next).path());
}
test('双表回款率：签认字段、缺失默认与明确计零、物理来源、跨月口径及空期间',async({page,request})=>{
  const seed=await seedRatio(apiFor(request),process.cwd());
  const base='/projects/'+seed.p;
  const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
  await page.setViewportSize({width:1440,height:960});
  await page.goto(base+'/metrics');
  await page.getByRole('button',{name:'双表回款率',exact:true}).press('Enter');
  const check=await select(page,seed);
  const draft=page.getByTestId('pr-draft');
  await photo(page,draft,'draft');
  const def=page.getByRole('radio',{name:/保留缺失，不计零/}),zero=page.getByRole('radio',{name:/确认无流水即未到账/});
  await expect(def).toBeChecked();await expect(zero).not.toBeChecked();
  await check.press('Enter');
  const proof=page.getByTestId('pr-proof'),total=page.getByTestId('pr-total');
  await expect(total).toContainText('不出比率');
  await expect(total).toContainText('无流水合同 2 份（未计零）');
  await expect(total).toContainText('180.00');
  await expect(total).toContainText('52.00');
  await photo(page,proof,'missing');
  await proof.getByRole('button',{name:'返回设置'}).press('Enter');
  await zero.press('Space');
  await expect(zero).toBeChecked();
  await expect(proof).toHaveCount(0);
  const downloadTrial=proof.getByRole('button',{name:'下载本次试算'});
  await check.click();
  await expect(total).toContainText('28.89%');
  const june=JSON.parse((await download(page,downloadTrial)).toString('utf8')) as PairRatioReport;
  verifyRatioMath(june);
  await expect(page.getByTestId('pr-group').filter({has:page.getByText('003',{exact:true})})).toContainText('6.67%');
  await expect(page.getByTestId('pr-group').filter({has:page.getByText('002',{exact:true})})).toHaveCount(0);
  await photo(page,proof,'june');
  for(const width of [768,390,320]){
    await page.setViewportSize({width,height:844});
    await photo(page,proof,'june-'+width);
  }
  await proof.getByRole('button',{name:'逐合同查证'}).press('Enter');
  await proof.getByRole('checkbox',{name:'对照独立复算'}).check();
  await proof.getByRole('searchbox',{name:'搜索合同'}).fill('C001');
  const row=proof.getByTestId('pr-contract');
  await expect(row).toHaveCount(1);
  await row.getByText('来源行',{exact:true}).click();
  await expect(row).toContainText('P001 · 1 / 2');
  await expect(row).toContainText('P002 · 1 / 3');
  await expect(total).toContainText('28.89%');
  await photo(page,row.getByTestId('pr-trace'),'source-320');
  await proof.getByRole('button',{name:'返回设置'}).click();
  await photo(page,draft,'draft-320');
  await page.getByLabel('截至日期',{exact:true}).fill('2026-07-31');
  await check.press('Enter');
  await expect(total).toContainText('34.44%');
  verifyRatioMath(JSON.parse((await download(page,downloadTrial)).toString('utf8')),true);
  await page.getByLabel('开始日期',{exact:true}).fill('2026-07-01');
  await check.press('Enter');
  await expect(total).toContainText('没有本期合同');
  await expect(page.getByRole('button',{name:'保存回款率口径'})).toHaveCount(0);
  const empty=JSON.parse((await download(page,downloadTrial)).toString('utf8')) as PairRatioReport;
  expect(empty.total).toMatchObject({contracts:0,percent:null});
  expect(empty.excluded).toEqual({contracts:4,receiptsOutOfPeriod:3,receiptsOutsideCohort:1});
  expect(errors).toEqual([]);
});

test('双表回款率：保存不执行，手动归档、目录直达和历史读取；重签阻断旧口径',async({page,request})=>{
  const api=apiFor(request),seed=await seedRatio(api,process.cwd());
  const base='/projects/'+seed.p;
  await page.goto(base+'/metrics?view=ratio');
  const check=await select(page,seed);
  await page.getByRole('radio',{name:/确认无流水即未到账/}).check();
  await check.click();
  const proof=page.getByTestId('pr-proof');
  await expect(proof).toContainText('28.89%');
  const save=page.getByRole('button',{name:'保存回款率口径',exact:true});
  const name='阶段回款 · 比率留档六月份';
  await page.getByLabel('回款率口径名称').fill(name);
  await save.press('Enter');
  const library=page.getByTestId('pr-library');
  await expect(library).toContainText('尚未留档');
  const archive=await api(seed.archive);
  expect(archive.items).toHaveLength(1);
  const d=archive.items[0].definition;
  expect(archive.items[0].receipts).toEqual([]);
  await expect(page).toHaveURL(base+'/metrics?view=ratio&pane=saved&metric='+d.id);
  await library.getByRole('button',{name:'按原口径复算并留档'}).press('Enter');
  await expect(proof).toContainText('复算回执 · 已留档');
  const rb=await download(page,proof.getByRole('button',{name:'下载回执',exact:true}));
  const stored:PairRatioReceipt=JSON.parse(rb.toString('utf8'));
  verifyRatioMath(stored.report);
  expect(stored.summary.definitionHash).toBe(d.definitionHash);
  const counts=async()=>(await api(seed.catalog)).counts;
  expect(await counts()).toMatchObject({definitions:1,ratio:1,receipts:1,assistant:0});
  await page.getByRole('button',{name:'全部指标',exact:true}).click();
  const card=page.locator('.mc-row[data-kind="ratio"]');
  await expect(card).toContainText(name);
  await card.press('Enter');
  const detail=page.getByRole('complementary',{name:'指标详情'});
  await detail.getByRole('button',{name:'查看最近回执'}).press('Enter');
  await expect(detail.getByTestId('pr-total')).toContainText('28.89%');
  const deep=detail.getByRole('link',{name:'打开双表回款率编辑器'});
  await expect(deep).toHaveAttribute('href',base+'/metrics?view=ratio&pane=saved&metric='+d.id);
  await deep.press('Enter');
  await expect(page.getByLabel('选择回款率口径')).toHaveValue(d.id);
  await seed.sign(seed.right,'col_amount','元',2);
  await library.getByRole('button',{name:'按原口径复算并留档'}).click();
  await expect(library).toContainText('未完成回款率操作');
  await expect(proof).toHaveCount(0);
  await library.getByRole('button',{name:'查看历史回执'}).click();
  await expect(proof).toContainText('历史回执 · 未重新执行');
  await expect(proof).toContainText('28.89%');
  expect(await counts()).toMatchObject({definitions:1,ratio:1,receipts:1,assistant:0});
  await photo(page,library,'history-stale');
});

test('双表回款率：完整 ZIP 携带独立比率历史，解读原文而不恢复执行资格',async({page,request})=>{
  const api=apiFor(request),seed=await seedRatio(api,process.cwd());
  const archived=await archiveRatio(api,seed);
  const backup=await api(seed.project+'/backups',{},201);
  const zip=await (await request.get(seed.project+'/backups/'+backup.id+'/download')).body();
  await page.setViewportSize({width:390,height:844});
  await page.goto('/projects/'+seed.p+'/backups');
  await page.getByTestId('backup-file-input').setInputFiles({name:'回款率完整.zip',mimeType:'application/zip',buffer:zip});
  const preview=page.getByTestId('restore-preview');
  await expect(preview).toContainText('双表回款率 1 个口径、2 份回执');
  await page.getByTestId('confirm-restore-upload').click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/);
  const base=new URL(page.url()).pathname;
  const m='/api/v1'+base;
  expect((await api(m+'/metrics/catalog')).counts).toMatchObject({definitions:0,receipts:0,history:1,assistant:0});
  const {items}:{items:MetricArtifactSummary[]}=await api(m+'/backup-metric-artifacts');
  const ratio=items.find(x=>x.kind==='ratio')!;
  expect(ratio.origin.definitionHash).toBe(archived.definition.definitionHash);
  expect(ratio.receipts).toHaveLength(2);
  await page.goto(base+'/metrics?view=catalog');
  await page.locator('.mc-row[data-kind="history"]').press('Enter');
  const link=page.getByRole('link',{name:'前往备份与恢复'});
  await expect(link).toHaveAttribute('href',base+'/backups#metric-history-'+ratio.id);
  await link.press('Enter');
  const panel=page.getByTestId('metric-artifacts');
  await expect(panel.getByTestId('am-detail')).toContainText(archived.definition.name);
  await expect(panel.getByRole('link',{name:'基于历史新建草稿'})).toHaveCount(0);
  await expect(panel.getByRole('link',{name:'独立新建回款率'})).toHaveAttribute('href',base+'/metrics?view=ratio');
  await panel.getByRole('button',{name:'查看原回执',exact:true}).click();
  const proof=panel.getByTestId('pr-proof');
  await expect(proof).toContainText('28.89%');
  const rec=await download(page,panel.getByRole('link',{name:/下载原回执/}));
  const original=archived.receipts.find((r:PairRatioReceipt)=>JSON.stringify(r.report)===rec.toString('utf8'));
  expect(original).toBeTruthy();
  expect(ratio.receipts.some(x=>x.sha256===createHash('sha256').update(rec).digest('hex'))).toBeTruthy();
  await photo(page,proof,'restored-390');
  expect((await api(m+'/metrics/pair-ratio-definitions')).items).toEqual([]);
});
