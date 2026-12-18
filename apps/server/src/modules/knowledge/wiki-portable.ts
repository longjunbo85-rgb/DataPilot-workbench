import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {
  isIsoUtcDateTime, WIKI_NOTE_LIMITS as limits, WIKI_SECTIONS, type DocumentRangePointer, type PortableWikiNotes,
  type PortableWikiNote, type WikiNoteOrigin, type WikiReference, type WikiSection
} from '@datapilot/contracts';
import {AppError} from '../../errors.js';
import {identifier,invalid,object,sha} from '../etl/engine.js';
import {parseProjectSearchReference} from './project-search.js';

export type WikiStoredNote={text:string;references:WikiReference[];origin?:WikiNoteOrigin};
type Origin=WikiNoteOrigin;
type DocIdentity=Pick<DocumentRangePointer,'id'|'revision'|'sha256'>;
const maxGeneratedRefs=96;
export type WikiRecord={
  section:WikiSection;revision:number;at:string;reason:'note'|'refresh'|'import';fingerprint:string|null;
  note:WikiStoredNote;references:WikiReference[];
};
type RawRecord={
  section:string;rev:number;at:string;why:string;saved:string|null;note:string;refs:string;
};
const projection='SELECT section,revision AS rev,recorded_at AS at,reason AS why,saved_fingerprint AS saved,note_json AS note,refs_json AS refs FROM project_wiki_revisions';
const backupInvalid=(m='项目 Wiki 备注选集格式或来源不正确。'):never=>{throw new AppError(400,'BACKUP_INVALID',m);};

export function wikiSection(v:unknown):WikiSection{
  if(!WIKI_SECTIONS.some(s=>s===v))invalid('请选择 Wiki 五个分区之一。');
  return v as WikiSection;
}
export function wikiRevision(v:unknown,min=0,max:number=limits.revisions):number{
  if(typeof v!=='number'||!Number.isSafeInteger(v)||v<min||v>max)invalid('Wiki 修订号无效。');
  return v;
}
export function wikiText(v:unknown){
  if(typeof v!=='string'||v.length>limits.characters||Buffer.byteLength(v)>limits.bytes||
    Buffer.from(v).toString()!==v||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(v))
    invalid('备注仅支持普通文本，最多 2,000 个字符。');
  return v;
}
function origin(raw:unknown):Origin{
  const v=object(raw,['projectId','revision','at']);
  if(typeof v.at!=='string'||!isIsoUtcDateTime(v.at))invalid('原始备注日期无效。');
  return {projectId:identifier(v.projectId),revision:wikiRevision(v.revision,1),at:v.at};
}
export function wikiRefs(raw:unknown,pinProject?:string,max:number=limits.references):WikiReference[]{
  if(!Array.isArray(raw)||raw.length>max)invalid('Wiki 引用过多或格式错误。');
  const values=raw.map(v=>{
    const r=object(v,['projectId','reference']),projectId=identifier(r.projectId);
    if(pinProject&&projectId!==pinProject)invalid('引用必须属于当前项目。');
    return {projectId,reference:parseProjectSearchReference(projectId,r.reference)};
  });
  if(new Set(values.map(r=>JSON.stringify(r))).size!==values.length)invalid('同一个引用无需保存两次。');
  return values;
}
const noteOf=(raw:unknown):WikiStoredNote=>{
  const n=object(raw,['text','references','origin']);
  return {text:wikiText(n.text),references:wikiRefs(n.references),...(n.origin===undefined?{}:{origin:origin(n.origin)})};
};
function decode(r:RawRecord):WikiRecord{
  try{
    const revision=wikiRevision(r.rev,1);
    if(!isIsoUtcDateTime(r.at))throw Error('invalid time');
    if(r.why!=='note'&&r.why!=='refresh'&&r.why!=='import')throw Error('unknown reason');
    if(r.saved!==null&&!/^[a-f0-9]{64}$/.test(r.saved))throw Error('unknown digest');
    return {section:wikiSection(r.section),revision,at:r.at,reason:r.why,fingerprint:r.saved,
      note:noteOf(JSON.parse(r.note)),references:wikiRefs(JSON.parse(r.refs),undefined,maxGeneratedRefs)};
  }catch{
    throw new AppError(409,'CONFLICT','Wiki 已保存修订未能通过完整性检查。');
  }
}
export function latestWikiRecord(db:DatabaseSync,p:string,section:WikiSection):WikiRecord|null{
  const r=db.prepare(projection+' WHERE project_id=? AND section=? ORDER BY revision DESC LIMIT 1').get(p,section);
  return r?decode(r as unknown as RawRecord):null;
}
export function wikiRecords(db:DatabaseSync,p:string,section:WikiSection|undefined,limit:number,beforeRevision?:number){
  const out=db.prepare(projection+' WHERE project_id=? AND (? IS NULL OR section=?) AND (? IS NULL OR revision<?) '+
    (section?'ORDER BY revision DESC LIMIT ?':'ORDER BY at DESC,section,rev DESC LIMIT ?'))
    .all(p,section??null,section??null,beforeRevision??null,beforeRevision??null,limit);
  return out.map(r=>decode(r as unknown as RawRecord));
}
export function appendWikiRecord(db:DatabaseSync,p:string,record:WikiRecord,requestId:string,requestHash:string){
  if(!db.isTransaction)throw Error('Wiki append requires caller transaction');
  db.prepare(`INSERT INTO project_wiki_revisions(project_id,section,revision,reason,request_id,request_hash,saved_fingerprint,
    note_json,refs_json,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(p,record.section,record.revision,record.reason,
      requestId,requestHash,record.fingerprint,JSON.stringify(record.note),JSON.stringify(record.references),record.at);
}

function checkPortableText(text:string){
  // A portable selection is user-authored plain text, but block strongly
  // recognizable inline secrets before writing any archive. This is not a
  // substitute for the user's explicit selection of notes and doc versions.
  if(/(?:api[ _-]*key|access[ _-]*key|password|passwd|secret|token|credential|private[ _-]*key|密钥|密码|令牌)\s*["']?\s*[:=：]\s*["']?[^\s"']{8,}/iu.test(text)||
     /(?:-----BEGIN [^-\n]*PRIVATE KEY-----|\bsk-[a-z0-9_-]{16,}\b|\bbearer\s+[a-z0-9_.+/=-]{16,}|\w+:\/\/[^\s:@]+:[^\s@]+@)/iu.test(text))
    backupInvalid('所选 Wiki 备注含疑似凭据；请排除这段内容再导出。');
}
export function parsePortableWikiNotes(raw:unknown,expectedProjectId?:string):PortableWikiNotes{
  try{
    if(Buffer.isBuffer(raw)){
      if(!raw.byteLength||raw.byteLength>limits.portableBytes)return backupInvalid();
      raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
    }
    const v=object(raw,['version','projectId','notes']),projectId=identifier(v.projectId);
    if(v.version!==1||expectedProjectId&&projectId!==expectedProjectId||!Array.isArray(v.notes)||v.notes.length>WIKI_SECTIONS.length)
      return backupInvalid();
    const notes:PortableWikiNote[]=v.notes.map(raw=>{
      const r=object(raw,['section','text','references','origin']);
      const text=wikiText(r.text);
      checkPortableText(text);
      return {section:wikiSection(r.section),text,references:wikiRefs(r.references),origin:origin(r.origin)};
    });
    if(new Set(notes.map(n=>n.section)).size!==notes.length||Buffer.byteLength(JSON.stringify({version:1,projectId,notes}))>limits.portableBytes)
      return backupInvalid();
    return {version:1,projectId,notes};
  }catch(e){
    if(e instanceof AppError&&e.code==='BACKUP_INVALID')throw e;
    return backupInvalid();
  }
}
export function exportWikiNotes(db:DatabaseSync,p:string,pages:readonly WikiSection[]):PortableWikiNotes{
  identifier(p);
  if(!Array.isArray(pages)||pages.length>WIKI_SECTIONS.length)invalid('请选择不重复的 Wiki 备注分区。');
  const sections=pages.map(wikiSection);
  if(new Set(sections).size!==sections.length)invalid('请选择不重复的 Wiki 备注分区。');
  if(!db.prepare('SELECT 1 FROM projects WHERE id=?').get(p))throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在。');
  const notes=sections.flatMap(section=>{
    const r=latestWikiRecord(db,p,section);
    if(!r||!r.note.text.trim()&&!r.note.references.length)return [];
    return [{section,text:r.note.text,references:r.note.references,origin:r.note.origin??{projectId:p,revision:r.revision,at:r.at}}];
  });
  return parsePortableWikiNotes({version:1,projectId:p,notes},p);
}
export function restoreWikiNotes(db:DatabaseSync,p:string,payload:PortableWikiNotes,
  mappedDocuments?:ReadonlyMap<string,DocIdentity>):void{
  if(!db.isTransaction)throw Error('Restore Wiki notes in the new project transaction');
  const source=parsePortableWikiNotes(payload);
  if(identifier(p)===source.projectId||db.prepare('SELECT 1 FROM project_wiki_revisions WHERE project_id=? LIMIT 1').get(p)||
    db.prepare('SELECT status FROM projects WHERE id=?').get(p)?.status!=='active')
    backupInvalid('Wiki 备注只迁入新建的隔离项目，不覆盖或合并已有备注。');
  const at=new Date().toISOString();
  for(const n of source.notes){
    const references=n.references.map(v=>{
      const {reference:r}=v;
      if(v.projectId!==source.projectId||r.type!=='document')return v;
      const target=mappedDocuments?.get(r.id+'/'+r.revision+'/'+r.sha256);
      if(!target)return v; // Preserve the original pointer and show it as missing in the new project.
      if(target.sha256!==r.sha256||target.id===r.id)backupInvalid('原文映射不是同一 SHA-256 的新项目版本。');
      return {projectId:p,reference:parseProjectSearchReference(p,{type:'document',...target,fromLine:r.fromLine,toLine:r.toLine})};
    });
    const note:WikiStoredNote={text:n.text,references:wikiRefs(references),origin:n.origin};
    appendWikiRecord(db,p,{section:n.section,revision:1,at,note,reason:'import',fingerprint:null,references:[]},
      randomUUID(),sha(JSON.stringify([p,source.projectId,n,at])));
  }
}
