import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { test, expect, type Page, type APIRequestContext } from '@playwright/test';
import { screenshotPath } from './capture.js';

test.beforeEach(async ({ page }) => {
  // These legacy guided journeys intentionally exercise the professional workbench's compact navigation.
  await page.addInitScript(() => { try { if (!localStorage.getItem('datapilot.workspaceMode')) localStorage.setItem('datapilot.workspaceMode','light'); } catch {} });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.protocol.startsWith('http') && url.hostname !== '127.0.0.1') return route.abort();
    return route.continue();
  });
});

const newProject = async (request: APIRequestContext) => {
  const res = await request.post('/api/v1/projects', {
    data: { name: '工作台合成练习 ' + randomUUID().slice(0,8), templateId: 'blank' },
    headers: { 'idempotency-key': randomUUID() }
  });
  expect(res.status()).toBe(201);
  return (await res.json()).data;
};
const noOverflow = async (page: Page) => {
  expect(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('main,.project-hub,.modal[open]')]
    .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className))).toEqual([]);
};
const writes = (page: Page) => {
  const calls: string[] = [];
  page.on('request', req => { if (req.method() !== 'GET') calls.push(req.method() + ' ' + new URL(req.url()).pathname); });
  return calls;
};
const shot = (page: Page, id: string) => page.screenshot({path:screenshotPath('s2-' + id + '.png'), animations:'disabled'});


const enterGoal = async (page:Page, request:APIRequestContext, goal:'check'|'knowledge') => {
  const p = await newProject(request);
  await page.goto('/professional');
  await page.getByTestId('home-' + goal).click();
  await page.getByRole('searchbox',{name:'搜索进行中的项目'}).fill(p.name);
  await page.getByTestId('goal-project-' + p.id).click();
  await page.getByTestId('project-next-action').click();
  return p.id as string;
};
const double = (el:HTMLElement) => { el.click(); el.click(); };
const csv = (name:string,text:string) => ({name,mimeType:'text/csv',buffer:Buffer.from(text)});
const assets = async (request:APIRequestContext,id:string) => {
  const r=await request.get('/api/v1/projects/'+id+'/assets?limit=5');
  expect(r.ok()).toBeTruthy();
  return (await r.json()).data;
};
for (const width of [1366,390]) {
  test('G01 · '+width+'px 原始案例、退出、复验和期间切换不混用', async({page}) => {
    const calls = writes(page);
    await page.setViewportSize({width,height:width===390?844:768});
    await page.goto('/professional');
    await page.getByTestId('home-example').click();
    const guide=page.locator('#case-guide'), dialog=page.getByRole('dialog');
    await expect(page.locator('.metrics')).toContainText('250.00');
    await expect(guide).toHaveAttribute('data-complete','false');
    await noOverflow(page);
    await shot(page,'ledger-start-'+width);
    await guide.getByRole('button',{name:'跳过说明'}).click();
    await guide.getByRole('button',{name:'展开引导'}).click();
    await page.locator('main [data-a="locate"]').click();
    await expect(dialog).toContainText('C01');
    await expect(dialog).toContainText('3/5');
    const rows=dialog.locator('tbody tr');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText(/P01.*20\.00/);
    await expect(rows.nth(1)).toContainText(/P02.*30\.00/);
    await shot(page,'ledger-evidence-'+width);
    await dialog.locator('[data-a="repair"]').click();
    await dialog.getByRole('button',{name:'取消'}).click();
    await expect(guide).toHaveAttribute('data-complete','false');
    await expect(page.locator('.metrics')).toContainText('250.00');
    const runs = () => calls.filter(path=>path.endsWith('/ledger/run'));
    expect(runs()).toHaveLength(1);
    await page.locator('main [data-a="repair"]').click();
    await dialog.locator('[data-a="fix"]').evaluate(double);
    await expect(guide).toHaveAttribute('data-complete','true');
    await expect(page.locator('.metrics .metric').first()).toContainText('150.00');
    await expect(page.locator('.compare')).toContainText(/50\.00.*33\.33%/);
    expect(runs()).toHaveLength(2);
    await shot(page,'ledger-june-'+width);
    await page.locator('#month').selectOption('7');
    await expect(page.locator('.compare')).toContainText(/60\.00.*40\.00%/);
    await page.locator('#owner').selectOption('B');
    await expect(page.locator('.inset')).toContainText('回款率不适用');
    await expect(page.locator('.compare')).not.toContainText('0%');
    await expect(guide).toHaveAttribute('data-complete','false');
    await page.locator('#owner').selectOption('A');
    await expect(guide).toHaveAttribute('data-complete','true');
    await page.reload();
    await expect(page.locator('.compare')).toContainText('40.00%');
    await expect(guide).toHaveAttribute('data-complete','true');
    await page.locator('[data-a="split"]').click();
    await expect(guide).toContainText('已调整');
    await expect(guide).toHaveAttribute('data-complete','false');
    await page.getByRole('link',{name:'项目工作台',exact:true}).click();
    await page.getByTestId('home-example').click();
    await expect(guide).toContainText('已调整');
    await expect(page.locator('#month')).toHaveValue('7');
    expect(calls.filter(path=>!path.endsWith('/ledger/run'))).toEqual([]);
  });
}

test('G01 · 复验失败不算完成，确认后只重试一次，禁用存储仍可折叠', async ({page}) => {
  await page.addInitScript(()=>{
    Object.defineProperty(window,'sessionStorage',{get(){throw new Error('disabled');}});
    Object.defineProperty(window,'localStorage',{get(){throw new Error('disabled');}});
  });
  const calls=writes(page);
  await page.goto('/ledger.html');
  await expect(page.locator('.metrics')).toContainText('250.00');
  await page.locator('[data-a="toggleGuide"]').click();
  await expect(page.locator('#case-body')).toBeHidden();
  await page.locator('[data-a="toggleGuide"]').click();
  await page.route('**/api/v1/ledger/run',r=>r.abort(),{times:1});
  await page.locator('main [data-a="repair"]').click();
  await page.locator('[data-a="fix"]').click();
  await expect(page.locator('#case-guide')).toHaveAttribute('data-complete','false');
  await expect(page.locator('.metrics')).toHaveCount(0);
  await page.locator('[data-a="retry"]').evaluate(double);
  await expect(page.locator('#case-guide')).toHaveAttribute('data-complete','true');
  expect(calls.filter(x=>x.endsWith('/ledger/run'))).toHaveLength(3);
});

for (const [width,problem] of [[1366,false],[390,true]] as const) {
  test('G02 · '+width+'px 真实导入、人工配置和检测，'+(problem?'查看问题原行':'限定范围无异常'), async({page,request})=>{
    await page.setViewportSize({width,height:width===390?844:768});
    const calls=writes(page), id=await enterGoal(page,request,'check');
    const guide=page.getByTestId('guide-check');
    await expect(guide).toHaveAttribute('data-step','2');
    await guide.getByRole('button',{name:'跳过说明'}).click();
    await page.reload();
    await guide.getByRole('button',{name:'展开引导'}).click();
    expect(calls.filter(p=>!p.endsWith('/open'))).toEqual([]);
    await page.getByRole('button',{name:'新建数据源',exact:true}).click();
    await page.getByTestId('source-name').fill('合成来源');
    await page.getByRole('button',{name:'创建数据源',exact:true}).click();
    await expect(guide).toHaveAttribute('data-step','3');
    await page.getByRole('link',{name:'导入数据文件'}).click();
    await expect(page.getByTestId('ingest-source-select')).toHaveValue(/.+/);
    const picker=page.getByTestId('ingest-file-input'),commit=page.getByTestId('commit-ingest');
    await picker.setInputFiles(csv('检查.csv','id,email\n001,a@example.test\n002,'+(problem?'':'b@example.test')+'\n'));
    await expect(commit).toBeEnabled();
    await expect(guide).toHaveAttribute('data-step','4');
    await page.getByTestId('mode-toggle').click();
    await page.getByTestId('mode-toggle').click();
    await expect(commit).toBeEnabled();
    await noOverflow(page);
    await shot(page,'import-ready-'+width);
    await commit.scrollIntoViewIfNeeded();
    await shot(page,'import-confirm-'+width);
    expect((await assets(request,id)).total).toBe(0);
    await commit.evaluate(double);
    await expect(guide).toContainText('已收到导入记录');
    expect((await assets(request,id)).total).toBe(1);
    expect(calls.filter(x=>x.endsWith('/commit'))).toHaveLength(1);
    await guide.getByRole('link',{name:'去检查表格'}).click();
    await expect(guide).toContainText('规则与映射');
    await page.getByTestId('quality-tab-rules').click();
    await page.getByTestId('create-rule').click();
    await page.getByTestId('rule-name').fill('检查邮箱是否为空');
    await page.getByTestId('rule-column-picker').selectOption('col_email');
    await expect(page.getByPlaceholder('col_email')).toHaveValue('col_email');
    await page.getByTestId('submit-rule').evaluate(double);
    await expect(guide).toContainText('确认表名');
    await page.getByTestId('start-detection').evaluate(double);
    await expect(guide).toHaveAttribute('data-step','6');
    if (problem) {
      await expect(guide).toHaveAttribute('data-complete','false');
      await page.getByTestId('quality-tab-issues').click();
      await page.getByTestId('issue-table').locator('tbody tr').first().click();
      await expect(page.getByRole('dialog').locator('table')).toContainText('002');
      await page.keyboard.press('Escape');
      await expect(guide).toContainText('不表示问题已修复');
    } else {
      await expect(guide).toContainText('本次检测范围内未发现异常');
    }
    await expect(guide).toHaveAttribute('data-complete',problem ? 'false' : 'true');
    await expect(guide).not.toContainText('已核对');
    await expect(guide).toContainText('未见与当前版本和批次匹配的复检记录');
    await noOverflow(page);
    await shot(page,'quality-scope-'+width);
    for(const suffix of ['/data-sources','/quality/rules','/quality/mappings','/quality/batches']) {
      expect(calls.filter(x=>x.endsWith(suffix)),suffix).toHaveLength(1);
    }
  });
}

test('G02 · 暂存失败、取消、收起、重开、切项目、禁用存储不创建表格', async({page,request})=>{
  await page.addInitScript(()=>Object.defineProperty(window,'sessionStorage',{get(){throw new Error('disabled');}}));
  const id=await enterGoal(page,request,'check');
  const guide=page.getByTestId('guide-check');
  await page.getByRole('link',{name:'导入数据文件'}).click();
  await page.getByLabel('新数据源名称').fill('独立合成来源');
  await page.getByRole('button',{name:'新建',exact:true}).click();
  await expect(page.getByTestId('ingest-source-select')).toHaveValue(/.+/);
  await page.route('**/files?*',r=>r.abort(),{times:1});
  await page.getByTestId('ingest-file-input').setInputFiles(csv('bad.csv','id\n12\n'));
  await expect(guide).toContainText('有文件未上传');
  await expect(page.getByTestId('commit-ingest')).toBeDisabled();
  await guide.getByRole('button',{name:'收起引导'}).click();
  await page.getByRole('button',{name:'取消批次'}).click();
  await guide.getByRole('button',{name:'展开引导'}).click();
  await expect(guide).toContainText('批次已取消');
  await expect(guide).toHaveAttribute('data-complete','false');
  expect((await assets(request,id)).total).toBe(0);
  await guide.getByRole('button',{name:'跳过说明'}).click();
  const other=await newProject(request);
  await page.goto('/projects/'+other.id+'/assets');
  await expect(guide.getByRole('button',{name:'收起引导'})).toBeVisible();
  expect((await assets(request,other.id)).total).toBe(0);
});

test('G03 · 合成说明下载、手工导入、命中版本及行号方可完成，查询不落存储',async({page,request})=>{
  await page.setViewportSize({width:390,height:844});
  const calls=writes(page),id=await enterGoal(page,request,'knowledge');
  const g=page.getByTestId('guide-knowledge'),pane=page.getByTestId('knowledge-documents');
  await expect(g).toHaveAttribute('data-step','2');
  const pending=page.waitForEvent('download');
  await g.getByRole('link',{name:'下载合成说明'}).click();
  const sample=await pending;
  expect(sample.suggestedFilename()).toBe('合成口径说明.txt');
  const bytes=await readFile((await sample.path())!);
  expect(calls.filter(x=>!x.endsWith('/open'))).toEqual([]);
  await pane.getByRole('button',{name:'导入本机文档'}).click();
  const dialog=page.getByRole('dialog');
  await dialog.getByLabel('选择 UTF-8 TXT 或 Markdown').setInputFiles({name:sample.suggestedFilename(),buffer:bytes,mimeType:'text/plain'});
  await dialog.getByRole('button',{name:'导入本机文档'}).evaluate(double);
  await expect(g).toHaveAttribute('data-step','3');
  await pane.getByRole('searchbox').fill('回款');
  await pane.getByRole('button',{name:'检索文档'}).click();
  await expect(g).toHaveAttribute('data-step','4');
  await expect(g).toHaveAttribute('data-complete','false');
  await page.getByRole('link',{name:'查阅原文行'}).click();
  await expect(dialog).toContainText('版本 1 · 第 3 行');
  await expect(dialog).toContainText('同一合同的多笔到账均保留');
  await page.keyboard.press('Escape');
  await expect(g).toHaveAttribute('data-complete','true');
  await shot(page,'knowledge-evidence-390');
  await pane.getByRole('searchbox').fill('合成查询不存储');
  await expect(g).toHaveAttribute('data-complete','false');
  await g.getByRole('button',{name:'跳过说明'}).click();
  expect(await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]))).not.toMatch(/回款|不存储|合成口径说明/);
  expect(calls.filter(x=>x.endsWith('/documents'))).toHaveLength(1);
  expect((await assets(request,id)).total).toBe(0);
  await noOverflow(page);
});

for(const file of [false,true]){
  test('G04 · '+(file?'文件离线':'同源 CSP')+'帮助搜索、定位、打印及恢复完整目录',async({page})=>{
    const errors:string[]=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
    const href=file?pathToFileURL(resolve('apps/web/dist/help.html')).href:'/help.html';
    await page.goto(href+'#import');
    const q=page.getByRole('searchbox',{name:'搜索使用说明'});
    await q.fill('原文行');
    await expect(page.locator('#status')).toContainText('找到');
    await expect(page.locator('section:visible')).toHaveCount(1);
    await expect(page.locator('#knowledge')).toBeVisible();
    await q.fill('不存在的标题');
    await expect(page.locator('#status')).toContainText('没有找到');
    await page.evaluate(()=>{window.print=()=>{document.title='印完';};});
    await page.getByRole('button',{name:'打印全册'}).click();
    await expect(page).toHaveTitle('印完');
    await page.emulateMedia({media:'print'});
    const expectedSections = ['start','ledger','home','import','quick-check','table-compare','summary-stats','monthly-append','knowledge','project','health','design','save'];
    expect(await page.locator('section:visible').evaluateAll(nodes=>nodes.map(node=>node.id))).toEqual(expectedSections);
    expect((await page.pdf({format:'A4'})).byteLength).toBeGreaterThan(6000);
    await page.emulateMedia({media:'screen'});
    await q.fill('');
    await page.locator('nav a[href="#ledger"]').click();
    await expect(page.locator('#ledger')).toBeInViewport();
    expect(errors).toEqual([]);
  });
}
