import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import {validateLearning} from '../r3-knowledge/validate.js';
import type {AssetService} from '../modules/assets/service.js';
const rowsFor=new WeakMap<DatabaseSync,AssetService>();
export const bindRows=(db:DatabaseSync,assets:AssetService)=>rowsFor.set(db,assets);
import { createHash } from 'node:crypto';
import { withTransaction } from '../db/transaction.js';

export const kinds = ['note','material','analysis','run','view','dashboard','canvas','report'] as const;
export type Kind = typeof kinds[number];
export type Ref = {relation:string;toId:string;toRevision:number}|{relation:string;assetId:string;versionId:string;fieldId?:string;partId?:string;sourceRow?:number};
type Dict = Record<string,unknown>;
type Row = Record<string,SQLOutputValue>;
export class StoreFault extends Error {
 constructor(public status:number,public code:string,message:string,public details:Dict={}) {super(message)}
}
export function fail(code:string,message:string,status=400,details:Dict={}):never {throw new StoreFault(status,code,message,details)}
export const isObj=(v:unknown):v is Dict=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const id=(v:unknown):v is string=>typeof v==='string'&&/^[a-zA-Z0-9_.:-]{1,96}$/.test(v);
function num(v:unknown,min=1):v is number{return typeof v==='number'&&Number.isSafeInteger(v)&&v>=min}
export function page(q:{offset?:unknown;limit?:unknown}) {
 const a=Number(q.offset??0),b=Number(q.limit??50);
 if(!num(a,0)||!num(b)||b>100)fail('INVALID_PAGE','页码或每页数量无效（每页 1 至 100 条）。');return {offset:a,limit:b}
}
function canon(v:unknown):string {
 if(Array.isArray(v))return '['+v.map(canon).join(',')+']';
 if(isObj(v))return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canon(v[k])).join(',')+'}';
 return JSON.stringify(v)??'null';
}
const ownKeys=(v:Dict,keys:string[])=>Object.keys(v).every(k=>keys.includes(k));
const sum=(r:Row)=>({id:String(r.id),kind:String(r.kind) as Kind,title:String(r.title),revision:Number(r.revision),updatedAt:String(r.updated_at)});
function toRef(r:Row):Ref{return r.target_id!==null?{relation:String(r.relation),toId:String(r.target_id),toRevision:Number(r.target_rev)}:
 {relation:String(r.relation),assetId:String(r.asset_id),versionId:String(r.version_id),...(r.field_id!==null?{fieldId:String(r.field_id)}:{}),
 ...(r.part_id!==null?{partId:String(r.part_id)}:{}),...(r.source_row!==null?{sourceRow:Number(r.source_row)}:{})}}
type SelectedTarget={kind:string;body:Dict};
export function validateSelection(kind:string,body:Dict,refs:Ref[],get:(id:string,revision:number)=>SelectedTarget){
 if(kind!=='analysis'&&kind!=='run')return;
 const rule=isObj(body.rule)?body.rule:undefined,selection=rule?.selection;
 const edges=refs.filter(r=>r.relation==='sourceRun');
 const invalid=()=>fail('INVALID_SCOPED_RUN','下钻范围必须引用同一资产封存版本及不可变来源运行中的真实记录。',422);
 if(selection===undefined){if(edges.length)invalid();return;}
 if(!isObj(selection))return invalid();
 const {sourceRunId,versionId,rowIds,label}=selection;
 if(!id(sourceRunId)||!id(versionId)||versionId!==body.versionId||!id(body.assetId)||typeof label!=='string'||label.length>250||
    !Array.isArray(rowIds)||rowIds.length>5000||rowIds.some(n=>!num(n))||new Set(rowIds).size!==rowIds.length)return invalid();
 const edge=edges[0];
 if(edges.length!==1||!edge||!('toId'in edge)||edge.toId!==sourceRunId||edge.toRevision!==1)return invalid();
 const source=get(sourceRunId,1);
 if(source.kind!=='run'||source.body.assetId!==body.assetId||source.body.versionId!==versionId||
    !isObj(source.body.result)||!Array.isArray(source.body.result.groups))return invalid();
 const available=new Set<unknown>();
 for(const group of source.body.result.groups){if(!isObj(group)||!Array.isArray(group.rowIds))return invalid();for(const n of group.rowIds)available.add(n);}
 if(rowIds.some(n=>!available.has(n)))invalid();
}
export class StudioRepo {
 constructor(readonly db:DatabaseSync) {}
 check(pid:string,write=false) {
  const p=this.db.prepare('SELECT status FROM projects WHERE id=?').get(pid);
  if(!p)fail('NOT_FOUND','此项目不存在。',404);
  if(write&&p.status!=='active')fail('PROJECT_ARCHIVED','项目已经归档，不能保存修改。',409);
 }
 get(pid:string,oid:string,rev?:number) {
  this.check(pid); if(!id(oid)||(rev!==undefined&&!num(rev)))fail('INVALID_ID','对象或版本号无效。');
  const r=this.db.prepare('SELECT o.id,o.kind,v.title,v.revision,v.created_at AS updated_at,v.body FROM r3_objects o JOIN r3_versions v ON v.project_id=o.project_id AND v.id=o.id AND v.revision=COALESCE(?,o.revision) WHERE o.project_id=? AND o.id=?').get(rev??null,pid,oid);
  if(!r)fail('NOT_FOUND','未找到此项目中的对象或该版本。',404);
  const refs=this.db.prepare('SELECT * FROM r3_edges WHERE project_id=? AND id=? AND revision=? ORDER BY seq').all(pid,oid,r.revision!).map(toRef);
  return {...sum(r),body:JSON.parse(String(r.body)) as Dict,refs};
 }
 list(pid:string,q:{kind?:unknown;q?:unknown;offset?:unknown;limit?:unknown}) {
  this.check(pid);const {offset,limit}=page(q);const kind=q.kind??'',keyword=q.q??'';
  if((kind!==''&&!kinds.includes(kind as Kind))||typeof keyword!=='string'||keyword.length>200)fail('INVALID_FILTER','未知对象类型或搜索词过长。');
  const where=" FROM r3_objects WHERE project_id=? AND (?='' OR kind=?) AND (?='' OR instr(lower(title),lower(?))>0)";
  const args=[pid,String(kind),String(kind),keyword,keyword];
  const items=this.db.prepare('SELECT id,kind,title,revision,updated_at'+where+' ORDER BY updated_at DESC,id LIMIT ? OFFSET ?').all(...args,limit,offset).map(sum);
  const total=Number(this.db.prepare('SELECT count(*) n'+where).get(...args)!.n);
  return {items,total,hasMore:offset+items.length<total,offset,limit}
 }
 history(pid:string,oid:string,q:{offset?:unknown;limit?:unknown}) {
  const o=this.get(pid,oid);const {limit,offset}=page(q);
  const items=this.db.prepare('SELECT id,? kind,title,revision,created_at updated_at FROM r3_versions WHERE project_id=? AND id=? ORDER BY revision DESC LIMIT ? OFFSET ?').all(o.kind,pid,oid,limit,offset).map(sum);
  return {items,total:o.revision,hasMore:offset+items.length<o.revision,offset,limit};
 }
 edges(pid:string,oid:string,revision:number|undefined,q:{offset?:unknown;limit?:unknown}) {
  const o=this.get(pid,oid,revision),{limit,offset}=page(q);
  const rows=this.db.prepare('SELECT e.id,o.kind,v.title,e.revision,v.created_at AS updated_at,e.relation FROM r3_edges e JOIN r3_objects o ON o.project_id=e.project_id AND o.id=e.id JOIN r3_versions v ON v.project_id=e.project_id AND v.id=e.id AND v.revision=e.revision WHERE e.project_id=? AND e.target_id=? AND e.target_rev=? ORDER BY e.id,e.revision,e.seq LIMIT ? OFFSET ?').all(pid,oid,o.revision,limit+1,offset);
  return {outgoing:o.refs,incoming:rows.slice(0,limit).map(r=>({...sum(r),relation:r.relation})),hasMore:rows.length>limit,offset,limit};
 }
 validateRef(pid:string,raw:unknown):Ref {
  if(!isObj(raw)||typeof raw.relation!=='string'||!/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(raw.relation))fail('BAD_REFERENCE','引用关系格式无效。');
  if('toId'in raw){
   if(!ownKeys(raw,['relation','toId','toRevision'])||!id(raw.toId)||!num(raw.toRevision)||!this.db.prepare('SELECT 1 FROM r3_versions WHERE project_id=? AND id=? AND revision=?').get(pid,raw.toId,raw.toRevision))fail('MISSING_REFERENCE','对象引用不属于本项目或该版本不存在。',422);
   return {relation:raw.relation,toId:raw.toId,toRevision:raw.toRevision};
  }
  if(!ownKeys(raw,['relation','assetId','versionId','fieldId','partId','sourceRow'])||!id(raw.assetId)||!id(raw.versionId)||
     !this.db.prepare("SELECT 1 FROM asset_versions v JOIN assets a ON a.id=v.asset_id AND a.project_id=v.project_id WHERE v.project_id=? AND v.asset_id=? AND v.id=? AND v.status IN('sealed','archived')").get(pid,raw.assetId,raw.versionId))fail('MISSING_ASSET','数据版本不属于本项目、未封存或不存在。',422);
  if(raw.fieldId!==undefined&&(typeof raw.fieldId!=='string'||!this.db.prepare('SELECT 1 FROM asset_fields f JOIN field_mappings m ON m.field_id=f.id AND m.project_id=f.project_id WHERE f.project_id=? AND f.asset_id=? AND f.stable_key=? AND m.asset_version_id=?').get(pid,raw.assetId,raw.fieldId,raw.versionId)))fail('MISSING_FIELD','目标版本没有这个稳定字段。',422);
  if(raw.sourceRow!==undefined&&(!num(raw.sourceRow,1)||!id(raw.partId)))fail('MISSING_COORDINATE','物理行必须同时注明分片及正整数行号。',422);
  if(raw.partId!==undefined){
   if(!id(raw.partId))fail('MISSING_PART','分片标识无效。',422);
   const p=this.db.prepare('SELECT row_count,status FROM physical_parts WHERE project_id=? AND asset_version_id=? AND id=?').get(pid,raw.versionId,raw.partId);
   if(!p||p.status!=='accepted')fail('MISSING_PART','分片或物理坐标不在所选版本内。',422);
  }
  return raw as Ref;
 }
 verifyCoordinates(pid:string,refs:Ref[]){
  const byVersion=new Map<string,Set<string>>();for(const r of refs)if('sourceRow'in r&&r.sourceRow!==undefined&&'partId'in r&&r.partId){
   const row=this.db.prepare('SELECT ordinal FROM physical_parts WHERE project_id=? AND asset_version_id=? AND id=?').get(pid,r.versionId,r.partId);
   if(!row)fail('MISSING_PART','历史输入分片已缺失。',422);
   const wanted=byVersion.get(r.versionId)??new Set<string>();wanted.add(String(row.ordinal)+':'+r.sourceRow);byVersion.set(r.versionId,wanted);
  }
  for(const [v,wanted] of byVersion){const assets=rowsFor.get(this.db);if(!assets)fail('ROW_STORE_UNAVAILABLE','本机没有载入持久化行证据服务。',409);
   assets.iterateVersionRows(pid,v,row=>{wanted.delete(row.p+':'+row.s)});
   if(wanted.size)fail('MISSING_COORDINATE','封存版本中未找到该分片的实际物理数据行。',422);
  }
 }
 assetEdges(pid:string,aid:string,vid:string,q:{offset?:unknown;limit?:unknown}){
  this.check(pid);this.validateRef(pid,{relation:'uses',assetId:aid,versionId:vid});const {offset,limit}=page(q);
  const a=this.db.prepare('SELECT e.id,o.kind,v.title,e.revision,v.created_at updated_at,e.relation,e.field_id,e.part_id,e.source_row FROM r3_edges e JOIN r3_objects o ON o.project_id=e.project_id AND o.id=e.id JOIN r3_versions v ON v.project_id=e.project_id AND v.id=e.id AND v.revision=e.revision WHERE e.project_id=? AND e.asset_id=? AND e.version_id=? ORDER BY e.id,e.revision,e.seq LIMIT ? OFFSET ?').all(pid,aid,vid,limit+1,offset);
  return {items:a.slice(0,limit).map(r=>({...sum(r),relation:r.relation,fieldId:r.field_id,partId:r.part_id,sourceRow:r.source_row})),hasMore:a.length>limit,offset,limit};
 }
 save(pid:string,oid:string,input:unknown) {
  this.check(pid,true);
  if(!id(oid)||!isObj(input)||!kinds.includes(input.kind as Kind)||typeof input.title!=='string'||!input.title.trim()||input.title.length>300||
   !id(input.operationId)||!num(input.expectedRevision,0)||!isObj(input.body)||!Array.isArray(input.refs)||input.refs.length>2048)fail('INVALID_OBJECT','对象类型、标题、版本、操作号、内容或引用不完整。');
  const {body,operationId,refs,expectedRevision}=input,kind=input.kind as Kind,title=input.title.trim();
  const bodyText=JSON.stringify(body);if(Buffer.byteLength(bodyText)>2*1024*1024)fail('OBJECT_TOO_LARGE','单个对象不能超过 2 MiB。',413);
  const digest=createHash('sha256').update(canon([oid,kind,title,expectedRevision,body,refs])).digest('hex');
  return withTransaction(this.db,()=>{
   this.check(pid,true);
   const replay=this.db.prepare('SELECT digest,id,revision FROM r3_operations WHERE project_id=? AND operation_id=?').get(pid,operationId);
   if(replay){if(replay.digest!==digest)fail('REPLAY_MISMATCH','此操作号已用于不同修改。',409);return this.get(pid,String(replay.id),Number(replay.revision));}
   const prev=this.db.prepare('SELECT kind,revision FROM r3_objects WHERE project_id=? AND id=?').get(pid,oid);
   if((prev?Number(prev.revision):0)!==expectedRevision)fail('REVISION_CONFLICT','其他窗口已经保存了新版本，请比较后选择保留方式。',409,{current:prev?this.get(pid,oid):null});
   if(prev){const v=this.get(pid,oid);if(v.kind!==kind||kind==='run'||(kind==='report'&&['published','final','archived'].includes(String(v.body.status))))fail('IMMUTABLE_OBJECT','此类型或定稿不可覆盖，请另存为新对象。',409)}
   const checked=refs.map(r=>this.validateRef(pid,r));this.verifyCoordinates(pid,checked);validateLearning(kind,body,checked,(i,r)=>this.get(pid,i,r));validateSelection(kind,body,checked,(i,r)=>this.get(pid,i,r));const seen=new Set(checked.map(canon));if(seen.size!==checked.length)fail('DUP_REFERENCE','同一引用不可重复。');
   const rev=expectedRevision+1,now=new Date().toISOString();
   if(!prev)this.db.prepare('INSERT INTO r3_objects VALUES(?,?,?,?,?,?)').run(pid,oid,kind,title,rev,now);
   else this.db.prepare('UPDATE r3_objects SET title=?,revision=?,updated_at=? WHERE project_id=? AND id=?').run(title,rev,now,pid,oid);
   this.db.prepare('INSERT INTO r3_versions VALUES(?,?,?,?,?,?)').run(pid,oid,rev,bodyText,title,now);
   const edge=this.db.prepare('INSERT INTO r3_edges VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
   for(const [i,r] of checked.entries()){if('toId'in r)edge.run(pid,oid,rev,i,r.toId,r.toRevision,null,null,null,null,null,r.relation);
     else edge.run(pid,oid,rev,i,null,null,r.assetId,r.versionId,r.fieldId??null,r.partId??null,r.sourceRow??null,r.relation)}
   this.db.prepare('INSERT INTO r3_operations VALUES(?,?,?,?,?)').run(pid,operationId,digest,oid,rev);
   return this.get(pid,oid,rev);
  });
 }
}
