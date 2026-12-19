import { randomUUID } from 'node:crypto';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { screenshotPath } from './capture.js';

async function workspace(request: APIRequestContext) {
  const project = await request.post('/api/v1/projects', {
    data: { name: '只读试算 ' + randomUUID().slice(0, 8), templateId: 'blank' },
    headers: { 'idempotency-key': randomUUID() }
  });
  expect(project.status()).toBe(201);
  const id = (await project.json()).data.id;
  const root = '/projects/' + id;
  const source = await request.post('/api/v1' + root + '/data-sources', { data: { name: '试算用合成数据' } });
  expect(source.status()).toBe(201);
  return root;
}

async function upload(page: Page, root: string, name: string, csv: string) {
  await page.goto(root + '/assets/import');
  await expect(page.getByTestId('ingest-source-select')).toHaveValue(/.+/);
  await page.getByTestId('ingest-file-input').setInputFiles({
    name: name + '.csv', mimeType: 'text/csv', buffer: Buffer.from(csv)
  });
  await page.getByTestId('group-name-0').fill(name);
  await page.getByTestId('commit-ingest').click();
  await expect(page.getByText('已发布 1 个数据资产')).toBeVisible();
}

test('SQL 试算：从源表到实际行坐标，精确保留文本和绑定参数', async ({ request, page }) => {
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  const root = await workspace(request);
  await page.goto(root + '/sql');
  await expect(page.getByText('还没有可试算的逻辑表')).toBeVisible();
  await upload(page, root, '门店回款', 'id,region,amount\n001,南岸,15.00\n002,渝中,120.90\n003,江北,100.10\n');
  await page.goto(root + '/sql');
  const editor = page.getByTestId('sql-editor');
  const result = page.getByTestId('sql-results');
  await expect(editor).toHaveValue('SELECT * FROM input LIMIT 50');
  await editor.press('Control+Enter');
  await expect(result).toContainText('120.90');
  await expect(result).toContainText('001');
  await expect(result.getByRole('row')).toHaveCount(4);
  await page.screenshot({ path: screenshotPath('t5-sql-desktop.png'), animations: 'disabled' });
  await page.getByRole('button', { name: '等值筛选' }).click();
  const param = page.getByRole('textbox', { name: '参数 1' });
  await expect(param).toBeFocused();
  await expect(result).toHaveCount(0);
  await param.fill('002');
  await page.getByTestId('sql-run').click();
  await expect(result.getByRole('row')).toHaveCount(2);
  await expect(result).toContainText('渝中');
  await expect(result).not.toContainText('江北');
  await result.getByText('执行依据与字段血缘').click();
  await expect(page.getByTestId('sql-evidence')).toContainText('col_id');
  await result.getByRole('button', { name: '查看分片 1 第 3 行' }).click();
  const source = page.getByTestId('sql-source-row');
  await expect(source).toContainText('002');
  await expect(source).toContainText('120.90');
  await page.keyboard.press('Escape');
  await expect(source).toHaveCount(0);
  await editor.fill('SELECT col_id FROM input\nORDER BY col_id DESC LIMIT 1');
  await editor.press('Control+Enter');
  await expect(result.getByRole('cell',{name:'003',exact:true})).toBeVisible();
  await expect(result).toContainText('仅显示部分结果');
  await editor.fill('SELECT\ncol_undecided FROM input');
  await page.getByTestId('sql-run').click();
  await expect(page.getByRole('alert')).toContainText('试算未通过');
  await page.getByRole('button', { name: '定位到第 2 行，第 1 列' }).click();
  await expect(editor).toBeFocused();
  expect(await editor.evaluate((node: HTMLTextAreaElement) => node.selectionStart)).toBe(7);
  await page.getByRole('button', { name: '重置', exact: true }).click();
  await page.getByRole('button', { name: '插入字段 id', exact: true }).click();
  await expect(editor).toHaveValue('SELECT "col_id" FROM input LIMIT 50');
  await editor.press('Control+Enter');
  await expect(result).toContainText('001');
  expect(errors).toEqual([]);
});

test('SQL 试算：小屏明暗显示、分页回源和停止等待不串页', async ({ request, page }) => {
  const root = await workspace(request);
  const csv = 'id,amount\n' + Array.from({length: 28}, (_, i) =>
    String(i + 1).padStart(4, '0') + ',' + (i + 1) + '.10').join('\n') + '\n';
  await upload(page, root, '南山流水', csv);
  await page.setViewportSize({width: 320, height: 844});
  await page.goto(root + '/sql');
  const run = page.getByTestId('sql-run');
  const result = page.getByTestId('sql-results');
  await run.click();
  await expect(result.getByRole('row')).toHaveCount(26);
  await result.getByRole('button', {name: '下一页'}).click();
  await expect(result.getByRole('row')).toHaveCount(4);
  await result.getByRole('button', {name: '查看分片 1 第 29 行'}).click();
  await expect(page.getByTestId('sql-source-row')).toContainText('0028');
  await page.keyboard.press('Escape');
  await page.evaluate(() => document.documentElement.setAttribute('data-theme','dark'));
  for (const width of [320, 390, 960]) {
    await page.setViewportSize({width, height: 844});
    const fit = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('.workspace-scroll')!;
      return box.scrollWidth <= box.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
    });
    expect(fit).toBe(true);
    if (width === 390) {
      await page.evaluate(() => document.querySelector('.workspace-scroll')?.scrollTo(0,0));
      await page.screenshot({ path: screenshotPath('t5-sql-mobile-dark.png'), animations: 'disabled' });
    }
  }
  // Hold a real server response: the old result must not reappear after cancellation.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const requestSeen = new Promise<void>(resolve => { started = resolve; });
  await page.route('**/sql/pilots', async route => {
    const response = await route.fetch();
    started();
    await gate;
    await route.fulfill({ response }).catch(() => undefined);
  }, {times: 1});
  try {
    await run.click();
    await requestSeen;
    await page.getByRole('button', {name: '停止等待'}).click();
    await expect(page.getByText('已停止等待本次结果')).toBeVisible();
    await expect(result).toHaveCount(0);
  } finally {
    release();
  }
  await page.getByTestId('sql-editor').fill('SELECT col_id FROM input LIMIT 1');
  await run.click();
  await expect(result.getByRole('row')).toHaveCount(2);
});


test('SQL 本地草稿和成功历史可重载，不保存绑定参数', async ({ request, page }) => {
  const root = await workspace(request);
  await upload(page, root, '草稿样本', 'id,name\n001,合成一\n002,合成二\n');
  await page.goto(root + '/sql');
  const editor = page.getByTestId('sql-editor');
  const query = 'SELECT * FROM input WHERE "col_id" = ? LIMIT 10';
  await editor.fill(query);
  const param = page.getByRole('textbox', { name: '参数 1' });
  await param.fill('002');
  await page.getByTestId('sql-run').click();
  await expect(page.getByTestId('sql-results')).toContainText('合成二');
  const shelf = page.locator('.dp-query-shelf');
  await shelf.locator('summary').click();
  await shelf.getByLabel('草稿名称').fill('主体核对草稿');
  await shelf.getByRole('button', { name: '保存草稿' }).click();
  await expect(shelf.getByRole('status')).toContainText('已保存草稿');
  await page.reload();
  await shelf.locator('summary').click();
  await expect(shelf.locator('optgroup[label="成功查询"] option')).toHaveCount(1);
  await shelf.getByLabel('选择查询').selectOption({ label: '主体核对草稿' });
  await shelf.getByRole('button', { name: '载入编辑器' }).click();
  await expect(editor).toHaveValue(query);
  await expect(param).toHaveValue('');
});
