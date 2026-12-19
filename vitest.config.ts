import {verificationRoot} from './scripts/check-root.mjs';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: [
      'packages/contracts/test/**/*.test.ts',
      'packages/ingest/test/**/*.test.ts',
      'apps/server/test/**/*.test.ts',
      'apps/web/test/**/*.test.ts'
    ],
    reporters: ['default', 'json'],
    outputFile: {
      json: verificationRoot('unit') + '/vitest.json'
    },
    testTimeout: 20000,
    hookTimeout: 20000
  }
});
