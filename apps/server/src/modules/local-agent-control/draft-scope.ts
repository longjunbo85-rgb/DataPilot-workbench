import { catalogInventory } from '../metric-catalog/service.js';
import { invalid, requireProject, sha, stale } from '../etl/engine.js';
import { signedDraftSource } from '../knowledge/provenance.js';
import { getKnowledgeSnapshot } from '../knowledge/service.js';
import { latest, type AgentDeps, type MetricPin } from '../local-agent/model.js';
import { getConfirmedRelationship } from '../relationships/service.js';

type Asset={id:string; name:string; revision:number; versionId:string; version:number;
  contentHash:string; schemaHash:string; sourceId:string};
type Input={role:'主体'|'合同'|'回款'; asset:Asset; fields:string[]};
type Citation={kind:'field'|'relationship';id:string;role:string;title:string;summary:string;unit:string;
  version:string;at:string;fingerprint:string};
function citation(d:AgentDeps,p:string,kind:Citation['kind'],id:string,role:string,unit=''):Citation {
  const hit=signedDraftSource(d.db,p,kind,id);
  if(!hit) stale('找不到当前有效的签认来源，请在知识与关联中重新核对。');
  return {kind,id,role,title:hit.title,summary:hit.snippet,unit,version:hit.versionLabel,
    at:hit.recordedAt,fingerprint:hit.fingerprint};
}

function inventory(d:AgentDeps,p:string) {
  const assets=d.db.prepare(`SELECT a.id,a.name,a.revision,v.id AS versionId,v.version_number AS version,
    v.content_hash AS contentHash,v.schema_hash AS schemaHash,s.id AS sourceId
    FROM assets a JOIN asset_versions v ON v.id=a.active_version_id AND v.asset_id=a.id
      AND v.project_id=a.project_id AND v.status='sealed'
    JOIN data_sources s ON s.id=a.source_id AND s.project_id=a.project_id AND s.status='enabled'
    WHERE a.project_id=? ORDER BY a.id LIMIT 513`).all(p) as unknown as Asset[];
  const metrics=d.db.prepare(`SELECT definition_id AS id,max(revision) AS revision FROM metric_registry_definitions
    WHERE project_id=? GROUP BY definition_id ORDER BY definition_id LIMIT 513`).all(p);
  if (assets.length>512 || metrics.length>512) invalid('语句草案暂支持至多 512 项可用资产和 512 个指标，请使用原核对入口');
  return {assets,metrics};
}

// This is a metadata preflight, not the calculation. The existing verifier
// still re-reads actual source rows and independently checks the fingerprint.
function metricBasis(d:AgentDeps,p:string,pin:MetricPin,assets:readonly Asset[],items:Citation[]) {
  const def=latest(d,p,pin), q=def.query;
  if(q.mode!=='contract-grain') invalid('语句草案支持已保存的合同粒度指标，不支持教学错例');
  const related=q.relationshipIds.map(id=>{
    const r=getConfirmedRelationship(d.db,p,id);
    if(!r || r.cardinality!=='1:N' || r.window || r.leftKeys.length!==1 || r.rightKeys.length!==1) {
      stale('指标的签认关系已失效或不符合三表核验，请先检查指标定义');
    }
    return r;
  });
  const [a,b]=related as [typeof related[number],typeof related[number]];
  if(a.rightAssetId!==b.leftAssetId || a.rightVersionId!==b.leftVersionId ||
      JSON.stringify(a.report.lineage.right)!==JSON.stringify(b.report.lineage.left) ||
      new Set([a.leftAssetId,a.rightAssetId,b.rightAssetId]).size!==3) stale('指标的三表依赖不一致');
  const field=d.db.prepare(`SELECT f.name FROM asset_fields f JOIN field_mappings m ON m.field_id=f.id
    WHERE f.project_id=? AND f.asset_id=? AND f.stable_key=? AND m.project_id=f.project_id AND m.asset_version_id=?`);
  const decisions=d.db.prepare(`SELECT id FROM t4_knowledge_events WHERE project_id=? AND asset_id=?
    AND asset_version_id=? AND field_key=? AND kind='decision' AND revision=? AND candidate_id=?`);
  const sources:(Input & {fingerprint:string})[]=[];
  function bind(role:Input['role'],proof:typeof a.report.lineage.left,id:string,version:string,keys:string[],amount?:string) {
    const asset=assets.find(x=>x.id===id && x.versionId===version);
    if(!asset || proof.assetId!==id || proof.versionId!==version ||
      proof.contentHash!==asset.contentHash || proof.schemaHash!==asset.schemaHash) {
      stale('指标引用的封存版本或数据源已变化');
    }
    if(new Set(keys).size!==keys.length) stale('指标字段重复占用多个角色，请核对指标定义');
    const fields=keys.map(key=>{
      const row=field.get(p,id,key,version);
      if(!row || typeof row.name!=='string') stale('指标引用的字段不在当前输入版本');
      const knowledge=getKnowledgeSnapshot(d.db,p,id,version,key);
      if(knowledge.status==='candidate' || knowledge.status==='conflict' ||
        (key===amount && (knowledge.status!=='confirmed' || knowledge.confirmed?.unit!=='元'))) {
        stale('指标字段仍有待确认的口径，或金额未签认为元');
      }
      if(knowledge.confirmed) {
        const ref=decisions.get(p,id,version,key,knowledge.revision,knowledge.confirmed.id);
        if(typeof ref?.id!=='string') stale('签认事件缺失，不可创建核验草案');
        items.push(citation(d,p,'field',ref.id,role,knowledge.confirmed.unit));
      }
      return {key,name:row.name,revision:knowledge.revision,status:knowledge.status,decision:knowledge.confirmed?.id??null};
    });
    sources.push({role,asset,fields:fields.map(f=>f.name),fingerprint:sha(JSON.stringify(fields))});
  }
  bind('主体',a.report.lineage.left,a.leftAssetId,a.leftVersionId,[a.leftKeys[0]!]);
  bind('合同',a.report.lineage.right,a.rightAssetId,a.rightVersionId,[b.leftKeys[0]!,a.rightKeys[0]!,q.contractAmount,q.contractDate,
    ...(q.status==='all-effective'?[]:[q.status.field])],q.contractAmount);
  bind('回款',b.report.lineage.right,b.rightAssetId,b.rightVersionId,[q.receiptId,b.rightKeys[0]!,q.receiptAmount,q.receiptDate],q.receiptAmount);
  items.push(citation(d,p,'relationship',a.id,'主体 → 合同'),citation(d,p,'relationship',b.id,'合同 → 回款'));
  return {definition:{...pin,name:def.name,from:q.from,through:q.asOf},sources,edges:related.map(r=>sha(JSON.stringify(r)))};
}

const display=({id,name,versionId,version}:Asset)=>({id,name,versionId,version});

/** Run synchronously inside the caller's read or write transaction. No row
 * store, model, file access, SQL generation or unbound parameters. */
export function draftBasis(d:AgentDeps,p:string,pin:MetricPin|null,countsVersion:1|2=1) {
  const project=requireProject(d,p);
  const {assets,metrics}=inventory(d,p);
  const items:Citation[]=[];
  const metric=pin?metricBasis(d,p,pin,assets,items):null;
  // Keep the exact v1 input digest for old durable tasks. Only the new,
  // server-built v2 packet is issued to new metric drafts. The persisted
  // plan and event carry its digest, never dictionary prose.
  const inventoryV2=countsVersion===2?catalogInventory(d,p):null;
  if(inventoryV2&&inventoryV2.counts.definitions>512)invalid('目录超出 512 个定义，请使用原核对入口。');
  const inputScope=sha(JSON.stringify({v:countsVersion,projectId:p,projectRevision:project.revision,assets,metrics,metric,
    ...(inventoryV2?{inventoryV2}:{})}));
  const context=metric && pin?{v:2 as const,projectId:p,definitionId:pin.definitionId,definitionHash:pin.definitionHash,
    inputScope,totalFields:metric.sources.reduce((n,s)=>n+s.fields.length,0),items}:null;
  const scopeHash=context?sha(JSON.stringify(context)):inputScope;
  return {scopeHash,context,assetCount:assets.length,metricCount:inventoryV2?.counts.definitions??metrics.length,
    ...(inventoryV2?{countsVersion:2 as const,catalog:inventoryV2.counts}:{}),assets:assets.slice(0,5).map(display),
    input:metric?.sources.map(s=>({role:s.role,...display(s.asset),fields:s.fields}))??[],metric:metric?.definition??null};
}
export function assertDraftBasis(d:AgentDeps,p:string,pin:MetricPin|null,scopeHash:string,countsVersion:1|2=1) {
  const fresh=draftBasis(d,p,pin,countsVersion);
  if(fresh.scopeHash!==scopeHash && fresh.context?.inputScope!==scopeHash) {
    stale('项目范围或指标输入已变化，请重新生成语句草案');
  }
}
