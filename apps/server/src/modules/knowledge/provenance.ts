import type { DatabaseSync } from 'node:sqlite';
import {
  KNOWLEDGE_REF_KINDS,KNOWLEDGE_QUERY_LIMIT,KNOWLEDGE_RESULT_LIMIT,
  isKnowledgeRefKind,isKnowledgeRefState,type KnowledgeHit,type KnowledgeReference,
  type KnowledgeRefKind,type KnowledgeRefState,type KnowledgeSearch
} from '@datapilot/contracts';
import { withReadTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { identifier,invalid,object,sha } from '../etl/engine.js';
import { definition,snapshot } from '../metric-registry/store.js';
import { getRelationshipReference,getConfirmedRelationship } from '../relationships/service.js';
import { getKnowledgeById,getKnowledgeSnapshot } from './service.js';

const roles=['subjects','contracts','receipts'] as const;
const caps={field:{read:384,validate:40},relationship:{read:160,validate:24},metric:{read:96,validate:8}} as const;
const METRIC_READ_MAX=16*1024*1024;
type Quality={state:KnowledgeRefState;stateReason:string};
type Full=Pick<KnowledgeReference,'resolved'|'facts'|'inputs'>;
type Seed={id:string;kind:KnowledgeRefKind;title:string;recordedAt:string;versionLabel:string;search:string[];cost:number;load:()=>Full};
type FieldRow={id:string;candidate:string;assetId:string;assetName:string;versionId:string;version:number;fieldKey:string;
  fieldName:string;revision:number;definition:string;unit:string;sourceRef:string;decision:string;at:string};
type RelationRow={id:string;spec:string;at:string};
type MetricRow={id:string;defId:string;revision:number;title:string;query:string;at:string;cost:number};

const clip=(v:unknown,n=220)=>String(v??'').replace(/[\p{Cc}\p{Cf}]/gu,' ').trim().slice(0,n);
const normal=(v:string)=>v.normalize('NFKC').toLocaleLowerCase('zh-CN');
const quality=(state:KnowledgeRefState,stateReason:string):Quality=>({state,stateReason});
const current=quality('current','元数据与所引本地版本一致，供查看与引用；未重跑业务结果。');
const missing=()=>new AppError(404,'ROUTE_NOT_FOUND','本项目中找不到这条已签或已核验的引用');
function active(db:DatabaseSync,p:string) {
  const row=db.prepare('SELECT status FROM projects WHERE id=?').get(identifier(p));
  if(!row) throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在');
  return row.status==='active';
}
function asset(db:DatabaseSync,p:string,id:string,version:string) {
  return db.prepare(`SELECT v.content_hash AS contentHash,v.schema_hash AS schemaHash,v.version_number AS number
    FROM assets a JOIN asset_versions v ON v.project_id=a.project_id AND v.asset_id=a.id
      AND v.id=a.active_version_id AND v.status='sealed'
    JOIN data_sources s ON s.project_id=a.project_id AND s.id=a.source_id AND s.status='enabled'
    WHERE a.project_id=? AND a.id=? AND v.id=?`).get(p,id,version);
}
function make(s:Seed,q:Quality,snippet:string,fingerprint:string,facts:Full['facts'],inputs:Full['inputs']):Full {
  return {resolved:{kind:s.kind,id:s.id,title:clip(s.title,180),snippet:clip(snippet),recordedAt:s.recordedAt,
    versionLabel:s.versionLabel,fingerprint,...q},
    facts:facts.map(({label,value})=>({label,value:clip(value,2200)})),inputs};
}

function fields(db:DatabaseSync,p:string,exact?:string,previous=false) {
  return db.prepare(`SELECT d.id,c.id AS candidate,d.asset_id AS assetId,d.asset_version_id AS versionId,d.field_key AS fieldKey,
      a.name AS assetName,v.version_number AS version,f.name AS fieldName,d.revision,c.definition,c.unit,
      c.source_ref AS sourceRef,d.reason AS decision,d.created_at AS at
    FROM t4_knowledge_events d
    JOIN t4_knowledge_events c ON c.project_id=d.project_id AND c.asset_id=d.asset_id AND c.asset_version_id=d.asset_version_id
      AND c.field_key=d.field_key AND c.id=d.candidate_id AND c.kind='candidate'
    JOIN assets a ON a.project_id=d.project_id AND a.id=d.asset_id
    JOIN asset_versions v ON v.project_id=d.project_id AND v.asset_id=a.id AND v.id=d.asset_version_id
    JOIN asset_fields f ON f.project_id=d.project_id AND f.asset_id=a.id AND f.stable_key=d.field_key
    WHERE d.project_id=? AND d.kind='decision' ${exact?'AND d.id=?':`AND ${previous?'':'NOT '}EXISTS(
      SELECT 1 FROM t4_knowledge_events newer WHERE newer.project_id=d.project_id AND newer.asset_id=d.asset_id AND
      newer.asset_version_id=d.asset_version_id AND newer.field_key=d.field_key AND newer.kind='decision' AND newer.revision>d.revision)`}
    ORDER BY d.created_at DESC,d.id LIMIT ?`).all(...(exact?[p,exact,1]:[p,caps.field.read+1])) as unknown as FieldRow[];
}
function fieldSeed(db:DatabaseSync,p:string,on:boolean,d:FieldRow):Seed {
  const {assetId,versionId,fieldKey,candidate,revision}=d;
  const seed:Seed={id:d.id,kind:'field',title:d.assetName+' · '+d.fieldName,recordedAt:d.at,
    versionLabel:'资产 v'+d.version+' · 字段 r'+revision,search:[d.assetName,d.fieldName,fieldKey,d.definition,d.unit,d.sourceRef],cost:0,
    load:()=>{
      let state=quality('stale','资产版本已更换，来源已停用，或项目已归档。原签认仅供追溯。');
      if(on && asset(db,p,assetId,versionId)) {
        try {
          const n=db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM t4_knowledge_events
            WHERE project_id=? AND asset_id=? AND asset_version_id=? AND field_key=? LIMIT 513)`)
            .get(p,assetId,versionId,fieldKey)?.n;
          if(Number(n)>512) state=quality('stale','该字段历史超过本次核对范围，请到字段字典重新确认。');
          else {
            const now=getKnowledgeSnapshot(db,p,assetId,versionId,fieldKey);
            state=now.status==='conflict'?quality('conflict','同一字段出现不同候选口径。签认前，原定义暂停使用。'):
              now.status==='confirmed' && now.revision===revision && now.confirmed?.id===candidate?current:
              quality('stale','字段出现待签认候选，或已签认新修订；当前引用只保留旧记录。');
          }
        } catch {state=quality('stale','当前字段映射或签认依据无法核查。');}
      }
      return make(seed,state,d.definition+(d.unit?'（'+d.unit+'）':''),sha(JSON.stringify({
        assetId,versionId,fieldKey,candidate,decisionId:d.id,revision,definition:d.definition,unit:d.unit,sourceRef:d.sourceRef,at:d.at
      })),[
        {label:'已签释义',value:d.definition},{label:'单位',value:d.unit||'未指定'},
        {label:'原始来源引用',value:d.sourceRef},{label:'签认依据',value:d.decision},
        {label:'字段标识',value:fieldKey},{label:'签认事件',value:d.id}
      ],[{role:'字段所在资产',assetId,versionId}]);
    }};
  return seed;
}

function relations(db:DatabaseSync,p:string,exact?:string) {
  return db.prepare(`SELECT id,spec_json AS spec,confirmed_at AS at FROM t4_relationships
    WHERE project_id=? AND confirmed_at IS NOT NULL ${exact?'AND id=?':''}
    ORDER BY confirmed_at DESC,id LIMIT ?`).all(...(exact?[p,exact,1]:[p,caps.relationship.read+1])) as unknown as RelationRow[];
}
function relationSeed(db:DatabaseSync,p:string,on:boolean,d:RelationRow):Seed {
  const spec=JSON.parse(d.spec) as {label:string;cardinality:string;leftKeys:string[];rightKeys:string[]};
  const seed:Seed={id:d.id,kind:'relationship',title:spec.label,recordedAt:d.at,
    versionLabel:'已签关系 · '+spec.cardinality,search:[spec.label,spec.cardinality,...spec.leftKeys,...spec.rightKeys,'关联 关系'],cost:0,
    load:()=>{
      const v=getRelationshipReference(db,p,d.id);
      if(!v || !v.confirmedAt) throw missing();
      const sides=[{role:'左表',assetId:v.leftAssetId,versionId:v.leftVersionId},
        {role:'右表',assetId:v.rightAssetId,versionId:v.rightVersionId}];
      const state=on && v.status==='confirmed' && !v.report.blocked &&
        sides.every(r=>asset(db,p,r.assetId,r.versionId))?current:
        quality('stale',v.staleReasons.join('；') || '项目、来源或资产版本不可用；请重新核验关系。');
      return make(seed,state,v.leftKeys.join('、')+' ↔ '+v.rightKeys.join('、')+' · '+v.cardinality,
        sha(JSON.stringify({id:v.id,spec:d.spec,knowledge:v.knowledge,report:v.report,at:v.confirmedAt,reason:v.reason})),[
          {label:'关联键',value:v.leftKeys.join(' + ')+' ↔ '+v.rightKeys.join(' + ')},
          {label:'基数',value:v.cardinality},
          {label:'时间窗口',value:v.window?`${v.window.leftKey} → ${v.window.rightKey}（${v.window.minDays} 至 ${v.window.maxDays} 天）`:'无'},
          {label:'明确签认依据',value:v.reason??'未记录'},
          {label:'绑定口径版本',value:v.knowledge.length?v.knowledge.map(k=>k.id+'@r'+k.version).join('；'):'未绑定额外的字段口径'}
        ],sides);
    }};
  return seed;
}

function metrics(db:DatabaseSync,p:string,exact?:string) {
  return db.prepare(`SELECT r.id,r.definition_id AS defId,r.revision,d.name AS title,d.query_json AS query,
      r.created_at AS at,r.report_bytes AS cost
    FROM metric_registry_receipts r JOIN metric_registry_definitions d
      ON d.project_id=r.project_id AND d.definition_id=r.definition_id AND d.revision=r.revision
    WHERE r.project_id=? AND r.status='matched' AND r.verified=1 ${exact?'AND r.id=?':''}
    ORDER BY r.created_at DESC,r.id LIMIT ?`).all(...(exact?[p,exact,1]:[p,caps.metric.read+1])) as unknown as MetricRow[];
}
function metricSeed(db:DatabaseSync,p:string,on:boolean,d:MetricRow):Seed {
  const range=JSON.parse(d.query) as {from:string;asOf:string};
  const seed:Seed={id:d.id,kind:'metric',title:d.title,recordedAt:d.at,versionLabel:'指标 v'+d.revision,
    search:[d.title,range.from,range.asOf,'指标 合同粒度 回款率 独立复算'],cost:d.cost,
    load:()=>{
      const saved=snapshot(db,p,d.defId,d.id);
      const q=saved.definition.query,report=saved.report;
      let state=current;
      if(!on || definition(db,p,d.defId).revision!==d.revision) {
        state=quality('stale','项目已归档或指标定义已修订，此快照仅作历史证明。');
      } else {
        for(const [i,id] of q.relationshipIds.entries()) {
          const r=getConfirmedRelationship(db,p,id);
          if(!r || sha(JSON.stringify(r))!==report.relationshipHashes[i]) {
            state=quality('stale','核验所用的关联版本或其签认已失效。');break;
          }
        }
        if(state===current) {
          for(const role of roles) {
            const src=report.source[role];
            const v=asset(db,p,src.assetId,src.versionId);
            if(!v || v.contentHash!==src.contentHash || v.schemaHash!==src.schemaHash) {
              state=quality('stale','回执引用的封存版本已变化或不可用。');break;
            }
            for(const f of src.inputs) {
              const mapping=db.prepare(`SELECT 1 FROM field_mappings m JOIN asset_fields f
                ON f.id=m.field_id AND f.project_id=m.project_id WHERE m.project_id=?
                AND m.asset_version_id=? AND f.asset_id=? AND f.stable_key=?`).get(p,src.versionId,src.assetId,f.fieldKey);
              if(!mapping) {state=quality('stale','核验所用字段映射已变化。');break;}
              const pin=f.knowledge;
              if(pin) {
                const live=getKnowledgeById(db,p,pin.id);
                if(live?.version!==pin.version || live.assetId!==src.assetId || live.assetVersionId!==src.versionId || live.fieldKey!==f.fieldKey) {
                  state=quality('stale','核验所用字段口径版本已经失效，需重新核验。');break;
                }
              } else {
                try {
                  if(getKnowledgeSnapshot(db,p,src.assetId,src.versionId,f.fieldKey).status==='missing') continue;
                } catch {/* missing mapping is not a valid field */}
                state=quality('stale','字段口径或映射已变化，需重新核验。');break;
              }
            }
            if(state!==current) break;
          }
        }
      }
      return make(seed,state,'原独立复算一致 · '+q.from+' 至 '+q.asOf+' · '+(saved.review?'已签结果':'尚未签认结果'),
        sha(JSON.stringify({definitionHash:saved.definition.definitionHash,receipt:saved.fingerprint,review:saved.review?.reviewHash??null})),[
          {label:'指标范围',value:q.from+' 至 '+q.asOf+' · 合同粒度'},
          {label:'历史证明',value:'本地两路一致（'+report.rows.length+' 个主体），不是本次检索重算的结果。'},
          {label:'签认状态',value:saved.review?'历史回执已签认；以当前来源状态为准。':'仅有复算回执，未签认或发布。'},
          {label:'定义编号',value:d.defId},{label:'核验回执指纹',value:saved.fingerprint},
          {label:'定义指纹',value:saved.definition.definitionHash}
        ],roles.map((role,i)=>({role:['主体','合同','回款'][i]!,assetId:report.source[role].assetId,versionId:report.source[role].versionId})));
    }};
  return seed;
}

function sources(db:DatabaseSync,p:string,on:boolean,kind:KnowledgeRefKind,id?:string) {
  if(kind==='field') return fields(db,p,id).map(row=>fieldSeed(db,p,on,row));
  if(kind==='relationship') return relations(db,p,id).map(row=>relationSeed(db,p,on,row));
  return metrics(db,p,id).map(row=>metricSeed(db,p,on,row));
}
function read(s:Seed):Full {
  try { return s.load(); } catch {
    // Never declare a malformed historical record current. Keep only a
    // minimal link for troubleshooting; no exception text or raw payload.
    return make(s,quality('stale','原确认或核验记录不完整，无法使用；请返回源页检查。'),
      '仅保留来源标识。',sha(JSON.stringify({kind:s.kind,id:s.id,at:s.recordedAt})),[],[]);
  }
}
function parse(raw:unknown) {
  const v=object(raw,['query','kind','state']);
  if(typeof v.query!=='string' || v.query.length>KNOWLEDGE_QUERY_LIMIT || Buffer.from(v.query).toString()!==v.query ||
    /[\p{Cc}\p{Cf}]/u.test(v.query)) invalid('请输入普通单行关键词（最多 120 字）。');
  const q=normal(v.query).trim();
  if(q.length>KNOWLEDGE_QUERY_LIMIT) invalid('规范化后关键词过长。');
  const words=[...new Set(q.split(/\s+/u).filter(Boolean))];
  if(words.length>6 || (v.kind!==undefined && !isKnowledgeRefKind(v.kind)) ||
    (v.state!==undefined && !isKnowledgeRefState(v.state))) invalid('请使用最多六个关键词和支持的筛选。');
  return {words,kind:v.kind,state:v.state};
}
const score=(s:Seed,words:string[])=>{
  const title=normal(s.title), hay=[...s.search,s.id].map(normal);
  return words.every(w=>hay.some(t=>t.includes(w)))?words.reduce((n,w)=>n+(title===w?4:title.includes(w)?2:1),0):-1;
};
const byState:Record<KnowledgeRefState,number>={current:0,conflict:1,stale:2};
export function searchProvenance(db:DatabaseSync,p:string,raw:unknown):KnowledgeSearch {
  const {words,kind,state}=parse(raw);
  return withReadTransaction(db,()=>{
    const on=active(db,p);
    const coverage:KnowledgeSearch['coverage']=[],hits:{hit:KnowledgeHit;score:number}[]=[];
    for(const k of KNOWLEDGE_REF_KINDS) {
      if(kind && kind!==k) continue;
      const c=caps[k],found=sources(db,p,on,k);
      const window=found.slice(0,c.read);
      const match=window.map(s=>({s,weight:score(s,words)})).filter(x=>x.weight>=0)
        .sort((a,b)=>b.weight-a.weight || b.s.recordedAt.localeCompare(a.s.recordedAt) || a.s.id.localeCompare(b.s.id));
      let checked=0,bytes=0;
      for(const {s,weight} of match) {
        if(checked>=c.validate) break;
        if(s.cost+bytes>METRIC_READ_MAX) continue;
        checked++;bytes+=s.cost;
        const {resolved:hit}=read(s);
        if(!state || state===hit.state) hits.push({hit,score:weight});
      }
      coverage.push({kind:k,examined:window.length,checked,limited:found.length>window.length || checked<match.length});
    }
    hits.sort((a,b)=>byState[a.hit.state]-byState[b.hit.state] || b.score-a.score ||
      KNOWLEDGE_REF_KINDS.indexOf(a.hit.kind)-KNOWLEDGE_REF_KINDS.indexOf(b.hit.kind) ||
      b.hit.recordedAt.localeCompare(a.hit.recordedAt) || a.hit.id.localeCompare(b.hit.id));
    return {projectId:p,checkedAt:new Date().toISOString(),source:'local-metadata',
      items:hits.slice(0,KNOWLEDGE_RESULT_LIMIT).map(x=>x.hit),coverage,
      resultLimited:hits.length>KNOWLEDGE_RESULT_LIMIT,usedForExecution:false};
  });
}

// Only exact signed inputs, resolved on the caller's SQLite snapshot. No
// name-based search, document text, inferred terms, or historical fallbacks.
export function signedDraftSource(db:DatabaseSync,p:string,kind:'field'|'relationship',id:string) {
  if(!db.isTransaction) throw new Error('Expected project snapshot');
  const entry=sources(db,p,active(db,p),kind,identifier(id))[0];
  if(!entry) return null;
  const hit=read(entry).resolved;
  return hit.state==='current' && hit.kind===kind && hit.id===id?hit:null;
}

export function provenanceReference(db:DatabaseSync,p:string,kind:unknown,id:string):KnowledgeReference {
  if(!isKnowledgeRefKind(kind)) invalid('未知引用类别。');
  return withReadTransaction(db,()=>{
    const on=active(db,p);
    const entry=sources(db,p,on,kind,identifier(id))[0];
    if(!entry) throw missing();
    return {projectId:p,checkedAt:new Date().toISOString(),source:'local-metadata',...read(entry),
      inspectedRows:false,usedForExecution:false};
  });
}

// Bounded signed-field/relation windows for the project-wide search. Legacy
// provenance search and agent draft resolution still use their original rules.
export function signedSearchSources(db:DatabaseSync,p:string,kind:'field'|'relationship',includeHistory:boolean,exact?:string) {
  if(!db.isTransaction)throw new Error('Expected project search snapshot');
  const on=active(db,p),cap=caps[kind];
  const newer=db.prepare(`SELECT 1 FROM t4_knowledge_events WHERE project_id=? AND asset_id=?
     AND asset_version_id=? AND field_key=? AND kind='decision' AND revision>? LIMIT 1`);
  const fromField=(d:FieldRow)=>({s:fieldSeed(db,p,on,d),prior:()=>Boolean(
    newer.get(p,d.assetId,d.versionId,d.fieldKey,d.revision))});
  const entries=kind==='field'?fields(db,p,exact).map(fromField):
    relations(db,p,exact).map(d=>({s:relationSeed(db,p,on,d),prior:()=>false}));
  const previous=kind==='field'&&includeHistory&&!exact?fields(db,p,undefined,true).map(fromField):[];
  // Never let frequent old edits displace the current signed window.
  const list=entries.slice(0,cap.read).concat(previous.slice(0,cap.read)).map(({s,prior},i)=>{
    const earlier=exact?prior():i>=Math.min(entries.length,cap.read);
    return {title:s.title,search:[...s.search,s.versionLabel,...(earlier?['历史']:[])],id:s.id,recordedAt:s.recordedAt,
      earlier,load:()=>({...read(s),prior:earlier})};
  });
  return {list,validate:cap.validate,limited:entries.length>cap.read||previous.length>cap.read};
}
