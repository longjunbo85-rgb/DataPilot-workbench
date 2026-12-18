import {
  CONTRACT_REPAIR_EXAMPLES,CONTRACT_REPAIR_RULE,type MetricRepairExample,type MetricRepairPlan,
  type MetricRepairProof,type MetricRepairProposal,type MetricRepairTotals
} from '@datapilot/contracts';
import { withTransaction } from '../../db/transaction.js';
import { storeTrustedRepair } from '../knowledge/trusted-qa-repairs.js';
import { invalid,object,sha,stale } from '../etl/engine.js';
import { checkMetricSnapshot,metricPeriod,metricSnapshot,parseMetricQuery,
  type MetricDeps,type MetricSnapshot } from './bindings.js';
import { compareRows } from './reference.js';
import { reject,type MetricRow,type Period } from './model.js';

const hex=/^[0-9a-f]{64}$/;
type Report=ReturnType<typeof checkMetricSnapshot>;
const roles=['subjects','contracts','receipts'] as const;
function digest(v:unknown) {
  if(typeof v!=='string' || !hex.test(v)) invalid('请带上当前核验或建议的完整指纹');
  return v;
}
function minor(text:string) {
  const m=/^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if(!m) reject('金额回执不符合精确分位，不生成修复建议');
  const size=BigInt(m[2]!)*100n+BigInt((m[3]??'').padEnd(2,'0'));
  return m[1]==='-'?-size:size;
}
function display(n:bigint):string {
  if(n<0n) return '-'+display(-n);
  return String(n/100n)+'.'+String(n%100n).padStart(2,'0');
}
function rate(received:bigint,principal:bigint) {
  if(principal===0n) return null;
  const u=received<0n?-received:received;
  const scaled=u*10_000n;
  const cents=(scaled*2n+principal)/(principal*2n);
  return display(received<0n?-cents:cents);
}
function totals(rows:MetricRow[],differences:number):MetricRepairTotals {
  let contractCount=0,receiptCount=0,contractAmount=0n,receiptAmount=0n;
  for(const row of rows) {
    contractCount+=row.contractCount;receiptCount+=row.receiptCount;
    contractAmount+=minor(row.contractAmount);receiptAmount+=minor(row.receiptAmount);
  }
  return {subjects:rows.length,contractCount,contractAmount:display(contractAmount),receiptCount,
    receiptAmount:display(receiptAmount),differences};
}

/** Prove the cause per subject, not just with cancelling grand totals.
 * A split payment creates one extra copy of the same contract for each
 * additional match. Unpaid / equal-priced distinct contracts are not removed. */
function explain(report:Report,inputs:MetricSnapshot,period:Period) {
  const {input,coordinates}=inputs;
  const before=new Map(report.rows.map(r=>[r.subjectId,r]));
  if(before.size!==report.rows.length || before.size!==report.reference.length ||
    before.size!==input.subjects.length || report.reference.length===0) reject('试算主体范围不一致，请从来源重新核验');
  const matches=new Map<string,number>();
  const within=(day:string)=>day>=period.from && day<=period.asOf;
  for(const r of input.receipts) if(within(r.paidDay)) matches.set(r.contractId,(matches.get(r.contractId)??0)+1);
  const bySubject=new Map<string,{copies:number;amount:bigint}>();
  const examples:MetricRepairExample[]=[];
  let contractsAffected=0,extraCopies=0,extraAmount=0n;
  for(const [i,c] of input.contracts.entries()) {
    if(!within(c.startDay) || (period.activeValue!==null && c.status!==period.activeValue)) continue;
    const n=matches.get(c.contractId)??0;
    if(n<2) continue;
    const extra=n-1,m=minor(c.amount),delta=m*BigInt(extra), location=coordinates.contracts[i]!;
    contractsAffected++;
    extraCopies+=extra;
    extraAmount+=delta;
    const target=bySubject.get(c.subjectId)??{copies:0,amount:0n};
    target.copies+=extra;target.amount+=delta;bySubject.set(c.subjectId,target);
    if(examples.length<CONTRACT_REPAIR_EXAMPLES) examples.push({contractId:c.contractId,subjectId:c.subjectId,
      recordNumber:i+1,part:location.part,row:location.row,receipts:n,extraCopies:extra,
      contractAmount:display(m),extraAmount:display(delta)});
  }
  for(const ref of report.reference) {
    const faulty=before.get(ref.subjectId),proof=bySubject.get(ref.subjectId);
    if(!faulty || faulty.receiptCount!==ref.receiptCount || faulty.receiptAmount!==ref.receiptAmount ||
      faulty.contractCount-ref.contractCount!==(proof?.copies??0) ||
      minor(faulty.contractAmount)-minor(ref.contractAmount)!==(proof?.amount??0n) ||
      faulty.ratePct!==rate(minor(faulty.receiptAmount),minor(faulty.contractAmount))) {
      reject('差异不能由本次合同重复计入完整解释，未生成修复建议');
    }
  }
  if((contractsAffected>0)!==(report.differenceCount>0)) reject('差异与重复合同记录不一致，未生成修复建议');
  return {cause:contractsAffected?'fanout' as const:'no-fanout' as const,contractsAffected,subjectsAffected:bySubject.size,
    extraCopies,extraAmount:display(extraAmount),examples,examplesTruncated:contractsAffected>examples.length};
}

function prep(d:MetricDeps,p:string,raw:unknown,confirm:boolean) {
  const b=object(raw,['query','beforeFingerprint',...(confirm?['planHash','confirmRead','recordEvidence']:[])]);
  if(confirm && b.confirmRead!==true) invalid('需明确确认才会从同一来源进行只读重算');
  const prior=digest(b.beforeFingerprint);
  const expected=confirm?digest(b.planHash):null;
  const query=parseMetricQuery(b.query),period=metricPeriod(query);
  if(query.mode!=='detail-join') invalid('只接受当前明细错例，不改动已有核验或指标定义');
  const snap=metricSnapshot(d,p,query);
  const before=checkMetricSnapshot(p,query,period,snap);
  if(before.fingerprint!==prior) stale('来源、字段、口径或明细试算已变化，请先重跑明细错例');
  if(before.status!=='mismatch' && before.status!=='teaching-only') reject('原始输入校验未通过，不生成重计修复。请先处置数据问题');
  const source=roles.map(table=>{
    const {assetId,versionId,contentHash,coordinateHash,schemaHash}=before.source[table];
    return {table,assetId,versionId,contentHash,coordinateHash,schemaHash};
  });
  const plan:MetricRepairPlan={rule:CONTRACT_REPAIR_RULE,projectId:p,beforeFingerprint:prior,from:query.from,asOf:query.asOf,
    source,relationshipHashes:before.relationshipHashes,scopeHash:sha(JSON.stringify({
      projectId:p,query,source:before.source,relationships:before.relationshipHashes
    })),oldMode:'detail-join',nextMode:'contract-grain',...explain(before,snap,period),
    before:totals(before.rows,before.differenceCount),reference:totals(before.reference,0)};
  const planHash=sha(JSON.stringify(plan));
  if(expected!==null && planHash!==expected) stale('修复建议已经变化，请重新审阅后确认');
  return {proposal:{plan,planHash},snap,before};
}
export function diagnoseMetricRepair(d:MetricDeps,p:string,raw:unknown):MetricRepairProposal {
  return prep(d,p,raw,false).proposal;
}

function check(d:MetricDeps,p:string,raw:unknown,record:boolean){
  const {proposal,before,snap}=prep(d,p,raw,true);
  const after={...before.query,mode:'contract-grain' as const};
  const corrected=checkMetricSnapshot(p,after,metricPeriod(after),snap);
  if(!corrected.verified || corrected.differenceCount!==0 ||
    compareRows(corrected.rows,before.reference,1).differenceCount>0 ||
    compareRows(before.reference,corrected.reference,1).differenceCount>0 ||
    JSON.stringify(corrected.source)!==JSON.stringify(before.source) ||
    JSON.stringify(corrected.relationshipHashes)!==JSON.stringify(before.relationshipHashes)) {
    reject('修复后的结果无法通过同源独立复算，未采纳结果');
  }
  const {plan,planHash}=proposal;
  const proof:MetricRepairProof={format:'datapilot.metric-repair-proof.v1',planHash,scopeHash:plan.scopeHash,
    beforeFingerprint:before.fingerprint,afterFingerprint:corrected.fingerprint,arithmetic:'exact-integer-cents',
    evidence:'local-deterministic',sameSources:true,verifiedIndependently:true,confirmedRead:true,appliedWrites:0,
    after:totals(corrected.rows,corrected.differenceCount)};
  if(JSON.stringify(proof.after)!==JSON.stringify(plan.reference)) reject('修复试算与核对口径不一致，未采纳结果');
  const receipt={...proposal,proof,proofHash:sha(JSON.stringify(proof))};
  const evidence=record?storeTrustedRepair(d,p,proposal,receipt,before,corrected,snap):undefined;
  return {...receipt,report:corrected,...(evidence?{evidence}:{})};
}

/** Existing repair reads stay pure. Explicit capture adds a new metadata-only
 * proof after both real modes, on the same sealed input transaction. */
export function checkMetricRepair(d:MetricDeps,p:string,raw:unknown){
  const b=object(raw,['query','beforeFingerprint','planHash','confirmRead','recordEvidence']);
  if(b.recordEvidence!==undefined&&typeof b.recordEvidence!=='boolean')invalid('需要明确选择是否保存本次纠偏证据。');
  return b.recordEvidence===true?withTransaction(d.db,()=>check(d,p,raw,true)):check(d,p,raw,false);
}
