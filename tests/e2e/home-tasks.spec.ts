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

test('H01 · 空工作台直达合成例子，两个任务都可取消，未确认不建项目', async ({page}) => {
  const calls = writes(page);
  // Keep the synthetic empty state independent of previously run specs in this worker.
  await page.route(/\/api\/v1\/projects\?/, route => route.fulfill({json:{data:{items:[],nextCursor:null},meta:{}}}));
  await page.goto('/professional');
  await expect(page.getByTestId('project-empty')).toContainText('当前工作区还没有项目');
  await expect(page.getByRole('heading',{name:'这次想核对什么？'})).toBeVisible();
  for (const [width,height] of [[1366,768],[1024,768],[390,844],[320,568],[683,384]] as const) {
    await page.setViewportSize({width,height});
    for(const id of ['home-check','home-example']) await expect(page.getByTestId(id)).toBeInViewport({ratio:.98});
    await noOverflow(page);
    await shot(page,'empty-'+width);
  }
  await page.setViewportSize({width:390,height:844});
  await page.getByTestId('theme-toggle').click();
  await shot(page,'empty-dark');
  for (const id of ['home-check','home-knowledge']) {
    const trigger=page.getByTestId(id);
    await trigger.press('Enter');
    await expect(page.getByRole('searchbox',{name:'搜索进行中的项目'})).toBeFocused();
    await expect(page.getByRole('dialog')).toContainText('暂无进行中的项目');
    await noOverflow(page);
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await trigger.click();
    await page.getByTestId('goal-create-project').click();
    await page.getByTestId('project-name-input').fill('取消时不创建');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
  expect(calls).toEqual([]);
  await page.getByTestId('home-example').click();
  await expect(page).toHaveURL(/\/ledger\.html$/);
  await expect(page.locator('.metrics')).toContainText('250.00');
  expect(calls.filter(c=>!c.endsWith('/ledger/run'))).toEqual([]);
});

test('H01 · 无匹配、仅归档、错误、重试与历史只读，后退不混淆上次有效项目', async ({page,request}) => {
  const live=await newProject(request),old=await newProject(request);
  const r=await request.patch('/api/v1/projects/'+old.id+'/status',{data:{expectedRevision:old.revision,status:'archived'}});
  expect(r.ok()).toBeTruthy();
  const archived=(await r.json()).data;
  await page.goto('/projects/'+live.id);
  await expect(page.getByTestId('project-next-action')).toBeVisible();
  const calls = writes(page);
  let fail = true;
  await page.route(/\/api\/v1\/projects\?/, route => {
    const params=new URL(route.request().url()).searchParams;
    if (params.get('status')==='archived' && fail) return route.fulfill({status:503,json:{error:{message:'合成中断'}}});
    const found=params.get('status')==='archived' && !params.has('q');
    return route.fulfill({json:{data:{items:found?[archived]:[],nextCursor:null},meta:{}}});
  });
  await page.goto('/professional');
  await expect(page.getByText('项目列表同步失败')).toBeVisible();
  await expect(page.getByTestId('project-empty')).toHaveCount(0);
  fail=false;
  await page.getByRole('button',{name:'重试',exact:true}).click();
  await expect(page.getByTestId('project-empty')).toContainText('只有已归档项目');
  await expect(page.getByTestId('continue-project')).toHaveCount(0);
  await page.getByTestId('project-search').fill('不存在的记录');
  await page.getByTestId('project-search').press('Enter');
  await expect(page.getByTestId('project-empty')).toContainText('没有匹配的项目');
  await page.getByRole('button',{name:'清除筛选'}).click();
  await page.getByRole('button',{name:'查看已归档'}).click();
  await page.getByTestId('project-row-'+old.id).click();
  const next=page.getByTestId('project-next-step');
  await expect(next).toContainText('只读');
  await expect(next).not.toContainText(/导入|新建|签认|上传|执行/);
  await expect(next.locator('a')).toHaveAttribute('href','/projects/'+old.id+'/activity');
  expect(await page.evaluate(()=>localStorage.getItem('datapilot.lastProjectId'))).toBe(live.id);
  await shot(page,'archive');
  expect(calls).toEqual([]);
});

test('H02 · 已有项目：两个明确目标、首页继续、筛选后退、焦点与菜单归位', async ({page,request}) => {
  const p=await newProject(request),route='/projects/'+p.id;
  const calls=writes(page);
  await page.goto('/professional');
  await page.getByTestId('home-knowledge').click();
  await page.getByRole('searchbox',{name:'搜索进行中的项目'}).fill(p.name);
  await page.getByTestId('goal-project-'+p.id).click();
  await expect(page.getByTestId('project-next-action')).toHaveAttribute('href',route+'/knowledge?view=documents');
  await page.getByTestId('project-next-action').click();
  await expect(page.getByTestId('knowledge-documents')).toBeVisible();
  await page.goto('/professional');
  await expect(page.getByTestId('continue-project')).toContainText(p.name);
  await shot(page,'resume');
  await page.getByTestId('continue-project').click();
  await expect(page.getByTestId('project-title')).toHaveText(p.name);
  await page.goBack();
  await expect(page.getByTestId('continue-project')).toBeFocused();
  await page.getByTestId('status-filter-all').click();
  await page.getByTestId('project-sort').selectOption('name');
  await page.getByTestId('project-search').fill(p.name);
  await page.getByTestId('project-search').press('Enter');
  const row=page.getByTestId('project-row-'+p.id);
  await row.click();
  await expect(page.getByTestId('project-title')).toHaveText(p.name);
  await page.goBack();
  await expect(row).toBeFocused();
  await expect(page.getByTestId('project-search')).toHaveValue(p.name);
  await expect(page.getByTestId('project-sort')).toHaveValue('name');
  await expect(page.getByTestId('status-filter-all')).toHaveAttribute('aria-pressed','true');
  await page.keyboard.press('Control+k');
  await expect(page.getByTestId('switcher-search')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('project-switcher')).toBeFocused();
  await page.getByTestId('home-check').click();
  await page.getByRole('searchbox',{name:'搜索进行中的项目'}).fill(p.name);
  await page.getByTestId('goal-project-'+p.id).click();
  await expect(page.getByTestId('project-next-action')).toHaveAttribute('href',route+'/assets');
  await page.setViewportSize({width:390,height:844});
  await noOverflow(page);
  await shot(page,'project-mobile');
  await page.getByRole('button',{name:'全部工具'}).click();
  await expect(page.locator('#project-tools')).toBeFocused();
  expect(calls.filter(c=>!c.endsWith('/open'))).toEqual([]);
});

test('H02 · 确认创建只发一次，加载失败不推断为零，重试和切换模式无业务写入', async ({page}) => {
  const calls=writes(page);
  await page.goto('/professional');
  await page.getByTestId('home-check').click();
  await page.getByTestId('goal-create-project').click();
  await page.getByTestId('project-name-input').fill('明确创建 '+randomUUID().slice(0,8));
  expect(calls).toEqual([]);
  let failing = true;
  await page.route(/\/assets\?limit=1$/,route=>failing?route.fulfill({status:503,json:{error:{message:'无法读取'}}}):route.continue());
  await page.getByTestId('submit-create-project').click();
  await expect(page.getByTestId('project-next-step')).toContainText('暂时无法确认项目进度');
  await expect(page.getByTestId('project-next-step')).not.toContainText(/没有导入|0 张|已通过/);
  failing=false;
  await page.getByTestId('project-next-step').getByRole('button',{name:'重试'}).click();
  await expect(page.getByTestId('project-next-step')).toContainText('选择或新建数据源');
  for (let i=0;i<10;i++) await page.getByTestId('mode-toggle').click();
  await expect(page.getByTestId('project-next-step')).toContainText('选择或新建数据源');
  expect(calls.filter(c=>!c.endsWith('/open'))).toEqual(['POST /api/v1/projects']);
  await page.getByTestId('project-next-action').click();
  await expect(page.getByRole('button',{name:'新建数据源',exact:true})).toBeVisible();
});

test('P01 · 轻量分组与专业直达案例、帮助和诊断均可找到', async ({page}) => {
  await page.goto('/professional');
  const main=page.getByRole('main'), nav=page.locator('#app-navigation');
  await main.locator('summary').click();
  for(const [light,pro,url] of [
    ['科研数据练习','A07 科研实训','/training/a07'],['多表工程验收','A08 工程验收','/engineering/a08'],
    ['连接预演','连接预演','/connector-lab'],['工程工作流','工程工作流','/engineering/a08/workflow']
  ]){
    await expect(main.getByRole('link',{name:light,exact:true})).toHaveAttribute('href',url);
    await page.getByTestId('mode-toggle').click();
    const area = pro==='工程工作流'?nav:main;
    await expect(area.locator('a[href="'+url+'"]').first()).toHaveAttribute('href',url);
    await page.getByTestId('mode-toggle').click();
    await main.locator('summary').click();
  }
  await nav.getByRole('button',{name:'帮助与系统'}).click();
  for(const label of ['使用说明','启动诊断','设计基线']) await expect(nav.getByRole('link',{name:label})).toBeVisible();
});
