import {verificationRoot} from './scripts/check-root.mjs';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

const isolated = verificationRoot('browser');
process.env.DP_ISOLATED_ROOT = path.join(isolated,'data');
process.env.DP_CAPTURE_ROOT = path.join(isolated,'screens');
const port = Number(process.env.DP_CHECK_PORT || 18787);
export default defineConfig({
  outputDir: path.join(isolated,'results'),
  testDir: 'tests/e2e',
  timeout: 30000,
  expect: { timeout: 10000 },
  fullyParallel: false,
  workers: 1,
  reporter: [
    ['list'],
    ['json', { outputFile: path.join(isolated,'playwright.json') }]
  ],
  use: {
    baseURL: 'http://127.0.0.1:'+port,
    launchOptions: process.env.DP_CHROME ? { executablePath: process.env.DP_CHROME } : {},
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai'
  },
  globalSetup: './tests/browser-setup.ts',
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] }
    }
  ]
});
