export type F={key:string,name:string,type:string};
export type R={n:number,p:number,s:number,r:Record<string,string>};
export type T={assetId:string,versionId:string,currentVersionId:string,versionNumber:number,title:string,fields:F[],rows:R[],parts:{id:string,ordinal:number,name:string,sheet:string|null,hash:string}[],versions:{id:string,number:number,parent:string|null,rows:number}[]};
export type Props={projectId:string,assetId?:string,versionId?:string,section:string,onNavigate?:(tab:string,id?:string)=>void};
export type Filter={key:string,test:string,value:string};
export type Rule={op:string,selection?:{sourceRunId:string,versionId:string,rowIds:number[],label:string},personPolicy?:string,value:string,denominator?:string,group?:string,cross?:string,filters:Filter[],grain?:string,sort?:string,digits?:number,top?:number,unit?:string};
export type Stat={value:string|null,state:string,rows:number,valid:number,excluded:{n:number,reason:string}[]};
export type G=Stat&{label:string,key:string[],other:boolean,rowIds:number[]};
export type Result={metric:string,unit:string,inputRows:number,filteredRows:number,usedRows:number,total:Stat,groups:G[],display:G[],dateExclusions:{n:number,reason:string}[],explanation:string};
export type Obj={id:string,title:string,kind:string,revision:number};
export type Stored<T>=Obj&{body:T};
export const base=(p:string)=>'/api/v1/projects/'+encodeURIComponent(p)+'/r3';
export async function req<T>(path:string,data?:unknown,method?:string):Promise<T>{const r=await fetch(path,{method:method??(data===undefined?'GET':'POST'),headers:data===undefined?{}:{'Content-Type':'application/json'},body:data===undefined?undefined:JSON.stringify(data)});const x=await r.json();if(!r.ok||x.error)throw Error(x.error?.message??('HTTP '+r.status));return x.data as T;}
export const list=(p:string,kind:string)=>collect<Obj>(base(p)+'/objects?kind='+kind);
export async function collect<T>(url:string){const out:T[]=[];let offset=0;for(;;){const page=await req<{items:T[],total:number}>(url+(url.includes('?')?'&':'?')+'limit=100&offset='+offset);out.push(...page.items);offset+=page.items.length;if(offset>=page.total||!page.items.length)break;}return out;}
export const saveObj=<T>(p:string,kind:string,title:string,body:T,refs:unknown[],id=crypto.randomUUID() as string,expectedRevision=0)=>req<Stored<T>>(base(p)+'/objects/'+encodeURIComponent(id),{kind,title,body,refs,expectedRevision,operationId:crypto.randomUUID()},'PUT');
export function download(name:string,text:string,mime='text/plain;charset=utf-8'){const url=URL.createObjectURL(new Blob([text],{type:mime}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);}
export const csv=(rows:string[][])=>'\ufeff'+rows.map(r=>r.map(v=>{const raw=String(v??'');const s=/^\s*[=+\-@\t\r]/.test(raw)&&!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(raw)?'\''+raw:raw;return '"'+s.replaceAll('"','""')+'"';}).join(',')).join('\r\n');
export const stateNames:Record<string,string>={empty_scope:'没有符合条件的记录',pending_conflicts:'编号冲突待核',no_pairs:'无成对记录',zero_denominator:'分母为零',no_valid_values:'没有有效数值'};
export const metricNames:Record<string,string>={count:'记录数',valid:'有效数值数',distinct:'去重数',sum:'总和',mean:'平均值',median:'中位数',min:'最小值',max:'最大值',share:'记录占比',ratio:'成对比率',personShare:'按人占比（去重）'};
export const valueText=(s:Stat)=>s.value??stateNames[s.state]??'无结果';
