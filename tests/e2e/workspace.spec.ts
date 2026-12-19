import { screenshotPath } from './capture.js';
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';

async function apiCreateProject(
  request: APIRequestContext,
  name: string,
  templateId = 'blank'
): Promise<{ id: string; revision: number; name: string }> {
  const response = await request.post('/api/v1/projects', {
    headers: { 'idempotency-key': `e2e-${randomUUID()}` },
    data: { name, templateId }
  });
  expect(response.status()).toBe(201);
  const body = (await response.json()) as {
    data: { id: string; revision: number; name: string };
  };
  return body.data;
}

test('窄屏配置备份可下载并先预览恢复范围', async ({ page, request }) => {
  const project=await apiCreateProject(request, '仅配置交互验证');
  await page.setViewportSize({width:390,height:820});
  await page.goto(`/projects/${project.id}/backups`);
  await page.getByTestId('create-config-backup').click();
  await expect(page.getByText(/配置备份已创建/)).toBeVisible();
  const href=await page.locator('[data-testid^="backup-row-"]').first().locator('a[download]').getAttribute('href');
  const download=await request.get(href!);
  expect(download.ok()).toBeTruthy();
  await page.getByTestId('backup-file-input').setInputFiles({
    name:'configuration.zip',mimeType:'application/zip',buffer:await download.body()
  });
  const preview=page.getByTestId('restore-preview');
  await expect(preview).toContainText('此包只恢复项目配置');
  await page.screenshot({path:screenshotPath('config-backup-390.png'),fullPage:true});
  await page.getByTestId('confirm-restore-upload').click();
  await expect(page.getByTestId('project-title')).toContainText('仅配置交互验证');
  expect(new URL(page.url()).pathname).not.toBe(`/projects/${project.id}`);
});

test('工作台真实连接后端并显示空状态', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('datapilot.workspaceMode', 'professional'));
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text());
    }
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto('/professional');
  await expect(page).toHaveTitle(/DataPilot/);
  await expect(page.getByTestId('api-status')).toContainText('API 已连接');
  await expect(page.getByRole('heading', { name: '项目工作台', level: 1 })).toBeVisible();
  // 共享数据根下可能已有其他用例创建的项目：只校验真实列表或空状态之一存在。
  const emptyVisible = await page.getByTestId('project-empty').isVisible();
  if (emptyVisible) {
    await expect(page.getByText('当前工作区还没有项目')).toBeVisible();
  } else {
    await expect(page.locator('[data-testid^="project-row-"]').first()).toBeVisible();
  }

  await page.screenshot({
    path: screenshotPath('01-workbench-1440.png'),
    fullPage: false
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('启动诊断展示真实健康检查与系统信息', async ({ page }) => {
  await page.goto('/system');
  await expect(page.getByTestId('health-overall')).toContainText('整体正常');
  await expect(page.getByRole('heading', { name: '启动诊断', level: 1 })).toBeVisible();
  await expect(page.getByText('SQLite 元数据')).toBeVisible();
  await expect(page.getByText('仅回环')).toBeVisible();
  await expect(page.getByText('schema v23').first()).toBeVisible();

  await page.screenshot({
    path: screenshotPath('02-system-1440.png'),
    fullPage: false
  });

  await page.getByText('查看原始诊断 JSON').scrollIntoViewIfNeeded();
  await page.screenshot({
    path: screenshotPath('14-system-info-1440.png'),
    fullPage: false
  });
});

test('设计系统展示组件并验证弹窗焦点恢复', async ({ page }) => {
  await page.goto('/design');
  await expect(page.getByRole('heading', { name: '设计系统', level: 1 })).toBeVisible();

  await page.screenshot({
    path: screenshotPath('03-design-1440.png'),
    fullPage: false
  });

  await page.getByRole('heading', { name: '按钮与状态标签', level: 2 }).scrollIntoViewIfNeeded();
  await page.screenshot({
    path: screenshotPath('15-design-components-1440.png'),
    fullPage: false
  });

  await page.getByRole('heading', { name: '表格', level: 2 }).scrollIntoViewIfNeeded();
  await page.screenshot({
    path: screenshotPath('18-design-table-1440.png'),
    fullPage: false
  });

  await page.getByRole('heading', { name: '图标', level: 2 }).scrollIntoViewIfNeeded();
  await page.screenshot({
    path: screenshotPath('16-design-icons-1440.png'),
    fullPage: false
  });

  const trigger = page.getByTestId('open-modal');
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '弹窗示例' });
  await expect(dialog).toBeVisible();
  await page.screenshot({
    path: screenshotPath('04-modal-1440.png'),
    fullPage: false
  });

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  await page.getByTestId('open-drawer').click();
  const drawer = page.getByRole('dialog', { name: '抽屉示例' });
  await expect(drawer).toBeVisible();
  await page.screenshot({
    path: screenshotPath('05-drawer-1440.png'),
    fullPage: false
  });
  await page.getByRole('button', { name: '关闭抽屉' }).click();
  await expect(drawer).toBeHidden();
});

test('1024、390、320 视口无页面横向溢出且移动导航可用', async ({ page }) => {
  const viewports = [
    { width: 1024, height: 768, name: '06-workbench-1024' },
    { width: 390, height: 844, name: '07-workbench-390' },
    { width: 320, height: 720, name: '08-workbench-320' }
  ];

  for (const viewport of viewports) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto('/professional');
    await expect(page.getByTestId('api-status')).toContainText('API 已连接');

    const hasHorizontalOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(hasHorizontalOverflow, `${viewport.width}px 不应横向溢出`).toBe(false);

    await page.screenshot({
      path: screenshotPath(`${viewport.name}.png`),
      fullPage: false
    });
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '打开主导航' }).click();
  const navigation = page.locator('#app-navigation');
  await expect(navigation).toHaveClass(/is-mobile-open/);
  await navigation.getByRole('button', { name: '关闭主导航' }).click();
  await expect(navigation).not.toHaveClass(/is-mobile-open/);
});

test('左侧导航可折叠并展开', async ({ page }) => {
  await page.goto('/professional');
  const shell = page.locator('.app-shell');
  const navigation = page.locator('#app-navigation');
  await expect(shell).not.toHaveClass(/nav-collapsed/);

  await page.getByRole('button', { name: '折叠左侧导航' }).click();
  await expect(shell).toHaveClass(/nav-collapsed/);
  await expect(navigation).toHaveCSS('width', '56px');

  await page.screenshot({
    path: screenshotPath('13-nav-collapsed-1440.png'),
    fullPage: false
  });

  await page.getByRole('button', { name: '展开左侧导航' }).click();
  await expect(shell).not.toHaveClass(/nav-collapsed/);
});

test('AI 面板与底部执行面板提供核对入口和模型说明', async ({ page }) => {
  await page.goto('/professional');
  await page.getByRole('button', { name: /AI 面板/ }).click();
  const panel = page.getByTestId('ai-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByText('本地规则可直接使用')).toBeVisible();
  await expect(panel.getByText(/模型未配置时/)).toBeVisible();

  await page.screenshot({
    path: screenshotPath('09-ai-panel-1440.png'),
    fullPage: false
  });

  await page.getByRole('button', { name: '关闭 AI 面板' }).click();
  await page.getByTestId('bottom-panel-toggle').click();
  await expect(page.getByText('多表核对是独立合成案例，不代表项目结果。可在计算逻辑中查看 SQL 和运行编号。')).toBeVisible();
  await expect(page.locator('#bottom-panel-content').getByRole('link', { name: '进入多表核对' })).toHaveAttribute('href', '/ledger.html');

  await page.screenshot({
    path: screenshotPath('17-bottom-panel-1440.png'),
    fullPage: false
  });
});

test('主题切换在刷新后保持', async ({ page }) => {
  await page.goto('/professional');
  const html = page.locator('html');
  const initial = await html.getAttribute('data-theme');
  const next = initial === 'dark' ? 'light' : 'dark';

  await page.getByTestId('theme-toggle').click();
  await expect(html).toHaveAttribute('data-theme', next);

  await page.reload();
  await expect(html).toHaveAttribute('data-theme', next);
  await expect(page.getByTestId('api-status')).toContainText('API 已连接');

  if (next === 'dark') {
    await page.screenshot({
      path: screenshotPath('10-workbench-dark-1440.png'),
      fullPage: false
    });
  }
});

test('后端不可用时显示真实错误状态', async ({ page }) => {
  await page.route('**/api/v1/**', (route) => route.abort());
  await page.goto('/professional');
  await expect(page.getByText('项目列表同步失败', { exact: true })).toBeVisible();
  await expect(page.getByTestId('api-status')).toContainText('API 未连接');

  await page.screenshot({
    path: screenshotPath('11-error-state-1440.png'),
    fullPage: false
  });
});

test('未知路由显示明确的未找到页面', async ({ page }) => {
  await page.goto('/not-a-real-route');
  await expect(page.getByRole('heading', { name: '页面不存在', level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: '返回工作台' })).toBeVisible();
});

test('真实项目记录可被工作台读取并展示', async ({ page, request }) => {
  const response = await request.post('/api/v1/projects', {
    headers: { 'idempotency-key': 'e2e-project-0001' },
    data: { name: '资助合同指标工程（E2E）' }
  });
  expect(response.status()).toBe(201);

  await page.goto('/professional');
  await expect(page.getByText('资助合同指标工程（E2E）')).toBeVisible();
  await expect(page.getByText('当前工作区还没有项目')).toHaveCount(0);

  await page.screenshot({
    path: screenshotPath('12-project-list-1440.png'),
    fullPage: false
  });
});

test('通过模板创建项目并进入项目概览', async ({ page }) => {
  await page.goto('/professional');
  await page.getByTestId('create-project-button').click();
  const dialog = page.getByRole('dialog', { name: '新建项目' });
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('template-warehouse')).toBeVisible();

  await page.getByTestId('project-name-input').fill('E2E 离线仓库项目');
  await page.getByTestId('project-description-input').fill('用于验证模板、分层与项目目录。');
  await page.getByTestId('template-warehouse').click();
  await expect(page.getByTestId('template-warehouse')).toHaveAttribute('aria-checked', 'true');
  await page.locator('.modal-body').evaluate((element) => {
    (element as HTMLElement).scrollTop = 0;
  });

  await page.screenshot({
    path: screenshotPath('21-create-project-dialog-1440.png'),
    fullPage: false
  });

  await page.getByTestId('submit-create-project').click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId('project-title')).toHaveText('E2E 离线仓库项目');
  await expect(page.getByTestId('project-switcher')).toContainText('E2E 离线仓库项目');
  const templateTools=page.getByRole('region',{name:'全部工具',exact:true});
  await expect(templateTools.getByText('ODS',{exact:true})).toBeVisible();
  await expect(templateTools.getByText('ADS',{exact:true})).toBeVisible();
  await expect(page.locator('.page-description')).toHaveText(
    '用于验证模板、分层与项目目录。'
  );

  await page.screenshot({
    path: screenshotPath('22-project-overview-1440.png'),
    fullPage: false
  });
});

test('项目切换器可切换项目，刷新后保持当前项目', async ({ page, request }) => {
  const projectA = await apiCreateProject(request, 'E2E 切换项目 A', 'blank');
  const projectB = await apiCreateProject(request, 'E2E 切换项目 B', 'quality');

  await page.goto(`/projects/${projectA.id}`);
  await expect(page.getByTestId('project-title')).toHaveText('E2E 切换项目 A');
  await expect(page.getByTestId('project-switcher')).toContainText('E2E 切换项目 A');

  await page.getByTestId('project-switcher').click();
  await expect(page.getByTestId('project-switcher-menu')).toBeVisible();
  await page.screenshot({
    path: screenshotPath('23-project-switcher-1440.png'),
    fullPage: false,
    animations: 'disabled'
  });

  await page.getByTestId(`switch-project-${projectB.id}`).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${projectB.id}$`));
  await expect(page.getByTestId('project-title')).toHaveText('E2E 切换项目 B');
  await expect(page.getByTestId('project-switcher')).toContainText('E2E 切换项目 B');

  await page.reload();
  await expect(page.getByTestId('project-title')).toHaveText('E2E 切换项目 B');
  await expect(page.getByTestId('project-switcher')).toContainText('E2E 切换项目 B');
});

test('项目搜索、归档与恢复闭环', async ({ page, request }) => {
  const alpha = await apiCreateProject(request, 'E2E 检索项目 Alpha', 'blank');
  const beta = await apiCreateProject(request, 'E2E 检索项目 Beta', 'blank');

  await page.goto('/professional');
  await page.getByTestId('project-search').fill('E2E 检索项目 Alpha');
  await expect(page.getByTestId(`project-row-${alpha.id}`)).toBeVisible();
  await expect(page.getByTestId(`project-row-${beta.id}`)).toHaveCount(0);

  await page.getByRole('button', { name: '清空搜索' }).click();
  await expect(page.getByTestId(`project-row-${beta.id}`)).toBeVisible();

  await page.goto(`/projects/${alpha.id}`);
  await expect(page.getByTestId('project-title')).toHaveText('E2E 检索项目 Alpha');
  await page.locator('.page-actions').getByRole('link', { name: '项目设置' }).click();
  await page.getByTestId('settings-archive-project').click();
  await page.getByRole('button', { name: '确认归档' }).click();
  await expect(page).toHaveURL(/\/professional$/);

  await page.getByTestId('status-filter-archived').click();
  await expect(page.getByTestId(`project-row-${alpha.id}`)).toBeVisible();

  await page.getByTestId(`project-row-${alpha.id}`).click();
  await expect(page.getByText('此项目已归档')).toBeVisible();
  await page.getByTestId('restore-project').click();
  await page.getByRole('button', { name: '确认恢复' }).click();
  await expect(page.getByText('此项目已归档')).toHaveCount(0);
  await expect(page.getByTestId('project-title')).toHaveText('E2E 检索项目 Alpha');
});

test('项目设置使用 revision 拦截过期写入并可重新加载', async ({ page, request }) => {
  const project = await apiCreateProject(request, 'E2E 并发项目', 'blank');
  await page.goto(`/projects/${project.id}/settings`);
  await expect(page.getByTestId('settings-name')).toHaveValue('E2E 并发项目');

  await page.getByTestId('settings-name').fill('E2E 并发项目-已编辑');
  await page.getByTestId('save-project-settings').click();
  await expect(page.getByText('已保存', { exact: true })).toBeVisible();

  const current = await request.get(`/api/v1/projects/${project.id}`);
  expect(current.status()).toBe(200);
  const currentBody = (await current.json()) as { data: { revision: number } };
  const external = await request.patch(`/api/v1/projects/${project.id}`, {
    data: {
      name: 'E2E 并发项目-外部修改',
      expectedRevision: currentBody.data.revision
    }
  });
  expect(external.status()).toBe(200);

  await page.getByTestId('settings-name').fill('E2E 并发项目-UI再次编辑');
  await page.getByTestId('save-project-settings').click();
  await expect(page.getByText('项目已被其他窗口修改')).toBeVisible();

  await page.screenshot({
    path: screenshotPath('24-revision-conflict-1440.png'),
    fullPage: false
  });

  await page.getByTestId('reload-after-conflict').click();
  await expect(page.getByTestId('settings-name')).toHaveValue('E2E 并发项目-外部修改');
});

test('创建备份、下载备份并通过文件恢复为新项目', async ({ page, request }) => {
  const project = await apiCreateProject(request, 'E2E 备份项目', 'warehouse');
  await page.goto(`/projects/${project.id}/backups`);
  await page.getByTestId('create-backup').click();
  await expect(page.getByText(/备份已创建/)).toBeVisible();

  const backupRow = page.locator('[data-testid^="backup-row-"]').first();
  await expect(backupRow).toBeVisible();
  const downloadLink = backupRow.locator('a[download]');
  const href = await downloadLink.getAttribute('href');
  expect(href).not.toBeNull();
  const download = await page.request.get(href ?? '');
  expect(download.status()).toBe(200);
  expect(download.headers()['content-type']).toContain('application/zip');
  const buffer = await download.body();
  expect(buffer.byteLength).toBeGreaterThan(0);

  await page.getByTestId('backup-file-input').setInputFiles({
    name: 'datapilot-backup.zip',
    mimeType: 'application/zip',
    buffer
  });
  await expect(page.getByTestId('restore-preview')).toBeVisible();
  await expect(page.getByTestId('restore-preview')).toContainText('E2E 备份项目');

  await page.screenshot({
    path: screenshotPath('25-backup-restore-1440.png'),
    fullPage: false
  });

  await page.getByTestId('confirm-restore-upload').click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId('project-title')).toContainText('E2E 备份项目');
  await expect(page.getByTestId('project-switcher')).toContainText('E2E 备份项目');
});

test('项目页面在 390 视口无横向溢出', async ({ page, request }) => {
  const project = await apiCreateProject(request, 'E2E 移动项目', 'learning');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/projects/${project.id}`);
  await expect(page.getByTestId('project-title')).toHaveText('E2E 移动项目');

  const hasHorizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1
  );
  expect(hasHorizontalOverflow).toBe(false);

  await page.screenshot({
    path: screenshotPath('26-project-mobile-390.png'),
    fullPage: false
  });
});

test('轻量/专业模式切换并持久化', async ({ page, request }) => {
  // Start as an existing compact-navigation user. Fresh professional users see full navigation. Do not reset on reload.
  await page.addInitScript(()=>{if(!sessionStorage.getItem('e2e-mode-seeded')){localStorage.setItem('datapilot.workspaceMode','light');sessionStorage.setItem('e2e-mode-seeded','1')}});
  const project = await apiCreateProject(request, 'E2E 模式项目', 'blank');
  await page.goto(`/projects/${project.id}`);
  await expect(page.getByTestId('project-title')).toHaveText('E2E 模式项目');
  await expect(page.getByRole('complementary',{name:'主导航'}).getByText('数据工程',{exact:true})).toHaveCount(0);
  await expect(page.getByText('项目目录', { exact: true })).toHaveCount(0);
  await expect(page.getByText('我的表格', { exact: true })).toBeVisible();

  await page.getByTestId('mode-toggle').click();
  await expect(page.getByRole('complementary',{name:'主导航'}).getByText('数据工程',{exact:true})).toBeVisible();
  await expect(page.getByText('数据资产', { exact: true })).toBeVisible();
  await page.locator('summary').filter({hasText:'项目详情 · 版本与存储位置'}).click();
  await expect(page.getByText('项目目录', { exact: true })).toBeVisible();

  await page.screenshot({
    path: screenshotPath('27-project-professional-1440.png'),
    fullPage: false
  });

  await page.reload();
  await expect(page.getByRole('complementary',{name:'主导航'}).getByText('数据工程',{exact:true})).toBeVisible();

  await page.getByTestId('mode-toggle').click();
  await expect(page.getByRole('complementary',{name:'主导航'}).getByText('数据工程',{exact:true})).toHaveCount(0);
});
