import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { screenshotPath } from './capture.js';

test.beforeEach(async ({page})=>{
  await page.addInitScript(()=>localStorage.setItem('datapilot.workspaceMode','professional'));
});

async function fixture(request: APIRequestContext, name: string) {
  const project = await request.post('/api/v1/projects', {
    data: { name, templateId: 'blank' }, headers: { 'idempotency-key': randomUUID() }
  });
  expect(project.status()).toBe(201);
  const id: string = (await project.json()).data.id;
  const base = '/api/v1/projects/' + id;
  const source = await request.post(base + '/data-sources', { data: { name: '合成样本' } });
  const sourceId: string = (await source.json()).data.id;
  async function table(file: string, csv: string): Promise<string> {
    const batch = await request.post(base + '/ingest/batches', { data: { sourceId } });
    const url = base + '/ingest/batches/' + (await batch.json()).data.id;
    const upload = await request.post(url + '/files?name=' + file + '.csv', {
      headers: { 'content-type': 'text/csv' }, data: Buffer.from(csv)
    });
    expect(upload.status()).toBe(201);
    const commit = await request.post(url + '/commit', { data: {} });
    expect(commit.status()).toBe(201);
    return (await commit.json()).data.assets[0].assetId;
  }
  const left = await table('agreements', 'code,region,amount,day\nA01,SH,15.00,2026-06-01\nA01,CQ,42.20,2026-06-01\n');
  const right = await table('receipts', 'code,region,paid,day\nA01,SH,3.00,2026-06-02\nA01,CQ,4.20,2026-06-03\n');
  return { id, left, right };
}
async function openDictionary(page: Page, id: string) {
  await page.goto('/projects/' + id);
  await page.locator('#app-navigation').getByRole('link', { name: '知识与关联', exact: true }).click();
  await expect(page.getByRole('heading', { name: '知识与关联' })).toBeVisible();
  await page.getByRole('searchbox', { name: '搜索字典' }).fill('amount');
  await expect(page.getByRole('region', { name: '字段口径' })).toContainText('amount');
}
async function candidate(page: Page, unit: string) {
  await page.getByRole('button', { name: '新增候选' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('字段释义').fill('含税合同金额');
  await dialog.getByLabel('计量单位（可选）').fill(unit);
  await dialog.getByLabel('来源引用').fill('演示字典 · ' + unit);
  await dialog.getByRole('button', { name: '保存候选' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('region', { name: '字段口径' })).toContainText('演示字典 · ' + unit);
}

test('项目字典签认、组合键与时间窗、依赖失效及本地导出', async ({ page, request }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const { id, left, right } = await fixture(request, '知识演示 · 合同与回款');
  await page.setViewportSize({ width: 1440, height: 930 });
  await openDictionary(page, id);
  await candidate(page, '元');
  await candidate(page, '万元');
  await expect(page.getByText('候选口径不一致')).toBeVisible();
  await page.screenshot({ path: screenshotPath('t4-dictionary-conflict.png') });
  await page.getByRole('button', { name: '签认候选 r1 元' }).click();
  await page.getByLabel('签认理由').fill('已核实原合同与付款明细均按元记录');
  await page.getByRole('button', { name: '确认签认' }).click();
  await expect(page.getByText('当前口径', { exact: true })).toBeVisible();
  await page.getByRole('tab', { name: '字段字典' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: '关系核验' })).toHaveAttribute('aria-selected', 'true');
  await page.getByLabel('左表', { exact: true }).selectOption(left);
  await page.getByLabel('右表', { exact: true }).selectOption(right);
  await page.getByLabel('左表关联键 1').selectOption('col_code');
  await page.getByLabel('右表关联键 1').selectOption('col_code');
  await page.getByRole('button', { name: '运行核验' }).click();
  const preview = page.getByTestId('relation-diagnostic');
  await expect(preview).toContainText('有阻断');
  await expect(preview).toContainText('重复键');
  await page.getByRole('button', { name: '加一组' }).click();
  await expect(preview).toHaveCount(0);
  await page.getByLabel('左表关联键 2').selectOption('col_region');
  await page.getByLabel('右表关联键 2').selectOption('col_region');
  await page.getByLabel(/启用日期窗口/).check();
  await page.getByLabel('左表日期', {exact:true}).selectOption('col_day');
  await page.getByLabel('右表日期', {exact:true}).selectOption('col_day');
  await page.getByLabel('最大天数（含）').fill('1');
  await page.getByRole('button', { name: '运行核验' }).click();
  await expect(preview).toContainText('超出时间窗');
  await page.getByLabel('最大天数（含）').fill('3');
  await page.getByText(/绑定签认口径 · 已选/).click();
  await page.getByRole('checkbox', {name:/含税合同金额/}).check();
  await page.getByRole('button', { name: '运行核验' }).click();
  await expect(preview).toContainText('无阻断');
  await expect(preview).toContainText('匹配 2 对');
  await page.screenshot({ path: screenshotPath('t4-relationship-preview.png') });
  await page.getByRole('button', { name: '保存关系候选' }).click();
  await page.getByLabel('关联签认理由').fill('样本按编号与区域联合唯一，回款在合同生效后 3 天内');
  await page.getByRole('button', { name: '确认签认关系' }).click();
  await expect(page.getByText('已签认关联。新版本或口径变更后，请重新核验。')).toBeVisible();
  await page.getByText(/依赖证据 ·/).click();
  await expect(page.getByText('业务关系', { exact: true })).toBeVisible();
  await page.screenshot({ path: screenshotPath('t4-lineage-confirmed.png') });
  await page.getByRole('tab', { name: '字段字典' }).click();
  await candidate(page, '千元');
  await page.locator('.kd-impact').first().click();
  await expect(page.getByText('依赖已变更，以下为历史结果')).toBeVisible();
  await page.getByRole('button', {name:'导出审阅快照'}).click();
  const file = page.waitForEvent('download');
  await page.getByRole('button', {name:'下载 JSON'}).click();
  const report = JSON.parse(await readFile((await (await file).path())!, 'utf8'));
  expect(report.projectId).toBe(id);
  expect(report.relations.items[0].status).toBe('stale');
  expect(report.dictionary.coverage.conflict).toBe(1);
  expect(errors).toEqual([]);
});

test('知识页 320px 窄屏、字段隔离与空项目', async ({ page, request }) => {
  const { id } = await fixture(request, '独立项目 · 字段隔离');
  await openDictionary(page, id);
  await page.setViewportSize({ width: 320, height: 760 });
  await expect(page.getByText('还没有字段释义')).toBeVisible();
  await expect(page.getByText('含税合同金额', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: screenshotPath('t4-mobile-dictionary.png') });
  for (const label of ['字段字典','关系核验','依赖与血缘']) {
    await page.getByRole('tab', { name: label }).click();
    expect(await page.evaluate(() => {
      const main = document.querySelector('main')!;
      return document.documentElement.scrollWidth <= innerWidth && main.scrollWidth <= main.clientWidth + 1;
    })).toBe(true);
  }
  const blank = await request.post('/api/v1/projects', {
    data: {name: '空白知识项目', templateId: 'blank'}, headers: {'idempotency-key': randomUUID()}
  });
  await page.goto('/projects/' + (await blank.json()).data.id + '/knowledge');
  await expect(page.getByText('当前项目还没有可定义的字段')).toBeVisible();
});


test('0.5.1 项目 ZIP 恢复字典签认和已核验关系到新的项目 ID', async ({ request, page }) => {
  const f = await fixture(request, '知识备份与恢复实测');
  const base = '/api/v1/projects/' + f.id;
  async function api(url:string, data?:unknown) {
    const res = data === undefined ? await request.get(url) : await request.post(url,{data:data as Record<string,unknown>});
    expect(res.ok(),await res.text()).toBe(true);
    return (await res.json()).data;
  }
  const left = await api(base+'/assets/'+f.left), right=await api(base+'/assets/'+f.right);
  const key=(asset:{fields: Array<{name:string;stableKey:string}>},n:string)=>asset.fields.find(x=>x.name===n)!.stableKey;
  const scope={assetId:f.left,assetVersionId:left.activeVersionId,fieldKey:key(left,'amount')};
  const c=await api(base+'/knowledge/candidates',{...scope,expectedRevision:0,definition:'合成合同含税金额',unit:'元',sourceRef:'验收词典'});
  const oldCandidate=c.candidates[0].id;
  await api(base+'/knowledge/decisions',{...scope,expectedRevision:1,candidateId:oldCandidate,reason:'已对照样本'});
  const relation=await api(base+'/relationships',{leftAssetId:f.left,rightAssetId:f.right,leftVersionId:left.activeVersionId,
    rightVersionId:right.activeVersionId,leftKeys:[key(left,'code'),key(left,'region')],rightKeys:[key(right,'code'),key(right,'region')],
    cardinality:'1:1',knowledgeIds:[oldCandidate]});
  await api(base+'/relationships/'+relation.id+'/confirm',{reason:'合同与流水组合键已核对'});
  await page.goto('/projects/'+f.id+'/backups');
  await page.getByTestId('create-backup').click();
  const download=page.locator('[data-testid^="backup-row-"]').first().locator('a[download]');
  await expect(download).toBeVisible();
  const zip=await page.request.get((await download.getAttribute('href'))!);
  expect(zip.ok()).toBe(true);
  await page.getByTestId('backup-file-input').setInputFiles({name:'knowledge.zip',mimeType:'application/zip',buffer:await zip.body()});
  await expect(page.getByTestId('restore-preview')).toContainText('2 条知识历史和 1 条关系记录');
  await page.screenshot({path:screenshotPath('051-knowledge-backup-preview.png'),animations:'disabled'});
  await page.getByTestId('confirm-restore-upload').click();
  await expect(page).not.toHaveURL(new RegExp('/projects/'+f.id));
  await expect(page).toHaveURL(/\/projects\/[a-f0-9-]{36}$/);
  const target=new URL(page.url()).pathname;
  const restored=await api('/api/v1'+target+'/relationships');
  expect(restored.items).toHaveLength(1);
  expect(restored.items[0].status).toBe('confirmed');
  expect(restored.items[0].id).not.toBe(relation.id);
  expect(restored.items[0].leftAssetId).not.toBe(f.left);
  const dictionary=await api('/api/v1'+target+'/knowledge');
  const signed=dictionary.items.find((item:{confirmed?:{definition:string}})=>item.confirmed?.definition==='合成合同含税金额');
  expect(signed.decisions).toHaveLength(1);
  expect(signed.confirmed.id).not.toBe(oldCandidate);
  expect(signed.assetId).toBe(restored.items[0].leftAssetId);
});
