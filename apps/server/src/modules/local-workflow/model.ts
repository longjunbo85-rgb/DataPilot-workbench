import { AppError } from '../../errors.js';
import { definition, identifier, invalid, makePlan, object, sha, stale } from '../etl/engine.js';
import { counts, latest, parsePin, type AgentDeps, type Counts, type MetricPin, type Recheck } from '../local-agent/model.js';
import { WORKFLOW_TEMPLATE_ID, workflowTool as toolName, type Gate, type Tool } from '../local-workflow-gate/index.js';
import { verifyProjectMetrics, type MetricQuery } from '../metrics/bindings.js';
import { getConfirmedRelationship } from '../relationships/service.js';
import type { MetricRow } from '../metrics/model.js';

export const TEMPLATE=WORKFLOW_TEMPLATE_ID;
export const TASK='workflow.local.read.v1';
export type Node={tool:Tool;dependsOn:Tool[]};
export type Workflow={
  id:string;projectId:string;template:typeof TEMPLATE;metric:MetricPin;expectedFingerprint:string;
  nodes:Node[];planHash:string;createdAt:string
};
export type State='ready'|'waiting'|'blocked'|'completed'|'stopped';
export type Reason='resource'|'stale'|'unavailable'|'mismatch'|'teaching-only'|'bad-input';
export type Command={requestId:string;hash:string};
export type Basis={
  subjectCount:number;contractCount:number;contractAmount:string;receiptCount:number;receiptAmount:string;
  nullRateSubjects:number;from:string;asOf:string;fingerprint:string;inputsHash:string
};
export type Summary=Omit<Basis,'inputsHash'> & {ratePct:string|null;snapshotOnly:true};
export type Outcome={reason:Reason|null;result:Counts|Recheck|Summary|null;basis:Basis|null};
export type Receipt=Omit<Outcome,'basis'> & {
  revision:number;requestId:string;cursor:number;at:string;kind:'expanded'|'executed'|'waiting'|'blocked'|'stopped';
  tool:Tool|null;gate:Gate|null;dependencyHash:string|null;receiptHash:string
};
export type Run={
  id:string;projectId:string;workflow:Workflow;createdAt:string;updatedAt:string;revision:number;
  state:State;nextTool:Tool|null;timeline:Receipt[]
};
export const states:Record<State,string>={
  ready:'draft',waiting:'paused',blocked:'blocked',completed:'verified',stopped:'cancelled'
};

export function corrupt():never {stale('工作流、依赖或节点回执不一致，请检查本地记录');}
export function changed():never {
  throw new AppError(409,'REVISION_CONFLICT','运行状态已变化或前置节点未完成，请刷新后重试');
}
export function digest(v:unknown) {return sha(JSON.stringify(v));}
export function intent(id:unknown,action:'save'|'expand'|'execute'|'stop',body:object):Command {
  return {requestId:identifier(id),hash:digest({action,body})};
}
export function metricPin(value:unknown) {
  const metric=parsePin(value);
  if (!metric) invalid('请选择已保存的指标版本');
  return metric;
}
const allowed:Node[]=[
  {tool:'project.counts',dependsOn:[]},
  {tool:'metric.verify',dependsOn:['project.counts']},
  {tool:'reference.summary',dependsOn:['metric.verify']}
];

/** Accept a reordered presentation, never a changed prerequisite, new node,
 * arbitrary SQL or dispatch target. Validate before storing and on every read. */
export function graph(input:unknown=allowed):Node[] {
  if (!Array.isArray(input) || input.length!==allowed.length) invalid('此模板必须包含三个只读节点');
  const pending=new Map<Tool,Node>();
  for (const item of input) {
    const row=object(item,['tool','dependsOn']),tool=toolName(row.tool);
    if (pending.has(tool) || !Array.isArray(row.dependsOn) || row.dependsOn.length>2) invalid('节点重复或依赖越界');
    const dependsOn=row.dependsOn.map(toolName);
    if (new Set(dependsOn).size!==dependsOn.length) invalid('请移除重复依赖');
    pending.set(tool,{tool,dependsOn});
  }
  const ordered:Node[]=[];
  while (pending.size) {
    const next=[...pending.values()].find(n=>n.dependsOn.every(dep=>!pending.has(dep)));
    if (!next) invalid('节点之间存在循环依赖');
    ordered.push(next);
    pending.delete(next.tool);
  }
  if (JSON.stringify(ordered)!==JSON.stringify(allowed)) invalid('不允许跳过或改写模板依赖');
  return ordered;
}
export function planHash(projectId:string,metric:MetricPin,expectedFingerprint:string,nodes:Node[]) {
  return digest({projectId,template:TEMPLATE,metric,expectedFingerprint,nodes});
}

function cents(value:string) {
  if (typeof value!=='string' || !/^-?\d{1,40}\.\d{2}$/.test(value)) corrupt();
  return BigInt(value.replace('.',''));
}
function fixed(n:bigint):string {
  if (n<0n) return '-'+fixed(-n);
  return String(n/100n)+'.'+String(n%100n).padStart(2,'0');
}
/** Persist only a small accumulator from the independent reference path,
 * never the subject identifiers, source rows or the SQL text. */
type Report=ReturnType<typeof verifyProjectMetrics>;
function sourceHash(report:Report) {
  const {subjects,contracts,receipts}=report.source;
  return digest([report.relationshipHashes,[subjects,contracts,receipts].map(s=>
    [s.assetId,s.versionId,s.sourceId,s.contentHash,s.schemaHash,s.scannedRows,s.inputs])]);
}
/** Recheck the active source/version and knowledge pins, without recomputing
 * the previous step or presenting the stored snapshot as a live result. */
function currentHash(d:AgentDeps,p:string,q:MetricQuery) {
  const a=getConfirmedRelationship(d.db,p,q.relationshipIds[0]);
  const b=getConfirmedRelationship(d.db,p,q.relationshipIds[1]);
  if (!a || !b) corrupt();
  function source(assetId:string,assetVersionId:string,fields:string[]) {
    const plan=makePlan(d,p,definition({name:'工作流复核',layer:'ADS',assetId,assetVersionId,
      columns:fields.map((source,i)=>({source,as:'c'+i}))}));
    return [assetId,assetVersionId,plan.sourceId,plan.contentHash,plan.schemaHash,plan.inputRows,plan.inputs];
  }
  return digest([[digest(a),digest(b)],[
    source(a.leftAssetId,a.leftVersionId,[a.leftKeys[0]!]),
    source(b.leftAssetId,b.leftVersionId,[b.leftKeys[0]!,a.rightKeys[0]!,q.contractAmount,q.contractDate,
      ...(q.status==='all-effective'?[]:[q.status.field])]),
    source(b.rightAssetId,b.rightVersionId,[q.receiptId,b.rightKeys[0]!,q.receiptAmount,q.receiptDate])
  ]]);
}
function capture(rows:MetricRow[],from:string,asOf:string,fingerprint:string,inputsHash:string):Basis {
  let contractCount=0,receiptCount=0,principal=0n,received=0n,nullRateSubjects=0;
  for (const r of rows) {
    contractCount+=r.contractCount;
    receiptCount+=r.receiptCount;
    principal+=cents(r.contractAmount);
    received+=cents(r.receiptAmount);
    if (r.ratePct===null) nullRateSubjects++;
  }
  return {subjectCount:rows.length,contractCount,contractAmount:fixed(principal),receiptCount,
    receiptAmount:fixed(received),nullRateSubjects,from,asOf,fingerprint,inputsHash};
}

/** Compute the portfolio rate from the exact totals, never average subject
 * percentages. The result describes only the previous verification snapshot. */
export function summarize(b:Basis):Summary {
  const total=cents(b.contractAmount),paid=cents(b.receiptAmount);
  if (total<0n) corrupt();
  const abs=paid<0n?-paid:paid;
  const ratePct=total===0n?null:fixed((paid<0n?-1n:1n)*((20000n*abs+total)/(2n*total)));
  const {inputsHash:_,...totals}=b;
  return {...totals,ratePct,snapshotOnly:true};
}

export function dispatch(d:AgentDeps,p:string,workflow:Workflow,tool:Tool,basis:Basis|null):Outcome {
  const def=latest(d,p,workflow.metric);
  if (def.expectedFingerprint!==workflow.expectedFingerprint) corrupt();
  switch(tool) {
    case 'project.counts':
      return {reason:null,result:counts(d,p),basis:null};
    case 'metric.verify': {
      const report=verifyProjectMetrics(d,p,def.query);
      if (report.fingerprint!==workflow.expectedFingerprint) return {reason:'stale',result:null,basis:null};
      const result:Recheck={status:report.status,verified:report.verified,
        subjectCount:report.source.subjects.scannedRows,differenceCount:report.differenceCount,
        issueCount:report.issueCount,missingSignatures:report.missingSignatures.length,fingerprint:report.fingerprint};
      const reason=report.status==='matched'?null:report.status==='blocked'?'bad-input':report.status;
      if (!reason && (!report.verified || report.reference.length!==result.subjectCount ||
          report.rows.length!==result.subjectCount || result.differenceCount || result.issueCount)) corrupt();
      return {reason,result,basis:reason?null:capture(report.reference,report.from,report.asOf,report.fingerprint,sourceHash(report))};
    }
    case 'reference.summary':
      if (!basis || basis.fingerprint!==def.expectedFingerprint || basis.from!==def.query.from ||
          basis.asOf!==def.query.asOf || basis.inputsHash!==currentHash(d,p,def.query)) corrupt();
      return {reason:null,result:summarize(basis),basis:null};
    default: corrupt();
  }
}
