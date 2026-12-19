import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

const script = path.resolve('scripts/make-studio.mjs');
const inputs = [
  'packages/contracts/src/ledger.ts', 'packages/ingest/src/csv.ts',
  ...['index.html', 'style.css', 'bundle.mjs', 'session.mjs', 'view.js'].map(f => 'apps/web/studio/' + f)
];

function fixture() {
  const cwd = mkdtempSync(path.join(tmpdir(), 'dp-studio-'));
  for (const name of inputs) {
    const dest = path.join(cwd, name);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(name, dest);
  }
  return {
    file: (name: string) => path.join(cwd, name),
    run: (...args: string[]) => execFileSync(process.execPath, [script, ...args],
      { cwd, windowsHide: true, encoding: 'utf8', stdio: 'pipe', timeout: 10000 })
  };
}

it('web-only 只生成 Web 资源，旧的手工交付页不变，误拼参数不触发导出', () => {
  const { file, run } = fixture();
  expect(() => run('--web-onl')).toThrow(/--web-only/);
  run('--web-only');
  expect(existsSync(file('delivery'))).toBe(false);
  expect(readFileSync(file('apps/web/public/ledger.html'), 'utf8')).toContain('src="/ledger.js"');
  expect(readFileSync(file('apps/web/public/ledger.js'), 'utf8')).toContain('checkLedger');
  mkdirSync(file('delivery'));
  const dest = file('delivery/DataPilot.html');
  const sentinel = Buffer.from('历史交付，禁止覆盖\r\n');
  writeFileSync(dest, sentinel);
  run('--web-only');
  expect(readFileSync(dest)).toEqual(sentinel);
  expect(() => run()).toThrow(/DataPilot\.html/);
  expect(readFileSync(dest)).toEqual(sentinel);
});

it('显式导出沿用单文件路径，内嵌相同脚本，重复导出不重写', () => {
  const { file, run } = fixture();
  run();
  const html = readFileSync(file('delivery/DataPilot.html'), 'utf8');
  expect(html).toContain(readFileSync(file('apps/web/public/ledger.js'), 'utf8'));
  expect(html).not.toContain('/*CODE*/');
  expect(html).not.toContain('src="/ledger.js"');
  expect(run()).toContain('unchanged');
});
