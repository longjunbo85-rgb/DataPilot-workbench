import {
  KNOWLEDGE_DOCUMENT_LIMITS as limits, type CatalogItem, type CatalogReceipt, type LocalDocumentRangeHit,
  type ProjectSearchResult, type ProjectSearchItem as Hit, type ProjectSearchKind as Kind,
  type ProjectSearchRef as Ref, type ProjectSearchReference as Reference, type ProjectSearchState as State
} from '@datapilot/contracts';
import { withReadTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { findDefinition, openGroupReceipt } from '../group-metrics/store.js';
import { catalogSearchSources } from '../metric-catalog/service.js';
import type { Binding } from '../metric-catalog/metadata.js';
import { definition, snapshot } from '../metric-registry/store.js';
import { readReceipt } from '../metrics/pair-archive.js';
import { readRatioReceipt } from '../pair-ratio/store.js';
import { downloadArtifact } from '../projects/metric-artifacts.js';
import type { DocumentLibrary } from './documents-store.js';
import { documentTerms, parseDocumentRange } from './documents-text.js';
import { signedSearchSources } from './provenance.js';

type Row=ReturnType<typeof catalogSearchSources>[number];
type Signed=ReturnType<typeof signedSearchSources>['list'][number];
type LiveRef=Extract<Ref,{type:'metric'}>;
type Restored=Extract<Ref,{type:'history'}>;
type MetricKind=LiveRef['kind'];
type Citation={item:Hit;facts:string[];words:string[]};
type Candidate={item:Hit;score:number};
const kinds:Kind[]=['field','relationship','metric','receipt','document','history'];
const states:State[]=['current','conflict','stale','unchecked','unavailable','history'];
const labels:Record<MetricKind,string>={group:'单表分组',pair:'双表主从',ratio:'双表比率',triple:'三表回款'};
const maximumResults=36, maxOldRevisions=128;
const normalize=(s:string)=>s.normalize('NFKC').toLowerCase();
const clip=(s:string)=>[...s].slice(0,240).join('');
const missing=():never=>{throw new AppError(404,'ROUTE_NOT_FOUND','本项目找不到该版本的引用。');};
const changed=():never=>stale('原始引用与指定指纹不符，请重新搜索，未改用其他版本。');
const order=(a:Candidate,b:Candidate)=>states.indexOf(a.item.state)-states.indexOf(b.item.state)||
  b.score-a.score||kinds.indexOf(a.item.kind)-kinds.indexOf(b.item.kind)||
  b.item.recordedAt.localeCompare(a.item.recordedAt)||JSON.stringify(a.item.ref).localeCompare(JSON.stringify(b.item.ref),'en',{numeric:true});

// Equivalence applies to a full query token, never to the stored source or
// its meaning. Unrecognized tokens are required, not dropped as stop words.
const aliases=[
  ['合同额','合同金额','签约金额','contract_amount'],['回款率','收款率','回款比例','回款比率','collection_rate'],
  ['subject_id','主体编号','企业编号','主体id'],['contract_id','合同编号','合同号'],
  ['receipt_id','流水号','回款流水号','回款编号'],['start_day','合同生效日','生效日期'],
  ['paid_day','到账日','回款日期','到账日期'],['amount','金额'],['1:n','一对多'],
  ['关联','关系','表间关系'],['回执','复算回执','核验凭证','执行记录'],['历史','旧版','原版']
];
function expand(word:string){
  const group=aliases.find(row=>row.includes(word));
  return [word,...(group??[]).filter(x=>x!==word)];
}
function parse(body:unknown){
  const v=object(body,['query','kind','state','includeHistory']);
  if(typeof v.query!=='string'||v.query.length>limits.query||Buffer.from(v.query).toString()!==v.query||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v.query))invalid('请输入单行关键词，最多 120 字。');
  const query=v.query.trim(), q=normalize(query);
  const plain=q.replace(/^(?:请问|查一下|查找)\s*/u,'').replace(/(?:是什么|在哪里|有哪些)?[?。!]*$/u,'').trim();
  if(q.length>limits.query||v.kind!==undefined&&!kinds.some(x=>x===v.kind)||
    v.state!==undefined&&!states.some(x=>x===v.state)||v.includeHistory!==undefined&&typeof v.includeHistory!=='boolean')
    invalid('关键词或筛选条件不正确。');
  const terms=documentTerms(plain||q);
  return {query,terms,groups:terms.map(expand),kind:v.kind as Kind|undefined,
    state:v.state as State|undefined,history:v.includeHistory!==false};
}
type Query=ReturnType<typeof parse>;
function score(query:Query,title:string,words:string[]){
  const t=normalize(title),hay=words.map(normalize);
  let sum=0;
  for(const group of query.groups){
    let best=0;
    for(const [i,word] of group.entries()){
      // Short numeric and Latin queries must not match accidental UUID/SHA fragments;
      // a revision filter such as v1 is not a match on the rule name …-v1.
      const part=(v:string)=>/^[a-f0-9-]{36,64}$/.test(v)?word.length>=8&&v.startsWith(word):
        /^v\d+$/.test(word)?v.split(' ').includes(word):v.includes(word);
      const weight=t===word?12:part(t)?9:hay.includes(word)?7:hay.some(part)?5:0;
      best=Math.max(best,weight-(i?2:0));
    }
    if(!best)return -1;
    sum+=best;
  }
  return sum;
}
function signedCitation(source:Signed):Citation{
  const {resolved:r,prior,facts,inputs}=source.load();
  if(r.kind==='metric')return missing();
  const state=prior?'history':facts.length?r.state:'unavailable';
  return {item:{kind:r.kind,title:r.title,recordedAt:r.recordedAt,versionLabel:r.versionLabel,snippet:r.snippet,
      state,stateReason:prior?'字段已有更新的签认，原释义仅供追溯。':r.stateReason,
      ref:{type:r.kind,id:r.id,fingerprint:r.fingerprint},actions:['查看签认依据']},
    facts:[...facts.map(x=>x.label+'：'+x.value),...inputs.map(x=>x.role+'：'+x.assetId+' / '+x.versionId)],words:[]};
}
function label(kind:MetricKind,revision:number|null){
  return labels[kind]+' · '+(revision===null?'不可变定义':'v'+revision);
}
function bindingText(x:Binding){
  if(x.kind==='group'){
    const q=x.def.query;
    return [x.def.meaning,q.ratio?'分组金额合计比率':q.amount?'分组笔数与金额合计':'分组记录数',
      ...x.def.source.bindings.map(f=>f.key)];
  }
  if(x.kind==='pair'){
    const {master,detail,amount}=x.def.query;
    return ['1:N 主表保留，按明细统计笔数和金额',master.key,detail.key,amount.key,x.def.rule,x.def.query.relationId];
  }
  const t=x.def.query;
  return [t.from+' 至 '+t.asOf,t.mode==='contract-grain'?'合同粒度 · 回款率（回款额 ÷ 合同额）':'教学错例 · 明细关联',
    t.contractDate,t.receiptDate,t.receiptId,t.contractAmount,t.receiptAmount,...t.relationshipIds];
}
function quality(item:CatalogItem,old:boolean,receipt?:CatalogReceipt):Pick<Hit,'state'|'stateReason'>{
  if(old)return {state:'history',stateReason:receipt?'较早的核验快照，不是当前结果。':'该定义已修订，仅作历史依据。'};
  const source=item.source==='valid'?'current':item.source==='drift'?'stale':item.source;
  if(source!=='current')return {state:source,stateReason:item.reason??'来源尚未确认。'};
  if(receipt&&receipt.verification!=='matched')return {state:receipt.verification==='different'?'conflict':'unavailable',
    stateReason:item.reason??'原回执未通过核验，不能作为当前答案。'};
  return {state:'current',stateReason:'目录元数据与当前依据一致。仅检索来源，不重算或发布。'};
}
function metricCitation(row:Row,binding:Binding|undefined,receipt?:CatalogReceipt):Citation{
  const {item:x,ratio}=row;
  if(x.kind==='history')return missing();
  const def=binding?.def??ratio;
  if(!def)return missing();
  const revision='revision' in def?def.revision:null;
  const versionLabel=label(x.kind,revision);
  const ref:LiveRef={type:'metric',kind:x.kind,definitionId:def.id,revision,definitionHash:def.definitionHash,
    ...(receipt?{receiptId:receipt.id,fingerprint:receipt.fingerprint}:{})};
  const old=x.definitionHash!==def.definitionHash||!!receipt&&x.latest?.id!==receipt.id;
  const terms=binding?bindingText(binding):ratio?[
    ratio.query.from+' 至 '+ratio.query.asOf,'合同粒度 · 回款率（回款额 ÷ 合同额）','上海自然日，含首尾',ratio.rule,
    ...Object.values(ratio.query).flatMap(v=>v&&typeof v==='object'?[v.key]:[])]:[];
  const prefix=receipt?'复算回执':'指标定义';
  const recordedAt=receipt?.createdAt??def.createdAt;
  return {item:{kind:receipt?'receipt':'metric',title:def.name,versionLabel:versionLabel+' · '+prefix,recordedAt,
      snippet:clip(terms.slice(0,3).join(' · ')),ref,...quality(x,old,receipt),actions:['查看依据']},
    words:[prefix,versionLabel,...terms,def.id,def.definitionHash,...(receipt?[receipt.id,receipt.fingerprint,'独立复算']:[])],
    facts:['定义编号：'+def.id,'定义 SHA-256：'+def.definitionHash,'规则及绑定：'+terms.join(' · '),
      ...(receipt?['回执编号：'+receipt.id,'核验指纹：'+receipt.fingerprint]:[])]};
}
function migrated(row:Row):Citation[]{
  const {item:x,artifact:a,historical:h}=row;
  if(!a&&!h)return [];
  const kind=a?.kind??'triple',versionLabel='迁入 · '+label(kind,x.revision);
  const fields=a?.origin.inputs.flatMap(v=>v.fields)??[];
  const rule=a?.origin.rule??(h?.original.mode==='contract-grain'?'合同粒度 · 回款率':'教学错例');
  const sourceId=a?.origin.definitionId??h!.original.definitionId;
  const parts=a?[undefined,...a.receipts]:[x.latest!];
  return parts.map(r=>{
    const ref:Restored={type:'history',projectId:x.projectId,id:x.id,definitionHash:x.definitionHash,
      ...(r?{receiptId:r.id,fingerprint:r.fingerprint}:{})};
    const prefix=r?'历史回执':'历史定义';
    return {item:{kind:'history',title:x.name,versionLabel:versionLabel+' · '+prefix,recordedAt:r?.createdAt??x.createdAt,
      snippet:clip([rule,...fields].join(' · ')),ref,state:'history',
      stateReason:x.reason??'仅供追溯，不继承签认与授权。',actions:['查看迁入依据']},
      facts:['原定义编号：'+sourceId,'原定义 SHA-256：'+x.definitionHash,'历史规则：'+rule,
        ...(r?['原回执编号：'+r.id,'核验指纹：'+r.fingerprint]:[])],
      words:[versionLabel,prefix,rule,...fields,sourceId,x.id,x.definitionHash,...(r?[r.id,r.fingerprint]:[])]};
  });
}

function versionReceipt(d:EtlDeps,p:string,b:Binding):CatalogReceipt|undefined{
  if(b.kind==='pair')return;
  const table=b.kind==='group'?'group_metric_receipts':'metric_registry_receipts';
  const col=b.kind==='group'?"'matched'":'status';
  const r=d.db.prepare('SELECT id,created_at AS at,fingerprint,'+col+' AS status FROM '+table+
    ' WHERE project_id=? AND definition_id=? AND revision=? AND definition_hash=?')
    .get(p,b.def.id,b.def.revision,b.def.definitionHash);
  if(!r)return;
  if(r.fingerprint!==b.def.expectedFingerprint)return changed();
  return {id:identifier(r.id),createdAt:String(r.at),revision:b.def.revision,fingerprint:b.def.expectedFingerprint,
    verification:r.status==='matched'?'matched':r.status==='mismatch'?'different':'blocked'};
}
function prior(d:EtlDeps,p:string,x:CatalogItem,revision:number):Binding {
  if(x.kind==='group')return {kind:'group',def:findDefinition(d.db,p,x.id,revision)};
  if(x.kind==='triple')return {kind:'triple',def:definition(d.db,p,x.id,revision)};
  return missing();
}
function metricReferences(d:EtlDeps,p:string,history:boolean,add:(c:Citation)=>void){
  const bound={limit:128,cut:false};
  const sources=catalogSearchSources(d,p,undefined,bound);
  let remaining=maxOldRevisions;
  for(const row of sources){
    const {item:x,binding:b}=row;
    if(x.kind==='history'){
      if(history)migrated(row).forEach(add);
      continue;
    }
    add(metricCitation(row,b));
    const receipts=row.searchReceipts??(x.latest&&x.revision===x.latest.revision?[x.latest]:[]);
    for(const receipt of receipts)if(history||receipt.id===x.latest?.id)add(metricCitation(row,b,receipt));
    if(!history||x.revision===null)continue;
    for(let at=x.revision-1;at>=1;at--){
      if(!remaining){bound.cut=true;break;}
      remaining--;
      const old=prior(d,p,x,at);
      add(metricCitation(row,old));
      const receipt=versionReceipt(d,p,old);
      if(receipt)add(metricCitation(row,old,receipt));
    }
  }
  return bound.cut;
}
function documentHit(v:LocalDocumentRangeHit,archived:boolean):Hit{
  const {id,revision:r,section,fromLine,toLine}=v;
  const previous=v.state==='history';
  return {kind:'document',title:r.filename,recordedAt:r.importedAt,snippet:clip((section?section+' · ':'')+v.excerpt),
    versionLabel:'文档 v'+r.revision+' · 第 '+fromLine+(toLine===fromLine?'':'–'+toLine)+' 行',
    ref:{type:'document',id,revision:r.revision,sha256:r.sha256,fromLine,toLine},
    state:previous?'history':archived?'stale':'current',
    stateReason:previous?'原版本或已归档文档，仅供追溯。':archived?'项目已归档，仅供查阅。':'当前本地文档。引用原文不等于业务签认。',
    actions:['定位原文']};
}
function scoped(d:EtlDeps,p:string){
  const project=d.projects.findById(identifier(p));
  if(!project)throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在。');
  if(project.id!==p||project.directoryName!=='project-'+p)return changed();
  return project.status!=='active';
}

export function searchProjectKnowledge(d:EtlDeps,library:DocumentLibrary,p:string,body:unknown):ProjectSearchResult {
  const query=parse(body);
  return withReadTransaction(d.db,()=>{
    const archived=scoped(d,p),candidates:Candidate[]=[];
    const coverage=kinds.filter(k=>!query.kind||query.kind===k)
      .map(kind=>({kind,checked:0,matched:0,limited:false}));
    const scope=(kind:Kind)=>coverage.find(r=>r.kind===kind);
    const accept=(item:Hit,rank:number)=>{
      const c=scope(item.kind);
      if(!c||rank<0||query.state&&item.state!==query.state||!query.history&&item.state==='history')return;
      c.matched++;candidates.push({item,score:rank});
    };
    for(const kind of ['field','relationship'] as const){
      const c=scope(kind);
      if(!c)continue;
      const src=signedSearchSources(d.db,p,kind,query.history);
      const matches=src.list.filter(s=>query.state!=='history'||s.earlier).map(s=>({s,weight:score(query,s.title,[...s.search,s.id,kind==='field'?'已签字段':'已签关系'])}))
        .filter(x=>x.weight>=0).sort((a,b)=>b.weight-a.weight||b.s.recordedAt.localeCompare(a.s.recordedAt)||a.s.id.localeCompare(b.s.id));
      c.checked=src.list.length;c.limited=src.limited||matches.length>src.validate;
      for(const {s,weight} of matches.slice(0,src.validate))accept(signedCitation(s).item,weight);
    }
    if(scope('metric')||scope('receipt')||scope('history')){
      let cut=false;
      try{
        cut=metricReferences(d,p,query.history,({item,words})=>{
          const c=scope(item.kind);
          if(!c)return;
          c.checked++;
          if(item.state==='history')words.push('历史');
          accept(item,score(query,item.title,words));
        });
      }catch(e){
        // If the archive or a source fails verification, never replace it with
        // data from a similarly named object. Other groups remain searchable.
        if(!(e instanceof AppError))throw e;
        cut=true;
      }
      if(cut)for(const c of coverage)if(['metric','receipt','history'].includes(c.kind))c.limited=true;
    }
    const docs=scope('document');
    if(docs){
      // One exact lookup, plus at most one canonical-synonym lookup. Merge
      // before enforcing the document cap, never silently widen a partial match.
      const values=[query.terms.join(' '),query.terms.map(t=>aliases.find(a=>a.includes(t))?.[0]??t).join(' ')];
      const hits=new Map<string,Candidate>();
      try{
        for(const raw of new Set(values)){
          if(raw.length>limits.query){docs.limited=true;continue;}
          const result=library.searchRanges(p,raw,query.history,query.state==='history');
          docs.checked=Math.max(docs.checked,result.inspected);
          docs.limited||=result.limited||result.unavailable>0;
          for(const v of result.items){
            const item=documentHit(v,archived),key=JSON.stringify(item.ref);
            if(!hits.has(key))hits.set(key,{item,score:query.terms.length*(raw===values[0]?6:4)});
          }
        }
      }catch(e){if(!(e instanceof AppError))throw e;docs.limited=true;}
      docs.limited||=hits.size>limits.hits;
      for(const v of [...hits.values()].sort(order).slice(0,limits.hits))accept(v.item,v.score);
    }
    candidates.sort(order);
    const items=candidates.slice(0,maximumResults).map(c=>c.item);
    for(const {item} of candidates.slice(maximumResults))scope(item.kind)!.limited=true;
    return {projectId:p,query:query.query,items,coverage,limited:coverage.some(x=>x.limited),
      checkedAt:new Date().toISOString(),usedForExecution:false};
  });
}

function hash(x:unknown):string{
  if(typeof x!=='string'||!/^[a-f0-9]{64}$/.test(x))invalid('需要完整的 SHA-256 指纹。');
  return x;
}
export function parseProjectSearchReference(p:string,raw:unknown):Ref{
  const obj=object(raw,['type','projectId','id','fingerprint','kind','definitionId','definitionHash','receiptId',
    'revision','sha256','fromLine','toLine']);
  const {type,...rest}=obj;
  if(type==='document')return {type,...parseDocumentRange(rest)};
  if(type==='field'||type==='relationship'){
    const x=object(rest,['id','fingerprint']);
    return {type,id:identifier(x.id),fingerprint:hash(x.fingerprint)};
  }
  const receipt=obj.receiptId===undefined&&obj.fingerprint===undefined?{}:
    {receiptId:identifier(obj.receiptId),fingerprint:hash(obj.fingerprint)};
  if(type==='history'){
    const x=object(rest,['projectId','id','definitionHash','receiptId','fingerprint']);
    if(identifier(x.projectId)!==p)return missing();
    const id=typeof x.id==='string'&&x.id.length===64?hash(x.id):identifier(x.id);
    return {type,id,projectId:p,definitionHash:hash(x.definitionHash),...receipt};
  }
  if(type!=='metric')invalid('不支持的引用类型。');
  const x=object(rest,['kind','definitionId','definitionHash','revision','receiptId','fingerprint']);
  const {kind,revision}=x;
  if(kind!=='group'&&kind!=='pair'&&kind!=='ratio'&&kind!=='triple')invalid('无效的指标类型。');
  if(kind==='pair'||kind==='ratio'){
    if(revision!==null)invalid('不可变定义没有修订号。');
  }else if(typeof revision!=='number'||!Number.isSafeInteger(revision)||revision<1||revision>1e6)invalid('需要准确的指标修订号。');
  return {type,kind,definitionId:identifier(x.definitionId),definitionHash:hash(x.definitionHash),
    revision:revision as number|null,...receipt};
}
function openMetric(d:EtlDeps,p:string,ref:LiveRef|Restored,bodyCheck:boolean):Citation{
  if(ref.type==='history'){
    const row=catalogSearchSources(d,p,{kind:'history',id:ref.id})[0];
    if(!row)return missing();
    const found=migrated(row).find(x=>x.item.ref.type==='history'&&x.item.ref.receiptId===ref.receiptId);
    if(!found||found.item.ref.type!=='history')return missing();
    if(found.item.ref.definitionHash!==ref.definitionHash||found.item.ref.fingerprint!==ref.fingerprint)return changed();
    if(bodyCheck&&row.artifact)downloadArtifact({db:d.db,storage:d.storage,p,dir:'project-'+p},ref.id,ref.receiptId);
    return found;
  }
  const {kind,definitionId:id,revision,receiptId:rid}=ref;
  const row=catalogSearchSources(d,p,{kind,id})[0];
  if(!row)return missing();
  const binding=revision!==null&&revision!==row.item.revision?prior(d,p,row.item,revision):row.binding;
  if((binding?.def??row.ratio)?.definitionHash!==ref.definitionHash)return changed();
  let receipt:CatalogReceipt|undefined;
  if(rid){
    receipt=row.searchReceipts?.find(r=>r.id===rid)??(binding?versionReceipt(d,p,binding):undefined);
    if(!receipt||receipt.id!==rid)return missing();
    if(receipt.fingerprint!==ref.fingerprint)return changed();
    // Re-open just this receipt using its existing integrity checks.
    if(bodyCheck){
      if(row.ratio)readRatioReceipt(d,row.ratio,rid);
      else if(binding?.kind==='pair')readReceipt(d,binding.def,rid);
      else if(binding?.kind==='group')openGroupReceipt(d.db,p,id,rid);
      else snapshot(d.db,p,id,rid);
    }
  }
  return metricCitation(row,binding,receipt);
}

export function resolveProjectSearchReference(d:EtlDeps,library:DocumentLibrary,p:string,raw:unknown,options?:{metadataOnly?:boolean}):Reference{
  const ref=parseProjectSearchReference(p,raw);
  const read=()=>{
    const archived=scoped(d,p);
    const response=({item,facts}:Pick<Citation,'item'|'facts'>):Reference=>({item,facts,projectId:p,usedForExecution:false});
    if(ref.type==='document'){
      const {type:_,...pointer}=ref;
      const {document:doc,revision,section,fromLine,toLine,lines}=library.range(p,pointer);
      const state=doc.state==='active'&&doc.latest.revision===revision.revision?'current':'history';
      const item=documentHit({id:doc.id,revision,fromLine,toLine,line:fromLine,section,state,
        excerpt:lines.map(l=>l.text).join('\n')},archived);
      return response({item,facts:lines.map(l=>'第 '+l.number+' 行：'+l.text)});
    }
    if(ref.type==='history'||ref.type==='metric')return response(openMetric(d,p,ref,!options?.metadataOnly));
    const found=signedSearchSources(d.db,p,ref.type,true,ref.id).list[0];
    if(!found)return missing();
    const v=signedCitation(found);
    if(v.item.ref.type!==ref.type||v.item.ref.fingerprint!==ref.fingerprint)return changed();
    return response(v);
  };
  return d.db.isTransaction?read():withReadTransaction(d.db,read);
}