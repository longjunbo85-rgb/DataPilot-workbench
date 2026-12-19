import {createHash,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {validateLearning} from '../r3-knowledge/validate.js';
import {AppError} from '../errors.js';
import {StudioRepo,kinds,isObj,validateSelection,type Kind,type Ref} from './repository.js';
export const STUDIO_PATH='studio/project-objects-v1.json',STUDIO_MAX=12*1024*1024;
const hash=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const bad=(msg:string):never=>{throw new AppError(400,'BACKUP_INVALID','Studio 项目包：'+msg)};
type Obj={id:string;kind:Kind;title:string;revision:number;updatedAt:string;body:Record<string,unknown>;refs:Ref[]};
type Part={id:string;versionId:string;ordinal:number;sha256:string};
export type StudioPack={format:1;projectId:string;versions:Obj[];parts:Part[]};
export type ManifestStudio={formatVersion:1;path:string;sizeBytes:number;sha256:string;objects:number;revisions:number;references:number;modules:{name:string;state:'included'|'snapshot'|'excluded';count:number;sha256:string;dependsOn:string[]}[]};
const okId=(v:unknown):v is string=>typeof v==='string'&&/^[a-zA-Z0-9_.:-]{1,96}$/.test(v);
const small=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>=0;
function describe(p:StudioPack,b:Buffer):ManifestStudio{
 const modules:ManifestStudio['modules']=kinds.map(k=>{const rows=p.versions.filter(v=>v.kind===k);return {name:k,state:k==='run'?'snapshot':'included',count:new Set(rows.map(v=>v.id)).size,sha256:hash(JSON.stringify(rows)),dependsOn:['project','object-revisions','asset-versions']}});
 for(const name of ['local-drafts','credentials','external-services','live-agent-authorizations'])modules.push({name,state:'excluded',count:0,sha256:hash('[]'),dependsOn:[]});
 return {formatVersion:1,path:STUDIO_PATH,sizeBytes:b.length,sha256:hash(b),objects:new Set(p.versions.map(v=>v.id)).size,revisions:p.versions.length,references:p.versions.reduce((s,x)=>s+x.refs.length,0),modules};
}
export function collectStudio(db:DatabaseSync,pid:string){
 const repo=new StudioRepo(db),v=db.prepare('SELECT id,revision,length(body) bytes FROM r3_versions WHERE project_id=? ORDER BY id,revision').all(pid);
 if(v.length>15000||v.reduce((n,r)=>n+Number(r.bytes),0)>STUDIO_MAX)bad('对象历史超过备份容量，请分项目归档；未生成不完整备份。');
 const versions=v.map(i=>repo.get(pid,String(i.id),Number(i.revision)));
 const parts=db.prepare('SELECT DISTINCT p.id,p.asset_version_id versionId,p.ordinal,p.sha256 FROM physical_parts p JOIN r3_edges e ON e.part_id=p.id AND e.version_id=p.asset_version_id AND e.project_id=p.project_id WHERE e.project_id=? ORDER BY p.id').all(pid).map(r=>({id:String(r.id),versionId:String(r.versionId),ordinal:Number(r.ordinal),sha256:String(r.sha256)}));
 const p:StudioPack={format:1,projectId:pid,versions,parts};const bytes=Buffer.from(JSON.stringify(p));if(bytes.length>STUDIO_MAX)bad('对象历史超过 12 MiB 限制。');return {bytes,descriptor:describe(p,bytes)};
}
export function studioDescriptor(v:unknown):ManifestStudio|undefined {
 if(v===undefined)return;
 if(!isObj(v)||v.formatVersion!==1||v.path!==STUDIO_PATH||!small(v.sizeBytes)||v.sizeBytes>STUDIO_MAX||typeof v.sha256!=='string'||!/^[0-9a-f]{64}$/.test(v.sha256)||!small(v.objects)||!small(v.revisions)||!small(v.references)||!Array.isArray(v.modules)||v.modules.length!==kinds.length+4)throw new AppError(400,'BACKUP_INVALID','Studio 模块清单不合法。');
 return v as ManifestStudio;
}
export function decodeStudio(bytes:Buffer,d:ManifestStudio,pid:string){
 if(bytes.length!==d.sizeBytes||hash(bytes)!==d.sha256)bad('附件完整性校验不一致。');
 let raw:unknown;try{raw=JSON.parse(bytes.toString('utf8'))}catch{bad('附件不是 JSON。')}
 if(!isObj(raw)||raw.format!==1||raw.projectId!==pid||!Array.isArray(raw.versions)||raw.versions.length>15000||!Array.isArray(raw.parts))return bad('附件结构或来源项目错误。');
 const p=raw as StudioPack,heads=new Map<string,{kind:Kind;rev:number;sealed:boolean}>(),lookup=new Set<string>();
 for(const v of p.versions){
  if(!isObj(v)||!okId(v.id)||!kinds.includes(v.kind)||typeof v.title!=='string'||!v.title.trim()||v.title.length>300||!Number.isSafeInteger(v.revision)||!isObj(v.body)||!Array.isArray(v.refs)||v.refs.length>2048||typeof v.updatedAt!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v.updatedAt))bad('对象历史格式错误。');
  const prior=heads.get(v.id);if(v.revision!==(prior?.rev??0)+1||(prior&&(prior.kind!==v.kind||prior.sealed)))bad('版本缺失、重复或定稿被覆盖。');lookup.add(v.id+'|'+v.revision);
  heads.set(v.id,{kind:v.kind,rev:v.revision,sealed:v.kind==='run'||(v.kind==='report'&&['published','final','archived'].includes(String(v.body.status)))});
 }
 for(const v of p.versions)for(const r of v.refs){if(!isObj(r)||typeof r.relation!=='string'||!/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(r.relation))bad('引用结构无效。');if('toId'in r){if(!lookup.has(r.toId+'|'+r.toRevision))bad('引用目标不在包内。')}else if(!okId(r.assetId)||!okId(r.versionId))bad('输入版本引用无效。')}
 for(const s of p.parts)if(!isObj(s)||!okId(s.id)||!okId(s.versionId)||!small(s.ordinal)||typeof s.sha256!=='string'||!/^[0-9a-f]{64}$/.test(s.sha256))bad('分片映射无效。');
 const versions=new Map(p.versions.map(v=>[v.id+'|'+v.revision,v]));for(const v of p.versions){try{
   const get=(i:string,n:number)=>versions.get(i+'|'+n)??bad('冻结引用没有对应对象。');
   validateLearning(v.kind,v.body,v.refs,get);validateSelection(v.kind,v.body,v.refs,get);
 }catch(e){bad('冻结对象校验失败：'+(e instanceof Error?e.message:'对象格式无效'))}}
 const copy=describe(p,bytes);
 if(copy.objects!==d.objects||copy.references!==d.references||copy.revisions!==d.revisions||copy.modules.some((m,i)=>{const t=d.modules[i];return !t||t.name!==m.name||t.state!==m.state||t.count!==m.count||t.sha256!==m.sha256||JSON.stringify(t.dependsOn)!==JSON.stringify(m.dependsOn)}))bad('模块数量、版本或依赖校验不一致。');
 return p;
}
export function restoreStudio(db:DatabaseSync,pid:string,p:StudioPack,maps:{assetIds:Map<string,string>;versionIds:Map<string,string>}){
 const repo=new StudioRepo(db),ids=new Map<string,string>(),partIds=new Map<string,string>();
 for(const v of p.versions)if(!ids.has(v.id))ids.set(v.id,randomUUID());
 const map=(m:Map<string,string>,old:string)=>m.get(old)??bad('不能重绑定来源标识；整体恢复已回滚。');
 for(const s of p.parts){const part=db.prepare('SELECT id,sha256 FROM physical_parts WHERE project_id=? AND asset_version_id=? AND ordinal=?').get(pid,map(maps.versionIds,s.versionId),s.ordinal);
 if(!part||part.sha256!==s.sha256)bad('来源分片不能按版本、序号与校验和重绑定。');partIds.set(s.id,String(part!.id))}
 function ref(r:Ref):Ref{return 'toId'in r?{relation:r.relation,toId:map(ids,r.toId),toRevision:r.toRevision}:
 {...r,assetId:map(maps.assetIds,r.assetId),versionId:map(maps.versionIds,r.versionId),...(r.partId?{partId:map(partIds,r.partId)}:{})}}
 function embedded(v:unknown,key='',parent=''):unknown{
  if(Array.isArray(v))return v.map(x=>embedded(x,key,parent));
  if(isObj(v)){
   if(typeof v.relation==='string'&&('toId'in v||'assetId'in v))return ref(v as Ref);
   return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,embedded(x,k,key)]));
  }
  if(typeof v!=='string'||v==='')return v;
  if(key==='projectId')return v===p.projectId?pid:bad('对象正文含外部项目绑定。');
  if(key==='assetId'||(parent==='view'&&key==='asset'))return map(maps.assetIds,v);
  if(key==='versionId'||(parent==='view'&&key==='version'))return map(maps.versionIds,v);
  if(key==='partId')return map(partIds,v);
  if(key==='sourceRunId'&&parent==='selection')return map(ids,v);
  if(['definitionId','runId','viewId','reportId','objectId','toId','dashboardId','canvasId','materialId','noteId'].includes(key)||(parent==='panels'&&key==='id'))return map(ids,v);
  return v;
 }
 const versions=db.prepare('INSERT INTO r3_versions VALUES(?,?,?,?,?,?)');
 for(const v of p.versions){
  const oid=map(ids,v.id);
  if(v.revision===1)db.prepare('INSERT INTO r3_objects VALUES(?,?,?,?,?,?)').run(pid,oid,v.kind,v.title,v.revision,v.updatedAt);
  else db.prepare('UPDATE r3_objects SET title=?,revision=?,updated_at=? WHERE project_id=? AND id=?').run(v.title,v.revision,v.updatedAt,pid,oid);
  // Raw legacy text/positions are preserved as unbound history; never use them as clickable source references.
  const oldLegacy=v.body.legacy;const safe={...v.body};delete safe.legacy;
  const newBody=embedded(safe) as Record<string,unknown>;if(oldLegacy!==undefined)newBody.legacy=oldLegacy;
  versions.run(pid,oid,v.revision,JSON.stringify(newBody),v.title,v.updatedAt);
 }
 const allRefs=p.versions.flatMap(v=>v.refs.map(ref));repo.verifyCoordinates(pid,allRefs);
 const edge=db.prepare('INSERT INTO r3_edges VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
 for(const v of p.versions)for(const [i,raw] of v.refs.entries()){
  const r=repo.validateRef(pid,ref(raw)),oid=map(ids,v.id);
  if('toId'in r)edge.run(pid,oid,v.revision,i,r.toId,r.toRevision,null,null,null,null,null,r.relation);
  else edge.run(pid,oid,v.revision,i,null,null,r.assetId,r.versionId,r.fieldId??null,r.partId??null,r.sourceRow??null,r.relation);
 }
 for(const v of p.versions){const x=repo.get(pid,map(ids,v.id),v.revision);const get=(i:string,n:number)=>repo.get(pid,i,n);validateLearning(x.kind,x.body,x.refs,get);validateSelection(x.kind,x.body,x.refs,get)}
 return ids;
}
