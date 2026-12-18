import { createHash } from 'node:crypto';
import type { A05LinkFailure,A05LinkMode,A05LinkReport,A05LinkTicket } from '@datapilot/contracts';

export const linkProtocol='agent.a05.detached.v1';
export const ticketTag='a05-detached-ticket-v1';
export const lifeMs=5*60_000,callMs=15_000,completionGraceMs=5_000;
export const promptMax=512,completionMax=48;
export const hex=(x:unknown):x is string=>typeof x==='string'&&x.length===64&&/^[a-f0-9]{64}$/.test(x);
export const id=(x:unknown):x is string=>typeof x==='string'&&x.length===36&&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
export const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify([linkProtocol,v])).digest('hex');
const integer=(x:unknown,min:number,max:number):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=min&&x<=max;
export function exact(x:unknown,keys:readonly string[]){
  if(!x||typeof x!=='object'||Array.isArray(x)||
     (Object.getPrototypeOf(x)!==Object.prototype&&Object.getPrototypeOf(x)!==null))throw Error('shape');
  const members=Object.getOwnPropertyDescriptors(x);
  if(Reflect.ownKeys(members).length!==keys.length)throw Error('shape');
  const got:Record<string,unknown>=Object.create(null);
  for(const key of keys){
    const descriptor=Object.getOwnPropertyDescriptor(members,key)?.value as PropertyDescriptor|undefined;
    if(!descriptor||!descriptor.enumerable||!('value' in descriptor))throw Error('shape');
    got[key]=descriptor.value;
  }
  return got;
}
export function ticket(x:unknown):A05LinkTicket {
  const b=exact(x,['protocol','projectId','runId','revision','generation','head','nonce','expiresAt']);
  if(b.protocol!==ticketTag||!id(b.projectId)||!id(b.runId)||!integer(b.revision,1,64)||
    !integer(b.generation,1,64)||!hex(b.head)||!hex(b.nonce)||!integer(b.expiresAt,1,8_640_000_000_000_000))
    throw Error('ticket');
  return {protocol:ticketTag,projectId:b.projectId,runId:b.runId,revision:b.revision,generation:b.generation,
    head:b.head,nonce:b.nonce,expiresAt:b.expiresAt};
}
export function mode(raw:unknown):A05LinkMode {
  if(raw!=='simulated'&&raw!=='companion-attested')throw Error('mode');
  return raw;
}
const failures:readonly A05LinkFailure[]=['transport','http','envelope','usage','overrun','advice','stopped-after-claim'];
export function report(raw:unknown):A05LinkReport {
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw Error('report');
  const state=Object.getOwnPropertyDescriptor(raw,'kind')?.value;
  if(state==='review'){
    const b=exact(raw,['kind','advice','usage']),u=exact(b.usage,['prompt','completion','total','cached']);
    if(b.advice!=='metric.verify'||!integer(u.prompt,1,promptMax)||!integer(u.completion,1,completionMax)||
      u.total!==u.prompt+u.completion||!integer(u.cached,0,u.prompt))throw Error('report');
    return {kind:'review',advice:'metric.verify',usage:{prompt:u.prompt,completion:u.completion,total:u.total,cached:u.cached}};
  }
  const b=exact(raw,['kind','reason']);
  if(b.kind!=='held'||!failures.includes(b.reason as A05LinkFailure))throw Error('report');
  return {kind:'held',reason:b.reason as A05LinkFailure};
}
