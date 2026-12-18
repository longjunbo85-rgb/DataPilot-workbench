import type {
  CatalogItem, Project, ProjectSearchRef, ProjectSearchState, WikiFact, WikiSection
} from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { identifier, sha, stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { openGroupReceipt } from '../group-metrics/store.js';
import { catalogSearchSources } from '../metric-catalog/service.js';
import { snapshot } from '../metric-registry/store.js';
import { readReceipt } from '../metrics/pair-archive.js';
import { readRatioReceipt } from '../pair-ratio/store.js';
import { signedSearchSources } from './provenance.js';

type CatalogRow=ReturnType<typeof catalogSearchSources>[number];
type LiveKind=Exclude<CatalogItem['kind'],'history'>;
export type Projection={facts:WikiFact[];limited:boolean;fingerprint:string};
const tit:Record<LiveKind,string>={group:'单表',pair:'双表主从',ratio:'双表合同回款率',triple:'三表合同粒度回款'};
const reportLimit=16*1024*1024, factLimit=24;
export const plain=(v:unknown,max=200)=>Array.from(String(v??'').replace(/[\p{Cc}\p{Cf}]/gu,' ')).slice(0,max).join('');
const stateOf=(x:CatalogItem):ProjectSearchState=>x.kind==='history'?'history':
  x.source==='valid'?'current':x.source==='drift'?'stale':x.source;
const fact=(id:string,label:string,value:string|null,detail:string,state:ProjectSearchState='current',
  reference:ProjectSearchRef|null=null):WikiFact=>({id,label:plain(label),value:value===null?null:plain(value),detail:plain(detail,360),state,reference});

export function wikiScope(d:EtlDeps,p:string):Project{
  const project=d.projects.findById(identifier(p));
  if(!project)throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在。');
  if(project.id!==p||project.directoryName!=='project-'+p)stale('项目目录与项目标识不一致。');
  return project;
}

function overview(d:EtlDeps,p:Project){
  const count=(table:'assets'|'data_sources'|'t4_relationships',filter:string='')=>
    Number(d.db.prepare('SELECT count(*) AS n FROM '+table+' WHERE project_id=? '+filter).get(p.id)!.n);
  const inactive=p.status==='archived'?'stale':'current';
  return {limited:false,facts:[
    fact('project','项目名称',p.name,p.description??'当前项目说明尚未填写。',inactive),
    fact('status','工作区状态',p.status==='active'?'可用':'归档只读','Wiki 仅整理当前项目依据，不执行、发布或签认。',inactive),
    fact('sources','启用数据源',String(count('data_sources',"AND status='enabled'"))+' 个','只计本地工作区中的数据源配置。',inactive),
    fact('assets','资产条目',String(count('assets'))+' 份','看「资产字典」了解当前封存版本和签认。',inactive),
    fact('relations','有书面签认的关系记录',String(count('t4_relationships','AND confirmed_at IS NOT NULL'))+' 条',
      '这是签认记录数，不代表每条当前仍有效。看「表间关系」核对。',inactive)
  ]};
}
function baseAssets(d:EtlDeps,p:Project){
  const rows=d.db.prepare(`SELECT a.id,a.name,v.id AS versionId,v.version_number AS version,v.status,
      v.content_hash AS hash,v.schema_hash AS schema,s.status AS sourceStatus
    FROM assets a LEFT JOIN asset_versions v
      ON v.id=a.active_version_id AND v.asset_id=a.id AND v.project_id=a.project_id
    LEFT JOIN data_sources s ON s.id=a.source_id AND s.project_id=a.project_id
    WHERE a.project_id=? ORDER BY a.updated_at DESC,a.id LIMIT ?`).all(p.id,factLimit+1);
  return {over:rows.length>factLimit,facts:rows.slice(0,factLimit).map(r=>({
    ...fact(String(r.id),String(r.name),r.versionId?'封存 v'+r.version:null,
      r.versionId?'内容 '+r.hash+' · 结构 '+r.schema:'未找到当前封存版本。',
      !r.versionId||r.sourceStatus!=='enabled'||r.status!=='sealed'?'unavailable':p.status==='archived'?'stale':'current'),
    location:{type:'asset' as const,assetId:String(r.id),versionId:r.versionId===null?null:String(r.versionId)}
  }))};
}
function signed(d:EtlDeps,p:Project,kind:'field'|'relationship'){
  const src=signedSearchSources(d.db,p.id,kind,false),selected=src.list.slice(0,src.validate);
  const facts:WikiFact[]=selected.map(x=>{
    const {resolved:r,facts}=x.load();
    return fact(x.id,r.title,r.snippet,r.versionLabel+' · '+r.stateReason,!facts.length?'unavailable':r.state,
      {type:kind,id:r.id,fingerprint:r.fingerprint});
  });
  return {facts,limited:src.limited||selected.length<src.list.length};
}
function assets(d:EtlDeps,p:Project){
  const base=baseAssets(d,p),fields=signed(d,p,'field');
  return {facts:[...base.facts,...fields.facts],limited:base.over||fields.limited};
}
function relationships(d:EtlDeps,p:Project){
  const confirmed=signed(d,p,'relationship');
  // Only the bounded public projection, never row diagnostics or inferences
  // promoted to signatures. Candidate analyses are not a current dependency.
  const candidates=d.db.prepare(`SELECT id,json_extract(spec_json,'$.label') AS label,
      json_extract(spec_json,'$.cardinality') AS cardinality FROM t4_relationships
      WHERE project_id=? AND confirmed_at IS NULL ORDER BY created_at DESC,id LIMIT 13`).all(p.id);
  return {limited:confirmed.limited||candidates.length>12,facts:[
    ...confirmed.facts,...candidates.slice(0,12).map(r=>({
      ...fact(String(r.id),String(r.label??'关系候选'),null,
        '机器推断 · '+r.cardinality+' · 尚未获得人工签认，不作为计算依据。','unchecked'),
      location:{type:'relation-candidate' as const,id:String(r.id)}
    }))
  ]};
}

function metricRef(x:CatalogItem,receipt:boolean):ProjectSearchRef {
  const r=receipt?x.latest:null;
  return x.kind==='history'?{type:'history',projectId:x.projectId,id:x.id,definitionHash:x.definitionHash,
    ...(r?{receiptId:r.id,fingerprint:r.fingerprint}:{})}:
    {type:'metric',kind:x.kind,definitionId:x.id,definitionHash:x.definitionHash,revision:x.revision,
      ...(r?{receiptId:r.id,fingerprint:r.fingerprint}:{})};
}
function reportBytes(d:EtlDeps,p:string,x:CatalogItem){
  if(x.kind==='history'||!x.latest)return 0;
  const table={group:'group_metric_receipts',pair:'pair_metric_receipts',ratio:'pair_ratio_receipts',triple:'metric_registry_receipts'}[x.kind];
  return Number(d.db.prepare('SELECT report_bytes AS bytes FROM '+table+' WHERE project_id=? AND definition_id=? AND id=? AND definition_hash=?')
    .get(p,x.id,x.latest.id,x.definitionHash)?.bytes??0);
}
function reportFact(d:EtlDeps,p:string,row:CatalogRow){
  const x=row.item,r=x.latest!,b=row.binding;
  // Each displayed number is an exact value or count from the referenced
  // authenticated report. No new quotient, unit conversion or ambiguous total.
  if(b?.kind==='group'){
    const stored=openGroupReceipt(d.db,p,x.id,r.id),report=stored.report;
    if(stored.fingerprint!==r.fingerprint||stored.definition.definitionHash!==x.definitionHash)stale();
    return {value:report.rows.length+' 个分组',reason:'原回执的分组结果条目数；封存全表，两路一致。'};
  }
  if(b?.kind==='pair'){
    const saved=readReceipt(d,b.def,r.id);
    if(saved.summary.fingerprint!==r.fingerprint)stale();
    const v=saved.report.totals.sumYuan;
    return {value:v===null?null:v+' 元',reason:v===null?'总金额缺失，不补零。':'原回执合计金额 · 主表全保留 · 封存全表。'};
  }
  if(row.ratio){
    const saved=readRatioReceipt(d,row.ratio,r.id),{report}=saved;
    if(!report.coverageComplete||saved.summary.fingerprint!==r.fingerprint)stale();
    const v=report.total.percent;
    return {value:v===null?null:v+'%',reason:report.query.from+' 至 '+report.query.asOf+' · 上海自然日 · '+(v===null?
      '无可用比率，未补零。':'原回执总回款率。')};
  }
  const saved=snapshot(d.db,p,x.id,r.id),report=saved.report;
  if(saved.fingerprint!==r.fingerprint||saved.definition.definitionHash!==x.definitionHash||report.status!=='matched')stale();
  const example=report.rows.find(v=>v.ratePct!==null);
  return {value:example?example.ratePct+'%':null,
    reason:report.from+' 至 '+report.asOf+' · '+(example?'原回执主体 '+plain(example.subjectId,80)+' 的回款率（不是全项目合计）。':
      '原回执没有可显示的主体比率。')};
}

function metrics(d:EtlDeps,p:Project,rows:CatalogRow[],cut:boolean){
  const live=rows.filter(r=>r.item.kind!=='history').sort((a,b)=>b.item.createdAt.localeCompare(a.item.createdAt)||
    a.item.kind.localeCompare(b.item.kind)||a.item.id.localeCompare(b.item.id));
  let limited=cut||live.length>factLimit,budget=reportLimit;
  const facts:WikiFact[]=live.slice(0,factLimit).flatMap(row=>{
    const x=row.item;
    if(x.kind==='history')return [];
    const current=stateOf(x),latest=x.latest?.revision===x.revision?x.latest:null;
    const base=fact(x.kind+':'+x.id,x.name,null,tit[x.kind]+' · '+(x.revision===null?'不可变定义':'v'+x.revision)+' · '+
      (x.reason??(latest?'核验回执按原指纹检查。':'未保存本修订回执。')),current,metricRef(x,!!latest));
    if(current!=='current'||!latest||latest.verification!=='matched'){
      if(current==='current'&&latest)base.state=latest.verification==='different'?'conflict':'unavailable';
      return [base];
    }
    const bytes=reportBytes(d,p.id,x);
    if(bytes>budget){
      limited=true;
      return [{...base,state:'unchecked',detail:'达到本页回执读取预算。请直接打开原回执核对，未填入数值。'}];
    }
    if(!Number.isSafeInteger(bytes)||bytes<=0)return [{...base,state:'unavailable',detail:'精确回执正文不可用，未填入数值。'}];
    budget-=bytes;
    try{
      const {value,reason}=reportFact(d,p.id,row);
      return [{...base,value,detail:plain(reason+' 原回执，只读引用，未重新运行。',360)}];
    }catch{
      return [{...base,state:'unavailable',detail:'原回执未能通过完整性校验，没有显示数值。'}];
    }
  });
  return {facts,limited};
}

function history(d:EtlDeps,p:string,rows:CatalogRow[],cut:boolean) {
  const all:WikiFact[]=[];
  let windowed=false;
  for(const {item:x,searchReceipts} of rows){
    if(x.kind==='history'){
      // Legacy migrated triples store only the original receipt summary.
      all.push(fact(x.kind+':'+x.id,x.name,null,x.reason??'迁入的只读证据。','history',metricRef(x,!!x.latest)));
    }else{
      const latest=x.latest?.revision===x.revision?x.latest:null;
      if(x.source!=='valid'||latest&&latest.verification!=='matched')all.push(fact(x.kind+':'+x.id,x.name,null,
        x.reason??'尚未通过当前来源或独立计算校验。',
        x.source==='valid'?'conflict':stateOf(x),metricRef(x,!!latest)));
      const extra=4;
      const old=x.kind==='group'||x.kind==='triple'?d.db.prepare(
        'SELECT id,revision,definition_hash AS hash,fingerprint FROM '+
        (x.kind==='group'?'group_metric_receipts':'metric_registry_receipts')+
        ' WHERE project_id=? AND definition_id=? AND revision<? ORDER BY revision DESC LIMIT ?')
        .all(p,x.id,x.revision,extra+1).map(q=>({id:String(q.id),revision:Number(q.revision),hash:String(q.hash),fingerprint:String(q.fingerprint)})):
        (searchReceipts??[]).filter(q=>q.id!==latest?.id).map(q=>({...q,hash:x.definitionHash}));
      windowed||=old.length>extra;
      for(const r of old.slice(0,extra))all.push(fact('receipt:'+r.id,x.name,null,'较早的原核验回执，不是当前答案。','history',
        {type:'metric',kind:x.kind,definitionId:x.id,revision:r.revision,definitionHash:r.hash,receiptId:r.id,
          fingerprint:r.fingerprint}));
    }
  }
  all.sort((a,b)=>a.state.localeCompare(b.state)||a.label.localeCompare(b.label)||a.id.localeCompare(b.id));
  return {facts:all.slice(0,factLimit),limited:cut||windowed||all.length>factLimit};
}
type Derived=Omit<Projection,'fingerprint'>;
export function deriveWiki(d:EtlDeps,p:Project,sections:readonly WikiSection[]):Map<WikiSection,Projection>{
  if(!d.db.isTransaction)throw new Error('Wiki requires one read snapshot');
  const out=new Map<WikiSection,Projection>();
  let rows:CatalogRow[]=[];
  const bound={limit:64,cut:false};
  if(sections.some(s=>s==='metrics'||s==='history')){
    try{rows=catalogSearchSources(d,p.id,undefined,bound);}
    catch(e){if(!(e instanceof AppError))throw e;bound.cut=true;}
  }
  for(const section of sections){
    let proj:Derived;
    switch(section){
      case 'overview':proj=overview(d,p);break;
      case 'assets':proj=assets(d,p);break;
      case 'relationships':proj=relationships(d,p);break;
      case 'metrics':proj=metrics(d,p,rows,bound.cut);break;
      case 'history':proj=history(d,p.id,rows,bound.cut);break;
    }
    const digest=sha(JSON.stringify({template:1,projectId:p.id,section,status:p.status,...proj}));
    out.set(section,{...proj,fingerprint:digest});
  }
  return out;
}
