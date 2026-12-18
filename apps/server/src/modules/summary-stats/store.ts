import {lstatSync,mkdirSync,readFileSync,writeFileSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {LOCAL_ACTOR_ID} from '../../constants.js';
import {AppError} from '../../errors.js';
import {identifier,requireProject,safeDirs,sha,stale,type EngineDeps} from '../etl/engine.js';
import {access,type Pin,type Coord} from './source.js';
import type {StatsResult,StatsRule} from './engine.js';
export const KIND='project.summary-stats.snapshot.v1',CHECK='project.summary-stats.check.v1';
export const stage='P05',limit=8*1024*1024;
export type Saved={id:string,projectId:string,stamp:string,source:Pin&{assetName:string,fields:{key:string,name:string}[]},upstream:Pin[],rule:StatsRule,result:StatsResult,evidence:Coord[],createdAt:string,scopeHash:string};
const missing=():never=>{throw new AppError(404,'ROUTE_NOT_FOUND','当前项目没有这份统计报告。');};
export const quota=(msg:string):never=>{throw new AppError(422,'VALIDATION_FAILED',msg);};
export function uuidFrom(seed:string){const h=sha(seed);return h.slice(0,8)+'-'+h.slice(8,12)+'-5'+h.slice(13,16)+'-b'+h.slice(17,20)+'-'+h.slice(20,32);}
export const draftId=(p:string,key:string)=>uuidFrom(KIND+':'+p+':'+identifier(key));
const hashRe=/^[0-9a-f]{64}$/;
function folder(d:EngineDeps,p:string,create=false){
  const dir=requireProject(d,p).directoryName;safeDirs(d.storage,dir);const f=d.storage.resolve(dir,'p05-reports');
  if(create&&!lstatSync(f,{throwIfNoEntry:false}))mkdirSync(f);
  const info=lstatSync(f,{throwIfNoEntry:false});if(!info?.isDirectory()||info.isSymbolicLink())return stale('统计快照目录不可用或包含链接。');return f;
}
export function put(d:EngineDeps,p:string,s:Saved,owned:{path?:string,data?:string}){
  const doc=JSON.stringify(s),n=Buffer.byteLength(doc),agg=d.db.prepare('SELECT COUNT(*) AS n,COALESCE(SUM(size_bytes),0) AS b FROM evidence_records WHERE project_id=? AND stage=? AND kind=?').get(p,stage,KIND)!;
  if(n>limit||Number(agg.n)>=100||Number(agg.b)+n>64*1024*1024)return quota('单份报告不超过 8 MiB，每项目最多 100 份、合计 64 MiB；没有截断或覆盖旧报告。');
  const hash=sha(doc),uri=s.id+'-'+hash+'.json',file=path.join(folder(d,p,true),uri);
  // No shared blob: ID names exactly one saved request. No overwrite, even for an abandoned file.
  writeFileSync(file,doc,{flag:'wx'});owned.path=file;owned.data=hash;
  d.db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(s.id,p,stage,KIND,uri,hash,n,'partial',LOCAL_ACTOR_ID,s.createdAt);
}
export function undoOwned(x:{path?:string,data?:string}){
  if(!x.path||!x.data)return;
  const f=lstatSync(x.path,{throwIfNoEntry:false});
  if(f?.isFile()&&!f.isSymbolicLink()&&f.nlink===1&&f.size<=limit&&sha(readFileSync(x.path))===x.data)unlinkSync(x.path);
}
export function get(d:EngineDeps,p:string,id:string):Saved{
  requireProject(d,p);const record=d.db.prepare('SELECT uri,sha256,size_bytes,created_at FROM evidence_records WHERE project_id=? AND stage=? AND kind=? AND id=?').get(p,stage,KIND,identifier(id));
  if(!record)return missing();
  const hash=String(record.sha256),n=Number(record.size_bytes);
  if(!hashRe.test(hash)||n<=0||n>limit||record.uri!==id+'-'+hash+'.json')return stale('报告索引校验失败。');
  const file=path.join(folder(d,p),record.uri),f=lstatSync(file,{throwIfNoEntry:false});
  if(!f?.isFile()||f.isSymbolicLink()||f.nlink!==1||f.size!==n)return stale('报告文件缺失或大小不符，不显示不完整数据。');
  const raw=readFileSync(file);if(sha(raw)!==hash)return stale('报告文件内容校验失败。');
  let s:Saved;try{s=JSON.parse(raw.toString('utf8')) as Saved;}catch{return stale('报告无法解码。');}
  if(s.id!==id||s.projectId!==p||s.createdAt!==record.created_at||!hashRe.test(s.stamp)||!Array.isArray(s.upstream))return stale('报告不属于本项目或版本。');
  return s;
}
export function scopeCurrent(d:EngineDeps,p:string,s:Pick<Saved,'source'|'upstream'|'scopeHash'>){
  const pins=[s.source,...s.upstream],perms=pins.map(pin=>access(d,p,pin));
  return perms.every(x=>x.current)&&sha(JSON.stringify(perms.map(x=>x.auth)))===s.scopeHash;
}
export function verification(d:EngineDeps,p:string,s:Saved){
  const id=uuidFrom(CHECK+':'+p+':'+s.id);
  const row=d.db.prepare('SELECT uri,sha256,size_bytes,created_at FROM evidence_records WHERE project_id=? AND stage=? AND kind=? AND id=?').get(p,stage,CHECK,id);
  if(!row)return null;
  const verifiedAt=String(row.created_at),claim=JSON.stringify([CHECK,p,s.id,s.stamp,verifiedAt]);
  if(row.uri!==s.id||row.sha256!==sha(claim)||row.size_bytes!==Buffer.byteLength(claim))return stale('独立复算回执校验失败。');
  return verifiedAt;
}
export function verifyStamp(d:EngineDeps,p:string,s:Saved){
  const id=uuidFrom(CHECK+':'+p+':'+s.id),at=new Date().toISOString(),claim=JSON.stringify([CHECK,p,s.id,s.stamp,at]);
  d.db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,p,stage,CHECK,s.id,sha(claim),Buffer.byteLength(claim),'full',LOCAL_ACTOR_ID,at);
}
export function present(s:Omit<Saved,'id'|'createdAt'>&{id:string|null,createdAt:string|null},current:boolean,verifiedAt:string|null){
  const {upstream:_up,scopeHash:_scope,...snapshot}=s;
  return {...snapshot,current,status:verifiedAt?'verified' as const:'draft' as const,verifiedAt,signed:false,published:false};
}
