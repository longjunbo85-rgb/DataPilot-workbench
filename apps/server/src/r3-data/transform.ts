import type {NormalizedRowRecord} from '../modules/assets/ndjson.js';

type Field={key:string;name:string;type:string};
type Part={id:string;ordinal:number;name:string;sheet:string|null;hash:string};
type Table={versionNumber:number;fields:Field[];parts:Part[];rows:NormalizedRowRecord[]};
type Action='trim'|'dedupe'|'restore';
export type TransformInput={assetId:string;versionId:string;action:Action;field?:string;targetVersion?:string};
type Kind='added'|'removed'|'changed'|'exception';
type Example={kind:Kind;record:number;file:string;sheet:string|null;sourceRow:number;reason:string;cells:{name:string;before:string|null;after:string|null}[]};
export function planTransform(t:Table,input:TransformInput,previous?:Table) {
 const counts={added:0,removed:0,changed:0,exception:0}, samples:Record<Kind,Example[]>={added:[],removed:[],changed:[],exception:[]}, dropped=new Set<number>(),edited=new Map<number,string>();
 const merged=new Map(t.fields.map(f=>[f.key,f]));for(const f of previous?.fields??[])if(!merged.has(f.key))merged.set(f.key,f);
 const fields=Array.from(merged.values()),exceptionKeys=(r:NormalizedRowRecord)=>Object.keys(r.e??{});
 const clip=(s:string|undefined)=>s===undefined?null:s.length>160?s.slice(0,159)+'…':s;
 const mark=(kind:Kind,src:Table,row:NormalizedRowRecord,before:NormalizedRowRecord|null,after:NormalizedRowRecord|null,reason:string,display:Field[]=fields)=>{
  counts[kind]++;if(samples[kind].length>=3)return;
  const part=src.parts.find(p=>p.ordinal===row.p);
  samples[kind].push({kind,record:row.n,file:part?.name??'分片 '+row.p,sheet:part?.sheet??null,sourceRow:row.s,reason,
   cells:display.slice(0,4).map(f=>({name:f.name,before:clip(before?.r[f.key]),after:clip(after?.r[f.key])}))});
 };
 if(previous){
  const partsKey=(list:Part[])=>new Map(list.map(p=>[p.ordinal,JSON.stringify([p.ordinal,p.name,p.sheet,p.hash])]));
  const beforeKeys=partsKey(t.parts),afterKeys=partsKey(previous.parts);
  const key=(m:Map<number,string>,r:NormalizedRowRecord)=>(m.get(r.p)??String(r.p))+'#'+r.s;
  const old=new Map(t.rows.map(r=>[key(beforeKeys,r),r])),next=new Map(previous.rows.map(r=>[key(afterKeys,r),r]));
  for(const [k,r] of old)if(!next.has(k))mark('removed',t,r,r,null,'目标版本中没有这条来源记录');
  for(const [k,r] of next){
   const before=old.get(k);
   if(!before)mark('added',previous,r,null,r,'目标版本保留这条来源记录');
   else{const diff=fields.filter(f=>before.r[f.key]!==r.r[f.key]||before.e?.[f.key]!==r.e?.[f.key]);if(diff.length)mark('changed',previous,r,before,r,'恢复为该来源在上一版的值',diff);}
   const keys=exceptionKeys(r);
   if(keys.length)mark('exception',previous,r,before??null,r,'目标版本仍有解析异常，需另行核对',fields.filter(f=>keys.includes(f.key)));
  }
 }else{
  const kept=new Map<string,NormalizedRowRecord>(),trimField=fields.find(f=>f.key===input.field);
  for(const r of t.rows){
   const keys=exceptionKeys(r), relevant=input.action==='trim'?keys.filter(k=>k===input.field):keys;
   if(relevant.length){mark('exception',t,r,r,r,'本次跳过解析异常记录，保留原值',fields.filter(f=>relevant.includes(f.key)));continue;}
   if(input.action==='trim'&&trimField){
    const before=r.r[trimField.key]??'',after=before.trim();
    if(before!==after){edited.set(r.n,after);mark('changed',t,r,r,{...r,r:{...r.r,[trimField.key]:after}},'去掉所选列首尾空白',[trimField]);}
   }else if(input.action==='dedupe'){
    const k=JSON.stringify(fields.map(f=>r.r[f.key]??'')),first=kept.get(k);
    if(first){dropped.add(r.n);mark('removed',t,r,r,null,'全行重复，保留记录 #'+first.n);}else kept.set(k,r);
   }
  }
 }
 return {
  summary:{before:t.rows.length,after:previous?.rows.length??t.rows.length-dropped.size,sourceVersion:t.versionNumber,targetVersion:previous?.versionNumber??null,counts,samples},
  apply(row:NormalizedRowRecord){if(dropped.has(row.n))return {row:null,removed:true};const value=edited.get(row.n);return {row:value===undefined?row:{...row,r:{...row.r,[input.field!]:value}},removed:false};},
 };
}
