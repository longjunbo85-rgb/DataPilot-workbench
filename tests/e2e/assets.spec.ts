import { screenshotPath } from './capture.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';

function fixturePath(name: string): string {
  return path.join(path.dirname(screenshotPath('assets-fixtures-sentinel.png')), 'fixtures', name);
}

const A01_HEADER = 'biz_key,code,date,amount,qty,email';
const A01_ROWS = [
  'K1,001,2026-06-01,10.00,1,a@example.test',
  'K1,001,2026-06-01,10.00,1,a@example.test',
  'K2,001,2026-02-30,10.00,1,a@example.test',
  'K2,001,2026-06-01,未知,1,a@example.test',
  'K3,001,2026-06-01,-1.00,1,a@example.test',
  'K4,001,2026-06-01,10.00,abc,a@example.test',
  'K5,001,2026-06-01,10.00,1,x',
  'K6,001,2026-06-01,10.00,1,NULL'
];

function writeCsv(name: string, content: string): string {
  const target = fixturePath(name);
  mkdirSync(path.dirname(target), { recursive: true });

  writeFileSync(target, content, 'utf8');
  return target;
}

async function createProject(request: APIRequestContext, name: string): Promise<string> {
  const response = await request.post('/api/v1/projects', {
    headers: { 'idempotency-key': randomUUID() },
    data: { name, templateId: 'blank' }
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { data: { id: string } }).data.id;
}

async function createSource(request: APIRequestContext, projectId: string, name: string): Promise<void> {
  const response = await request.post(`/api/v1/projects/${projectId}/data-sources`, {
    data: { name }
  });
  expect(response.status()).toBe(201);
}

test.beforeAll(() => {
  writeCsv('a01.csv', `${[A01_HEADER, ...A01_ROWS].join('\n')}\n`);
  writeCsv('orders_part1of3.csv', `${A01_HEADER}\n${A01_ROWS[0]}\n`);
  writeCsv('orders_part2of3.csv', `${A01_HEADER}\n${A01_ROWS[2]}\n`);
  writeCsv('sales_part1.csv', `${A01_HEADER}\n${A01_ROWS[0]}\n`);
  writeCsv('sales_part2.csv', `${A01_HEADER}\n${A01_ROWS[2]}\n`);
});

test('数据资产：从空状态完成 CSV 导入、预览与剖析', async ({ page, request }) => {
  const projectId = await createProject(request, 'E2E 资产项目');
  await createSource(request, projectId, 'E2E 本地文件');

  await page.goto(`/projects/${projectId}/assets`);
  await expect(page.getByRole('heading', { name: '数据资产中心', level: 1 })).toBeVisible();
  await expect(page.getByText('还没有数据资产')).toBeVisible();
  await page.screenshot({ path: screenshotPath('28-assets-empty-1440.png'), fullPage: false });

  await page.getByRole('link', { name: '开始导入' }).click();
  await expect(page.getByRole('heading', { name: '导入数据文件', level: 1 })).toBeVisible();
  await expect(page.getByTestId('ingest-source-select')).toHaveValue(/.+/);

  await page.getByTestId('ingest-file-input').setInputFiles(fixturePath('a01.csv'));
  await expect(page.getByTestId('upload-list')).toContainText('已上传');
  await expect(page.getByTestId('group-list')).toBeVisible();
  await expect(page.getByTestId('group-0')).toContainText('完整性未知');

  await page.getByTestId('group-name-0').fill('e2e_sales');
  await page.getByTestId('commit-ingest').click();
  await expect(page.getByText('已发布 1 个数据资产')).toBeVisible();
  await page.screenshot({ path: screenshotPath('29-ingest-result-1440.png'), fullPage: false });

  await page.getByRole('link', { name: /查看资产/ }).click();
  await expect(page.getByTestId('asset-title')).toHaveText('e2e_sales');
  await expect(page.getByTestId('preview-table')).toContainText('001');
  await expect(page.getByTestId('preview-table')).toContainText('10.00');
  await expect(page.getByTestId('preview-table')).toContainText('2026-02-30');
  await page.screenshot({ path: screenshotPath('30-asset-detail-1440.png'), fullPage: false });

  await page.getByTestId('asset-tab-profile').click();
  await expect(page.getByText('全量扫描').first()).toBeVisible();
  await page.screenshot({ path: screenshotPath('31-asset-profile-1440.png'), fullPage: false });

  await page.getByTestId('asset-tab-fields').click();
  await expect(page.getByRole('cell', { name: 'col_amount', exact: true })).toBeVisible();
  await page.screenshot({ path: screenshotPath('32-asset-fields-1440.png'), fullPage: false });
});

test('数据资产：缺少分片时阻断导入，取消后不产生资产', async ({ page, request }) => {
  const projectId = await createProject(request, 'E2E 缺片项目');
  await createSource(request, projectId, 'E2E 分片文件');
  await page.goto(`/projects/${projectId}/assets/import`);
  await expect(page.getByRole('heading', { name: '导入数据文件', level: 1 })).toBeVisible();

  await page
    .getByTestId('ingest-file-input')
    .setInputFiles([
      fixturePath('orders_part1of3.csv'),
      fixturePath('orders_part2of3.csv')
    ]);
  await expect(page.getByTestId('group-list')).toBeVisible();
  await expect(page.getByTestId('group-0')).toContainText('缺片 3');
  await expect(page.getByTestId('commit-ingest')).toBeDisabled();
  await page.screenshot({ path: screenshotPath('33-ingest-missing-shard-1440.png'), fullPage: false });

  await page.getByRole('button', { name: '取消批次' }).click();
  await expect(page.getByTestId('group-list')).toHaveCount(0);
  const assets = await request.get(`/api/v1/projects/${projectId}/assets`);
  const body = (await assets.json()) as { data: { items: unknown[] } };
  expect(body.data.items).toHaveLength(0);
});

test('数据资产：Excel 多工作表拆分为两个逻辑表', async ({ page, request }) => {
  const projectId = await createProject(request, 'E2E Excel 项目');
  await createSource(request, projectId, 'E2E Excel 文件');
  await page.goto(`/projects/${projectId}/assets/import`);
  await page
    .getByTestId('ingest-file-input')
    .setInputFiles(path.resolve('fixtures', 'synthetic', 'excel', 'multi_sheet.xlsx'));
  await expect(page.getByTestId('group-list')).toBeVisible();
  await expect(page.getByTestId('group-0')).toBeVisible();
  await expect(page.getByTestId('group-1')).toBeVisible();
  await page.getByTestId('group-name-0').fill('customers');
  await page.getByTestId('group-name-1').fill('orders');
  await page.getByTestId('commit-ingest').click();
  await expect(page.getByText('已发布 2 个数据资产')).toBeVisible();
  await page.getByRole('button', { name: '返回资产中心' }).click();
  await expect(page.getByTestId('asset-table')).toContainText('customers');
  await expect(page.getByTestId('asset-table')).toContainText('orders');
});

test('数据资产页面在 390 宽度下无横向溢出', async ({ page, request }) => {
  const projectId = await createProject(request, 'E2E 资产移动项目');
  await createSource(request, projectId, '移动文件');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/projects/${projectId}/assets`);
  await expect(page.getByRole('heading', { name: '数据资产中心', level: 1 })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1
  );
  expect(overflow).toBe(false);
  await page.screenshot({ path: screenshotPath('34-assets-mobile-390.png'), fullPage: false });
});
