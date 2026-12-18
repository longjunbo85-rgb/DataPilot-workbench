import type { ProjectCountsV2 } from '@datapilot/contracts';
import { catalogInventory } from '../metric-catalog/service.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, sha, stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { definition } from '../metric-registry/store.js';
import { verifyProjectMetrics } from '../metrics/bindings.js';

export type AgentDeps=EtlDeps;
export type Tool='project.counts'|'metric.verify';
export type State='planned'|'selecting'|'suggested'|'completed'|'blocked'|'stopped';
export type Kind=Exclude<State,'completed'>|'executed';
export type Reason='budget'|'provider'|'invalid-tool'|'stale'|'unavailable'|'mismatch'|'teaching-only'|'bad-input';
export type Action='create'|'suggest'|'execute'|'stop';
export interface MetricPin {definitionId:string; revision:number; definitionHash:string}
export type Counts={assetCount:number;metricCount:number;countsVersion?:never}|ProjectCountsV2;
export function inventoryVersion(v:unknown):1|2 {
  if(v===undefined)return 1;
  if(v!==2)invalid('仅支持默认盘点或目录盘点 v2。');
  return 2;
}
export type Recheck={
  status:'matched'|'mismatch'|'teaching-only'|'blocked'; verified:boolean; subjectCount:number; differenceCount:number;
  issueCount:number; missingSignatures:number; fingerprint:string
};
export type Result=Counts|Recheck;
export interface Entry {
  revision:number;cursor:number;at:string;kind:Kind;tool:Tool|null;requestId:string;step:number;
  reason:Reason|null;result:Result|null;
}
export type Command={action:Action;requestId:string;hash:string};

export function inconsistent():never {stale('助手计划、步骤或回执不一致，请重新核对');}
export function conflict():never {
  throw new AppError(409,'REVISION_CONFLICT','助手状态已变化，请刷新后再选择下一步');
}
export function positive(v:unknown,max=7):number {
  if (typeof v!=='number' || !Number.isSafeInteger(v) || v<1 || v>max) invalid('开启计划或操作时请指定有效的版本及预算');
  return v;
}
export function parsePin(v:unknown):MetricPin|null {
  if (v===undefined) return null;
  const m=object(v,['definitionId','revision','definitionHash']);
  if (typeof m.definitionHash!=='string' || !/^[a-f0-9]{64}$/.test(m.definitionHash)) invalid('指标定义指纹无效');
  return {definitionId:identifier(m.definitionId),revision:positive(m.revision,1_000_000),definitionHash:m.definitionHash};
}
export function toolName(v:unknown):Tool {
  if (v!=='project.counts' && v!=='metric.verify') invalid('只能执行已建议的本项目只读工具');
  return v;
}
export function planFor(metric:MetricPin|null):Tool[] {
  return metric?['project.counts','metric.verify']:['project.counts'];
}
export function hashPlan(projectId:string,runId:string,metric:MetricPin|null,callLimit:number,expected:string|null,draftScope?:string,countsVersion:1|2=1) {
  return sha(JSON.stringify({projectId,runId,metric,callLimit,expected,plan:planFor(metric),provider:'local',...(draftScope?{draftScope}:{}),...(countsVersion===2?{countsVersion}:{})}));
}
export function intent(action:Action,id:unknown,body:unknown):Command {
  return {action,requestId:identifier(id),hash:sha(JSON.stringify({action,body}))};
}
export function latest(d:AgentDeps,p:string,pin:MetricPin) {
  const current=definition(d.db,p,pin.definitionId);
  if (current.revision!==pin.revision || current.definitionHash!==pin.definitionHash) {
    stale('指标定义已变更，请重新选择当前版本');
  }
  return current;
}

export function counts(d:AgentDeps,p:string,version:1|2=1,guard?:()=>void):Counts {
  // Only enabled, active, sealed assets. A definition is counted once across revisions.
  const row=d.db.prepare(`SELECT
    (SELECT count(*) FROM assets a JOIN asset_versions v ON v.id=a.active_version_id
      AND v.project_id=a.project_id AND v.asset_id=a.id AND v.status='sealed'
      JOIN data_sources s ON s.id=a.source_id AND s.project_id=a.project_id AND s.status='enabled'
      WHERE a.project_id=?) AS assetCount,
    (SELECT count(DISTINCT definition_id) FROM metric_registry_definitions WHERE project_id=?) AS metricCount`).get(p,p);
  if (!row) inconsistent();
  if(version===2){
    const {counts:catalog}=catalogInventory(d,p,guard);
    return {countsVersion:2,assetCount:Number(row.assetCount),metricCount:catalog.definitions,catalog};
  }
  return {assetCount:Number(row.assetCount),metricCount:Number(row.metricCount)};
}

export function perform(d:AgentDeps,p:string,tool:Tool,metric:MetricPin|null,guard?:()=>void,
  capture?:(sources:ReturnType<typeof verifyProjectMetrics>['source'])=>void,countsVersion:1|2=1):{reason:Reason|null;result:Result|null} {
  if (tool==='project.counts') return {result:counts(d,p,countsVersion,guard),reason:null};
  if (tool!=='metric.verify' || !metric) inconsistent();
  // This is the same independent calculation as the workbench, not a cached
  // receipt or model-generated query. Only aggregate diagnostics leave this scope.
  const def=latest(d,p,metric);
  const report=verifyProjectMetrics(d,p,def.query,guard);
  if (report.fingerprint!==def.expectedFingerprint) return {reason:'stale',result:null};
  capture?.(report.source);
  const result:Recheck={
    status:report.status,verified:report.verified,subjectCount:report.source.subjects.scannedRows,
    differenceCount:report.differenceCount,issueCount:report.issueCount,
    missingSignatures:report.missingSignatures.length,fingerprint:report.fingerprint
  };
  const reason=report.status==='matched'?null:report.status==='blocked'?'bad-input':report.status;
  return {result,reason};
}

function count(v:unknown):number {
  if (typeof v!=='number' || !Number.isSafeInteger(v) || v<0) inconsistent();
  return v;
}
/** Fail closed before returning persisted JSON or forwarding counts to the selector.
 * Never forward arbitrary display labels, row values, SQL, provider text or errors. */
export function decodeResult(tool:Tool|null,encoded:string|null,version:1|2=1):Result|null {
  if (encoded===null) return null;
  const v=JSON.parse(encoded) as Record<string,unknown>;
  if (!v || typeof v!=='object' || Array.isArray(v)) inconsistent();
  if (tool==='project.counts') {
    const assetCount=count(v.assetCount),metricCount=count(v.metricCount);
    if(version===1) {
      if(v.countsVersion!==undefined||v.catalog!==undefined)inconsistent();
      return {assetCount,metricCount};
    }
    const c=v.catalog as Record<string,unknown>;
    if(v.countsVersion!==2||!c||typeof c!=='object')inconsistent();
    const catalog={definitions:count(c.definitions),versions:count(c.versions),receipts:count(c.receipts),history:count(c.history),
      group:count(c.group),pair:count(c.pair),triple:count(c.triple),assistant:count(c.assistant)};
    if(catalog.definitions!==metricCount||catalog.group+catalog.pair+catalog.triple!==metricCount||
        catalog.versions<metricCount||catalog.assistant>catalog.triple)inconsistent();
    const result={countsVersion:2 as const,assetCount,metricCount,catalog};
    if(JSON.stringify(result)!==encoded)inconsistent();
    return result;
  }
  if (tool!=='metric.verify' || typeof v.fingerprint!=='string' || !/^[a-f0-9]{64}$/.test(v.fingerprint) ||
      (v.status!=='matched' && v.status!=='mismatch' && v.status!=='teaching-only' && v.status!=='blocked') ||
      v.verified!==(v.status==='matched')) inconsistent();
  return {status:v.status,verified:v.verified,subjectCount:count(v.subjectCount),
    differenceCount:count(v.differenceCount),issueCount:count(v.issueCount),
    missingSignatures:count(v.missingSignatures),fingerprint:v.fingerprint};
}
