import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { stableKeyFor } from '@datapilot/ingest';
import { AppError } from '../../errors.js';
import { withReadTransaction } from '../../db/transaction.js';
import { definition, identifier, invalid, makePlan, object, requireProject, safeDirs, sha, stale,
  type Plan, type Output } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { getConfirmedRelationship } from '../relationships/service.js';
import { JOIN_LIMITS, planJoin, readJoinRequest, type JoinRequest } from '../multi-pilot/request.js';
import { runMultiPilot } from '../multi-pilot/routes.js';
import { canceled } from '../multi-pilot/executor.js';

type Pilot = Awaited<ReturnType<typeof runMultiPilot>>;
export interface JoinSpec { name:string; layer:string; query:JoinRequest }

export function readSpec(input:unknown) {
  const b=object(input,['name','layer','query','expectedFingerprint']);
  const query=readJoinRequest(b.query);
  if (typeof b.name!=='string' || typeof b.layer!=='string') invalid('请填写双表任务名称及输出层级');
  if (b.expectedFingerprint!==undefined &&
      (typeof b.expectedFingerprint!=='string' || !/^[0-9a-f]{64}$/.test(b.expectedFingerprint))) {
    invalid('请传入有效的原试算指纹');
  }
  return {spec:{name:b.name.trim(),layer:b.layer.trim(),query},expectedFingerprint:b.expectedFingerprint};
}
function mismatch():never {
  stale('签认关系、资产内容、字段或知识版本已改变，请返回双表试算重新核对');
}
function unavailable(message:string):never {throw new AppError(422,'VALIDATION_FAILED',message);}

// The ordinary ETL engine is used only for validated source bindings and CSV
// read-back. It is NOT asked to simulate a JOIN or to replace an input.
function pins(d:EtlDeps,p:string,spec:JoinSpec) {
  const project=requireProject(d,p);
  safeDirs(d.storage,project.directoryName);
  const rel=getConfirmedRelationship(d.db,p,spec.query.relationshipId);
  if (!rel || !rel.confirmedAt || rel.leftAssetId===rel.rightAssetId) mismatch();
  const fields=(assetId:string)=>d.assets.getAsset(p,assetId).fields.map(f=>f.stableKey);
  const selected=planJoin(spec.query,rel,{left:fields(rel.leftAssetId),right:fields(rel.rightAssetId)});
  function bind(assetId:string,assetVersionId:string,keys:string[]) {
    const definitionPin=definition({name:spec.name,layer:spec.layer,assetId,assetVersionId,
      columns:keys.map((source,i)=>({source,as:'c'+i}))});
    const anchor=makePlan(d,p,definitionPin);
    const dir=project.directoryName;
    const folder=lstatSync(d.storage.derivedAbsolute(dir,assetVersionId),{throwIfNoEntry:false});
    if (!folder?.isDirectory() || folder.isSymbolicLink()) mismatch();
    const file=lstatSync(d.storage.rowStorePaths(dir,assetVersionId).rows,{throwIfNoEntry:false});
    if (!file?.isFile() || file.isSymbolicLink()) mismatch();
    if (file.size>JOIN_LIMITS.sourceBytes+512*1024) unavailable('单表规范化输入超过双表加工上限');
    return anchor;
  }
  const left=bind(rel.leftAssetId,rel.leftVersionId,selected.fields.left);
  const right=bind(rel.rightAssetId,rel.rightVersionId,selected.fields.right);
  return {left,right,relationshipHash:sha(JSON.stringify(rel))};
}

function verifyFile(d:EtlDeps,anchor:Plan,source:Pilot['source']['left']) {
  if (anchor.spec.assetId!==source.assetId || anchor.spec.assetVersionId!==source.versionId ||
      anchor.inputRows!==source.scannedRows || anchor.contentHash!==source.contentHash ||
      anchor.schemaHash!==source.schemaHash || anchor.sourceId!==source.sourceId ||
      JSON.stringify(anchor.inputs.map(x=>x.fieldKey))!==JSON.stringify(source.fields)) mismatch();
  const content=createHash('sha256'), coords=createHash('sha256');
  const parts=new Set<number>();
  let scanned=0, bytes=0;
  const result=d.assets.iterateVersionRows(anchor.projectId,source.versionId,row=>{
    const line=JSON.stringify({r:row.r,e:row.e??null})+'\n';
    bytes+=Buffer.byteLength(line);
    if (bytes>JOIN_LIMITS.sourceBytes || ++scanned>source.scannedRows || row.n!==scanned ||
        !Number.isSafeInteger(row.p) || row.p<0 || !Number.isSafeInteger(row.s) || row.s<1) mismatch();
    content.update(line);
    coords.update(JSON.stringify([row.n,row.p,row.s])+'\n');
    parts.add(row.p);
  });
  if (scanned!==source.scannedRows || result.rowCount!==scanned ||
      content.digest('hex')!==source.contentHash || coords.digest('hex')!==source.coordinateHash ||
      [...parts].some(n=>!result.partsByOrdinal.has(n))) mismatch();
}

function resultOf(pilot:Pilot):Output {
  if (pilot.truncated || pilot.lineage.length!==pilot.rows.length ||
      pilot.totalRows!==pilot.rows.length || pilot.totalRows>JOIN_LIMITS.resultRows) {
    unavailable('结果被截断。仅能发布不超过 200 行的完整结果，请缩小范围或调整试算行数');
  }
  if (!pilot.totalRows) unavailable('结果没有记录，未创建空资产');
  const columns=pilot.columns;
  if (new Set(columns.map(stableKeyFor)).size!==columns.length) unavailable('输出字段键冲突，请重新选择字段');
  const rows=pilot.rows.map(row=>{
    if (row.length!==columns.length) mismatch();
    const cells=row.map(value=>{
      if (value===null) unavailable('输出含 SQL NULL，当前 CSV 产物不能无损区分 NULL 和空串，请修改投影或关联方式');
      return value;
    });
    if (cells.every(c=>!c.trim())) unavailable('输出含全空记录，请至少选择一个非空标识字段');
    return cells;
  });
  const resultHash=sha(JSON.stringify({columns,rows}));
  return {columns,rows,resultHash,inputRows:pilot.source.left.scannedRows+pilot.source.right.scannedRows,
    outputRows:rows.length};
}

function impacts(pilot:Pilot) {
  const r=pilot.diagnostics;
  const flags:string[]=[];
  if (r.leftRepeated>0 || r.rightRepeated>0) flags.push('repeated_input');
  if (r.leftUnmatched>0 || r.rightUnmatched>0) flags.push('unmatched_input');
  if (r.joinRows!==pilot.totalRows) flags.push('filtered_rows');
  if (r.amount && r.amount.filtered!==r.amount.uniqueFiltered) flags.push('duplicated_amount');
  return flags;
}

/** No transaction crosses the worker await. Caller must validate under its
 * own IMMEDIATE transaction before recording any confirmation or publication. */
export async function calculate(d:EtlDeps,p:string,spec:JoinSpec,signal:AbortSignal,expectedFingerprint?:string) {
  if (signal.aborted) throw canceled();
  const anchors=withReadTransaction(d.db,()=>pins(d,p,spec));
  const pilot=await runMultiPilot(d,p,spec.query,signal);
  if (expectedFingerprint && pilot.fingerprint!==expectedFingerprint) mismatch();
  const output=resultOf(pilot);
  const plan={
    engine:'signed-pair-v1',projectId:p,spec,anchors,source:pilot.source,
    sql:pilot.sql,params:pilot.params,columns:output.columns,outputRows:output.outputRows,
    resultHash:output.resultHash,fingerprint:pilot.fingerprint,diagnostics:pilot.diagnostics,
    impacts:impacts(pilot)
  };
  if (signal.aborted) throw canceled();
  return {plan,output,executionId:pilot.executionId,planHash:sha(JSON.stringify(plan))};
}
export type Computation=Awaited<ReturnType<typeof calculate>>;
export type PairPlan=Computation['plan'];
export function revalidate(d:EtlDeps,p:string,plan:PairPlan) {
  if (!d.db.isTransaction || plan.projectId!==identifier(p)) mismatch();
  const current=pins(d,p,plan.spec);
  if (sha(JSON.stringify(current))!==sha(JSON.stringify(plan.anchors))) mismatch();
  verifyFile(d,current.left,plan.source.left);
  verifyFile(d,current.right,plan.source.right);
}
