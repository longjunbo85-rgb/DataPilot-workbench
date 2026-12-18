import {createHash,randomUUID} from 'node:crypto';
import {lstatSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {ASSET_TYPE_LABELS,QUALITY_RULE_KINDS,type QualityRuleArgs,type QualityRuleKind,type RuleSeverity} from '@datapilot/contracts';
import {scopeForKind,validateRuleArgs} from '@datapilot/quality';
import {AppError} from '../../errors.js';
import type {BackupAssets} from './backup-manifest.js';
import type {ProjectStorage} from './storage.js';

export const RULE_ARCHIVE_PATH='history/quality-rules.json';
export const RULE_ARCHIVE_BYTES=512*1024;
const KIND='backup.quality-rules.v1',FILE='backup-quality-rules-v1.json',MAX=100,MAPS=100;
type Pin={assetId:string;versionId:string;contentHash:string;schemaHash:string};
type Binding={id:string;input:Pin;fieldKeys:string[]};
type Original={projectId:string;ruleId:string;versionId:string;version:number;kind:QualityRuleKind;severity:RuleSeverity;
  args:QualityRuleArgs|null;bindings:Binding[]};
type Item={original:Original;sha256:string;mapped:{projectId:string;inputs:Pin[]}};
export type RuleArchiveDescriptor={formatVersion:1;path:typeof RULE_ARCHIVE_PATH;count:number;sizeBytes:number;sha256:string};
const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const bad=():never=>{throw new AppError(400,'BACKUP_INVALID','质检规则、字段或版本映射不一致');};
const large=():never=>{throw new AppError(413,'BACKUP_TOO_LARGE','质检规则模板超过 100 个版本、每版 100 项映射或 512 KiB，未生成不完整备份');};
const strict=(x:unknown,r:RegExp)=>typeof x==='string'&&r.test(x)?x:bad();
const id=(x:unknown)=>strict(x,/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
const hash=(x:unknown)=>strict(x,/^[a-f0-9]{64}$/);
const n=(x:unknown,lo:number,hi:number)=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=lo&&x<=hi?x:bad();
function obj(x:unknown,keys?:string) {
  if(!x||typeof x!=='object'||Array.isArray(x))return bad();
  const d=x as Record<string,unknown>;
  if(keys){const m=keys.split(' ');if(Object.keys(d).length!==m.length||m.some(k=>!Object.hasOwn(d,k)))return bad();}
  return d;
}
function list(x:unknown) {
  if(!Array.isArray(x)||x.length>100)return bad();
  const keys=x.map(k=>typeof k==='string'&&k.length>0&&k.length<=160&&k===k.trim()&&
      !/[\u0000-\u001f\u007f]/u.test(k)&&Buffer.from(k).toString()===k?k:bad());
  if(new Set(keys).size!==keys.length)return bad();
  return keys;
}
function pin(x:unknown):Pin {
  const a=obj(x,'assetId versionId contentHash schemaHash');
  return {assetId:id(a.assetId),versionId:id(a.versionId),contentHash:hash(a.contentHash),schemaHash:hash(a.schemaHash)};
}
function kindOf(x:unknown):QualityRuleKind {
  return typeof x==='string'&&QUALITY_RULE_KINDS.includes(x as QualityRuleKind)?x as QualityRuleKind:bad();
}
const severityOf=(x:unknown)=>x==='info'||x==='warning'||x==='blocking'?x:bad();
const compactKinds=new Set<QualityRuleKind>(['not_null','exact_duplicate','primary_key_missing','primary_key_unique',
  'conflicting_key','type_check','date_check','cross_part_duplicate']);
/** Do not carry arbitrary rule names, explanations, enumerations, literals, ranges or regex text. */
function portable(kind:QualityRuleKind,value:unknown):QualityRuleArgs|null {
  if(!compactKinds.has(kind))return null;
  const r=obj(value);
  if(Object.keys(r).some(k=>!['fieldKeys','keyFields',...(kind==='type_check'?['targetType']:[])].includes(k)))return null;
  const fields=list(r.fieldKeys??[]),keys=list(r.keyFields??[]);
  const a:QualityRuleArgs={fieldKeys:fields,keyFields:keys};
  if(kind==='type_check'){
    if(typeof r.targetType!=='string'||!Object.hasOwn(ASSET_TYPE_LABELS,r.targetType))return bad();
    a.targetType=r.targetType as QualityRuleArgs['targetType'];
  }
  if(!validateRuleArgs(kind,a).valid)return bad();
  return a;
}
const sameData=(a:Pin,b:Pin)=>a.contentHash===b.contentHash&&a.schemaHash===b.schemaHash;
const same=(a:Pin,b:Pin)=>sameData(a,b)&&a.assetId===b.assetId&&a.versionId===b.versionId;
function decode(bytes:Buffer,project:string,count?:number):Item[] {
  let raw:unknown;
  try{raw=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{return bad();}
  const d=obj(raw,'formatVersion items');
  if(d.formatVersion!==1||!Array.isArray(d.items)||!d.items.length||d.items.length>MAX||
     (count!==undefined&&d.items.length!==count))return bad();
  const versions=new Set<string>(),revisions=new Set<string>(),mappingIds=new Set<string>();
  return d.items.map(x=>{
    const i=obj(x,'original sha256 mapped'),o=obj(i.original,'projectId ruleId versionId version kind severity args bindings');
    const m=obj(i.mapped,'projectId inputs');
    if(!Array.isArray(o.bindings)||o.bindings.length>MAPS||!Array.isArray(m.inputs)||
       m.inputs.length!==o.bindings.length||m.projectId!==project)return bad();
    const kind=kindOf(o.kind),args=o.args===null?null:portable(kind,o.args);
    // A nonportable payload must use the explicit null representation, never arbitrary JSON.
    if(o.args!==null&&(!args||!o.bindings.length))return bad();
    const bound=new Set<string>();
    const bindings=o.bindings.map(b=>{
      const q=obj(b,'id input fieldKeys'),mappingId=id(q.id),input=pin(q.input),fieldKeys=list(q.fieldKeys);
      if(mappingIds.has(mappingId)||bound.has(input.versionId))return bad();
      mappingIds.add(mappingId);bound.add(input.versionId);
      return {id:mappingId,input,fieldKeys};
    });
    const original:Original={projectId:id(o.projectId),ruleId:id(o.ruleId),versionId:id(o.versionId),
      version:n(o.version,1,1000000),kind,severity:severityOf(o.severity),args,bindings};
    const mapped={projectId:project,inputs:m.inputs.map(pin)},digest=hash(i.sha256);
    const rev=[original.projectId,original.ruleId,original.version].join('/');
    if(versions.has(original.versionId)||revisions.has(rev)||sha(JSON.stringify(original))!==digest||
      bindings.some((b,k)=>!(original.projectId===project?same:sameData)(b.input,mapped.inputs[k]!)))return bad();
    versions.add(original.versionId);revisions.add(rev);
    return {original,sha256:digest,mapped};
  });
}
function verify(items:Item[],get:(v:string)=>{pin:Pin;fields:Set<string>}) {
  for(const i of items)for(const [j,m] of i.mapped.inputs.entries()){
    const found=get(m.versionId),b=i.original.bindings[j]!;
    const args=i.original.args;
    // Drafts with no mapping are templates only. Field bindings on mapped versions must still exist.
    if(!same(m,found.pin)||[...b.fieldKeys,...(args?.fieldKeys??[]),...(args?.keyFields??[])]
      .some(k=>!found.fields.has(k)))bad();
  }
}
function checkAssets(items:Item[],assets:BackupAssets|undefined) {
  const map=new Map<string,{pin:Pin;fields:Set<string>}>();
  for(const a of assets?.assets??[]){
    const fields=new Set(a.fields.map(f=>f.stableKey));
    for(const v of a.versions??[])map.set(v.id,{pin:pin({assetId:a.sourceAssetId,versionId:v.id,
      contentHash:v.contentHash,schemaHash:v.schemaHash}),fields});
  }
  verify(items,v=>map.get(v)??bad());
}
function lookup(db:DatabaseSync,project:string) {
  const q=db.prepare("SELECT v.asset_id AS assetId,v.id AS versionId,v.content_hash AS contentHash,v.schema_hash AS schemaHash FROM asset_versions v JOIN assets a ON a.id=v.asset_id AND a.project_id=v.project_id WHERE v.project_id=? AND v.id=? AND v.status IN ('sealed','archived')");
  const fields=db.prepare('SELECT stable_key FROM asset_fields WHERE asset_id=?');
  return (v:string)=>{
    const found=pin(q.get(project,v));
    return {pin:found,fields:new Set(fields.all(found.assetId).map(r=>String(r.stable_key)))};
  };
}
function encode(items:Item[],project:string) {
  if(items.length>MAX)return large();
  const bytes=Buffer.from(JSON.stringify({formatVersion:1,items}));
  if(bytes.length>RULE_ARCHIVE_BYTES)return large();
  decode(bytes,project);
  return bytes;
}
export function validateRuleArchiveDescriptor(x:unknown):RuleArchiveDescriptor|undefined {
  if(x===undefined)return;
  const d=obj(x,'formatVersion path count sizeBytes sha256');
  if(d.formatVersion!==1||d.path!==RULE_ARCHIVE_PATH)return bad();
  return {formatVersion:1,path:RULE_ARCHIVE_PATH,count:n(d.count,1,MAX),
    sizeBytes:n(d.sizeBytes,1,RULE_ARCHIVE_BYTES),sha256:hash(d.sha256)};
}
export function decodeRuleArchive(bytes:Buffer,d:RuleArchiveDescriptor,p:string,assets:BackupAssets|undefined) {
  if(bytes.length!==d.sizeBytes||sha(bytes)!==d.sha256)return bad();
  const items=decode(bytes,p,d.count);
  checkAssets(items,assets);
  return items;
}
const filename=(s:ProjectStorage,dir:string)=>path.join(s.projectRoot(dir),FILE);
export function readRuleArchive(db:DatabaseSync,s:ProjectStorage,p:string,dir:string) {
  const rows=db.prepare('SELECT uri,sha256,size_bytes FROM evidence_records WHERE project_id=? AND kind=? LIMIT 2').all(p,KIND);
  if(!rows.length)return [];
  const f=filename(s,dir),st=lstatSync(f,{throwIfNoEntry:false});
  if(rows.length!==1||rows[0]!.uri!==FILE||!st?.isFile()||st.isSymbolicLink()||st.nlink!==1||
    st.size!==rows[0]!.size_bytes||st.size>RULE_ARCHIVE_BYTES)return bad();
  const bytes=readFileSync(f);
  if(bytes.length!==st.size||sha(bytes)!==rows[0]!.sha256)return bad();
  const items=decode(bytes,p);
  verify(items,lookup(db,p));
  return items;
}
export function collectRuleArchive(db:DatabaseSync,s:ProjectStorage,p:string,dir:string,schema:number,assets:BackupAssets|undefined){
  if(schema<5)return null;
  const items=readRuleArchive(db,s,p,dir);
  const get=lookup(db,p);
  const rows=db.prepare("SELECT v.*,r.project_id AS owner FROM quality_rule_versions v JOIN quality_rules r ON r.id=v.rule_id WHERE v.project_id=? OR r.project_id=? ORDER BY v.rule_id,v.version LIMIT ?").all(p,p,MAX+1);
  if(rows.length+items.length>MAX)return large();
  const maps=db.prepare('SELECT id,project_id,asset_id,asset_version_id,rule_id,field_keys FROM quality_rule_mappings WHERE rule_version_id=? ORDER BY id LIMIT ?');
  for(const r of rows){
    if(r.project_id!==p||r.owner!==p)return bad();
    const kind=kindOf(r.kind),versionId=id(r.id),ruleId=id(r.rule_id);
    if(scopeForKind(kind)!==r.scope)return bad();
    const rows=maps.all(versionId,MAPS+1);
    if(rows.length>MAPS)return large();
    const bindings=rows.map(b=>{
      if(b.project_id!==p||b.rule_id!==ruleId)return bad();
      const input=get(id(b.asset_version_id)).pin;
      if(input.assetId!==b.asset_id)return bad();
      return {id:id(b.id),input,fieldKeys:list(JSON.parse(String(b.field_keys)))};
    });
    let args=bindings.length?portable(kind,JSON.parse(String(r.args))):null;
    // A field list can be stale after prior edits. Never mislabel it as portable in a mapped template.
    if(args&&bindings.some(b=>[...args!.fieldKeys,...(args!.keyFields??[])]
      .some(k=>!get(b.input.versionId).fields.has(k))))args=null;
    const original:Original={projectId:p,ruleId,versionId,version:n(r.version,1,1000000),kind,
      severity:severityOf(r.severity),args,bindings};
    items.push({original,sha256:sha(JSON.stringify(original)),mapped:{projectId:p,inputs:bindings.map(b=>b.input)}});
  }
  if(!items.length)return null;
  checkAssets(items,assets);
  const bytes=encode(items,p);
  return {bytes,descriptor:{formatVersion:1,path:RULE_ARCHIVE_PATH,count:items.length,sizeBytes:bytes.length,sha256:sha(bytes)} satisfies RuleArchiveDescriptor};
}
export function restoreRuleArchive(db:DatabaseSync,s:ProjectStorage,p:string,dir:string,items:Item[],
  maps:{assetIds:Map<string,string>;versionIds:Map<string,string>}) {
  if(!items.length)return;
  if(!db.isTransaction)throw Error('Rule archive restore requires a transaction');
  const remapped=items.map(i=>({...i,mapped:{projectId:p,inputs:i.mapped.inputs.map(v=>({
    ...v,assetId:maps.assetIds.get(v.assetId)??bad(),versionId:maps.versionIds.get(v.versionId)??bad()}))}}));
  verify(remapped,lookup(db,p));
  const b=encode(remapped,p);
  writeFileSync(filename(s,dir),b,{flag:'wx'});
  db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(randomUUID(),p,'T3',KIND,FILE,sha(b),b.length,'partial','local-user',new Date().toISOString());
}
