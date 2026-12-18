// Run from the source root with Node.js 24. No service, build or database.
import { reconcileLedger, samples, percent, type Metric } from '../../packages/contracts/src/ledger.ts';

// Hand calculation: C01 + C02 = 100 + 50 yuan. P01 + P02 = 20 + 30 yuan.
// Metric uses integer fen. C03 is a real contract, even at zero yuan.
const candidate: Metric[] = [
  { owner: 'A', count: 2, amount: 15000, paid: 5000 },
  { owner: 'B', count: 1, amount: 0, paid: 0 }
];

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--inflated')) {
  console.error('Usage: node examples/verify-contracts/verify.ts [--inflated]');
  process.exitCode = 2;
} else {
  // Change only the amount. A correct count must not hide inflated money.
  if (args[0] === '--inflated') candidate[0]!.amount = 25000;
  const result = reconcileLedger(samples(), candidate);
  for (const row of candidate) {
    const summary = `${row.owner} count=${row.count} amount=${row.amount} paid=${row.paid}`;
    if (result.diffs.includes(row.owner)) {
      const expected = result.expected.find(item => item.owner === row.owner);
      console.error(`REJECT ${summary} expected=${JSON.stringify(expected)}`);
    } else {
      console.log(`PASS ${summary} rate=${percent(row)}`);
    }
  }
  if (!result.passed) process.exitCode = 1;
}
