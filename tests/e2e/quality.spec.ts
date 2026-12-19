import { screenshotPath } from './capture.js';
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';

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

async function createProject(request: APIRequestContext, name: string): Promise<string> {
  const response = await request.post('/api/v1/projects', {
    headers: { 'idempotency-key': randomUUID() },
    data: { name, templateId: 'blank' }
  });
  expect(response.status()).toBe(201);
  return ((await response.json()) as { data: { id: string } }).data.id;
}

async function importA01(request: APIRequestContext, projectId: string): Promise<{
  assetId: string;
  versionId: string;
}> {
  const source = await request.post(`/api/v1/projects/${projectId}/data-sources`, {
    data: { name: '治理样本' }
  });
  const sourceId = ((await source.json()) as { data: { id: string } }).data.id;
  const batch = await request.post(`/api/v1/projects/${projectId}/ingest/batches`, {
    data: { sourceId }
  });
  const batchId = ((await batch.json()) as { data: { id: string } }).data.id;
  const upload = await request.post(
    `/api/v1/projects/${projectId}/ingest/batches/${batchId}/files?name=a01.csv`,
    {
      headers: { 'content-type': 'text/csv' },
      data: Buffer.from(`${[A01_HEADER, ...A01_ROWS].join('\n')}\n`, 'utf8')
    }
  );
  expect(upload.status()).toBe(201);
  const commit = await request.post(
    `/api/v1/projects/${projectId}/ingest/batches/${batchId}/commit`,
    { data: {} }
  );
  expect(commit.status()).toBe(201);
  const assetId = ((await commit.json()) as { data: { assets: Array<{ assetId: string; versionId: string }> } })
    .data.assets[0]!.assetId;
  const asset = await request.get(`/api/v1/projects/${projectId}/assets/${assetId}`);
  const versionId = ((await asset.json()) as { data: { activeVersionId: string } }).data.activeVersionId;
  return { assetId, versionId };
}

async function createRules(request: APIRequestContext, projectId: string, versionId: string): Promise<void> {
  const rules = [
    {
      name: '邮箱非空',
      kind: 'not_null',
      severity: 'blocking',
      args: { fieldKeys: ['col_email'] }
    },
    {
      name: '完全重复记录',
      kind: 'exact_duplicate',
      severity: 'blocking',
      args: { fieldKeys: [], keyFields: ['col_biz_key'] }
    },
    {
      name: '同键不同内容',
      kind: 'conflicting_key',
      severity: 'blocking',
      args: { fieldKeys: [], keyFields: ['col_biz_key'] }
    }
  ];
  for (const rule of rules) {
    const created = await request.post(`/api/v1/projects/${projectId}/quality/rules`, {
      data: rule
    });
    expect(created.status()).toBe(201);
    const ruleId = ((await created.json()) as { data: { id: string } }).data.id;
    const mapped = await request.post(`/api/v1/projects/${projectId}/quality/mappings`, {
      data: { ruleId, assetVersionId: versionId, fieldKeys: rule.args.fieldKeys }
    });
    expect(mapped.status()).toBe(201);
  }
}

test('质量治理：检测、异常回源、清洗复检与成果导出', async ({ page, request }) => {
  const projectId = await createProject(request, 'E2E 治理项目');
  const { versionId } = await importA01(request, projectId);
  await createRules(request, projectId, versionId);

  await page.goto(`/projects/${projectId}/quality`);
  await expect(page.getByRole('heading', { name: '数据质量治理', level: 1 })).toBeVisible();
  await expect(page.getByTestId('quality-asset-select')).toHaveValue(/.+/);

  await page.getByTestId('start-detection').click();
  await expect(page.getByTestId('score-overall')).toContainText('总体评分', { timeout: 20000 });
  await expect(page.getByTestId('blocking-count')).toContainText('4');
  await page.screenshot({ path: screenshotPath('35-quality-overview-1440.png'), fullPage: false });

  await page.getByTestId('quality-tab-issues').click();
  await expect(page.getByTestId('issue-table')).toBeVisible();
  await expect(page.getByTestId('issue-table')).toContainText('MISSING_VALUE');
  await page.getByTestId('issue-table').locator('tbody tr').first().click();
  await expect(page.getByRole('dialog').getByText('原始记录定位')).toBeVisible();
  await expect(page.getByRole('dialog')).toContainText('业务主键');
  await page.screenshot({ path: screenshotPath('36-quality-issues-1440.png'), fullPage: false });
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();

  await page.getByTestId('quality-tab-cleaning').click();
  await page.getByTestId('remove-duplicates').check();
  await page.getByPlaceholder('例如 col_biz_key').fill('col_biz_key');
  await page.getByTestId('preview-cleaning').click();
  await expect(page.getByTestId('cleaning-preview')).toContainText('重复记录');
  await expect(page.getByTestId('cleaning-preview')).toContainText('同键不同内容，已保留待复核');
  await page.screenshot({ path: screenshotPath('37-quality-cleaning-preview-1440.png'), fullPage: false });
  await page.getByTestId('execute-cleaning').click();
  await expect(page.getByTestId('recheck-panel')).toContainText('差额 0', { timeout: 20000 });
  await expect(page.getByTestId('recheck-panel')).toContainText('系统移除');
  await page.screenshot({ path: screenshotPath('38-quality-recheck-1440.png'), fullPage: false });

  await page.getByTestId('quality-tab-export').click();
  await expect(page.getByRole('link', { name: '治理后 CSV' })).toBeVisible();
  await expect(page.getByRole('link', { name: '治理报告 HTML' })).toBeVisible();
  const href = await page.getByRole('link', { name: '治理报告 HTML' }).getAttribute('href');
  expect(href).toBeTruthy();
  const report = await request.get(href!);
  expect(report.status()).toBe(200);
  expect(await report.text()).toContain('数据治理报告');
  await page.screenshot({ path: screenshotPath('39-quality-export-1440.png'), fullPage: false });
});

test('质量治理页面在 390 宽度下无横向溢出', async ({ page, request }) => {
  const projectId = await createProject(request, 'E2E 治理移动项目');
  await importA01(request, projectId);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/projects/${projectId}/quality`);
  await expect(page.getByRole('heading', { name: '数据质量治理', level: 1 })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1
  );
  expect(overflow).toBe(false);
  await page.screenshot({ path: screenshotPath('40-quality-mobile-390.png'), fullPage: false });
});
