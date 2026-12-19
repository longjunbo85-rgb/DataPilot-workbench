import type { BrowserContext } from '@playwright/test';

/** Seed only the original professional route tests, not every browser test.
 * Initial context is fresh; a subsequent chosen mode must survive navigation. */
export async function seedProfessional(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1') return;
    const key = 'datapilot.workspaceMode';
    if (localStorage.getItem(key) === null) localStorage.setItem(key, 'professional');
  });
}
