import { createHash } from 'node:crypto';
import { AppError } from '../../errors.js';
import { identifier, requireProject, sha } from '../etl/engine.js';
import { conflict, decodeResult, inconsistent, perform, toolName,
  type AgentDeps, type Tool, type Result, type Reason } from '../local-agent/model.js';
import { assertDraftBasis } from './draft-scope.js';
import type { Run } from './store.js';

// Public policy is a static contract, not a client supplied execution request.
// Registry revision 1 is immutable. Future tools / changes require a new version.
export const policies={
  'project.counts':{name:'盘点项目',dependsOn:[],expected:'本项目可用资产和指标定义的数量',
    check:'只统计当前启用来源的已封存资产及当前项目指标，不读取明细，也不推断业务含义',
    permission:'project:metadata:read',risk:'只读元数据',input:'current-project',output:'counts',timeoutMs:3000},
  'metric.verify':{name:'复算指标',dependsOn:['project.counts'],expected:'两路计算的核验结果与差异数量',
    check:'当前指标定义、三表版本和已签认关系必须匹配；两路结果逐主体一致才算通过',
    permission:'project:metric:verify',risk:'只读三表明细，仅返回汇总',input:'pinned-metric',output:'verification',timeoutMs:12000}
} as const satisfies Record<Tool,object>;

export type VersionRef={assetId:string;versionId:string;version:number;role:'inventory'|'subjects'|'contracts'|'receipts'};
export type ReadScope={total:number;digest:string;versions:VersionRef[]};
export type Proof={v:1;elapsedMs:number;status:'checked'|'stale'|'unavailable'|'timeout'|'invalid-output';
  outputHash:string|null;scope:ReadScope|null};

const hex=/^[0-9a-f]{64}$/;
const integer=(x:unknown):x is number=>Number.isSafeInteger(x) && (x as number)>=0;
const cap=12;
export const resultDigest=(result:Result|null)=>result?sha(JSON.stringify(result)):null;

function ref(r:VersionRef):VersionRef {
  if(!integer(r.version) || r.version<1 || !['inventory','subjects','contracts','receipts'].includes(r.role)) inconsistent();
  return {assetId:identifier(r.assetId),versionId:identifier(r.versionId),version:r.version,role:r.role};
}

// Reconstruct a strict public record. No caller-supplied labels, raw SQL,
// secrets, row data or file locations are copied into receipts.
export function checkedProof(proof:Proof,tool:Tool,result:Result|null,reason:Reason|null):Proof {
  if(!proof || proof.v!==1 || !integer(proof.elapsedMs) ||
    !['checked','stale','unavailable','timeout','invalid-output'].includes(proof.status) ||
    proof.outputHash!==resultDigest(result) || (proof.status==='checked')!==(result!==null) ||
    (proof.status==='stale' && reason!=='stale') ||
    (proof.status==='timeout' && proof.elapsedMs<policies[tool].timeoutMs) ||
    (proof.status==='checked' && proof.elapsedMs>=policies[tool].timeoutMs) ||
    (['unavailable','timeout','invalid-output'].includes(proof.status) && reason!=='unavailable')) inconsistent();
  let scope:ReadScope|null=null;
  if(proof.scope!==null) {
    const {total,digest,versions}=proof.scope;
    if(!integer(total) || typeof digest!=='string' || !hex.test(digest) || !Array.isArray(versions) ||
      versions.length!==Math.min(cap,total) || !result) inconsistent();
    const safe=versions.map(ref);
    if(new Set(safe.map(x=>x.assetId)).size!==safe.length || new Set(safe.map(x=>x.versionId)).size!==safe.length) inconsistent();
    if(tool==='project.counts') {
      if(!('assetCount' in result) || result.assetCount!==total || safe.some(r=>r.role!=='inventory')) inconsistent();
    } else if(!('verified' in result) || total!==3 || safe.map(x=>x.role).join(',')!=='subjects,contracts,receipts') inconsistent();
    if(total<=cap && digest!==scopeDigest(safe)) inconsistent();
    scope={total,digest,versions:safe};
  } else if(result) inconsistent();
  return {v:1,elapsedMs:proof.elapsedMs,status:proof.status,outputHash:proof.outputHash,scope};
}

function scopeDigest(rows:VersionRef[]) {
  const h=createHash('sha256');
  for(const row of rows) h.update(JSON.stringify(row)+'\n');
  return h.digest('hex');
}

function inventory(d:AgentDeps,p:string,guard:()=>void):ReadScope {
  const rows=d.db.prepare(`SELECT a.id AS assetId,v.id AS versionId,v.version_number AS version
    FROM assets a JOIN asset_versions v ON v.id=a.active_version_id AND v.project_id=a.project_id
    AND v.asset_id=a.id AND v.status='sealed'
    JOIN data_sources s ON s.id=a.source_id AND s.project_id=a.project_id AND s.status='enabled'
    WHERE a.project_id=? ORDER BY a.id`).iterate(p);
  const hash=createHash('sha256'),versions:VersionRef[]=[];
  let total=0;
  for(const r of rows) {
    guard();
    const item=ref({assetId:String(r.assetId),versionId:String(r.versionId),version:Number(r.version),role:'inventory'});
    hash.update(JSON.stringify(item)+'\n');
    if(total++<cap) versions.push(item);
  }
  return {total,digest:hash.digest('hex'),versions};
}

class Deadline extends Error {}
export const timeMs=()=>Number(process.hrtime.bigint()/1000000n);
export function dispatch(d:AgentDeps,p:string,run:Run,tool:Tool,now=timeMs) {
  const rule=policies[toolName(tool)];
  const done=run.timeline.filter(x=>x.kind==='executed');
  if(!d.db.isTransaction || run.projectId!==p || !run.lease.canDispatch || !run.lease.granted ||
    run.lease.paused || run.lease.stopped || run.state!=='suggested' || run.nextTool!==tool ||
    run.budget.calls>run.budget.callLimit || run.budget.calls<1 || done.length!==rule.dependsOn.length ||
    rule.dependsOn.some((key,i)=>done[i]?.tool!==key) ||
    (rule.input==='pinned-metric' && !run.metric)) conflict();
  const start=now();
  const guard=()=>{if(now()-start>=rule.timeoutMs) throw new Deadline();};
  const end=(status:Proof['status'],reason:Reason|null,result:Result|null,scope:ReadScope|null)=>{
    const elapsedMs=now()-start;
    if(elapsedMs>=rule.timeoutMs) {
      reason='unavailable';result=null;scope=null;status='timeout';
    }
    const proof=checkedProof({v:1,elapsedMs,status,outputHash:resultDigest(result),scope},tool,result,reason);
    return {reason,result,proof};
  };
  try {
    requireProject(d,p);
    if(run.draftScope) assertDraftBasis(d,p,run.metric,run.draftScope,run.countsVersion);
    guard();
    let scope:ReadScope|null=null;
    const output=perform(d,p,tool,run.metric,guard,sources=>{
      if(tool!=='metric.verify') inconsistent();
      const versions=(['subjects','contracts','receipts'] as const).map(role=>{
        const {assetId,versionId}=sources[role];
        const version=d.db.prepare(`SELECT version_number AS n FROM asset_versions
          WHERE project_id=? AND asset_id=? AND id=? AND status='sealed'`).get(p,assetId,versionId)?.n;
        return ref({assetId,versionId,version:Number(version),role});
      });
      scope={total:3,digest:scopeDigest(versions),versions};
    },run.countsVersion);
    guard();
    if(!output.result && output.reason==='stale') return end('stale','stale',null,null);
    if(tool==='project.counts') scope=inventory(d,p,guard);
    try {
      const result=decodeResult(tool,JSON.stringify(output.result),run.countsVersion);
      if(!result || JSON.stringify(result)!==JSON.stringify(output.result)) inconsistent();
      const requestReason='assetCount' in result || result.status==='matched'?null:
        result.status==='blocked'?'bad-input':result.status;
      if(output.reason!==requestReason) inconsistent();
      return end('checked',requestReason,result,scope);
    } catch {
      return end('invalid-output','unavailable',null,null);
    }
  } catch(e) {
    if(e instanceof Deadline) return end('timeout','unavailable',null,null);
    const stale=e instanceof AppError && [404,409,422].includes(e.statusCode);
    return end(stale?'stale':'unavailable',stale?'stale':'unavailable',null,null);
  }
}
