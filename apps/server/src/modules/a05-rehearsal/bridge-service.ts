import { randomBytes } from 'node:crypto';
import type { A05LinkTicket } from '@datapilot/contracts';
import { withReadTransaction,withTransaction } from '../../db/transaction.js';
import { invalid,requireProject,stale } from '../etl/engine.js';
import { conflict,type AgentDeps } from '../local-agent/model.js';
import { source } from './calculation.js';
import { load,recent } from './store.js';
import { appendLink,link,status,still } from './bridge-store.js';
import { callMs,completionGraceMs,exact,hash,hex,lifeMs,mode,report,ticket,ticketTag } from './bridge-protocol.js';

const current=(d:AgentDeps,p:string)=>{
  const r=recent(d,p)[0];
  return r?load(d,p,r.runId):null;
};
function decode(raw:unknown,keys:string[]){
  try{return exact(raw,keys);}catch{return invalid('只接受固定合成交接格式。');}
}
function parse<T>(f:()=>T){
  try{return f();}catch{return invalid('交接票据或脱敏回执格式不正确。');}
}
export function readBridge(d:AgentDeps,p:string,q:unknown){
  decode(q,[]);
  return withReadTransaction(d.db,()=>{
    requireProject(d,p);
    return status(d,p,current(d,p));
  });
}
export function issueBridge(d:AgentDeps,p:string,root:string,raw:unknown){
  const m=decode(raw,['confirm','runId','revision','generation','head']);
  if(m.confirm!==true)return invalid('请确认仅为当前合成项目生成本机票据。');
  return withTransaction(d.db,()=>{
    requireProject(d,p);source(root);
    const s=current(d,p),h=s?.head;
    if(!s||!h||h.phase!=='inventory'||s.callLimit!==2||s.used!==1||s.calls.length!==1||s.runId!==m.runId||
      h.revision!==m.revision||h.generation!==m.generation||h.hash!==m.head||link(d,p,s.runId))return conflict();
    const at=Date.now();
    const t:A05LinkTicket={protocol:ticketTag,projectId:p,runId:s.runId,revision:h.revision,
      generation:h.generation,head:h.hash,nonce:randomBytes(32).toString('hex'),expiresAt:at+lifeMs};
    appendLink(d,p,s.runId,{kind:'issue',head:h.hash,revision:h.revision,generation:h.generation,ticketHash:hash(t),at,expiresAt:t.expiresAt});
    return t;
  });
}
function identify(d:AgentDeps,p:string,t:A05LinkTicket){
  if(t.projectId!==p)return conflict();
  const l=link(d,p,t.runId);
  if(!l||l.issue.ticketHash!==hash(t))return conflict();
  return l;
}
export function claimBridge(d:AgentDeps,p:string,root:string,raw:unknown){
  const m=decode(raw,['ticket','mode','holdSha256']),t=parse(()=>ticket(m.ticket)),kind=parse(()=>mode(m.mode));
  const hold=m.holdSha256;
  if(!hex(hold))return invalid('缺少本机端的唯一预留摘要。');
  return withTransaction(d.db,()=>{
    requireProject(d,p);source(root);
    const l=identify(d,p,t),s=current(d,p),now=Date.now();
    if(l.claim||l.returned||!s||s.runId!==t.runId||!still(s,l)||
      now<l.issue.at||now>=l.issue.expiresAt-callMs)return conflict();
    const dispatchBefore=Math.min(now+3000,t.expiresAt-callMs);
    const saved=appendLink(d,p,t.runId,{kind:'claim',previous:l.issue.hash,at:now,mode:kind,hold,dispatchBefore});
    return {claimSha256:saved.hash,dispatchBefore};
  });
}
export function returnBridge(d:AgentDeps,p:string,raw:unknown,root:string){
  const m=decode(raw,['ticket','claimSha256','report']),t=parse(()=>ticket(m.ticket)),r=parse(()=>report(m.report));
  const claimSha256=m.claimSha256;
  if(!hex(claimSha256))return invalid('缺少交接领取摘要。');
  return withTransaction(d.db,()=>{
    requireProject(d,p);
    const l=identify(d,p,t),claim=l.claim;
    if(!claim||claimSha256!==claim.hash)return conflict();
    const s=load(d,p,t.runId);
    if(l.returned){
      if(hash(l.returned.report)!==hash(r))return conflict();
      return {replayed:true,status:status(d,p,s)!};
    }
    // Report an already-claimed result even when it came after revoke, restart
    // of a different run, or fixture drift. Never let such advice advance.
    const active=current(d,p),now=Date.now();
    if(now<claim.at)return stale('本机时钟回退，保留 CLI 回执，禁止再次发送。');
    let unchanged=false;
    try{source(root);unchanged=true;}catch{/* detached evidence remains read-only */}
    const usable=r.kind==='review'&&unchanged&&active?.runId===t.runId&&still(active,l)&&
      now<=claim.dispatchBefore+callMs+completionGraceMs;
    appendLink(d,p,t.runId,{kind:'return',previous:claim.hash,at:now,report:r,usable});
    return {replayed:false,status:status(d,p,s)!};
  });
}
