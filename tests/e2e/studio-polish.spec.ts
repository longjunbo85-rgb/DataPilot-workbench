import { expect, test } from '@playwright/test';
import { screenshotPath } from './capture.js';

// The original labelled shortcuts and original header belong to the professional workbench.
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => localStorage.setItem('datapilot.workspaceMode', 'professional'));
});

const scopedFiles = [
  ['subjects.csv', 'id\nA\n'],
  ['contracts.csv', 'id,owner,amount,date\nC1,A,17.35,2026-06-01\n'],
  ['receipts.csv', 'id,contract,amount,date\nP1,C1,2,2026-06-05\n']
] as const;

test('双入口可互返，键盘修复与实际 SQLite 复算不变', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/professional');
  await page.getByRole('main').getByRole('link', { name: '多表核对实验室' }).click();
  await expect(page).toHaveURL(/\/ledger\.html$/);
  await expect(page.getByRole('heading', { name: '合同回款核对' })).toBeVisible();
  await expect(page.locator('#engine')).toHaveText('本地 SQLite');
  await expect(page.locator('.metrics')).toContainText('250.00');
  await page.screenshot({ path: screenshotPath('ui-ledger-desktop.png'), animations: 'disabled' });
  const locate = page.locator('[data-a="locate"]');
  await locate.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(locate).toBeFocused();
  await page.locator('main [data-a="repair"]').click();
  await page.locator('[data-a="fix"]').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('核对通过', { exact: true })).toBeVisible();
  await expect(page.locator('.compare')).toContainText('33.33%');
  await page.getByRole('link', { name: '项目工作台' }).click();
  await expect(page).toHaveURL(/\/professional$/);
  await expect(page.getByRole('heading', { name: '项目工作台', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test('390px 从真实核对入口导入三份 CSV，映射并再次打开报告', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/ledger.html');
  await expect(page.locator('.metrics')).toBeVisible();
  const noOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(await noOverflow()).toBe(true);
  await page.screenshot({ path: screenshotPath('ui-ledger-mobile.png'), animations: 'disabled', fullPage: true });
  await page.locator('[data-a="import"]').click();
  const dialog = page.getByRole('dialog');
  for (const [i, [name, data]] of scopedFiles.entries()) {
    await dialog.locator('#file' + i).setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(data) });
  }
  await dialog.locator('[data-a="map"]').click();
  await dialog.locator('#unit').selectOption('元');
  await dialog.locator('#decision').fill('合成案例，仅用于验证界面');
  await dialog.locator('#importPeriod').selectOption('6');
  await dialog.locator('#confirmMap').check();
  await dialog.locator('[data-a="accept"]').click();
  await expect(page.getByText('导入快照', { exact: true })).toBeVisible();
  await expect(page.locator('.metrics')).toContainText('17.35');
  expect(await noOverflow()).toBe(true);
  await page.locator('[data-a="save"]').first().click();
  await expect(dialog).toBeVisible();
  const download = page.waitForEvent('download');
  await dialog.locator('[data-a="download"]').click();
  const downloaded = await download;
  const recomputed = page.waitForResponse(response => response.url().endsWith('/api/v1/ledger/run') && response.ok());
  await page.locator('#restore').setInputFiles((await downloaded.path())!);
  await page.locator('[data-a="leave-replaceRestored"]').click();
  await recomputed;
  await expect(page.getByText('导入快照', { exact: true })).toBeVisible();
  await expect(page.locator('.metrics')).toContainText('17.35');
  expect(errors).toEqual([]);
});
