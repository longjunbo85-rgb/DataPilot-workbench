import { METRIC_LIMITS, validateInput, type MetricInput, type Period, type Table } from './model.js';
import { runSqlite, sqlFor } from './sqlite-plan.js';
import { compareRows, independentRows } from './reference.js';

export type { MetricInput, MetricRow, Period } from './model.js';
export { compareRows } from './reference.js';

export interface Coordinate {part:number; row:number}
type Coordinates=Record<Table,Coordinate[]>;

function traceRows(input:MetricInput,p:Period,subjects:string[],coordinates?:Coordinates) {
  return subjects.slice(0,METRIC_LIMITS.tracePerTable).map(subjectId=>{
    const records:Array<Coordinate & {table:Table;recordNumber:number;id:string}>=[];
    const contractIds=new Set<string>();
    const counts={subjects:0,contracts:0,receipts:0};
    let truncated=false;
    function add(table:Table,i:number,id:string) {
      if (++counts[table]>METRIC_LIMITS.tracePerTable) {truncated=true;return;}
      const point=coordinates?.[table][i]??{row:i+1,part:1};
      records.push({table,recordNumber:i+1,part:point.part,row:point.row,id});
    }
    input.subjects.forEach((s,i)=>{if (s.subjectId===subjectId) add('subjects',i,s.subjectId);});
    input.contracts.forEach((c,i)=>{
      if (c.subjectId!==subjectId || c.startDay<p.from || c.startDay>p.asOf ||
          (p.activeValue!==null && c.status!==p.activeValue)) return;
      contractIds.add(c.contractId);
      add('contracts',i,c.contractId);
    });
    input.receipts.forEach((r,i)=>{
      if (contractIds.has(r.contractId) && r.paidDay>=p.from && r.paidDay<=p.asOf) add('receipts',i,r.receiptId);
    });
    return {subjectId,records,counts,truncated};
  });
}

type Verdict='blocked'|'mismatch'|'teaching-only'|'matched';
/** Arithmetic verification is distinct from business sign-off or publication.
 * An empty or invalid source never produces a plausible-looking zero summary. */
export function verifyMetrics(input:MetricInput,period:Period,coordinates?:Coordinates) {
  const validation=validateInput(input,period);
  const blocked=validation.issueCount>0;
  const rows=blocked?[]:runSqlite(input,period);
  const reference=blocked?[]:independentRows(input,period);
  const comparison=compareRows(rows,reference,METRIC_LIMITS.differences);
  const status:Verdict=blocked?'blocked':comparison.differenceCount?'mismatch':
    period.mode==='detail-join'?'teaching-only':'matched';
  const subjects=Array.from(new Set(comparison.differences.map(diff=>diff.subjectId)));
  const trace=traceRows(input,period,subjects,coordinates);
  return {
    mode:period.mode,from:period.from,asOf:period.asOf,timezone:'Asia/Shanghai' as const,unit:'元' as const,
    rounding:'HALF_AWAY_FROM_ZERO' as const,zeroDenominator:'NULL' as const,
    status,verified:status==='matched',rows,reference,...validation,...comparison,
    trace,traceTruncated:comparison.differencesTruncated || trace.length<subjects.length || trace.some(t=>t.truncated),
    sql:blocked?null:sqlFor(period.mode),algorithm:'sqlite-cents-v1',referenceAlgorithm:'typescript-ledger-v1'
  };
}
