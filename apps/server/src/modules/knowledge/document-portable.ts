import { randomUUID } from 'node:crypto';
import {
  isLocalDocumentId, KNOWLEDGE_DOCUMENT_LIMITS as annex, PORTABLE_DOCUMENT_LIMITS as limit,
  type PortableDocumentIdentity, type PortableDocumentMapping, type PortableDocumentMetadata
} from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { decodeName, documentDigest, documentNameKey, parseDocument } from './documents-text.js';

export type PortableDocument=PortableDocumentMetadata & {content:Buffer};
export type PortableDocumentRestorePlan={entries:PortableDocument[];mappings:PortableDocumentMapping[]};
const identityKeys=['id','revision','sha256'];
const versionKeys=[...identityKeys,'filename','bytes','lineCount','importedAt','content'];
const hex=/^[a-f0-9]{64}$/;
const iso=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const fail=(message:string)=>new AppError(400,'BACKUP_INVALID',message,{details:[{path:'documents',message}]});
const large=()=>new AppError(413,'BACKUP_TOO_LARGE','每个便携包最多 30 份资料、32 个明确选定版本，原文字节累计不超过 2 MiB。');
const order=(a:PortableDocumentIdentity,b:PortableDocumentIdentity)=>a.id.localeCompare(b.id)||a.revision-b.revision;
const unsigned=(n:unknown,max:number):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=1&&n<=max;
export const portableIdentityKey=(x:PortableDocumentIdentity)=>x.id+'/'+x.revision+'/'+x.sha256;

function record(v:unknown,expected:string[]):v is Record<string,unknown>{
  return !!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===expected.length&&
    expected.every(k=>Object.hasOwn(v,k));
}
function identity({id,revision,sha256}:Record<string,unknown>):PortableDocumentIdentity{
  if(!isLocalDocumentId(id)||!unsigned(revision,annex.revisionsPerDocument)||typeof sha256!=='string'||!hex.test(sha256))
    throw fail('资料引用需提供完整 ID、版本及原文 SHA-256。');
  return {id,revision,sha256};
}
function versionCount(raw:unknown):unknown[]{
  if(!Array.isArray(raw))throw fail('便携范围须为明确选择的文档版本列表。');
  if(raw.length>limit.revisions)throw large();
  for(const x of raw)if(x===undefined)throw fail('便携范围包含空白版本。');
  return raw;
}
function coverage(identities:PortableDocumentIdentity[]){
  const docs=new Set<string>(),revisions=new Set<string>();
  for(const v of identities){
    const key=v.id+'/'+v.revision;
    if(revisions.has(key))throw fail('同一份资料的原版本在选择范围中重复。');
    revisions.add(key);docs.add(v.id);
  }
  if(docs.size>limit.documents)throw large();
}

export function parsePortableDocumentSelections(raw:unknown):PortableDocumentIdentity[]{
  const ids=versionCount(raw).map(x=>{
    if(!record(x,identityKeys))throw fail('只能按项目选择完整文档 ID、版本及 SHA-256。');
    return identity(x);
  });
  coverage(ids);
  return ids.sort(order);
}

/** Preserve accepted data byte-for-byte; fail closed on recognized local
 * paths and credential-like material. It is not content declassification. */
function rejectUnsafe(lines:string[]){
  const credentialAssignment=/(?:\b(?:password|passwd|secret|credential|api[ _-]?key|access[ _-]?key|access[ _-]?token|private[ _-]?key|client[ _-]?secret|refresh[ _-]?token|authorization)\b|密码|密钥|凭据|令牌)["']?\s*[=:：]\s*["']?[^"'，。；,\s]{3,}/iu;
  const credentialShape=/\bBearer[ \t]+\S+|-----BEGIN [^-]*PRIVATE KEY-----|[a-z][a-z\d+.-]*:\/\/[^/\s]+:[^/\s]+@|\b(?:sk-[A-Za-z0-9_-]{18,}|gh[pousr]_[A-Za-z0-9_-]{18,}|AKIA[A-Z0-9]{16})\b|eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/iu;
  const localPath=/(?:^|[\s([{=:："“'‘\x60,])(?:[a-z]:[\\/]|\\\\[^\\\s]+\\|file:\/{1,3}|\/(?:users|home|root|var|etc|opt|tmp|mnt|srv|private|library|run|sys|proc|dev)\/)/iu;
  for(const line of lines){
    const text=line.normalize('NFKC');
    if(credentialAssignment.test(text)||credentialShape.test(text)||localPath.test(text))
      throw fail('所选资料疑含凭据或本机绝对路径，未打包，也未修改原件。请选择可迁移的资料版本。');
  }
}

export function validatePortableDocuments(raw:unknown):PortableDocument[]{
  const values=versionCount(raw),out:PortableDocument[]=[];
  let total=0;
  for(const x of values){
    if(!record(x,versionKeys))throw fail('资料版本清单含有未知项或缺少必要字段。');
    const base=identity(x),{filename,bytes,lineCount,importedAt,content}=x;
    if(typeof filename!=='string'||filename.length>annex.filename||
      typeof importedAt!=='string'||!iso.test(importedAt)||!Number.isFinite(Date.parse(importedAt))||
      new Date(importedAt).toISOString()!==importedAt||!unsigned(bytes,annex.bytes)||
      !unsigned(lineCount,annex.lines)||!Buffer.isBuffer(content)||content.byteLength!==bytes)
      throw fail('资料名称、版本时间、字节数或行数不符合本地附库限制。');
    total+=bytes;
    if(total>limit.bytes)throw large();
    let lines:string[];
    try{
      if(decodeName(encodeURIComponent(filename))!==filename)throw Error('invalid-name');
      decodeName(encodeURIComponent(filename.normalize('NFKC')));
      lines=parseDocument(content);
    }catch{throw fail('资料文件名或 UTF-8 原文不适合便携；只接受安全的 TXT/Markdown。');}
    if(lines.length!==lineCount||documentDigest(content)!==base.sha256)
      throw fail('资料原文与清单中的字节摘要或行数不一致。');
    rejectUnsafe(lines);
    out.push({...base,filename,bytes,lineCount,importedAt,content:Buffer.from(content)});
  }
  coverage(out);
  out.sort(order);
  // Annex v1 uses one normalized head name per document. In a sparse export
  // a former head of one document can collide with another selected head.
  // Fail rather than silently rename, alias or merge two distinct documents.
  const heads=new Set<string>();
  for(const [i,v] of out.entries())if(out[i+1]?.id!==v.id){
    const name=documentNameKey(v.filename);
    if(heads.has(name))throw fail('所选旧版本的文档名称相同，不能无损并入附库。请选择其他版本或分开导出。');
    heads.add(name);
  }
  return out;
}

export function planPortableRestore(raw:unknown):PortableDocumentRestorePlan{
  const entries=validatePortableDocuments(raw);
  const assigned=new Set(entries.map(v=>v.id));
  let origin='',next='',n=0;
  const mappings=entries.map(({id,revision,sha256}):PortableDocumentMapping=>{
    if(id!==origin){
      origin=id;n=0;
      do {next=randomUUID();}while(assigned.has(next));
      assigned.add(next);
    }
    return {source:{id,revision,sha256},target:{id:next,revision:++n,sha256}};
  });
  return {entries,mappings};
}

/** Before any annex write, recheck exact mapping and original bytes. No
 * automatic lookup by name, and no mapping to earlier source identifiers. */
export function validatePortableRestorePlan(raw:unknown):PortableDocumentRestorePlan{
  if(!record(raw,['entries','mappings']))throw fail('缺少事先核对的资料恢复映射。');
  const entries=validatePortableDocuments(raw.entries),m=versionCount(raw.mappings);
  if(m.length!==entries.length)throw fail('恢复映射与明确选定的资料版本数不符。');
  let origin='',next='',revision=0;
  const ids=new Set(entries.map(d=>d.id));
  const mappings=entries.map((v,i):PortableDocumentMapping=>{
    const x=m[i];
    if(!record(x,['source','target'])||!record(x.source,identityKeys)||!record(x.target,identityKeys))
      throw fail('恢复映射没有完整的原版本与新版本标识。');
    const source=identity(x.source),target=identity(x.target);
    if(v.id!==origin){
      if(ids.has(target.id))throw fail('资料恢复必须使用独立的新文档 ID，不能混合来源。');
      ids.add(target.id);
      origin=v.id;next=target.id;revision=0;
    }
    if(portableIdentityKey(source)!==portableIdentityKey(v)||target.id!==next||
      target.revision!==++revision||target.sha256!==v.sha256)
      throw fail('恢复映射与原字节、版本顺序或文档边界不符。');
    return {source,target};
  });
  return {entries,mappings};
}
