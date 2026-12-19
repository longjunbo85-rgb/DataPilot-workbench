import { expect, test, type APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { screenshotPath } from './capture.js';

async function project(request: APIRequestContext, name: string): Promise<string> {
  const response = await request.post('/api/v1/projects', {
    data: { name, templateId: 'blank' },
    headers: { 'idempotency-key': randomUUID() }
  });
  expect(response.status()).toBe(201);
  return (await response.json()).data.id;
}

test('快速切换 · 立即回车只打开新关键词命中的项目，Esc 清词并返回触发点', async ({ page, request }) => {
  const first = await project(request, '星桥采购明细');
  const target = await project(request, '秋水财务复核');
  await page.goto('/projects/' + first);
  await expect(page.getByTestId('project-title')).toHaveText('星桥采购明细');
  await page.keyboard.press('Control+k');
  const search = page.getByTestId('switcher-search');
  await expect(search).toBeFocused();
  await search.fill('不存在的项目名称');
  await expect(page.getByTestId('project-switcher-menu')).toContainText('没有匹配的项目');
  await search.press('Escape');
  await expect(search).toHaveValue('');
  await search.press('ArrowDown');
  await expect(page.locator('.switcher-item').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('project-switcher')).toBeFocused();
  await page.keyboard.press('Control+k');
  await search.fill('秋水财务');
  await search.press('Enter');
  await expect(page).toHaveURL(new RegExp('/projects/' + target + '$'));
  await expect(page.getByTestId('project-title')).toHaveText('秋水财务复核');
});

test('工作台 · 后退保留筛选与排序；搜索词不进入地址栏', async ({ page, request }) => {
  const id = await project(request, '江岸客户档案');
  await page.goto('/professional');
  await page.getByTestId('status-filter-all').click();
  await page.getByTestId('project-sort').selectOption('name');
  const field = page.getByTestId('project-search');
  await field.fill('江岸');
  await field.press('Enter');
  await expect(page.locator('.list-summary')).toContainText('搜索“江岸”');
  await expect(page).toHaveURL(/\/professional$/);
  await page.getByTestId('project-row-' + id).click();
  await expect(page.getByTestId('project-title')).toHaveText('江岸客户档案');
  await page.goBack();
  await expect(field).toHaveValue('江岸');
  await expect(page.getByTestId('status-filter-all')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('project-sort')).toHaveValue('name');
  await field.press('Escape');
  await expect(field).toHaveValue('');
  await expect(field).toBeFocused();
});

test('新建项目 · 自动聚焦、空格拦截、模板方向键、关闭后焦点恢复', async ({ page }) => {
  await page.goto('/professional');
  const trigger = page.getByTestId('create-project-button');
  await trigger.click();
  await expect(page.getByTestId('project-name-input')).toBeFocused();
  await page.getByTestId('project-name-input').fill('    ');
  await expect(page.getByTestId('submit-create-project')).toBeDisabled();
  await expect(page.getByText('项目名称不能全是空格')).toBeVisible();
  await page.getByTestId('template-blank').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.template-card').nth(1)).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Control+k');
  await expect(page.getByTestId('project-switcher-menu')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});

test('窄屏 · 两种抽屉聚焦与退出，切换器在 320 像素可见且不裁切', async ({ page, request }) => {
  await project(request, '云岭年度应收账款分地区复核和风险预测分析月度数据');
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/professional');
  const nav = page.getByRole('button', { name: '打开主导航' });
  await nav.click();
  await expect(page.getByRole('button', { name: '关闭主导航' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(nav).toBeFocused();
  await expect(page.locator('#app-navigation')).toHaveAttribute('inert', '');
  const ai = page.getByRole('button', { name: '切换 AI 面板' });
  await ai.click();
  await expect(page.getByRole('button', { name: '关闭 AI 面板' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(ai).toBeFocused();
  await page.getByTestId('project-switcher').click();
  await expect(page.locator('.switcher-item').first()).toBeVisible();
  await expect(page.getByTestId('switcher-create-project')).toBeInViewport({ ratio: 0.99 });
  const popup = page.getByTestId('project-switcher-menu');
  await expect(popup).toBeInViewport({ ratio: 0.99 });
  await page.screenshot({ path: screenshotPath('ux-switcher-320.png'), animations: 'disabled' });
});

test('数据资产 · 回车建数据源，检索不反复刷新来源，清除空结果恢复导入', async ({ page, request }) => {
  const id = await project(request, '渝中物流订单');
  let sourceReads = 0;
  page.on('request', (req) => {
    if (req.method() === 'GET' && req.url().endsWith('/data-sources')) sourceReads++;
  });
  await page.goto('/projects/' + id + '/assets');
  await page.getByRole('button', { name: '新建数据源' }).click();
  const name = page.getByTestId('source-name');
  await expect(name).toBeFocused();
  await name.fill('订单明细');
  await name.press('Enter');
  await expect(page.getByRole('button', { name: /订单明细/ })).toHaveAttribute('aria-pressed','true');
  const baseline = sourceReads;
  await page.getByTestId('asset-search').fill('待补充');
  await expect(page.getByText('没有匹配的逻辑表')).toBeVisible();
  expect(sourceReads).toBe(baseline);
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(page.getByTestId('asset-search')).toHaveValue('');
  await expect(page.getByRole('link', { name: '开始导入' })).toBeVisible();
});

test('数据资产 · 实际导入 CSV 后横向标签键盘操作与数据治理视图保持一致', async ({ page, request }) => {
  const id = await project(request, '南岸销售流水');
  const source = await request.post('/api/v1/projects/' + id + '/data-sources', {data: {name:'销售明细'}});
  expect(source.status()).toBe(201);
  await page.goto('/projects/' + id + '/assets/import');
  await expect(page.getByTestId('ingest-source-select')).toHaveValue(/.+/);
  await page.getByTestId('ingest-file-input').setInputFiles({
    name: 'sales.csv', mimeType: 'text/csv', buffer: Buffer.from('id,amount\n001,123.45\n002,28.30\n')
  });
  await page.getByTestId('group-name-0').fill('sales_workflow');
  await page.getByTestId('commit-ingest').click();
  await page.getByRole('link', { name: /查看资产/ }).click();
  await expect(page.getByTestId('preview-table')).toContainText('001');
  await page.getByTestId('asset-tab-preview').press('ArrowRight');
  await expect(page.getByTestId('asset-tab-fields')).toHaveAttribute('aria-selected','true');
  await page.getByTestId('asset-tab-fields').press('End');
  await expect(page.getByTestId('asset-tab-rejects')).toHaveAttribute('aria-selected','true');
  await page.getByTestId('asset-tab-rejects').press('Home');
  await expect(page.getByTestId('preview-table')).toContainText('123.45');
  await page.goto('/projects/' + id + '/quality');
  await page.getByTestId('quality-tab-overview').press('ArrowRight');
  await expect(page.getByRole('tab').nth(1)).toHaveAttribute('aria-selected','true');
});


test('项目概览直达可用功能，窄屏保留连接状态', async ({ page, request }) => {
  const id = await project(request, '概览直达回归');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/projects/' + id);
  const config = page.getByRole('region', { name: '全部工具' });
  await expect(page.getByTestId('api-status')).toBeVisible();
  await expect(page.locator('.status-mono').first()).toBeHidden();
  await config.getByRole('link', { name: '数据资产接入' }).click();
  await expect(page.getByRole('heading', { name: '数据资产中心' })).toBeVisible();
  await page.goBack();
  await config.getByRole('link', { name: '质量治理' }).click();
  await expect(page.getByRole('heading', { name: '数据质量治理' })).toBeVisible();
});
