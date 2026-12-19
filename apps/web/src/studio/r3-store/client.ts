import {apiUrl} from '../../lib/api';
export type R3Kind='note'|'material'|'analysis'|'run'|'view'|'dashboard'|'canvas'|'report';
export type R3Ref={relation:string;toId:string;toRevision:number}|{relation:string;assetId:string;versionId:string;fieldId?:string;partId?:string;sourceRow?:number};
export type R3Summary={id:string;kind:R3Kind;title:string;revision:number;updatedAt:string};
export type R3Object=R3Summary&{body:Record<string,unknown>;refs:R3Ref[]};
export class R3Error extends Error {constructor(public status:number,public code:string,message:string,public current?:R3Object){super(message)}}
export async function localJson<T>(path:string,init?:RequestInit):Promise<T>{
 const r=await fetch(apiUrl(path),{...init,headers:{accept:'application/json',...init?.headers},signal:init?.signal??AbortSignal.timeout(12000)});
 const j=await r.json();if(!r.ok) throw new R3Error(r.status,j.error?.code??'HTTP_ERROR',j.error?.message??'本机服务没有完成此次操作。',j.error?.details?.current);
 return j.data as T;
}
export const objectBase=(pid:string)=>'/projects/'+encodeURIComponent(pid)+'/r3/objects';
export const readObject=(pid:string,id:string,revision?:number)=>localJson<R3Object>(objectBase(pid)+'/'+encodeURIComponent(id)+(revision?'?revision='+revision:''));
export const saveObject=(pid:string,id:string,input:{kind:R3Kind;title:string;expectedRevision:number;operationId:string;body:Record<string,unknown>;refs:R3Ref[]})=>localJson<R3Object>(objectBase(pid)+'/'+encodeURIComponent(id),{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
