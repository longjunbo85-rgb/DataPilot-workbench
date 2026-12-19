import {expect,test,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {LocalKnowledgeDocument,MetricDocumentLink} from '@datapilot/contracts';
import {seedCatalog} from '../../scripts/catalog-seed.mjs';
import {archiveRatio,seedRatio} from '../../scripts/ratio-seed.mjs';
import {screenshotPath} from './capture.js';

test.beforeEach(async ({page})=>{
  await page.addInitScript(()=>localStorage.setItem('datapilot.workspaceMode','professional'));
});

function apiFor(request:APIRequestContext){
  return async(url:string,data?:object|Buffer,status?:number)=>{
    const r=data===undefined?await request.get(url):await request.post(url,{data,headers:{
      'idempotency-key':randomUUID(),'content-type':Buffer.isBuffer(data)?'application/octet-stream':'application/json'}});
    if(status)expect(r.status(),url+' '+(await r.text()).slice(0,220)).toBe(status);
    expect(r.ok(),url+' '+(await r.text()).slice(0,220)).toBeTruthy();
    return (await r.json()).data;
  };
}
async function upload(request:APIRequestContext,p:string,name:string,text:string,old?:LocalKnowledgeDocument):Promise<LocalKnowledgeDocument>{
  const url='/api/v1/projects/'+p+'/knowledge/documents'+(old?'/'+old.id+'/revisions':'');
  const r=await request.post(url,{data:Buffer.from(text,'utf8'),headers:{
    'content-type':'application/x-datapilot-knowledge-text','x-datapilot-file-name':encodeURIComponent(name),
    ...(old?{'if-match':'"'+old.generation+'"'}:{})}});
  expect(r.status(),await r.text()).toBe(201);
  return (await r.json()).data.document;
}
async function shot(page:Page,x:Locator,tag:string){
  await page.evaluate(()=>document.fonts.ready);
  await x.evaluate(e=>{
    const box=e.closest('.workspace-scroll');
    if(box&&!e.closest('dialog'))box.scrollTop+=e.getBoundingClientRect().top-box.getBoundingClientRect().top-12;
  });
  expect(await page.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll('.workspace-scroll,.ps-root,.ps-hit,dialog[open] .modal-body,dialog[open] .ev-body,dialog[open] .ev-lines'),
      e=>e.scrollWidth-e.clientWidth))),tag+' 的横向溢出').toBeLessThanOrEqual(1);
  await page.screenshot({path:screenshotPath('project-search-'+tag+'.png'),animations:'disabled'});
}
const library=(s:Awaited<ReturnType<typeof seedRatio>>,id:string)=>'/projects/'+s.p+'/metrics?view=ratio&pane=saved&metric='+id;
const drawer=(page:Page)=>page.getByRole('dialog',{name:'计算与业务依据'});
const scope=(page:Page)=>page.getByTestId('project-search-results');

test('查本项目：相邻行与同文档多命中、部分覆盖、旧版原文、键盘与异项目隔离',async({page,request})=>{
  const api=apiFor(request),p=(await api('/api/v1/projects',{name:'合成 · 多段来源 '+randomUUID().slice(0,6)},201)).id;
  const other=(await api('/api/v1/projects',{name:'合成 · 隔离来源 '+randomUUID().slice(0,6)},201)).id;
  const name='合成多段审阅.md';
  const text=Array.from({length:14},(_,i)=>'# 章节 '+(i+1)+'\n范围标记 期间锚点 合同期限\n逐行签认 流水范围 <b>仅作为文字</b>\n').join('\n');
  const d=await upload(request,p,name,text);
  await page.setViewportSize({width:1440,height:1000});
  await page.goto('/projects/'+p+'/knowledge');
  const tab=page.getByRole('tab',{name:'查本项目',exact:true});
  await tab.press('Enter');
  await expect(tab).toHaveAttribute('aria-selected','true');
  await page.keyboard.press('Control+k');
  await expect(page.getByTestId('project-switcher-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('project-switcher-menu')).toHaveCount(0);
  async function search(text:string){
    await page.getByRole('searchbox',{name:'搜索本项目'}).fill(text);
    await page.getByRole('button',{name:'查找证据'}).press('Enter');
    await expect(scope(page)).toBeVisible();
  }
  const q='期间锚点 流水范围';
  await search(q);
  await expect(scope(page)).toContainText('仅检查部分来源');
  const hits=scope(page).getByRole('button',{name:/^查看引用/});
  expect(await hits.count()).toBeGreaterThanOrEqual(2);
  await shot(page,scope(page),'desktop');
  await page.setViewportSize({width:390,height:844});
  await shot(page,scope(page),'results-390');
  const first=scope(page).locator('.ps-hit').filter({hasText:'第 2–3 行'}).getByRole('button',{name:/查看引用/});
  await first.press('Enter');
  const citation=page.getByRole('dialog',{name:'核对项目引用'});
  const exact=page.getByTestId('exact-doc-range');
  await expect(exact).toContainText('第 2–3 行');
  await expect(exact.getByRole('region',{name:'原文行'})).toContainText('流水范围 <b>仅作为文字</b>');
  await expect(exact.locator('.ev-line b')).toHaveCount(0);
  await expect(exact.locator('mark')).toHaveCount(2);
  const bytes=page.waitForEvent('download');
  await exact.getByText('原始文件与 SHA-256').press('Enter');
  await exact.getByRole('link',{name:'下载原版本'}).click();
  expect(await readFile(await (await bytes).path())).toEqual(Buffer.from(text));
  await shot(page,citation,'range-390');
  await citation.getByRole('button',{name:'返回查本项目'}).press('Enter');
  await expect(first).toBeFocused();
  await upload(request,p,name,'# 已更换版本\n新的本地摘要，不含上版原文。\n',d);
  await search(q);
  const historic=scope(page).getByRole('region',{name:'仅供追溯的历史'});
  await expect(historic).toBeVisible();
  await expect(scope(page).getByRole('region',{name:'当前证据'})).toHaveCount(0);
  await historic.locator('.ps-hit').filter({hasText:'第 2–3 行'}).getByRole('button',{name:/查看引用/}).press('Enter');
  await expect(exact).toContainText('历史或已归档版本');
  await expect(exact).toContainText('第 2–3 行');
  await expect(citation.getByRole('button',{name:'关联到已存指标'})).toHaveCount(0);
  await citation.getByRole('button',{name:'返回查本项目'}).click();
  await page.getByRole('checkbox',{name:'包含历史引用'}).uncheck();
  await search(q);
  await expect(scope(page)).toContainText('没有找到匹配证据');
  await page.goto('/projects/'+other+'/knowledge?view=project-search');
  await search(q);
  await expect(scope(page)).toContainText('项目暂无可检索依据');
  await expect(scope(page).getByRole('status')).toHaveText('显示 0 条证据');
  await expect(scope(page).getByRole('button',{name:/查看引用/})).toHaveCount(0);
  await expect(scope(page)).not.toContainText(name);
});

test('双重证据：显式读取物理行、确认文档关联、文档更新只提示待复核',async({request,page})=>{
  const api=apiFor(request),seed=await seedRatio(api,process.cwd());
  const archived=await archiveRatio(api,seed);
  const name='有效合同与净到账 · 合成.md';
  const text='# 统计说明\n本期合同按唯一键保留。\n退款交易记负值，缺失金额不作零。\n';
  const doc=await upload(request,seed.p,name,text);
  const base='/projects/'+seed.p;
  const requests:string[]=[];
  page.on('request',r=>{if(r.method()==='POST')requests.push(new URL(r.url()).pathname);});
  await page.setViewportSize({width:1440,height:960});
  await page.goto(library(seed,archived.definition.id));
  await page.getByRole('button',{name:'查看历史回执'}).press('Enter');
  const proof=page.getByTestId('pr-proof'),view=proof.getByRole('button',{name:'查看依据',exact:true});
  await view.press('Enter');
  const e=drawer(page);
  await expect(e.getByTestId('metric-evidence')).toContainText('28.89%');
  await expect(e).toContainText('元 / %');
  await expect(e).toContainText('独立复算');
  await expect(e).toContainText('历史快照');
  await e.getByText('参与行',{exact:true}).press('Enter');
  const selector=e.getByLabel('选择参与行',{exact:true});
  const option=selector.getByRole('option',{name:/P001/});
  await selector.selectOption((await option.getAttribute('value'))!);
  expect(requests.filter(p=>p.endsWith('/evidence/rows'))).toHaveLength(0);
  await e.getByRole('button',{name:'读取所选原文行'}).press('Enter');
  const row=e.getByTestId('evidence-record');
  await expect(row).toContainText('P001');
  await expect(row).toContainText('20.00');
  await expect(row).toContainText('分片 1 / 行 2');
  expect(requests.filter(p=>p.endsWith('/evidence/rows'))).toHaveLength(1);
  await shot(page,e,'row');
  await e.getByRole('button',{name:'关闭依据'}).press('Enter');
  await expect(view).toBeFocused();
  await page.getByRole('button',{name:'全部指标',exact:true}).click();
  await page.locator('.mc-row[data-kind="ratio"]').press('Enter');
  await page.getByRole('button',{name:'查看定义依据'}).press('Enter');
  await e.getByRole('button',{name:'关联文档段落',exact:true}).press('Enter');
  const form=e.getByTestId('metric-doc-attach'),submit=form.getByRole('button',{name:'确认关联'});
  await expect(submit).toBeDisabled();
  await form.getByLabel('关联文档',{exact:true}).selectOption(doc.id);
  await form.getByLabel('起始行',{exact:true}).fill('2');
  await form.getByLabel('结束行',{exact:true}).fill('3');
  await form.getByRole('button',{name:'核对段落原文'}).press('Enter');
  await expect(form.getByTestId('exact-doc-range')).toContainText('第 2–3 行');
  await form.getByLabel('关联原因').fill('作为退款和按合同归集的人工核对依据');
  await expect(submit).toBeDisabled();
  expect(requests.filter(p=>p.endsWith('/metric-doc-links'))).toHaveLength(0);
  await form.getByRole('checkbox',{name:/确认所选指标/}).check();
  await page.setViewportSize({width:390,height:844});
  await shot(page,form,'attach-390');
  await submit.press('Enter');
  await expect(e).toContainText('文档引用已关联');
  await expect(e).toContainText('当前文档引用');
  expect(requests.filter(p=>p.endsWith('/metric-doc-links'))).toHaveLength(1);
  await upload(request,seed.p,name,'# 新版本\n这里只更新说明，未改合同金额签认。\n',doc);
  await e.getByRole('button',{name:'关闭依据'}).click();
  await page.getByRole('button',{name:'查看定义依据'}).click();
  await expect(e).toContainText('资料已变 · 待复核');
  await e.getByRole('button',{name:'查看关联原文'}).click();
  await expect(e.getByTestId('exact-doc-range')).toContainText('退款交易记负值');
  await expect(e.getByTestId('exact-doc-range')).toContainText('历史或已归档版本');
  await shot(page,e,'review-390');
  expect(requests.filter(p=>/\/metrics\/.*\/(?:execute|review|publish)$/.test(p))).toEqual([]);
  const {definition}=archived;
  const url=seed.project+'/knowledge/metric-doc-links?kind=ratio&definitionId='+definition.id+
    '&definitionHash='+definition.definitionHash+'&revision=fixed';
  const links=(await api(url)).items as MetricDocumentLink[];
  expect(links[0]).toMatchObject({status:'review-needed',usedForExecution:false,
    document:{id:doc.id,revision:1,sha256:doc.latest.sha256,fromLine:2,toLine:3}});
  const {receipt}=await api(seed.archive+'/'+definition.id+'/execute',
    {definitionHash:definition.definitionHash,requestId:randomUUID()},201);
  expect(receipt.report.total.percent).toBe('28.89');
  await page.goto(base+'/knowledge?view=project-search');
  await page.getByRole('searchbox',{name:'搜索本项目'}).fill(definition.name);
  await page.getByRole('button',{name:'查找证据'}).press('Enter');
  await expect(scope(page)).toContainText(definition.name);
  await page.getByRole('searchbox',{name:'搜索本项目'}).fill('这里只更新说明');
  await page.getByRole('button',{name:'查找证据'}).press('Enter');
  await scope(page).getByRole('button',{name:/查看引用/}).press('Enter');
  const citation=page.getByRole('dialog',{name:'核对项目引用'});
  await expect(citation.getByTestId('exact-doc-range')).toContainText('v2');
  await citation.getByRole('button',{name:'关联到已存指标'}).press('Enter');
  const fromDoc=citation.getByTestId('metric-doc-attach');
  const option2=fromDoc.getByRole('option',{name:new RegExp(definition.name)});
  await fromDoc.getByLabel('关联到已存指标').selectOption((await option2.getAttribute('value'))!);
  await fromDoc.getByLabel('关联原因').fill('引用新版补充说明，不覆盖原文');
  await fromDoc.getByRole('checkbox',{name:/确认所选指标/}).check();
  await fromDoc.getByRole('button',{name:'确认关联'}).press('Enter');
  await expect(citation).toContainText('已关联该文档版本和段落');
  expect((await api(url)).items.map((x:MetricDocumentLink)=>x.document.revision).sort()).toEqual([1,2]);
  const original=archived.receipts[0]!.summary.id;
  const backup=await api(seed.project+'/backups',{},201);
  const bytes=await (await request.get(seed.project+'/backups/'+backup.id+'/download')).body();
  const restored=await request.post('/api/v1/projects/restores',{data:bytes,headers:{
    'content-type':'application/zip','idempotency-key':randomUUID()}});
  expect(restored.status(),await restored.text()).toBe(201);
  const newBase='/projects/'+(await restored.json()).data.project.id;
  await page.goto(newBase+'/knowledge?view=project-search');
  await page.getByRole('searchbox',{name:'搜索本项目'}).fill(original);
  await page.getByRole('button',{name:'查找证据'}).click();
  await scope(page).getByRole('region',{name:'仅供追溯的历史'}).getByRole('button',{name:/查看引用/}).press('Enter');
  await expect(citation).toContainText(original);
  await citation.getByRole('link',{name:'前往只读备份历史'}).press('Enter');
  const historical=page.getByTestId('metric-artifacts');
  await expect(historical.getByLabel('选择迁入回执')).toHaveValue(original);
  await historical.getByRole('button',{name:'查看原回执'}).press('Enter');
  await historical.getByTestId('pr-proof').getByRole('button',{name:'查看依据'}).press('Enter');
  await expect(e.getByTestId('metric-evidence')).toContainText('28.89%');
  await expect(e.getByRole('button',{name:'读取所选原文行'})).toHaveCount(0);
});

test('保留原核验路径：单表、双表与三表回执共用只读依据，不重算、不替换历史',async({page,request})=>{
  const s=await seedCatalog(apiFor(request),process.cwd());
  const base='/projects/'+s.p;
  const p=page.getByRole('dialog',{name:'计算与业务依据'});
  const writes:string[]=[];
  page.on('request',r=>{const path=new URL(r.url()).pathname;
    if(r.method()==='POST'&&path.includes('/metrics/'))writes.push(path);
  });
  for(const [kind,phrase] of [['group','个分片'],['pair','主从汇总'],['triple','个主体']] as const){
    await page.goto(base+'/metrics?view=catalog');
    await page.locator('.mc-row[data-kind="'+kind+'"]').press('Enter');
    const d=page.getByRole('complementary',{name:'指标详情'});
    await d.getByRole('button',{name:'查看最近回执'}).press('Enter');
    const proof=d.getByRole('region',{name:'原始回执'});
    await proof.getByRole('button',{name:'查看依据',exact:true}).press('Enter');
    await expect(p.getByTestId('metric-evidence')).toContainText(phrase);
    await expect(p).toContainText('独立复算');
    await p.getByText('参与行',{exact:true}).press('Enter');
    if(kind==='group')await expect(p).toContainText('未保留逐行坐标');
    await p.getByRole('button',{name:'关闭依据'}).press('Enter');
    await expect(p).toHaveCount(0);
  }
  expect(writes).toEqual([]);
});
