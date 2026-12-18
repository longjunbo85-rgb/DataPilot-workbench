import { lstatSync } from 'node:fs';
import type { CatalogInput, CatalogSource, GroupMetricDefinition, PairDefinition } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { sha } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { getKnowledgeSnapshot } from '../knowledge/service.js';
import { getRelationshipReference } from '../relationships/service.js';
import type { Definition } from '../metric-registry/store.js';
import { bindingHeader, metricLayout } from '../metrics/bindings.js';
import { verifyGroupMetric } from '../metrics/group.js';
import { verifyProjectMetrics } from '../metrics/bindings.js';
import { pairCertificate } from '../metrics/pair.js';

export type Binding =
  | {kind:'group'; def:GroupMetricDefinition}
  | {kind:'pair'; def:PairDefinition}
  | {kind:'triple'; def:Definition};
export interface Reading {
  source:CatalogSource; reason:string|null;
  rule:string; inputs:CatalogInput[]; relations:string[];
}
type Point={assetId:string;versionId:string;contentHash:string;schemaHash:string};
const digest=(v:unknown)=>sha(JSON.stringify(v));
function describe(x:Binding) {
  if(x.kind==='group') {
    const {query:q,meaning}=x.def;
    return {rule:meaning+' · '+q.group.key+' 分组，'+(q.ratio?'金额合计比率（元）':q.amount?'笔数与金额合计（元）':'记录数'),relations:[]};
  }
  if(x.kind==='pair') return {rule:'单键 1:N · 主表全保留，按明细汇总笔数与金额（元）',relations:[x.def.query.relationId]};
  const q=x.def.query;
  return {rule:q.from+' 至 '+q.asOf+' · '+(q.mode==='contract-grain'?'合同粒度，回款额 ÷ 合同额':'教学错例：明细直接关联'),
    relations:q.relationshipIds};
}

/** Metadata projection only. Reuse real bindings; don't scan row stores or run a verification here. */
export function inspectMetadata(d:EtlDeps,p:string,x:Binding):Reading {
  const out:Reading={...describe(x),source:'valid',reason:null,inputs:[]};
  const problem=(source:CatalogSource,reason:string):Reading=>({...out,source,reason});
  const point=(role:string,ref:Point,fields:string[])=>{
    const {assetId,versionId,contentHash}=ref;
    out.inputs.push({role,assetId,versionId,contentHash,fields});
    const version=d.db.prepare(`SELECT a.active_version_id AS active,s.status AS source,v.status,v.content_hash AS content,
      v.schema_hash AS schema FROM assets a JOIN asset_versions v ON a.project_id=v.project_id AND a.id=v.asset_id
      JOIN data_sources s ON s.id=a.source_id AND s.project_id=a.project_id
      WHERE a.project_id=? AND a.id=? AND v.id=?`).get(p,assetId,versionId);
    if(!version||version.source!=='enabled') return problem('unavailable',role+'版本不可访问或来源已停用。');
    if(version.active!==versionId||version.status!=='sealed'||version.content!==contentHash||version.schema!==ref.schemaHash)
      return problem('drift',role+'封存版本、内容或结构已变化。');
    const dir='project-'+p;
    const folder=lstatSync(d.storage.derivedAbsolute(dir,versionId),{throwIfNoEntry:false});
    if(!folder?.isDirectory()||folder.isSymbolicLink())return problem('unavailable',role+'版本目录不可访问。');
    const file=lstatSync(d.storage.rowStorePaths(dir,versionId).rows,{throwIfNoEntry:false});
    if(!file?.isFile()||file.isSymbolicLink())return problem('unavailable',role+'封存数据不可访问。');
  };
  const field=(a:Point,pin:{key:string;knowledgeId:string|null;revision:number},unit?:string|null)=>{
    const k=getKnowledgeSnapshot(d.db,p,a.assetId,a.versionId,pin.key);
    if(k.status==='conflict')return problem('conflict',pin.key+' 存在冲突口径。');
    if(!k.confirmed||k.status!=='confirmed')return problem('unavailable',pin.key+' 缺少有效签认。');
    if(k.revision!==pin.revision||k.confirmed.id!==pin.knowledgeId||unit!==undefined&&k.confirmed.unit!==unit)
      return problem('drift',pin.key+' 的签认版本或单位已变化。');
  };
  try {
    if(x.kind==='group'){
      const {query:q,source:s}=x.def,ref={...s,assetId:q.assetId,versionId:q.versionId};
      const failure=point('分组表',ref,s.bindings.map(v=>v.key));
      if(failure)return failure;
      for(const f of s.bindings){const issue=field(ref,f,f.unit);if(issue)return issue;}
      return out;
    }
    if(x.kind==='pair'){
      const {query:q,source:{left,right}}=x.def;
      const issues=[point('主表',left,[q.master.key]),point('明细表',right,[q.detail.key,q.amount.key])];
      const failure=issues.find(Boolean)??field(left,q.master)??field(right,q.detail)??field(right,q.amount,'元');
      if(failure)return failure;
      const r=getRelationshipReference(d.db,p,q.relationId);
      if(!r)return problem('unavailable','签认关系不可访问。');
      if(r.status!=='confirmed'||r.report.blocked||digest(r)!==x.def.relationshipHash)return problem('drift','关联关系或签认依据已变化。');
      return out;
    }
    const q=x.def.query;
    const [a,b]=q.relationshipIds.map(id=>getRelationshipReference(d.db,p,id));
    if(!a||!b)return problem('unavailable','缺少原签认关系。');
    const refs=[
      point('主体',a.report.lineage.left,a.leftKeys),
      point('合同',a.report.lineage.right,[...b.leftKeys,...a.rightKeys,q.contractAmount,q.contractDate,...(q.status==='all-effective'?[]:[q.status.field])]),
      point('回款',b.report.lineage.right,[q.receiptId,...b.rightKeys,q.receiptAmount,q.receiptDate])
    ];
    const broken=refs.find(Boolean);
    if(broken)return broken;
    for(const input of out.inputs)for(const key of input.fields) {
      const k=getKnowledgeSnapshot(d.db,p,input.assetId,input.versionId,key);
      if(k.status==='conflict')return problem('conflict',key+' 存在冲突口径。');
      if(k.status==='candidate')return problem('drift',key+' 的签认待重新确认。');
    }
    const layout=metricLayout(d,p,q);
    const source={subjects:bindingHeader(d,p,'subjects',...layout.subjects).source,
      contracts:bindingHeader(d,p,'contracts',...layout.contracts).source,
      receipts:bindingHeader(d,p,'receipts',...layout.receipts).source};
    const audit=d.db.prepare(`SELECT json_extract(safe_metadata,'$.inputDigest') AS digest FROM audit_events
      WHERE project_id=? AND subject=? AND action='metric.registry.save' AND outcome='success'
      AND json_extract(safe_metadata,'$.revision')=? ORDER BY seq DESC LIMIT 1`).get(p,'metric:'+x.def.id,x.def.revision);
    if(!audit?.digest)return problem('unchecked','旧版无来源摘要，请打开详情复核。');
    if(audit.digest!==digest([x.def.definitionHash,source,[digest(a),digest(b)]]))
      return problem('drift','引用的输入版本、关系或字段签认已变化。');
    if(Object.values(source).some(s=>s.inputs.some(i=>!i.knowledge)))
      return problem('unchecked','部分非金额字段未签认，可复算，不能签认结果。');
    return out;
  } catch(e){
    return e instanceof AppError&&e.statusCode===409?problem('drift',e.message):
      problem('unavailable','无法读取核验依赖，未认定来源有效。');
  }
}

/** Explicit detail view, never the write-audit pair preview. No durable calculation is created. */
export function recheck(d:EtlDeps,p:string,x:Binding,meta:Reading):Reading {
  if(meta.source!=='valid'&&meta.source!=='unchecked')return meta;
  try {
    const actual=x.kind==='group'?verifyGroupMetric(d,p,x.def.query):
      x.kind==='pair'?pairCertificate(d,p,x.def.query):verifyProjectMetrics(d,p,x.def.query);
    if(actual.fingerprint!==x.def.expectedFingerprint)
      return {...meta,source:'drift',reason:'当前输入或签认依据与定义指纹不同。'};
    if('missingSignatures' in actual&&actual.missingSignatures.length)
      return {...meta,source:'unchecked',reason:'部分非金额字段未签认，仅可核对，不可签认发布。'};
    return {...meta,source:'valid',reason:null};
  } catch(e){
    return {...meta,source:e instanceof AppError&&e.statusCode===409?'drift':'unavailable',
      reason:e instanceof AppError?e.message:'当前无法复核来源，请检查封存版本。'};
  }
}
