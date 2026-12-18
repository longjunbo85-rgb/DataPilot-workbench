import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  checkLedger, fileTrial, percent, reconcileLedger, samples, type Metric
} from '../../packages/contracts/src/ledger.ts';

// Fixed by hand, never populated from trial results, the verifier or the CLI.
const a: Metric = { owner: 'A', count: 2, amount: 15000, paid: 5000 };
const b: Metric = { owner: 'B', count: 1, amount: 0, paid: 0 };

test('the three example CSVs contain exactly the synthetic lab inputs', () => {
  const d = samples();
  const lines = (name: string) =>
    readFileSync(new URL(`./fixtures/${name}.csv`, import.meta.url), 'utf8')
      .replace(/\r?\n$/, '').split(/\r?\n/);
  assert.equal(d.unit, '元');
  assert.equal(d.month, 6);
  assert.deepEqual(lines('subjects'), ['owner', ...d.subjects]);
  assert.deepEqual(lines('contracts'), [
    'id,owner,amount,date',
    ...d.contracts.map(c => [c.id, c.owner, c.amount, c.date].join(','))
  ]);
  assert.ok(d.contracts.every(c => !c.revoked));
  assert.deepEqual(lines('payments'), [
    'id,contract,amount,date',
    ...d.payments.map(p => [p.id, p.contract, p.amount, p.date].join(','))
  ]);
});

test('June: count C01 once, retain both payments and keep unpaid C02', () => {
  const d = samples();
  // Structural coverage is for the whole input, including July.
  assert.deepEqual(checkLedger(d), { matched: 3, unpaid: 1 });
  const result = reconcileLedger(d, [{ ...a }, { ...b }]);
  assert.equal(result.passed, true);
  assert.deepEqual(result.diffs, []);
  assert.deepEqual(result.expected, [a, b]);
  assert.deepEqual(fileTrial(d, true), [a, b]);
  assert.deepEqual(result.contributions, [
    { id: 'C01', owner: 'A', amount: 10000, receipts: ['P01', 'P02'], paid: 5000 },
    { id: 'C02', owner: 'A', amount: 5000, receipts: [], paid: 0 },
    { id: 'C03', owner: 'B', amount: 0, receipts: [], paid: 0 }
  ]);
  assert.deepEqual(result.excluded.map(row => row.id), ['P03']);
  assert.equal(percent(result.expected[0]!), '33.33%');
});

test('25000 fen is rejected even if the count and payments are correct', () => {
  const result = reconcileLedger(samples(), [{ ...a, amount: 25000 }, { ...b }]);
  assert.equal(result.passed, false);
  assert.deepEqual(result.diffs, ['A']);
  assert.deepEqual(result.expected, [a, b]);
});

test('direct join: both count and amount are inflated, payments are not', () => {
  const d = samples();
  const joined = fileTrial(d, false);
  assert.deepEqual(joined, [{ owner: 'A', count: 3, amount: 25000, paid: 5000 }, b]);
  const result = reconcileLedger(d, joined);
  assert.equal(result.passed, false);
  assert.deepEqual(result.diffs, ['A']);
});

test('zero denominator is unavailable, not a zero collection rate', () => {
  assert.equal(percent(b), '—');
  assert.equal(percent({ owner: 'A', count: 1, amount: 5000, paid: 0 }), '0.00%');
  const result = reconcileLedger(samples(), [{ ...a }, { ...b, count: 0 }]);
  assert.equal(result.passed, false);
  assert.deepEqual(result.diffs, ['B']);
});

test('same amount, different IDs: two contracts at 100 yuan both count', () => {
  const d = samples();
  d.contracts[1]!.amount = '100'; // C02 now matches C01 in value only.
  const expected = [{ owner: 'A', count: 2, amount: 20000, paid: 5000 }, { ...b }];
  assert.deepEqual(fileTrial(d, true), expected);
  const result = reconcileLedger(d, structuredClone(expected));
  assert.equal(result.passed, true);
  assert.deepEqual(result.expected, expected);
  assert.equal(percent(result.expected[0]!), '25.00%');
  const collapsed = reconcileLedger(d, [{ ...a, amount: 10000 }, { ...b }]);
  assert.equal(collapsed.passed, false);
  assert.deepEqual(collapsed.diffs, ['A']);
});

test('totals still match when 1000 fen is moved from A to B: flag both', () => {
  const rows = [{ ...a, amount: 14000 }, { ...b, amount: 1000 }];
  assert.equal(rows.reduce((sum, row) => sum + row.amount, 0), 15000);
  const result = reconcileLedger(samples(), rows);
  assert.equal(result.passed, false);
  assert.deepEqual(result.diffs, ['A', 'B']);
});

test('omitting the zero-value owner must fail even though money totals match', () => {
  const result = reconcileLedger(samples(), [{ ...a }]);
  assert.equal(result.passed, false);
  assert.deepEqual(result.diffs, ['B']);
});

test('July is cumulative: P03 joins the two June receipts', () => {
  const d = samples();
  d.month = 7;
  const rows = [{ owner: 'A', count: 2, amount: 15000, paid: 6000 }, { ...b }];
  const result = reconcileLedger(d, structuredClone(rows));
  assert.equal(result.passed, true);
  assert.deepEqual(result.expected, rows);
  assert.deepEqual(fileTrial(d, true), rows);
  assert.deepEqual(result.excluded, []);
  assert.equal(percent(result.expected[0]!), '40.00%');
});

test('equivalent source amounts in units of 10000 yuan give the same fen', () => {
  const d = samples();
  d.unit = '万元';
  d.decision = '合成教学字典 v2 · 合同与到账均为万元';
  d.contracts[0]!.amount = '0.01';
  d.contracts[1]!.amount = '0.005';
  d.payments[0]!.amount = '0.002';
  d.payments[1]!.amount = '0.003';
  d.payments[2]!.amount = '0.001';
  const result = reconcileLedger(d, [{ ...a }, { ...b }]);
  assert.equal(result.passed, true);
  assert.deepEqual(result.expected, [a, b]);
});
