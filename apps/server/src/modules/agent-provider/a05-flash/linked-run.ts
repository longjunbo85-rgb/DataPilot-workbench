import { lstatSync,mkdirSync } from 'node:fs';
import path from 'node:path';
import type { A05LinkMode,A05LinkReport,A05LinkTicket } from '@datapilot/contracts';
import { callMs,exact,hash,hex,report,ticket } from '../../a05-rehearsal/bridge-protocol.js';
import { bounded,check,commit,slotName } from './ledger.js';
import { checkOffer,type LinkedOffer } from './linked-policy.js';
import { linkedWireHash,verifyFixture } from './policy.js';
import { assessLinked,simulated,type Reply,type Transport } from './response.js';

export interface Admitter {
  claim(ticket:A05LinkTicket,mode:A05LinkMode,holdSha256:string):Promise<unknown>;
  finish(ticket:A05LinkTicket,claimSha256:string,report:A05LinkReport):Promise<unknown>;
}
export const boxTag='a05-detached-file-v1',holdFile='linked-hold.json',resultFile='linked-result.json';
export function parseBox(x:unknown){
  const b=exact(x,['format','port','ticket']);
  if(b.format!==boxTag||typeof b.port!=='number'||!Number.isInteger(b.port)||b.port<1024||b.port>65535)throw Error('box');
  return {port:b.port,ticket:ticket(b.ticket)};
}
export function home(base:string,kind:A05LinkMode){
  if(!path.isAbsolute(base)||path.resolve(base)!==base||!(/^[A-Za-z]:[\\/]/.test(base)))throw Error('directory');
  check(base,true);
  return path.join(base,kind==='simulated'?'DataPilot-A05-Link-Simulation-v1':slotName('live'));
}
export function isVirgin(folder:string){return !lstatSync(folder,{throwIfNoEntry:false});}
const text=(x:unknown)=>JSON.stringify(x)+'\n';
type Gate={kind:'simulated'}|{kind:'companion-attested';review:LinkedOffer;freshApproval:()=>boolean;one:Transport};
const keyOf=(raw:unknown)=>{if(!hex(raw))throw Error('hash');return raw;};
function ack(raw:unknown,lo:number,hi:number) {
  const b=exact(raw,['claimSha256','dispatchBefore']);
  if(typeof b.dispatchBefore!=='number'||!Number.isSafeInteger(b.dispatchBefore)||b.dispatchBefore<=lo||
    b.dispatchBefore>Math.min(lo+10_000,hi))throw Error('claim');
  return {claimSha256:keyOf(b.claimSha256),dispatchBefore:b.dispatchBefore};
}
function fake():Reply{
  const r=simulated();
  return {...r,bytes:Buffer.from(Buffer.from(r.bytes).toString('utf8').replace('project.counts','metric.verify'))};
}
function publicVerdict(reply:Reply):A05LinkReport {
  const v=assessLinked(reply);
  if(v.state==='held')return {kind:'held',reason:v.reason};
  const {prompt,completion,total,cached}=v.usage;
  return {kind:'review',advice:v.advice,usage:{prompt,completion,total,cached}};
}
async function sendReturn(a:Admitter,t:A05LinkTicket,id:string,r:A05LinkReport){
  const b=exact(await a.finish(t,id,r),['replayed','status']);
  const s=exact(b.status,['runId','stage','mode','report','receiptSha256','externallyVerified','workbenchExternalRequests']);
  if(typeof b.replayed!=='boolean'||s.runId!==t.runId||!hex(s.receiptSha256)||
    s.externallyVerified!==false||s.workbenchExternalRequests!==0||!['registered','quarantined','held'].includes(String(s.stage))||
    hash(report(s.report))!==hash(r))throw Error('acknowledgement');
  return s.stage as 'registered'|'quarantined'|'held';
}
/** A reservation's presence never asserts that a call happened. Uncertain states
 * keep the machine slot spent. Only the terminal receipt may be re-delivered. */
export async function runLinked(root:string,base:string,t:A05LinkTicket,g:Gate,a:Admitter,clock=Date.now){
  const folder=home(base,g.kind);
  let won=false;
  try{
    verifyFixture(root);
    const start=clock();
    if(!isVirgin(folder)||t.expiresAt<=start+callMs||(g.kind==='companion-attested'&&!g.freshApproval()))return 'blocked';
    mkdirSync(folder,{recursive:false,mode:0o700});won=true;
    const owner=check(folder,true);
    const reserved=g.kind==='companion-attested'?checkOffer(t,g.review,start):null;
    const h={format:'a05-linked-hold-v1',ticketSha256:hash(t),kind:g.kind,at:start,wireSha256:linkedWireHash,
      approvalSha256:g.kind==='companion-attested'?g.review.fingerprint:null,reserved};
    const holdSha256=hash(h);
    commit(folder,holdFile,h);
    const verifyLocal=()=>{
      const now=check(folder,true);
      if(now.ino!==owner.ino||now.dev!==owner.dev||bounded(folder,holdFile)!==text(h)||
        lstatSync(path.join(folder,resultFile),{throwIfNoEntry:false}))throw Error('hold');
    };
    verifyFixture(root);verifyLocal();
    const {claimSha256,dispatchBefore}=ack(await a.claim(t,g.kind,holdSha256),start,t.expiresAt-callMs);
    verifyLocal();
    let v:A05LinkReport;
    // Recheck the fixed originals and durable hold before the final wall-clock
    // test. No asynchronous work follows a valid gate until the transport.
    let sameFixture=true;
    try {verifyFixture(root);verifyLocal();}catch{sameFixture=false;}
    const now=clock();
    let fresh=true;
    if(g.kind==='companion-attested'){
      try{fresh=g.freshApproval()&&!!checkOffer(t,g.review,now);}catch{fresh=false;}
    }
    if(now<start||now>=dispatchBefore||t.expiresAt<=now+callMs||!fresh||!sameFixture){
      v={kind:'held',reason:'stopped-after-claim'};
    }else{
      try{v=publicVerdict(g.kind==='simulated'?fake():await g.one());}
      catch{v={kind:'held',reason:'transport'};}
    }
    verifyLocal();
    commit(folder,resultFile,{format:'a05-linked-return-v1',holdSha256,claimSha256,report:v});
    return await sendReturn(a,t,claimSha256,v);
  }catch{return won?'unknown':'blocked';}
}
/** Never re-creates a slot, calls a model, or makes an unknown slot recoverable. */
export async function recoverLinked(base:string,t:A05LinkTicket,kind:A05LinkMode,a:Admitter){
  try{
    const folder=home(base,kind),first=bounded(folder,holdFile),last=bounded(folder,resultFile);
    const h=exact(JSON.parse(first),['format','ticketSha256','kind','at','wireSha256','approvalSha256','reserved']);
    if(h.format!=='a05-linked-hold-v1'||h.ticketSha256!==hash(t)||h.kind!==kind||h.wireSha256!==linkedWireHash||
      typeof h.at!=='number'||!Number.isSafeInteger(h.at)||h.at>t.expiresAt-callMs)return 'unknown';
    if(kind==='companion-attested'){
      if(!hex(h.approvalSha256))return 'unknown';
      const b=exact(h.reserved,['requests','tokens','micros','promptTokens','completionTokens','currency']);
      if(b.requests!==1||b.tokens!==560||b.micros!==1408||b.promptTokens!==512||b.completionTokens!==48||b.currency!=='CNY')return 'unknown';
    }
    if(kind==='simulated'&&(h.approvalSha256!==null||h.reserved!==null))return 'unknown';
    const r=exact(JSON.parse(last),['format','holdSha256','claimSha256','report']),v=report(r.report);
    if(r.format!=='a05-linked-return-v1'||r.holdSha256!==hash(h)||hash(r.report)!==hash(v))return 'unknown';
    return await sendReturn(a,t,keyOf(r.claimSha256),v);
  }catch{return 'unknown';}
}
