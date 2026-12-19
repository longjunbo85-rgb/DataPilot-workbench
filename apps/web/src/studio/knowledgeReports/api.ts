import type {Kind,Meta,Obj,Ref} from './domain'
const enc=encodeURIComponent
export class KrError extends Error{constructor(message:string,public status:number,public details?:unknown){super(message)}}
async function request<T>(p:string,options?:RequestInit):Promise<T>{const r=await fetch(p,{...options,headers:{Accept:'application/json',...(options?.method?{'Content-Type':'application/json'}:{})}});const j=await r.json().catch(()=>null);if(!r.ok||!j||!('data'in j))throw new KrError(j?.error?.message??('本机请求失败 '+r.status),r.status,j?.error?.details);return j.data as T}
export const root=(pid:string)=>'/api/v1/projects/'+enc(pid)+'/r3/objects'
type Page={items:Meta[],total:number,hasMore:boolean}
export async function list(pid:string,kind?:Kind){const a:Meta[]=[];for(let off=0;;){const page=await request<Page>(root(pid)+'?offset='+off+'&limit=100'+(kind?'&kind='+kind:''));a.push(...page.items);if(!page.hasMore||!page.items.length)return a;off+=page.items.length}}
export const get=<B=Record<string,unknown>>(pid:string,id:string,rev?:number)=>request<Obj<B>>(root(pid)+'/'+enc(id)+(rev?'?revision='+rev:''))
export const refs=(pid:string,id:string,revision?:number)=>request<{outgoing:Ref[],incoming:(Meta&{relation:string})[],hasMore:boolean}>(root(pid)+'/'+enc(id)+'/references'+(revision?'?revision='+revision:''))
export const history=(pid:string,id:string)=>request<Page>(root(pid)+'/'+enc(id)+'/history?limit=100')
export const put=<B>(pid:string,o:Obj<B>,op=crypto.randomUUID())=>request<Obj<B>>(root(pid)+'/'+enc(o.id),{method:'PUT',body:JSON.stringify({kind:o.kind,title:o.title.trim(),expectedRevision:o.revision,operationId:op,body:o.body,refs:o.refs})})
export type IndexRow={id:string,title:string,kind:Kind,revision:number,folder:string,tags:string[],archived:boolean,candidate:boolean}
export async function catalog(pid:string,q=''){const rows:IndexRow[]=[];for(let offset=0;;){const r=await request<{items:IndexRow[],hasMore:boolean}>('/api/v1/projects/'+enc(pid)+'/r3/knowledge/catalog?offset='+offset+'&limit=200&q='+enc(q));rows.push(...r.items);if(!r.hasMore||!r.items.length)return rows;offset+=r.items.length}}
export type Network={nodes:Meta[],edges:{from:string,to:string,fromRevision:number,toRevision:number,relation:string}[],truncated:boolean}
export const network=(pid:string,id:string,d:number)=>request<Network>('/api/v1/projects/'+enc(pid)+'/r3/knowledge/graph/'+enc(id)+'?depth='+d)
export async function many<T,R>(items:T[],f:(a:T)=>Promise<R>,concurrency=6){const o:R[]=[];let i=0;await Promise.all(Array.from({length:Math.min(items.length,concurrency)},async()=>{for(;;){const j=i++;if(j>=items.length)return;o[j]=await f(items[j]!)}}));return o}
