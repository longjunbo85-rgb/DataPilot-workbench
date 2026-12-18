import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { at, authorize, digest, quoteCurrent, verifyFixture, offer, type Offer, type Mode } from './policy.js';
import { assess, held, measured, type Transport, type Verdict } from './response.js';

type Reservation = ReturnType<typeof authorize>;
type Inspection = {status:'empty'|'unknown'} | {status:'recorded'; verdict:Verdict};
export type Run = {status:'blocked'} | {status:'unknown'} | {status:'recorded'; verdict:Verdict};
export const slotName=(mode:Mode)=>mode==='live' ? 'DataPilot-A05-Flash-v1' : 'A05-离线演练回执';
const line = (x:unknown) => JSON.stringify(x)+'\n';

export function check(p:string,dir:boolean) {
  const s=lstatSync(p);
  if(s.isSymbolicLink() || (dir ? !s.isDirectory() : !s.isFile() || s.nlink!==1 || s.size<1 || s.size>4096) ||
     path.relative(p,realpathSync.native(p))!=='') throw Error('path');
  return s;
}
function slot(base:string,mode:Mode) {
  if(!path.isAbsolute(base) || path.resolve(base)!==base || (mode!=='live' && mode!=='rehearsal')) throw Error('base');
  check(base,true);
  return path.join(base,slotName(mode));
}
export function bounded(folder:string,file:string) {
  check(folder,true);
  const p=path.join(folder,file),s=check(p,false), fd=openSync(p,'r');
  try {
    const f=fstatSync(fd);
    if(!f.isFile() || f.dev!==s.dev || f.ino!==s.ino || f.size!==s.size || f.nlink!==1) throw Error('changed');
    const b=Buffer.alloc(s.size+1);
    if(readSync(fd,b,0,b.length,0)!==s.size) throw Error('partial');
    const after=check(p,false);
    if(after.ino!==f.ino || after.dev!==f.dev || after.mtimeMs!==s.mtimeMs || after.size!==f.size) throw Error('changed');
    return b.subarray(0,s.size).toString('utf8');
  } finally {closeSync(fd);}
}
export function commit(folder:string,file:string,value:unknown) {
  check(folder,true);
  const bytes=line(value);
  writeFileSync(path.join(folder,file),bytes,{flag:'wx',flush:true,mode:0o600});
  if(bounded(folder,file)!==bytes) throw Error('write');
}
function receipt(hold:Reservation,verdict:Verdict) {
  return {schema:'datapilot.a05.flash.receipt.v1',mode:hold.mode,holdSha256:digest(line(hold)),
    remainingRequests:0,amountBilled:null,toolExecuted:false,verdict};
}

// No automatic repair. In particular, an empty directory or a partial write
// means UNKNOWN, not zero spend. Never return provider text or raw file fields.
// Integrity here is local consistency, not tamper-proof user authentication.
export function inspect(base:string,mode:Mode):Inspection {
  try {
    const folder=slot(base,mode);
    if(!lstatSync(folder,{throwIfNoEntry:false})) return {status:'empty'};
    const first=bounded(folder,'hold.json'),last=bounded(folder,'receipt.json');
    const h=JSON.parse(first);
    const draft=offer(mode,h.approval.notBeforeMs,h.runId,h.approval.id);
    const hold=authorize(mode,draft,draft.ack,h.reservedAtMs);
    if(first!==line(hold)) throw Error('hold');
    const v=JSON.parse(last).verdict;
    let canonical:Verdict;
    if(v.state==='review-only') {
      canonical=measured(v.usage.prompt,v.usage.completion,v.usage.total,v.usage.cached);
    } else if(v.state==='held' && ['transport','http','envelope','usage','overrun','advice'].includes(v.reason)) {
      canonical=held(v.reason);
    } else throw Error('receipt');
    if(last!==line(receipt(hold,canonical))) throw Error('receipt');
    return {status:'recorded',verdict:canonical};
  } catch { return {status:'unknown'}; }
}

export async function once(root:string,base:string,mode:Mode,draft:Offer,typed:string,send:Transport):Promise<Run> {
  let won=false;
  try {
    const folder=slot(base,mode);
    const now=at(mode);
    if(typed!==draft.ack || !quoteCurrent(now) || now<draft.approval.notBeforeMs || now>=draft.approval.expiresAtMs ||
        JSON.stringify(draft)!==JSON.stringify(offer(mode,draft.approval.notBeforeMs,draft.snapshot.scope.runId,draft.approval.id)) ||
        inspect(base,mode).status!=='empty') return {status:'blocked'};
    verifyFixture(root);
    // Exclusively claim the virgin slot BEFORE computing the zero starting
    // balance. All later processes lose, including a new unpack of the helper.
    mkdirSync(folder,{recursive:false,mode:0o700});
    won=true;
    const id=check(folder,true);
    const hold=authorize(mode,draft,typed);
    commit(folder,'hold.json',hold);
    // Check exact durable reservation, fixture and wall clock immediately
    // before the only dispatch. Any abnormal exit leaves the slot occupied.
    verifyFixture(root);
    const current=check(folder,true);
    if(current.dev!==id.dev || current.ino!==id.ino || bounded(folder,'hold.json')!==line(hold) ||
      lstatSync(path.join(folder,'receipt.json'),{throwIfNoEntry:false})) throw Error('lost');
    const finalTime=at(mode);
    if(finalTime<hold.reservedAtMs || finalTime>=hold.approval.expiresAtMs || !quoteCurrent(finalTime)) throw Error('expired');
    let verdict:Verdict;
    try {verdict=assess(await send());} catch {verdict=held('transport');}
    const finish=check(folder,true);
    if(finish.dev!==id.dev || finish.ino!==id.ino || bounded(folder,'hold.json')!==line(hold)) throw Error('lost');
    commit(folder,'receipt.json',receipt(hold,verdict));
    return {status:'recorded',verdict};
  } catch {return {status:won?'unknown':'blocked'};}
}
