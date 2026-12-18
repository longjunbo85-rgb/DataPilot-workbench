import {
  WIKI_NOTE_LIMITS as limits,WIKI_SECTIONS,type ProjectWiki,type WikiCitation,type WikiHistory,
  type WikiMutation,type WikiPage,type WikiReference,type WikiSection
} from '@datapilot/contracts';
import {withReadTransaction,withTransaction} from '../../db/transaction.js';
import {AppError} from '../../errors.js';
import {identifier,invalid,object,sha,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import type {DocumentLibrary} from './documents-store.js';
import {parseProjectSearchReference,resolveProjectSearchReference} from './project-search.js';
import {deriveWiki,wikiScope,type Projection} from './wiki-facts.js';
import {
  appendWikiRecord,latestWikiRecord,wikiRecords,wikiRefs,wikiRevision,wikiSection,wikiText,
  type WikiRecord,type WikiStoredNote
} from './wiki-portable.js';

export {exportWikiNotes,parsePortableWikiNotes,restoreWikiNotes} from './wiki-portable.js';
const titles:Record<WikiSection,string>={
  overview:'项目概览',assets:'资产字典',relationships:'表间关系',metrics:'指标说明',history:'问题与历史'
};
type Check=(r:WikiReference)=>WikiCitation;
function checkRefs(d:EtlDeps,lib:DocumentLibrary,p:string):Check{
  const cache=new Map<string,WikiCitation>();
  return (r:WikiReference)=>{
    const key=JSON.stringify(r),found=cache.get(key);
    if(found)return found;
    let result:WikiCitation;
    if(r.projectId!==p){
      result={...r,status:'missing',reason:'原引用属于迁出项目，未随选集迁入；不按标题替换。'};
    }else{
      try{
        const {item}=resolveProjectSearchReference(d,lib,p,r.reference,{metadataOnly:true});
        result={...r,status:item.state==='current'?'available':item.state==='unavailable'?'missing':'historical',
          reason:item.state==='current'?null:item.stateReason};
      }catch(e){
        if(!(e instanceof AppError))throw e;
        result={...r,status:'missing',reason:'本项目的原版本或指纹不可用，未查找同名替代。'};
      }
    }
    cache.set(key,result);return result;
  };
}
function note(p:string,raw:WikiStoredNote,check:Check){
  return {text:raw.text,references:raw.references.map(check),
    ...(raw.origin&&raw.origin.projectId!==p?{importedFrom:raw.origin}:{})};
}
function makePage(p:string,section:WikiSection,live:Projection,saved:WikiRecord|null,check:Check):WikiPage{
  const previous=saved?.fingerprint??null;
  return {section,title:titles[section],revision:saved?.revision??0,
    fingerprint:live.fingerprint,savedFingerprint:previous,needsRefresh:live.fingerprint!==previous,
    updatedAt:saved?.at??null,note:note(p,saved?.note??{text:'',references:[]},check),facts:live.facts,limited:live.limited};
}
function one(d:EtlDeps,lib:DocumentLibrary,p:string,section:WikiSection){
  const project=wikiScope(d,p);
  return makePage(p,section,deriveWiki(d,project,[section]).get(section)!,
    latestWikiRecord(d.db,p,section),checkRefs(d,lib,p));
}

export function readProjectWiki(d:EtlDeps,lib:DocumentLibrary,p:string):ProjectWiki{
  return withReadTransaction(d.db,()=>{
    const project=wikiScope(d,p);
    const live=deriveWiki(d,project,WIKI_SECTIONS),check=checkRefs(d,lib,p);
    const pages=WIKI_SECTIONS.map(s=>makePage(p,s,live.get(s)!,latestWikiRecord(d.db,p,s),check));
    return {projectId:p,checkedAt:new Date().toISOString(),readOnly:project.status!=='active',pages,usedForExecution:false};
  });
}
export function readWikiHistory(d:EtlDeps,lib:DocumentLibrary,p:string,raw:unknown):WikiHistory{
  const v=object(raw,['section','beforeRevision']),section=v.section===undefined?undefined:wikiSection(v.section);
  let beforeRevision:number|undefined;
  if(v.beforeRevision!==undefined){
    if(!section||typeof v.beforeRevision!=='string'||!/^[1-9]\d?$/.test(v.beforeRevision))invalid('查看更早修订时需要指定 Wiki 分区。');
    beforeRevision=wikiRevision(Number(v.beforeRevision),1);
  }
  return withReadTransaction(d.db,()=>{
    wikiScope(d,p);
    const upper=18,rows=wikiRecords(d.db,p,section,upper+1,beforeRevision),check=checkRefs(d,lib,p);
    return {projectId:p,limited:rows.length>upper,nextBeforeRevision:section&&rows.length>upper?rows[upper-1]!.revision:null,usedForExecution:false,items:rows.slice(0,upper).map(w=>({
      section:w.section,at:w.at,revision:w.revision,reason:w.reason,fingerprint:w.fingerprint,state:'history',
      note:note(p,w.note,check),
      // These were the generation inputs, not a historical copy of facts.
      // Opening one goes through the exact project/SHA check again.
      references:w.references.map(v=>v.projectId!==p||v.reference.type==='document'?check(v):
        {...v,status:'historical',reason:'原生成依据，打开时核对原项目与指纹。'})
    }))};
  });
}
function requestOf(reason:'note'|'refresh',raw:unknown,p:string){
  const v=object(raw,reason==='note'?['section','expectedRevision','requestId','text','references']:
    ['section','expectedRevision','requestId']);
  let refs:WikiReference[]|undefined;
  if(v.references!==undefined){
    if(!Array.isArray(v.references)||v.references.length>limits.references)invalid('每个备注最多选择 8 个引用。');
    refs=wikiRefs(v.references.map(r=>({projectId:p,reference:parseProjectSearchReference(p,r)})),p);
  }
  return {reason,section:wikiSection(v.section),revision:wikiRevision(v.expectedRevision),id:identifier(v.requestId),
    text:reason==='note'?wikiText(v.text):undefined,refs};
}
function generationRefs(projectId:string,live:Projection){
  const values=new Map<string,WikiReference>();
  for(const x of live.facts)if(x.reference){
    const ref=x.reference;
    values.set(JSON.stringify(ref),{projectId,reference:ref});
  }
  return [...values.values()];
}
export function changeProjectWiki(d:EtlDeps,lib:DocumentLibrary,p:string,reason:'note'|'refresh',raw:unknown):WikiMutation{
  const request=requestOf(reason,raw,p),{section}=request;
  const requestHash=sha(JSON.stringify(request));
  return withTransaction(d.db,()=>{
    const project=wikiScope(d,p),replay=d.db.prepare('SELECT request_hash AS hash FROM project_wiki_revisions WHERE project_id=? AND request_id=?').get(p,request.id);
    if(replay){
      if(replay.hash!==requestHash)stale('同一请求编号不能用于其他 Wiki 修改。');
      return {page:one(d,lib,p,section),replayed:true,usedForExecution:false};
    }
    if(project.status!=='active')throw new AppError(409,'PROJECT_ARCHIVED','归档项目的 Wiki 只能查阅。');
    const saved=latestWikiRecord(d.db,p,section),revision=saved?.revision??0;
    if(request.revision!==revision)throw new AppError(409,'REVISION_CONFLICT','Wiki 已变更；备注未覆盖，请取回最新版本后重试。');
    if(revision>=limits.revisions)throw new AppError(422,'VALIDATION_FAILED','该 Wiki 分区的修订已达 64 条；未删除旧记录。');
    const live=deriveWiki(d,project,[section]).get(section)!,at=new Date().toISOString(),check=checkRefs(d,lib,p);
    if(request.refs?.some(ref=>check(ref).status==='missing'))
      stale('至少一个所选引用的项目、版本或指纹不可用；未保存备注。');
    const nextNote:WikiStoredNote=reason==='note'?
      {text:request.text!,references:request.refs??saved?.note.references??[],origin:{projectId:p,revision:revision+1,at}}:
      (saved?.note??{text:'',references:[]});
    const fresh=reason==='refresh'||!saved;
    const next:WikiRecord={section,reason,at,revision:revision+1,note:nextNote,fingerprint:fresh?live.fingerprint:saved.fingerprint,
      references:fresh?generationRefs(p,live):saved!.references};
    appendWikiRecord(d.db,p,next,request.id,requestHash);
    return {page:makePage(p,section,live,next,check),replayed:false,usedForExecution:false};
  });
}
