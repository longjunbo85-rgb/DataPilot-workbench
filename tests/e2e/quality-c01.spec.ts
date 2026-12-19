import { screenshotPath } from './capture.js';
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';

const HEADER = 'id,warn,block';

async function call<T>(
  request: APIRequestContext,
  url: string,
  method: 'GET' | 'POST' = 'GET',
  data?: unknown,
  headers?: Record<string, string>
): Promise<T> {
  const response = await request.fetch(url, { method, data, headers });
  if (!response.ok()) {
    throw new Error(`${method} ${url} -> ${response.status()}: ${await response.text()}`);
  }
  return ((await response.json()) as { data: T }).data;
}

async function createProject(request: APIRequestContext, name: string): Promise<string> {
  const project = await call<{ id: string }>(request, '/api/v1/projects', 'POST', { name }, {
    'idempotency-key': randomUUID()
  });
  return project.id;
}

async function importRows(
  request: APIRequestContext,
  projectId: string,
  fileName: string,
  content: string
): Promise<{ assetId: string; versionId: string }> {
  const source = await call<{ id: string }>(
    request,
    `/api/v1/projects/${projectId}/data-sources`,
    'POST',
    { name: `C01-${randomUUID().slice(0, 6)}` }
  );
  const batch = await call<{ id: string }>(
    request,
    `/api/v1/projects/${projectId}/ingest/batches`,
    'POST',
    { sourceId: source.id }
  );
  const upload = await request.post(
    `/api/v1/projects/${projectId}/ingest/batches/${batch.id}/files?name=${encodeURIComponent(fileName)}`,
    {
      headers: { 'content-type': 'text/csv' },
      data: Buffer.from(content, 'utf8')
    }
  );
  expect(upload.status()).toBe(201);
  const commit = await call<{ assets: Array<{ assetId: string }> }>(
    request,
    `/api/v1/projects/${projectId}/ingest/batches/${batch.id}/commit`,
    'POST',
    {}
  );
  const assetId = commit.assets[0]!.assetId;
  const asset = await call<{ activeVersionId: string }>(
    request,
    `/api/v1/projects/${projectId}/assets/${assetId}`
  );
  return { assetId, versionId: asset.activeVersionId };
}

async function setupRules(
  request: APIRequestContext,
  projectId: string,
  versionId: string
): Promise<void> {
  const rules = [
    { name: '缺失-警告', fieldKey: 'col_warn', severity: 'warning' },
    { name: '缺失-阻断', fieldKey: 'col_block', severity: 'blocking' }
  ];
  for (const rule of rules) {
    const created = await call<{ id: string; args: { fieldKeys: string[] } }>(
      request,
      `/api/v1/projects/${projectId}/quality/rules`,
      'POST',
      {
        name: rule.name,
        kind: 'not_null',
        severity: rule.severity,
        args: { fieldKeys: [rule.fieldKey] }
      }
    );
    await call(
      request,
      `/api/v1/projects/${projectId}/quality/mappings`,
      'POST',
      { ruleId: created.id, assetVersionId: versionId, fieldKeys: [rule.fieldKey] }
    );
  }
}

async function startAndWaitBatch(
  request: APIRequestContext,
  projectId: string,
  versionId: string
): Promise<{ id: string }> {
  const created = await call<{ id: string; status: string }>(
    request,
    `/api/v1/projects/${projectId}/quality/batches`,
    'POST',
    { assetVersionId: versionId }
  );
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const batch = await call<{ id: string; status: string }>(
      request,
      `/api/v1/projects/${projectId}/quality/batches/${created.id}`
    );
    if (['completed', 'failed', 'cancelled'].includes(batch.status)) {
      return batch;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('batch timeout');
}

test('C01-2 明细截断：页面、列表与详情使用全量阻断并展示覆盖说明', async ({ page, request }) => {
  const projectId = await createProject(request, 'C01 截断页面');
  const rows = [HEADER];
  for (let index = 1; index <= 20001; index += 1) {
    rows.push(index === 20001 ? `R${index},ok,` : `R${index},,ok`);
  }
  const { versionId } = await importRows(
    request,
    projectId,
    'truncated.csv',
    `${rows.join('\n')}\n`
  );
  await setupRules(request, projectId, versionId);
  const batch = await startAndWaitBatch(request, projectId, versionId);
  const batchInfo = await call<{
    counts: { issueCount: number; blockingCount: number; warningCount: number; detail?: { complete: boolean } };
  }>(request, `/api/v1/projects/${projectId}/quality/batches/${batch.id}`);
  expect(batchInfo.counts.issueCount).toBe(20001);
  expect(batchInfo.counts.blockingCount).toBe(1);
  expect(batchInfo.counts.warningCount).toBe(20000);
  expect(batchInfo.counts.detail?.complete).toBe(false);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/projects/${projectId}/quality`);
  await expect(page.getByRole('heading', { name: '数据质量治理', level: 1 })).toBeVisible();
  await expect(page.getByText('异常明细只保留一部分')).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId('blocking-count')).toContainText('1');
  await page.screenshot({ path: screenshotPath('c01-truncated-overview-1440.png') });

  await page.getByTestId('quality-tab-issues').click();
  await expect(page.getByText('当前批次异常明细不完整')).toBeVisible();
  await expect(page.getByTestId('issue-table')).toBeVisible();
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.screenshot({ path: screenshotPath('c01-truncated-issues-1366.png') });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('quality-tab-overview').click();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1
  );
  expect(overflow).toBe(false);
  await page.screenshot({ path: screenshotPath('c01-truncated-overview-390.png') });
});

test('C01-3 界面默认动作：未知值与空值去重后仍为两行，疑似重复只提示', async ({ page, request }) => {
  const projectId = await createProject(request, 'C01 默认动作页面');
  await importRows(request, projectId, 'unknown-empty.csv', 'code,amount\n001,未知\n001,\n');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/projects/${projectId}/quality`);
  await page.getByTestId('quality-tab-cleaning').click();
  await page.getByTestId('remove-duplicates').check();
  await page.getByTestId('preview-cleaning').click();
  await expect(page.getByTestId('cleaning-preview')).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId('preview-row-count')).toContainText('2');
  await expect(page.getByTestId('preview-duplicates')).toContainText('0');
  await expect(page.getByTestId('preview-suspected')).toContainText('0');
  await expect(page.getByTestId('cleaning-preview')).toContainText('标准化后相同，保留不删除');
  await page.screenshot({ path: screenshotPath('c01-default-cleaning-1440.png') });
  await page.getByTestId('execute-cleaning').click();
  await expect(page.getByTestId('recheck-panel')).toContainText('治理后记录2');
  await page.getByTestId('quality-tab-export').click();
  const url = await page.getByRole('link',{name:'治理后 CSV'}).getAttribute('href');
  const file = await request.get(url!);
  expect(file.ok()).toBeTruthy();
  expect(await file.text()).toMatch(/001,未知\r?\n001,\r?\n/);
});

test('多表核对 · 工程资产、错误拦截、复核与重载',async({page,request})=>{
 const id=await createProject(request,'核对项目');
 const inputs=['id\nA\nB','id,owner,amount,date\nX,A,90,2026-06-01\nY,A,60,2026-06-02','id,contract,amount,date\nP,X,10,2026-06-03\nQ,X,40,2026-06-04'];
 const ids=[];
 for(const [i,data] of inputs.entries())ids.push(await importRows(request,id,'data'+i+'.csv',data+'\n'));
 const wrongProject=await createProject(request,'其他项目');
 const v=ids[0]!;
 expect((await request.get('/api/v1/ledger/snapshot/'+wrongProject+'/'+v.assetId+'/'+v.versionId)).ok()).toBeFalsy();
 await page.goto('/ledger.html');
 const click=async(a:string)=>page.locator('[data-a="'+a+'"]:visible').last().click();
 await expect(page.locator('#engine')).toContainText('SQLite');
 await expect(page.locator('.metrics')).toContainText('250.00');
 await click('sql');
 await expect(page.locator('pre')).toContainText('LEFT JOIN');
 await page.keyboard.press('Escape');
 await click('repair');await click('fix');
 await expect(page.locator('.inset')).toContainText('核对通过');
 await page.reload();
 await expect(page.locator('.inset')).toContainText('核对通过');
 await click('save'); const download=page.waitForEvent('download');
 await click('download');expect((await download).suggestedFilename()).toContain('核验成果');
 await click('import');await click('projects');
 await page.selectOption('#project',id);
 for(const [i,item] of ids.entries()){
  const box=page.locator('#asset'+i);
  await expect(box).toBeVisible();
  await box.selectOption({label:'data'+i});
 }
 await click('map');await page.selectOption('#unit','元');
 await page.fill('#decision','按合成字典');await page.selectOption('#importPeriod','6');await page.check('#confirmMap');await click('accept');
 await expect(page.locator('.metrics')).toContainText('240.00');
 await click('locate');await expect(page.locator('#body')).toContainText('分片');
 await click('repair');await click('fix');
 await expect(page.locator('.metrics')).toContainText('150.00');
 await expect(page.locator('.inset')).toContainText('核对通过');
});
