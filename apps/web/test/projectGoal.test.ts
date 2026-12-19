import { expect, it } from 'vitest';
import type { AssetSummary, QualityBatch } from '@datapilot/contracts';
import { nextProjectHint, readProjectGoal } from '../src/lib/projectGoal';

const asset = { id: 'tab', name: '合成表', activeVersionId: 'v2', completeness: 'complete' } as AssetSummary;
const good = { assetId: 'tab', assetVersionId: 'v2', status: 'completed',
  counts: { issueCount: 2, scannedRows: 3 } } as QualityBatch;

it('only accepts the two declared workspace goals', () => {
  expect(readProjectGoal({projectGoal:'check'})).toBe('check');
  expect(readProjectGoal({projectGoal:'knowledge'})).toBe('knowledge');
  for (const state of [null, {}, {projectGoal:'http://example.invalid'}, {projectGoal:'example'},
    Object.create({projectGoal:'check'}), 'check']) expect(readProjectGoal(state)).toBeNull();
});
it('knowledge is independent of tables, and a running batch takes priority', () => {
  expect(nextProjectHint('knowledge', undefined, [], '').where).toBe('knowledge');
  expect(nextProjectHint('knowledge', asset, [{ ...good,status: 'running'}], '').action).toBe('查看进度');
  expect(nextProjectHint('check', undefined, [], 'knowledge.proposed').where).toBe('assets');
  expect(nextProjectHint(null, asset, [], 'metric.registry.execute').where).toBe('metrics');
});
it('checks match the active version; historical snapshots are not current', () => {
  const stale = { ...good, assetVersionId:'v1' };
  expect(nextProjectHint('check', asset, [stale], '').action).toBe('去检查表格');
  expect(nextProjectHint('check', { ...asset,activeVersionId: null }, [good], '').where).toBe('assets');
  expect(nextProjectHint('check', asset, [good], '').title).toContain('问题');
  expect(nextProjectHint('check', asset, [{ ...good, status:'failed' },good], '').title).toContain('不可用');
  expect(nextProjectHint('check', asset, [{ ...good, status:'cancelled' }], '').title).toContain('不可用');
  const clipped = { ...good, counts: { ...good.counts, truncated:true } };
  expect(nextProjectHint('check', asset, [clipped], '').note).toContain('部分');
  const old = { ...good, counts: { ...good.counts, legacyTruncatedStats:true } };
  expect(nextProjectHint('check', asset, [old], '').title).toContain('不可用');
});
