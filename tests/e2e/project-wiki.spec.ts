import {expect,test,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {seedWiki,seedWikiDocuments,writeWikiNotes,privateNote,authoredNote,referenceRule} from '../../scripts/check-project-wiki-isolated.mjs';
import {docMime} from '../../scripts/check-project-knowledge-isolated.mjs';
import {screenshotPath} from './capture.js';

function apiFor(request:APIRequestContext){
  const api=async(url:string,data?:object|Buffer,status?:number,headers:Record<string,string>={})=>{
    const r=data===undefined?await request.get(url):await request.post(url,{data,headers:{
      'idempotency-key':randomUUID(),'content-type':Buffer.isBuffer(data)?'application/octet-stream':'application/json',...headers}});
    if(status)expect(r.status(),url+' '+(await r.text()).slice(0,240)).toBe(status);
    expect(r.ok(),url+' '+(await r.text()).slice(0,240)).toBeTruthy();
    return (await r.json()).data;
  };
  const upload=(u:string,name:string,data:Buffer,headers:Record<string,string>={},status=201)=>
    api(u,data,status,{'content-type':docMime,'x-datapilot-file-name':encodeURIComponent(name),...headers});
  return {api,upload};
}
async function shot(page:Page,c:Locator,name:string){
  await page.evaluate(()=>document.fonts.ready);
  await c.evaluate(e=>{
    const s=e.closest('.workspace-scroll');
    if(s&&!e.closest('dialog'))s.scrollTop+=e.getBoundingClientRect().top-s.getBoundingClientRect().top-12;
  });
  expect(await page.evaluate(()=>Math.max(document.documentElement.scrollWidth-innerWidth,
    ...Array.from(document.querySelectorAll('.workspace-scroll,.wk-page,.wk-facts,.wk-card,.wk-tree-node,dialog[open] .modal-body,.wk-portable-scope'),
      e=>e.scrollWidth-e.clientWidth))),name+' 横向溢出').toBeLessThanOrEqual(1);
  await page.screenshot({path:screenshotPath('wiki-'+name+'.png'),animations:'disabled'});
}
const wiki=(page:Page)=>page.getByTestId('project-wiki');
const note=(page:Page)=>page.getByLabel('备注内容',{exact:true});
const facts=(page:Page)=>page.getByTestId('wiki-facts');
const dialog=(page:Page)=>page.getByRole('dialog',{name:'核对项目引用'});
const sidebar=(page:Page)=>page.getByRole('dialog',{name:'计算与业务依据'});
const lineage=(page:Page)=>page.getByTestId('project-impact');
const baseFor=(s:Awaited<ReturnType<typeof seedWiki>>)=>'/projects/'+s.p;
const wikiPath=(s:Awaited<ReturnType<typeof seedWiki>>,section='overview')=>baseFor(s)+'/knowledge?view=wiki&section='+section;

test('项目 Wiki 五页：精确回执、草稿跨页、明确保存、并发不覆盖与原版本历史',async({page,request})=>{
  const {api,upload}=apiFor(request),s=await seedWiki(api,process.cwd()),pins=await seedWikiDocuments(api,upload,s);
  await writeWikiNotes(api,s,pins);
  await page.setViewportSize({width:1440,height:980});
  await page.goto(baseFor(s)+'/knowledge');
  const tabs=page.getByRole('tablist',{name:'知识与关联'});
  await tabs.getByRole('tab',{name:'依赖与血缘'}).focus();
  await page.keyboard.press('ArrowRight');
  await expect(tabs.getByRole('tab',{name:'知识检索'})).toHaveAttribute('aria-selected','true');
  await page.keyboard.press('End');
  await expect(tabs.getByRole('tab',{name:'本地文档'})).toHaveAttribute('aria-selected','true');
  await page.getByRole('link',{name:'前往项目 Wiki'}).press('Enter');
  for(const label of ['项目概览','资产字典','表间关系','指标说明','问题与历史']){
    await wiki(page).getByRole('tab',{name:label,exact:true}).press('Enter');
    await expect(facts(page).getByRole('heading',{name:label,exact:true})).toBeVisible();
  }
  await wiki(page).getByRole('tab',{name:'指标说明',exact:true}).press('Enter');
  const rate=facts(page).locator('.wk-fact').filter({has:page.getByText('28.89%',{exact:true})});
  await expect(rate).toBeVisible();
  await expect(note(page)).toHaveValue(authoredNote);
  await shot(page,wiki(page),'desktop');
  await rate.getByRole('button',{name:/核对依据/}).press('Enter');
  await dialog(page).getByRole('button',{name:'查看依据',exact:true}).press('Enter');
  await expect(sidebar(page).getByTestId('metric-evidence')).toContainText('28.89%');
  await sidebar(page).getByRole('button',{name:'关闭依据'}).press('Enter');
  await dialog(page).getByRole('button',{name:'返回 Wiki'}).press('Enter');
  const draft='我编辑的真实草稿：按合同粒度，保留退款说明。';
  await note(page).fill(draft);
  await wiki(page).getByRole('tab',{name:'资产字典'}).click();
  await wiki(page).getByRole('tab',{name:'指标说明'}).click();
  await expect(note(page)).toHaveValue(draft);
  const before=(await api(s.wiki)).pages.find((v:{section:string})=>v.section==='metrics');
  const external='另一个窗口刚刚保存的备注明细。';
  await api(s.wiki+'/notes',{section:'metrics',expectedRevision:before.revision,text:external,requestId:randomUUID()});
  await page.getByRole('button',{name:'保存备注'}).click();
  await expect(page.getByText('服务器已有较新的页面版本')).toBeVisible();
  await expect(note(page)).toHaveValue(draft);
  await page.getByText('核对服务器已保存备注',{exact:true}).click();
  await expect(page.getByText(external,{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'保留草稿并采用新修订号'}).click();
  await page.getByRole('button',{name:'保存备注'}).click();
  await expect(page.getByText('备注已保存。',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'记录当前事实版本'}).click();
  await expect(page.getByText('已记录当前事实版本，备注没有改变。',{exact:true})).toBeVisible();
  await page.reload();
  await expect(note(page)).toHaveValue(draft);
  const history=page.getByTestId('wiki-history');
  await history.getByText('本页版本历史',{exact:true}).press('Enter');
  await history.getByText(/历史 v1 ·/).press('Enter');
  await expect(history).toContainText(authoredNote);
  await page.setViewportSize({width:390,height:844});
  await shot(page,history,'notes-history-390');
});

test('影响分析：文档只提示依据复核，重签金额精准影响三种指标，原回执还能回看',async({page,request})=>{
  const {api,upload}=apiFor(request),s=await seedWiki(api,process.cwd()),pins=await seedWikiDocuments(api,upload,s);
  const base=baseFor(s);
  const writes:string[]=[];
  page.on('request',r=>{const u=new URL(r.url()).pathname;if(r.method()==='POST'&&u.includes('/metrics/'))writes.push(u);});
  await page.goto(base+'/knowledge?view=impact');
  await page.getByLabel('影响分析来源类别').selectOption('document');
  await page.getByLabel('影响分析文档',{exact:true}).selectOption(pins.version1.id);
  await page.getByLabel('影响分析文档版本').selectOption('1');
  await page.getByRole('button',{name:'查看被哪些指标使用'}).press('Enter');
  const used=page.getByTestId('impact-used-by');
  await expect(used).toContainText('仅复核依据');
  await expect(used).not.toContainText('需要重新核验');
  expect((await api(s.run,{definitionHash:s.definition.definitionHash,requestId:randomUUID()},201)).receipt.report.total.percent).toBe('28.89');
  await s.reSign('万元');
  await page.goto(base+'/knowledge?'+new URLSearchParams({view:'impact',assetId:s.source.assetId,
    versionId:s.source.versionId,fieldKey:s.source.fieldKey}));
  await page.getByRole('button',{name:'查看被哪些指标使用'}).press('Enter');
  await expect(used.getByText('需要重新核验',{exact:true})).toHaveCount(3);
  for(const d of [s.pair,s.definition,s.triple])await expect(used).toContainText(d.name);
  await expect(used).not.toContainText(s.group.name);
  await used.getByRole('button',{name:'追溯上游 '+s.definition.name}).press('Enter');
  const tree=page.getByTestId('impact-upstream');
  await expect(tree).toContainText('上游来源树');
  await expect(tree).toContainText('设计依赖');
  await expect(tree).toContainText('实际执行');
  await expect(tree).toContainText('人工签认');
  expect(writes).toEqual([]);
  await page.setViewportSize({width:390,height:844});
  await shot(page,tree,'impact-390');
  await page.goto(wikiPath(s,'metrics'));
  await expect(facts(page)).not.toContainText('28.89%');
  const ratio=facts(page).locator('.wk-fact').filter({hasText:s.definition.name});
  await expect(ratio).toContainText('待复核');
  await ratio.getByRole('button',{name:/核对依据/}).click();
  await dialog(page).getByRole('button',{name:'查看依据',exact:true}).click();
  await expect(sidebar(page).getByTestId('metric-evidence')).toContainText('28.89%');
  await expect(sidebar(page)).toContainText('待复核');
});

test('资料便携包：只带选中的文档版本和已存备注，恢复后准确映射或标缺失',async({page,request})=>{
  const {api,upload}=apiFor(request),s=await seedWiki(api,process.cwd()),pins=await seedWikiDocuments(api,upload,s);
  await writeWikiNotes(api,s,pins);
  const base=baseFor(s);
  await page.setViewportSize({width:390,height:844});
  await page.goto(wikiPath(s,'metrics'));
  await page.getByRole('button',{name:'导出所选资料',exact:true}).press('Enter');
  const pick=page.getByRole('dialog',{name:'导出所选项目资料'});
  const submit=pick.getByRole('button',{name:'确认创建备份'});
  await expect(submit).toBeDisabled();
  await expect(pick.getByRole('radio',{name:/仅所选资料/})).toBeChecked();
  await pick.getByText(/2 个版本/,{exact:false}).first().press('Enter');
  await pick.getByRole('checkbox',{name:'选择 '+pins.v2Name+' v2',exact:true}).check();
  await pick.getByRole('checkbox',{name:/指标说明备注/}).check();
  await pick.getByRole('checkbox',{name:/同时保留所选文档/}).check();
  await expect(submit).toBeDisabled();
  await pick.getByRole('radio',{name:/合入完整项目备份/}).press('Space');
  await expect(pick).toContainText('预计解压');
  await expect(submit).toBeDisabled();
  await pick.getByRole('radio',{name:/仅所选资料/}).press('Space');
  await pick.getByRole('checkbox',{name:/确认只打包/}).check();
  await shot(page,pick,'selection-390');
  await submit.press('Enter');
  await expect(pick).toContainText('资料备份已创建');
  const next=page.waitForEvent('download');
  await pick.getByRole('link',{name:'下载 ZIP',exact:true}).click();
  const b=await next,zip=await readFile(await b.path());
  await page.goto(base+'/backups');
  await page.getByTestId('backup-file-input').setInputFiles({name:b.suggestedFilename(),mimeType:'application/zip',buffer:zip});
  const preview=page.getByTestId('wiki-portable-preview');
  await expect(preview).toContainText('1 份文档（1 个版本）、1 份 Wiki 备注');
  await expect(preview).toContainText('历史引用 2 条，其中 1 条原文缺失');
  await shot(page,preview,'restore-preview-390');
  await page.getByTestId('confirm-restore-upload').press('Enter');
  await expect(page).toHaveURL(/\/projects\/[a-f0-9-]{36}$/);
  const second=new URL(page.url()).pathname;
  expect(second).not.toBe(base);
  await page.goto(second+'/knowledge?view=wiki&section=history');
  const history=page.getByTestId('wiki-portable-history');
  await expect(history).toContainText('原 v2 → 迁入 v1');
  await expect(history.getByText('原文缺失',{exact:true})).toBeVisible();
  await history.getByRole('button',{name:'查看原段落',exact:true}).press('Enter');
  const r=page.getByRole('dialog',{name:'查看迁入原文'});
  await expect(r.getByTestId('exact-doc-range')).toContainText(referenceRule);
  await r.getByRole('button',{name:'返回资料记录'}).press('Enter');
  await wiki(page).getByRole('tab',{name:'指标说明'}).click();
  await expect(note(page)).toHaveValue(authoredNote);
  await expect(page.getByTestId('wiki-note')).toContainText('迁入备注');
  await wiki(page).getByRole('tab',{name:'项目概览'}).click();
  await expect(note(page)).not.toHaveValue(privateNote);
  expect((await api('/api/v1'+second+'/metrics/catalog')).counts).toMatchObject({definitions:0,assistant:0});
});
