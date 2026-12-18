import type { MetricInput, MetricRow, Period } from './model.js';

// Separate parsing, filtering, accumulation, rounding and rendering. Nothing
// from the SQL path (including its cent conversion and join result) is reused.
function minor(text:string):bigint {
  const match=/^([+-]?)([0-9]+)(?:\.([0-9])([0-9])?)?$/.exec(text)!;
  const magnitude=BigInt(match[2]!)*100n+BigInt(match[3]??'0')*10n+BigInt(match[4]??'0');
  return match[1]==='-'?-magnitude:magnitude;
}
function fixed(value:bigint):string {
  if (value<0n) return '-'+fixed(-value);
  return String(value/100n)+'.'+String(value%100n).padStart(2,'0');
}
function percentage(paid:bigint,total:bigint) {
  if (!total) return null;
  const scaled=paid*10_000n;
  let quotient=scaled/total;
  const remainder=scaled%total;
  if (2n*remainder>=total) quotient++;
  if (2n*remainder<=-total) quotient--;
  return fixed(quotient);
}

interface Ledger {count:number; principal:bigint; received:bigint; payments:number}
export function independentRows(input:MetricInput,period:Period):MetricRow[] {
  const ledger=new Map<string,Ledger>();
  const eligible=new Map<string,Ledger>();
  // Compare calendar-day ordinals, independently of SQL's lexical BETWEEN.
  const epoch=(day:string)=>Date.parse(day+'T00:00:00+08:00');
  const start=epoch(period.from), end=epoch(period.asOf);
  const within=(text:string)=>{const value=epoch(text); return start<=value && value<=end;};
  for (const subject of input.subjects) {
    ledger.set(subject.subjectId,{count:0,principal:0n,received:0n,payments:0});
  }
  for (const contract of input.contracts) {
    if (!within(contract.startDay)) continue;
    if (period.activeValue!==null && contract.status!==period.activeValue) continue;
    const account=ledger.get(contract.subjectId)!;
    account.count++;
    account.principal+=minor(contract.amount);
    eligible.set(contract.contractId,account);
  }
  for (const receipt of input.receipts) {
    const account=eligible.get(receipt.contractId);
    if (!account || !within(receipt.paidDay)) continue;
    account.received+=minor(receipt.amount);
    account.payments++;
  }
  return Array.from(ledger,([subjectId,a])=>({
    subjectId,contractCount:a.count,contractAmount:fixed(a.principal),receiptCount:a.payments,
    receiptAmount:fixed(a.received),ratePct:percentage(a.received,a.principal)
  }));
}

export interface Difference {
  subjectId:string;
  field:Exclude<keyof MetricRow,'subjectId'>|'rowCount';
  actual:string|number|null;
  expected:string|number|null;
  delta:string|null;
}

const fields=['contractCount','contractAmount','receiptCount','receiptAmount','ratePct'] as const;

/** Never compare only a grand total or use a Map that drops duplicate rows. */
export function compareRows(rows:MetricRow[],reference:MetricRow[],limit:number) {
  const differences:Difference[]=[];
  let differenceCount=0;
  function note(d:Difference) {
    differenceCount++;
    if (differences.length<limit) differences.push(d);
  }
  const groups=new Map<string,{actual:MetricRow[];expected:MetricRow[]}>();
  function group(row:MetricRow,bucket:'actual'|'expected') {
    const pair=groups.get(row.subjectId)??{actual:[],expected:[]};
    pair[bucket].push(row);
    groups.set(row.subjectId,pair);
  }
  for (const r of reference) group(r,'expected');
  for (const r of rows) group(r,'actual');
  for (const [subjectId,pair] of groups) {
    if (pair.actual.length!==1 || pair.expected.length!==1) {
      note({subjectId,field:'rowCount',actual:pair.actual.length,expected:pair.expected.length,
        delta:String(pair.actual.length-pair.expected.length)});
      continue;
    }
    for (const field of fields) {
      const actual=pair.actual[0]![field],expected=pair.expected[0]![field];
      if (actual===expected) continue;
      const delta=actual===null || expected===null?null:
        typeof actual==='number' && typeof expected==='number'?String(actual-expected):
          fixed(minor(String(actual))-minor(String(expected)));
      note({subjectId,field,actual,expected,delta});
    }
  }
  return {differences,differenceCount,differencesTruncated:differenceCount>differences.length};
}
