// One-shot Node permission-model child. Runtime imports are limited to SQLite.
// No SQL fragments, user identifiers, app handles, paths, config or secrets cross IPC.
import { DatabaseSync } from 'node:sqlite';

export type Operator = '=' | '<>' | 'IS NULL' | 'IS NOT NULL';
export type Slot = {side: 'left' | 'right'; index: number};
type Key = {left:number; right:number};
export type JoinPlan = {
  joinType: 'INNER' | 'LEFT';
  keys: Key[];
  window?: Key & {minDays:number; maxDays:number};
  columns: Slot[];
  filter?: Slot & {op:Operator; value?:string};
  amount?: Slot;
  limit: number;
};
type Cell = string | null;
type Source = Cell[][];
type Pair = [number, number | null];
export type JoinInput = {
  left: Source; right: Source; plan: JoinPlan;
  maxJoinRows: number; maxResultBytes: number;
};
export type JoinOutput = {
  sql: string;
  params: string[];
  indexes: Pair[];
  rows: Source;
  totalRows: number;
  diagnostics: {
    leftRows: number; rightRows: number; joinRows: number; matchedPairs: number;
    leftUnmatched:number; rightUnmatched:number; leftRepeated:number; rightRepeated:number;
    amount?: ReturnType<typeof aggregate>;
  };
};
export type JoinReply =
  {ok:true; output:JoinOutput} |
  {ok:false; reason:'size' | 'fanout' | 'failed'} |
  {ok:false; reason:'decimal'; index:number};

// Restrict amount arithmetic to plain decimals: 38 digits, at most 18 after the point.
// Formatting is canonical, but projected cells always remain the original text.
const unit = 10n ** 18n;
function decimal(raw: Cell): bigint | null {
  if (!raw || raw.length > 40) return null;
  const parts = /^([+-]?)([0-9]{1,38})(?:\.([0-9]{1,18}))?$/.exec(raw);
  if (!parts) return null;
  const whole = parts[2]!, fraction = parts[3] ?? '';
  if (whole.length + fraction.length > 38) return null;
  const exact = BigInt(whole) * unit + BigInt(fraction.padEnd(18, '0'));
  return parts[1] === '-' ? -exact : exact;
}
function format(n: bigint): string {
  const magnitude = n < 0n ? -n : n;
  const fraction = (magnitude % unit).toString().padStart(18, '0').replace(/0+$/, '');
  return (n < 0n ? '-' : '') + (magnitude / unit).toString() + (fraction ? '.' + fraction : '');
}
function counts(n: number) {
  return {matches:new Uint32Array(n), joined:new Uint32Array(n), filtered:new Uint32Array(n)};
}
function aggregate(values: bigint[], countsForSide: ReturnType<typeof counts>) {
  let input = 0n, joined = 0n, extra = 0n, dropped = 0n, filtered = 0n, uniqueFiltered = 0n;
  values.forEach((value, index) => {
    const times = countsForSide.joined[index]!;
    const hits = countsForSide.filtered[index]!;
    input += value;
    joined += value * BigInt(times);
    if (times > 1) extra += value * BigInt(times - 1);
    if (!times) dropped += value;
    filtered += value * BigInt(hits);
    // De-duplicate source record numbers, not monetary values or business keys.
    if (hits) uniqueFiltered += value;
  });
  return {
    input:format(input), joined:format(joined), extra:format(extra), dropped:format(dropped),
    filtered:format(filtered), uniqueFiltered:format(uniqueFiltered)
  };
}

function ensure(valid: unknown): asserts valid {
  if (!valid) throw Error('Invalid bounded plan');
}
function inRange(n: number, min: number, max: number) {
  return Number.isSafeInteger(n) && n >= min && n <= max;
}
function compile(input: JoinInput) {
  const {plan, left, right} = input;
  const {keys, window, filter, limit} = plan;
  ensure(inRange(left.length, 1, 5000) && inRange(right.length, 1, 5000));
  ensure(inRange(plan.columns.length, 1, 20) && inRange(keys.length, 1, 8) && inRange(limit, 1, 200));
  ensure(inRange(input.maxJoinRows, 1, 50000) && inRange(input.maxResultBytes, 1, 1_048_576));
  ensure(plan.joinType === 'INNER' || plan.joinType === 'LEFT');
  function col(side: Slot['side'], index: number) {
    ensure(side === 'left' || side === 'right');
    ensure(inRange(index, 0, input[side][0]!.length - 1));
    return (side === 'left' ? 'l.c' : 'r.c') + index;
  }
  const name = ({side, index}: Slot) => col(side, index);
  const on = keys.map(k => col('left', k.left) + ' = ' + col('right', k.right));
  const indexKeys = keys.map(k => 'c' + k.right);
  const windowParams: string[] = [];
  if (window) {
    const {minDays, maxDays} = window;
    ensure(inRange(minDays, -36525, 36525) && inRange(maxDays, minDays, 36525));
    const rightDay = 'julianday(' + col('right', window.right) + ')';
    const fromLeft = 'julianday(' + col('left', window.left) + ') + CAST(? AS INTEGER)';
    on.push(rightDay + ' BETWEEN ' + fromLeft + ' AND ' + fromLeft);
    indexKeys.push('julianday(c' + window.right + ')');
    windowParams.push(String(minDays), String(maxDays));
  }
  const from = ' FROM lhs AS l ' + plan.joinType + ' JOIN rhs AS r INDEXED BY rhs_keys ON ' + on.join(' AND ');
  let predicate = '';
  const filterParams:string[] = [];
  if (filter) {
    const column = name(filter);
    switch (filter.op) {
      case '=': case '<>':
        ensure(typeof filter.value === 'string' && filter.value.length <= 512);
        predicate = column + (filter.op === '=' ? ' = ?' : ' <> ?');
        filterParams.push(filter.value);
        break;
      case 'IS NULL': predicate = column + ' IS NULL'; break;
      case 'IS NOT NULL': predicate = column + ' IS NOT NULL'; break;
      default: throw Error('Invalid operator');
    }
  }
  if (plan.amount) name(plan.amount);
  const pick = plan.columns.map((c, i) => name(c) + ' AS v' + i);
  const order = ' ORDER BY l.idx, r.idx';
  const inspect = 'SELECT l.idx AS li, r.idx AS ri, ' +
    (predicate ? 'CASE WHEN ' + predicate + ' THEN 1 ELSE 0 END' : '1') + ' AS keep' +
    from + order + ' LIMIT ' + (input.maxJoinRows + 1);
  // Bound/order row IDs before fetching full-width values. This same SQL is returned to the caller.
  const sql = 'WITH picked(li, ri) AS MATERIALIZED (\n  SELECT l.idx, r.idx' + from +
    (predicate ? '\n  WHERE ' + predicate : '') + '\n ' + order + ' LIMIT ' + limit +
    '\n)\nSELECT p.li, p.ri, ' + pick.join(', ') +
    '\nFROM picked AS p JOIN lhs AS l ON l.idx = p.li LEFT JOIN rhs AS r ON r.idx = p.ri' +
    '\nORDER BY p.li, p.ri';
  return {
    indexSql:'CREATE INDEX rhs_keys ON rhs (' + indexKeys.join(', ') + ')',
    inspect, inspectParams:[...filterParams, ...windowParams], sql, params:[...windowParams, ...filterParams]
  };
}

function load(db:DatabaseSync, table:'lhs'|'rhs', rows:Source) {
  const width = rows[0]!.length;
  ensure(inRange(width, 1, 32));
  const columns = Array.from({length:width}, (_, i) => 'c' + i + ' TEXT COLLATE BINARY');
  db.exec('CREATE TABLE ' + table + ' (idx INTEGER PRIMARY KEY, ' + columns.join(', ') + ') STRICT');
  const insert = db.prepare('INSERT INTO ' + table + ' VALUES (?,' + columns.map(() => '?').join(',') + ')');
  rows.forEach((row, index) => {
    ensure(row.length === width);
    insert.run(index, ...row);
  });
}

function calculate(input: JoinInput): JoinReply {
  const {left, right, plan} = input;
  const {sql, params, inspect, inspectParams, indexSql} = compile(input);
  const values:bigint[] = [];
  if (plan.amount) {
    const {side, index} = plan.amount;
    for (const [i, row] of input[side].entries()) {
      const value = decimal(row[index] ?? null);
      if (value === null) return {ok:false, reason:'decimal', index:i};
      values.push(value);
    }
  }

  const db = new DatabaseSync(':memory:', {allowExtension:false, enableDoubleQuotedStringLiterals:false});
  try {
    db.exec('PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; PRAGMA max_page_count=8192; BEGIN');
    load(db, 'lhs', left);
    load(db, 'rhs', right);
    db.exec(indexSql);
    db.exec('COMMIT; PRAGMA query_only=ON');

    const stats = {left:counts(left.length), right:counts(right.length)};
    const indexes:Pair[] = [], rows: Source = [];
    let joinRows = 0, matchedPairs = 0, totalRows = 0, bytes = 2;
    for (const r of db.prepare(inspect).iterate(...inspectParams)) {
      if (++joinRows > input.maxJoinRows) return {ok:false, reason:'fanout'};
      const li = Number(r.li), ri = r.ri === null ? null : Number(r.ri);
      const keep = r.keep === 1;
      stats.left.joined[li]!++;
      if (ri !== null) {
        matchedPairs++;
        stats.left.matches[li]!++;
        stats.right.matches[ri]!++;
        stats.right.joined[ri]!++;
        if (keep) stats.right.filtered[ri]!++;
      }
      if (!keep) continue;
      totalRows++;
      stats.left.filtered[li]!++;
      if (indexes.length < plan.limit) {
        const projected = plan.columns.map(({side,index}) =>
          side === 'left' ? left[li]![index] : ri === null ? null : right[ri]![index]);
        bytes += Buffer.byteLength(JSON.stringify(projected), 'utf8') + 1;
        if (bytes > input.maxResultBytes) return {ok:false, reason:'size'};
        indexes.push([li, ri]);
      }
    }

    for (const r of db.prepare(sql).iterate(...params)) {
      const pair = indexes[rows.length]!;
      ensure(r.li === pair[0] && r.ri === pair[1]);
      rows.push(plan.columns.map((_, i) => r['v' + i] as Cell));
    }
    ensure(rows.length === indexes.length);
    const diagnostics: JoinOutput['diagnostics'] = {
      leftRows:left.length, rightRows:right.length, joinRows, matchedPairs,
      leftUnmatched:stats.left.matches.filter(n => !n).length,
      rightUnmatched:stats.right.matches.filter(n => !n).length,
      leftRepeated:stats.left.joined.filter(n => n > 1).length,
      rightRepeated:stats.right.joined.filter(n => n > 1).length
    };
    if (plan.amount) diagnostics.amount = aggregate(values, stats[plan.amount.side]);
    return {ok:true, output:{sql, params, indexes, rows, totalRows, diagnostics}};
  } finally { db.close(); }
}

process.once('message', (input:JoinInput) => {
  let result: JoinReply;
  try { result = calculate(input); }
  catch { result = {ok:false, reason:'failed'}; }
  process.send!(result, () => { if (process.connected) process.disconnect(); });
});
