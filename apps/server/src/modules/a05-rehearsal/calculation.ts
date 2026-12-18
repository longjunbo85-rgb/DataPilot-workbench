import type { A05Evidence,A05Mode,A05Window } from '@datapilot/contracts';
import { checkedA03 } from '../agent-provider/a05-readiness.js';
import { A05_FIXTURE_SHA256 } from '../agent-provider/a05-preflight.js';
import { invalid,sha,stale } from '../etl/engine.js';
import { verifyMetrics,type MetricInput } from '../metrics/engine.js';
import { paymentSql,sqlFor } from '../metrics/sqlite-plan.js';
import { PILOT_LIMITS } from '../pilots/parser.js';

export const protocol='agent.a05.rehearsal.v1';
export const digest=(data:unknown)=>sha(JSON.stringify([protocol,data]));
export const allowed=Object.freeze({
  'detail-join':paymentSql('detail-join').trim(),
  'contract-grain':paymentSql('contract-grain').trim()
});
const normalize=(s:string)=>s.trim().replace(/[ \t\r\n]+/g,' ').replace(/ *([(),]) */g,'$1').toLowerCase();
/** A smaller grammar than general SQL: exactly two closed aggregate plans.
 * Only a mode, never user-supplied SQL or its substrings, reaches SQLite. */
export function parsePayment(raw:unknown):A05Mode {
  if(typeof raw!=='string'||raw.length>Math.min(PILOT_LIMITS.sqlChars,512)||
    /[^\x20-\x7e\r\n\t]/.test(raw))return invalid('请输入 512 字符内的演练 SELECT，禁止多语句或其它输入。');
  const mode=(Object.keys(allowed) as A05Mode[]).find(k=>normalize(allowed[k])===normalize(raw));
  if(!mode)return invalid('仅接受示例中的逐笔明细或按合同汇总 SELECT，日期用两个问号。不支持其它表、注释或分号。');
  return mode;
}
export function sqlHash(mode:A05Mode){
  return sha(sqlFor(mode));
}
export type Source=Extract<ReturnType<typeof checkedA03>,{state:'verified'}>;
export function source(root:string):Source {
  const f=checkedA03(root);
  if(f.state!=='verified')return stale('内置 A03 缺失或摘要不一致。请恢复原件；不能使用项目数据替代。');
  return f;
}
export function inventory(projectId:string,runId:string){
  return digest({projectId,runId,fixture:A05_FIXTURE_SHA256,role:'fixed-A03',assetCount:3,metricCount:1});
}

// Pinned, unquoted UTF-8 originals only, never a parser for arbitrary CSV.
// The exact buffers hashed at entry supply both engines without a second read.
function rows(bytes:Buffer,header:string,count:number){
  const lines=bytes.toString('utf8').trimEnd().split(/\r?\n/);
  if(lines.shift()!==header||lines.length!==count)return stale('合成案例的固定列或行数已改变。');
  return lines.map(s=>{
    const values=s.split(',');
    if(values.length!==header.split(',').length||values.some(v=>!v))return stale('合成样例不完整。');
    return values;
  });
}
export function parseSource({originals:o}:Source):MetricInput {
  return {
    subjects:rows(o.subjects,'subject_id,subject_name',2).map(r=>({subjectId:r[0]!})),
    contracts:rows(o.contracts,'contract_id,subject_id,amount,start_day,state',3)
      .map(r=>({contractId:r[0]!,subjectId:r[1]!,amount:r[2]!,startDay:r[3]!,status:r[4]!})),
    receipts:rows(o.receipts,'receipt_id,contract_id,amount,paid_day',3)
      .map(r=>({receiptId:r[0]!,contractId:r[1]!,amount:r[2]!,paidDay:r[3]!}))
  };
}

export function calculate(f:Source,mode:A05Mode,planVersion:number,pin:string):A05Evidence {
  const input=parseSource(f);
  function run(asOf:string):A05Window {
    const out=verifyMetrics(input,{mode,from:'2026-01-01',asOf,activeValue:'生效'});
    if(out.issueCount||out.differencesTruncated||out.sql!==sqlFor(mode)||out.reference.length!==2||
      out.algorithm!=='sqlite-cents-v1'||out.referenceAlgorithm!=='typescript-ledger-v1')
      return stale('原始行、执行计划或独立台账不完整，未保存结果。');
    return {asOf,rows:out.rows,reference:out.reference,differenceCount:out.differenceCount,differences:out.differences};
  }
  const june=run('2026-06-30'),july=run('2026-07-31');
  return {inventory:pin,sqlSha256:sqlHash(mode),planVersion,primary:'sqlite-cents-v1',independent:'typescript-ledger-v1',
    june,july,passed:mode==='contract-grain'&&june.differenceCount===0&&july.differenceCount===0};
}
