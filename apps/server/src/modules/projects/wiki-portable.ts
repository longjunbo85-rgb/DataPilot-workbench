import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import {
  isIsoUtcDateTime, PORTABLE_DOCUMENT_LIMITS, type DocumentRangePointer,
  type MetricDocumentTarget, type PortableDocumentIdentity, type PortableDocumentMapping,
  type WikiPortableCounts, type WikiPortableHistory, type WikiPortableHistoricalLink, type WikiPortableSelection,
  type WikiSection
} from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import type { DocumentLibrary } from '../knowledge/documents-store.js';
import { portableIdentityKey, validatePortableDocuments, type PortableDocument } from '../knowledge/document-portable.js';
import { exportWikiNotes, parsePortableWikiNotes, restoreWikiNotes } from '../knowledge/wiki-portable.js';

export const WIKI_PORTABLE_PATH='knowledge/wiki-portable-v1.json';
export const WIKI_PORTABLE_BYTES=4*1024*1024;
const MAX_LINKS=240;
const WIKI_SECTIONS:readonly WikiSection[]=['overview','assets','relationships','metrics','history'];
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX=/^[a-f0-9]{64}$/;
const CREDS=/(?:-----BEGIN [^-]{0,64}PRIVATE KEY-----|\bBearer[ \t]+[a-z0-9._+/=-]{12,}|\b(?:api[ _-]?key|access[ _-]?token|password|passwd|client[ _-]?secret)\s*["']?\s*[:=]\s*["']?[a-z0-9._+/=-]{10,}|[a-z][a-z\d+.-]*:\/\/[^\/\s:]{1,100}:[^\/\s@]{1,100}@)/iu;
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const exact=(value:unknown,fields:readonly string[]):value is Record<string,unknown>=>
  record(value)&&Object.keys(value).length===fields.length&&fields.every(k=>Object.prototype.hasOwnProperty.call(value,k));
const integer=(v:unknown,min:number,max:number):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min&&v<=max;
const uniq=<T>(a:T[])=>new Set(a).size===a.length;

function invalid(msg:string):never{
  throw new AppError(400,'BACKUP_INVALID',msg,{details:[{path:WIKI_PORTABLE_PATH,message:msg}]});
}
function badSelection(msg:string):never{
  throw new AppError(400,'VALIDATION_FAILED',msg,{details:[{path:'wiki',message:msg}]});
}
const tooLarge=(msg:string)=>new AppError(413,'BACKUP_TOO_LARGE',msg);
function docIdentity(o:unknown):PortableDocumentIdentity{
  if(!exact(o,['id','revision','sha256'])||typeof o.id!=='string'||!UUID.test(o.id)||!integer(o.revision,1,8)||
    typeof o.sha256!=='string'||!HEX.test(o.sha256))badSelection('请选择文档的精确 ID、版本和 SHA-256。');
  return {id:o.id,revision:o.revision,sha256:o.sha256};
}
function documentRange(o:unknown):DocumentRangePointer{
  if(!exact(o,['id','revision','sha256','fromLine','toLine'])||!integer(o.fromLine,1,1200)||
     !integer(o.toLine,o.fromLine,Math.min(o.fromLine+11,1200)))invalid('文档引用行范围无效。');
  return {...docIdentity({id:o.id,revision:o.revision,sha256:o.sha256}),fromLine:o.fromLine,toLine:o.toLine};
}
export function parseWikiPortableSelection(o:unknown):WikiPortableSelection{
  if(!exact(o,['documents','notePages','includeMetricLinks'])||!Array.isArray(o.documents)||
     o.documents.length>PORTABLE_DOCUMENT_LIMITS.revisions||!Array.isArray(o.notePages)||
     o.notePages.length>WIKI_SECTIONS.length||typeof o.includeMetricLinks!=='boolean')badSelection('Wiki 便携选择不完整或超出数量限制。');
  const documents=o.documents.map(docIdentity).sort((a,b)=>a.id.localeCompare(b.id)||a.revision-b.revision);
  const notePages=o.notePages.map(x=>{
    const s=WIKI_SECTIONS.find(y=>x===y);
    if(!s)badSelection('请选择已有 Wiki 分区。');
    return s;
  });
  if(!uniq(documents.map(x=>x.id+'/'+x.revision))||!uniq(notePages))
    badSelection('文档版本或 Wiki 备注不能重复选择。');
  if(!documents.length&&!notePages.length)badSelection('至少选择一个确切文档版本或 Wiki 备注分区。');
  if(o.includeMetricLinks&&!documents.length)badSelection('要同时携带指标引用，请显式选择至少一个文档版本。');
  return {documents,notePages,includeMetricLinks:o.includeMetricLinks};
}

interface PortableLink {
  id:string;metric:MetricDocumentTarget;document:DocumentRangePointer;reason:string;createdAt:string;
}
type Notes=ReturnType<typeof parsePortableWikiNotes>;
export interface WikiPortable {
  originProjectId:string;documents:PortableDocument[];notes:Notes;links:PortableLink[];
}

export interface WikiPortableDescriptor {
  formatVersion:1;path:typeof WIKI_PORTABLE_PATH;sizeBytes:number;sha256:string;counts:WikiPortableCounts;
}

function metricTarget(o:unknown):MetricDocumentTarget{
  if(!exact(o,['kind','definitionId','definitionHash','revision'])||typeof o.definitionId!=='string'||
    !UUID.test(o.definitionId)||typeof o.definitionHash!=='string'||!HEX.test(o.definitionHash)||
    (o.kind!=='group'&&o.kind!=='pair'&&o.kind!=='ratio'&&o.kind!=='triple')||
    ((o.kind==='pair'||o.kind==='ratio')?o.revision!==null:!integer(o.revision,1,1_000_000)))invalid('指标文档关联缺少原定义版本。');
  return {kind:o.kind,definitionId:o.definitionId,definitionHash:o.definitionHash,revision:o.revision as number|null};
}
function link(o:unknown):PortableLink{
  if(!exact(o,['id','metric','document','reason','createdAt'])||typeof o.id!=='string'||!UUID.test(o.id)||
    typeof o.reason!=='string'||o.reason.trim()!==o.reason||o.reason.length<1||o.reason.length>240||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(o.reason)||CREDS.test(o.reason)||
    typeof o.createdAt!=='string'||!isIsoUtcDateTime(o.createdAt))invalid('便携文件存在无效或敏感的指标引用。');
  return {id:o.id,metric:metricTarget(o.metric),document:documentRange(o.document),reason:o.reason,createdAt:o.createdAt};
}
function counts(w:WikiPortable):WikiPortableCounts{
  const originals=new Set(w.documents.map(portableIdentityKey));
  return {documents:new Set(w.documents.map(d=>d.id)).size,docVersions:w.documents.length,
    notePages:w.notes.notes.length,metricLinks:w.links.length,
    missingDocumentLinks:w.links.filter(l=>!originals.has(portableIdentityKey(l.document))).length};
}
export function describeWikiPortable(w:WikiPortable|undefined):WikiPortableCounts|undefined{
  return w===undefined?undefined:counts(w);
}
function validateCounts(o:unknown):WikiPortableCounts{
  if(!exact(o,['documents','docVersions','notePages','metricLinks','missingDocumentLinks'])||
    !integer(o.documents,0,PORTABLE_DOCUMENT_LIMITS.documents)||
    !integer(o.docVersions,o.documents,PORTABLE_DOCUMENT_LIMITS.revisions)||
    !integer(o.notePages,0,WIKI_SECTIONS.length)||
    !integer(o.metricLinks,0,MAX_LINKS)||!integer(o.missingDocumentLinks,0,o.metricLinks)||
    o.docVersions+o.notePages===0 || (o.documents===0&&(o.metricLinks!==0||o.docVersions!==0)))
    invalid('Wiki 便携收录数量无效。');
  return {documents:o.documents,docVersions:o.docVersions,notePages:o.notePages,
    metricLinks:o.metricLinks,missingDocumentLinks:o.missingDocumentLinks};
}
export function validateWikiPortableDescriptor(o:unknown):WikiPortableDescriptor|undefined {
  if(o===undefined)return;
  if(!exact(o,['formatVersion','path','sizeBytes','sha256','counts'])||o.formatVersion!==1||
     o.path!==WIKI_PORTABLE_PATH||!integer(o.sizeBytes,1,WIKI_PORTABLE_BYTES)||
     typeof o.sha256!=='string'||!HEX.test(o.sha256))invalid('Wiki 便携文件清单无效。');
  return {formatVersion:1,path:WIKI_PORTABLE_PATH,sizeBytes:o.sizeBytes,sha256:o.sha256,counts:validateCounts(o.counts)};
}
const BASE64=/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
function validateLinkSet(documents:PortableDocument[],links:PortableLink[]):void{
  const docs=new Map(documents.map(x=>[portableIdentityKey(x),x]));
  const ids=new Set(documents.map(x=>x.id));
  if(links.length>MAX_LINKS||!uniq(links.map(x=>x.id)))invalid('便携指标关联存在重复或数量超限。');
  for(const l of links){
    if(!ids.has(l.document.id))invalid('指标引用必须属于显式选中文档标识。');
    const anyVersion=documents.find(x=>x.id===l.document.id&&x.revision===l.document.revision);
    if(anyVersion&&anyVersion.sha256!==l.document.sha256)invalid('引用版本与原文摘要不一致。');
    const d=docs.get(portableIdentityKey(l.document));
    if(d&&l.document.toLine>d.lineCount)invalid('关联引用不能指向原文以外的行。');
  }
}
function validateWikiReferences(p:string,documents:PortableDocument[],notes:Notes):void {
  const chosen=new Map(documents.map(d=>[d.id+'/'+d.revision,d]));
  for(const n of notes.notes)for(const c of n.references){
    if(c.projectId!==p||c.reference.type!=='document')continue;
    const r=c.reference,d=chosen.get(r.id+'/'+r.revision);
    if(d&&(d.sha256!==r.sha256||r.toLine>d.lineCount))invalid('Wiki 备注引用与选中的原版本 SHA-256 或真实行数冲突。');
  }
}
export function decodeWikiPortable(data:Buffer,descriptor:WikiPortableDescriptor,p:string):WikiPortable{
  if(data.byteLength!==descriptor.sizeBytes||data.byteLength>WIKI_PORTABLE_BYTES||sha(data)!==descriptor.sha256)
    invalid('Wiki 便携原件的长度或 SHA-256 不一致。');
  let raw:unknown;
  try{raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data));}catch{invalid('Wiki 便携原件无法解析。');}
  if(!exact(raw,['formatVersion','originProjectId','documents','notes','links'])||raw.formatVersion!==1||
    raw.originProjectId!==p||!Array.isArray(raw.documents)||raw.documents.length>PORTABLE_DOCUMENT_LIMITS.revisions||
    !Array.isArray(raw.links)||raw.links.length>MAX_LINKS)invalid('Wiki 便携内容不属于声明的来源项目或超出范围。');
  const items=raw.documents.map(x=>{
    if(!record(x)||'content' in x||typeof x.bodyBase64!=='string'||x.bodyBase64.length>90_000||!BASE64.test(x.bodyBase64))
      invalid('文档正文缺失或 Base64 不是规范表示。');
    const {bodyBase64,...meta}=x;
    const content=Buffer.from(bodyBase64,'base64');
    if(content.toString('base64')!==bodyBase64)invalid('原文正文编码不一致。');
    return {...meta,content};
  });
  let documents:PortableDocument[],notes:Notes;
  try{
    documents=validatePortableDocuments(items);
    notes=parsePortableWikiNotes(raw.notes,p);
  }catch(e){
    if(e instanceof AppError&&[400,409,413,422].includes(e.statusCode))
      invalid('Wiki 便携文档/备注结构、摘要或容量未通过验证。');
    throw e;
  }
  if(CREDS.test(JSON.stringify(notes)))invalid('备注疑似含凭据，便携导出或恢复已停止。');
  const links=raw.links.map(link);
  validateLinkSet(documents,links);
  validateWikiReferences(p,documents,notes);
  const result={originProjectId:p,documents,notes,links};
  if(JSON.stringify(counts(result))!==JSON.stringify(descriptor.counts))invalid('Wiki 便携实际数量与清单不一致。');
  return result;
}

function sourceLinks(db:DatabaseSync,p:string,documents:PortableDocument[]):PortableLink[]{
  const ids=[...new Set(documents.map(x=>x.id))];
  if(!ids.length)return [];
  const rows=db.prepare(
    'SELECT id,kind,definition_id,definition_hash,definition_revision,document_id,document_revision,document_sha256,'+
    'from_line,to_line,reason,created_at FROM metric_document_links WHERE project_id=? AND document_id IN ('+
    ids.map(()=>'?').join(',')+') ORDER BY document_id,document_revision,from_line,id LIMIT ?'
  ).all(p,...ids,MAX_LINKS+1);
  if(rows.length>MAX_LINKS)throw tooLarge('选中文档关联超过 240 条，请减少文档选择后重试。');
  return rows.map(r=>link({id:r.id,metric:{
      kind:r.kind,definitionId:r.definition_id,definitionHash:r.definition_hash,revision:r.definition_revision
    },document:{id:r.document_id,revision:r.document_revision,sha256:r.document_sha256,fromLine:r.from_line,toLine:r.to_line},
    reason:r.reason,createdAt:r.created_at}));
}
export function captureWikiPortable(db:DatabaseSync,lib:DocumentLibrary,p:string,s:WikiPortableSelection) {
  const documents=s.documents.length?lib.capture(p,s.documents):[];
  const notes=exportWikiNotes(db,p,s.notePages);
  if(CREDS.test(JSON.stringify(notes)))badSelection('选中备注疑似含凭据。请先移除敏感材料，或取消选择该备注。');
  const links=s.includeMetricLinks?sourceLinks(db,p,documents):[];
  validateLinkSet(documents,links);
  validateWikiReferences(p,documents,notes);
  const w={originProjectId:p,documents,notes,links};
  const selectionCounts=counts(w);
  if(selectionCounts.docVersions+selectionCounts.notePages===0)badSelection('选中的分区尚无可携带的人工备注。');
  const bytes=Buffer.from(JSON.stringify({
    formatVersion:1,originProjectId:p,
    documents:documents.map(({content,...meta})=>({...meta,bodyBase64:content.toString('base64')})),
    notes,links
  }),'utf8');
  if(bytes.byteLength>WIKI_PORTABLE_BYTES)throw tooLarge('Wiki 便携附件超过 4 MiB，请减少选中的版本或备注。');
  const descriptor:WikiPortableDescriptor={formatVersion:1,path:WIKI_PORTABLE_PATH,sizeBytes:bytes.byteLength,
    sha256:sha(bytes),counts:selectionCounts};
  return {bytes,descriptor};
}

export function persistWikiPortable(db:DatabaseSync,target:string,w:WikiPortable,map:PortableDocumentMapping[],at:string):void{
  if(!db.isTransaction||!UUID.test(target)||target===w.originProjectId||!isIsoUtcDateTime(at)||
    !db.prepare('SELECT 1 FROM projects WHERE id=?').get(target))invalid('只能在新项目恢复事务中保存 Wiki 便携记录。');
  const mapped=new Map(map.map(x=>[portableIdentityKey(x.source),x.target]));
  if(mapped.size!==w.documents.length||w.documents.some(x=>!mapped.has(portableIdentityKey(x))))
    invalid('便携原文与恢复版本映射不一致。');
  restoreWikiNotes(db,target,w.notes,mapped);
  const links:WikiPortableHistoricalLink[]=w.links.map(l=>{
    const destination=mapped.get(portableIdentityKey(l.document));
    return {id:l.id,metric:l.metric,document:l.document,reason:l.reason,status:destination?'restored':'missing',
      ...(destination?{target:{...destination,fromLine:l.document.fromLine,toLine:l.document.toLine}}:{})};
  });
  const encoded=JSON.stringify({documents:map,links});
  if(Buffer.byteLength(encoded,'utf8')>524288)throw tooLarge('便携引用记录超出容量。');
  db.prepare('INSERT INTO project_wiki_portable_history(project_id,origin_project_id,imported_at,payload_json) VALUES(?,?,?,?)')
    .run(target,w.originProjectId,at,encoded);
}
export function registerWikiPortableHistory(app:FastifyInstance,db:DatabaseSync):void {
  app.get<{Params:{projectId:string}}>('/api/v1/projects/:projectId/knowledge/wiki-portable/history',(r,reply)=>{
    const p=r.params.projectId;
    if(r.headers['sec-fetch-site']==='cross-site'||r.headers['sec-fetch-site']==='same-site')
      throw new AppError(403,'FORBIDDEN','需从本地工作台查阅项目资料。');
    if(!UUID.test(p)||!db.prepare('SELECT 1 FROM projects WHERE id=?').get(p))
      throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在。');
    const row=db.prepare('SELECT origin_project_id,imported_at,payload_json FROM project_wiki_portable_history WHERE project_id=?').get(p);
    reply.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
    if(!row)return success(null,r.id);
    const payload=JSON.parse(String(row.payload_json)) as Pick<WikiPortableHistory,'documents'|'links'>;
    return success({originProjectId:String(row.origin_project_id),importedAt:String(row.imported_at),...payload} satisfies WikiPortableHistory,r.id);
  });
}
