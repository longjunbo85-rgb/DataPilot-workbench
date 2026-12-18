import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { withReadTransaction } from '../../db/transaction.js';
import { definition, identifier, invalid, makePlan, object, requireProject, safeDirs, sha, stale,
  type EngineDeps } from '../etl/engine.js';
import { getKnowledgeSnapshot } from '../knowledge/service.js';
import { getConfirmedRelationship } from '../relationships/service.js';
import type { Report } from '../relationships/diagnostics.js';
import { checkPeriod, METRIC_LIMITS, reject, type MetricInput, type Period, type Table } from './model.js';
import { verifyMetrics, type Coordinate } from './engine.js';

export type MetricDeps=EngineDeps;
export interface MetricQuery {
  relationshipIds:[string,string];
  contractAmount:string; contractDate:string;
  receiptId:string; receiptAmount:string; receiptDate:string;
  status:'all-effective'|{field:string;activeValue:string};
  from:string; asOf:string;
  mode:Period['mode'];
}

function text(value:unknown) {
  if (typeof value!=='string' || !value || value.length>128 || value!==value.trim() || value.includes('\0') ||
      Buffer.from(value).toString()!==value) invalid('请使用有效字段键、日期或生效状态值');
  return value;
}
export function parseMetricQuery(value:unknown):MetricQuery {
  const o=object(value,['relationshipIds','contractAmount','contractDate','receiptId','receiptAmount',
    'receiptDate','status','from','asOf','mode']);
  const ids=o.relationshipIds;
  if (!Array.isArray(ids) || ids.length!==2 || ids[0]===ids[1]) invalid('请选择两条不同的签认关系');
  const mode=o.mode;
  if (mode!=='contract-grain' && mode!=='detail-join') invalid('请指定合同预汇总或明细错例');
  let status:MetricQuery['status']='all-effective';
  if (o.status!=='all-effective') {
    const s=object(o.status,['field','activeValue']);
    status={field:text(s.field),activeValue:text(s.activeValue)};
  }
  return {relationshipIds:[identifier(ids[0]),identifier(ids[1])],
    contractAmount:text(o.contractAmount),contractDate:text(o.contractDate),
    receiptId:text(o.receiptId),receiptAmount:text(o.receiptAmount),receiptDate:text(o.receiptDate),
    status,from:text(o.from),asOf:text(o.asOf),mode};
}

function changed():never { stale('签认关系、冻结输入或源记录位置已变化，请重新核对所选表'); }
type Evidence=Report['lineage']['left'];
export function bindingHeader(d:MetricDeps,p:string,table:Table|'master'|'detail',evidence:Evidence,fields:string[],amount:string|null) {
  if (new Set(fields).size!==fields.length) invalid('同一张表不能把一个字段用于多个指标角色');
  const {assetId,versionId}=evidence;
  const plan=makePlan(d,p,definition({
    name:'指标核验',layer:'ADS',assetId,assetVersionId:versionId,columns:fields.map((source,i)=>({source,as:'f'+i}))
  }));
  if (plan.contentHash!==evidence.contentHash || plan.schemaHash!==evidence.schemaHash ||
      plan.inputRows!==evidence.scannedRows) changed();
  if (amount) {
    const field=getKnowledgeSnapshot(d.db,p,assetId,versionId,amount);
    if (field.status!=='confirmed' || field.confirmed?.unit!=='元') {
      stale((table==='contracts'?'合同':'回款')+'金额须在当前版本的知识字典中签认为“元”，不能自动换算');
    }
  }
  const source={...evidence,fields,sourceId:plan.sourceId,inputs:plan.inputs};
  return {plan,source};
}
export function bind<T extends Table|'master'|'detail'>(d:MetricDeps,p:string,table:T,evidence:Evidence,fields:string[],amount:string|null,guard?:()=>void) {
  const {plan,source}=bindingHeader(d,p,table,evidence,fields,amount);
  const {versionId}=evidence;
  const dir='project-'+p;
  const folder=lstatSync(d.storage.derivedAbsolute(dir,versionId),{throwIfNoEntry:false});
  if (!folder?.isDirectory() || folder.isSymbolicLink()) changed();
  const file=lstatSync(d.storage.rowStorePaths(dir,versionId).rows,{throwIfNoEntry:false});
  if (!file?.isFile() || file.isSymbolicLink()) changed();
  if (file.size>METRIC_LIMITS.inputBytesPerTable+512*1024) reject('指标试算每表至多 4 MiB 规范化内容');
  const rows:string[][]=[],coordinates:Coordinate[]=[];
  const content=createHash('sha256'),location=createHash('sha256');
  let bytes=0;
  const result=d.assets.iterateVersionRows(p,versionId,row=>{
    guard?.();
    const line=JSON.stringify({r:row.r,e:row.e??null})+'\n';
    bytes+=Buffer.byteLength(line);
    if (bytes>METRIC_LIMITS.inputBytesPerTable) reject('指标试算每表至多 4 MiB 规范化内容');
    if (row.n!==rows.length+1 || row.n>plan.inputRows || !Number.isSafeInteger(row.p) || row.p<0 ||
        !Number.isSafeInteger(row.s) || row.s<1) changed();
    content.update(line);
    location.update(JSON.stringify([row.n,row.p,row.s])+'\n');
    coordinates.push({part:row.p+1,row:row.s});
    rows.push(fields.map(key=>{
      const value=row.r[key];
      if (!Object.hasOwn(row.r,key) || typeof value!=='string' || value.includes('\0') ||
          Buffer.from(value).toString()!==value) changed();
      return value;
    }));
  });
  if (rows.length!==plan.inputRows || result.rowCount!==rows.length || content.digest('hex')!==source.contentHash ||
      location.digest('hex')!==source.coordinateHash || coordinates.some(c=>!result.partsByOrdinal.has(c.part-1))) changed();
  const missing=plan.inputs.filter(f=>!f.knowledge).map(f=>({table,field:f.fieldKey}));
  return {rows,coordinates,source,missing};
}

export function metricLayout(d:MetricDeps,p:string,q:MetricQuery) {
  safeDirs(d.storage,requireProject(d,p).directoryName);
  function relation(id:string) {
    const r=getConfirmedRelationship(d.db,p,id);
    if (!r || !r.confirmedAt) changed();
    if (r.cardinality!=='1:N' || r.window || r.leftKeys.length!==1 || r.rightKeys.length!==1) {
      invalid('指标试算要求两条单键、无日期窗的 1:N 关系：主体 → 合同 → 回款');
    }
    for (const side of ['left','right'] as const) {
      const proof=r.report.lineage[side];
      if (proof.assetId!==r[side==='left'?'leftAssetId':'rightAssetId'] ||
          proof.versionId!==r[side==='left'?'leftVersionId':'rightVersionId']) changed();
    }
    return r;
  }
  const first=relation(q.relationshipIds[0]),second=relation(q.relationshipIds[1]);
  if (first.rightAssetId!==second.leftAssetId || first.rightVersionId!==second.leftVersionId ||
      new Set([first.leftAssetId,first.rightAssetId,second.rightAssetId]).size!==3 ||
      JSON.stringify(first.report.lineage.right)!==JSON.stringify(second.report.lineage.left)) {
    invalid('两条关系必须在同一合同资产版本对接，且三表必须不同');
  }
  return {first,second,
    subjects:[first.report.lineage.left,[first.leftKeys[0]!],null] as [Evidence,string[],string|null],
    contracts:[first.report.lineage.right,[second.leftKeys[0]!,first.rightKeys[0]!,q.contractAmount,q.contractDate,
      ...(q.status==='all-effective'?[]:[q.status.field])],q.contractAmount] as [Evidence,string[],string|null],
    receipts:[second.report.lineage.right,[q.receiptId,second.rightKeys[0]!,q.receiptAmount,q.receiptDate],q.receiptAmount] as [Evidence,string[],string|null]};
}

function snapshot(d:MetricDeps,p:string,q:MetricQuery,guard?:()=>void) {
  const {first,second,subjects,contracts,receipts}=metricLayout(d,p,q);
  const a=bind(d,p,'subjects',...subjects,guard);
  const b=bind(d,p,'contracts',...contracts,guard);
  const c=bind(d,p,'receipts',...receipts,guard);
  const input:MetricInput={
    subjects:a.rows.map(r=>({subjectId:r[0]!})),
    contracts:b.rows.map(r=>({contractId:r[0]!,subjectId:r[1]!,amount:r[2]!,startDay:r[3]!,status:r[4]})),
    receipts:c.rows.map(r=>({receiptId:r[0]!,contractId:r[1]!,amount:r[2]!,paidDay:r[3]!}))
  };
  return {
    input,coordinates:{subjects:a.coordinates,contracts:b.coordinates,receipts:c.coordinates},
    source:{subjects:a.source,contracts:b.source,receipts:c.source},
    relationshipHashes:[sha(JSON.stringify(first)),sha(JSON.stringify(second))],
    missingSignatures:[...a.missing,...b.missing,...c.missing]
  };
}

export type MetricSnapshot=ReturnType<typeof snapshot>;

export function metricPeriod(query:MetricQuery):Period {
  const period:Period={from:query.from,asOf:query.asOf,mode:query.mode,
    activeValue:query.status==='all-effective'?null:query.status.activeValue};
  checkPeriod(period);
  return period;
}

/** Source objects, signed field mappings and rows are copied from one sealed
 * input snapshot. Calculation may evaluate this same frozen input twice. */
export function metricSnapshot(d:MetricDeps,projectId:string,query:MetricQuery,guard?:()=>void):MetricSnapshot {
  const read=()=>snapshot(d,projectId,query,guard);
  return d.db.isTransaction?read():withReadTransaction(d.db,read);
}
export function checkMetricSnapshot(projectId:string,query:MetricQuery,period:Period,inputs:MetricSnapshot,guard?:()=>void) {
  const {input,coordinates,source,relationshipHashes,missingSignatures}=inputs;
  guard?.();
  const calculation=verifyMetrics(input,period,coordinates);
  const report={projectId,query,source,relationshipHashes,missingSignatures,...calculation,
    eligibleForReview:calculation.verified && !missingSignatures.length};
  const encoded=JSON.stringify(report);
  if (Buffer.byteLength(encoded)>METRIC_LIMITS.responseBytes) reject('核验结果超过 6 MiB，请缩小输入；未截断输出');
  return {...report,fingerprint:sha(encoded)};
}

/** Preserve the exact registry fingerprint and report of established runs. */
export function verifyProjectMetrics(d:MetricDeps,projectId:string,body:unknown,guard?:()=>void) {
  const query=parseMetricQuery(body),period=metricPeriod(query);
  return checkMetricSnapshot(projectId,query,period,metricSnapshot(d,projectId,query,guard),guard);
}
