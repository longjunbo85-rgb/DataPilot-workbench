import type { A05LinkMode,A05LinkReport,A05LinkStatus,A05Session } from '@datapilot/contracts';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { stale } from '../etl/engine.js';
import type { AgentDeps } from '../local-agent/model.js';
import { callMs,completionGraceMs,exact,hash,hex,lifeMs,linkProtocol,mode,report } from './bridge-protocol.js';

export type Issued={kind:'issue';head:string;revision:number;generation:number;ticketHash:string;at:number;expiresAt:number};
export type Claimed={kind:'claim';previous:string;at:number;mode:A05LinkMode;hold:string;dispatchBefore:number};
export type Returned={kind:'return';previous:string;at:number;report:A05LinkReport;usable:boolean};
type Event=Issued|Claimed|Returned;
type Saved<E extends Event>=E&{hash:string};
export interface Link {issue:Saved<Issued>;claim:Saved<Claimed>|null;returned:Saved<Returned>|null;}
const subject=(id:string)=>linkProtocol+':'+id;
const unreadable=():never=>stale('交接记录缺失或不一致，停止使用，不自动追加或重送。');
const time=(t:unknown):t is number=>typeof t==='number'&&Number.isSafeInteger(t)&&t>=0;
const index=(x:unknown):x is number=>time(x)&&x>=1&&x<=64;
const stamp=(p:string,id:string,v:Event)=>hash([p,id,v]);
function checked(p:string,id:string,value:unknown,link:Link|null):Saved<Event> {
  try{
    if(!value||typeof value!=='object')return unreadable();
    const v=value as Event&{hash:string};
    const {hash:checksum,...payload}=v;
    if(!hex(checksum)||stamp(p,id,payload)!==checksum||!time(v.at))return unreadable();
    switch(v.kind){
      case 'issue':
        exact(payload,['kind','head','revision','generation','ticketHash','at','expiresAt']);
        if(link||!hex(v.head)||!index(v.revision)||!index(v.generation)||!hex(v.ticketHash)||v.expiresAt!==v.at+lifeMs)return unreadable();
        break;
      case 'claim':
        exact(payload,['kind','previous','at','mode','hold','dispatchBefore']);
        if(!link||link.claim||!hex(v.hold)||v.previous!==link.issue.hash||v.at<link.issue.at||
          v.dispatchBefore!==Math.min(v.at+3000,link.issue.expiresAt-callMs)||v.dispatchBefore<=v.at||
          mode(v.mode)!==v.mode)return unreadable();
        break;
      case 'return': {
        exact(payload,['kind','previous','at','report','usable']);
        const r=report(v.report);
        if(!link?.claim||link.returned||v.previous!==link.claim.hash||v.at<link.claim.at||
          hash(r)!==hash(v.report)||typeof v.usable!=='boolean'||
          (v.usable&&(v.report.kind!=='review'||v.at>link.claim.dispatchBefore+callMs+completionGraceMs)))return unreadable();
        break;
      }
      default:return unreadable();
    }
    return v;
  }catch{return unreadable();}
}
export function link(d:AgentDeps,p:string,id:string):Link|null{
  const rows=d.db.prepare('SELECT safe_payload AS value FROM project_events WHERE project_id=? AND task_id=? AND type=? ORDER BY cursor LIMIT 4')
    .all(p,id,linkProtocol);
  const audits=d.db.prepare('SELECT action,safe_metadata AS value FROM audit_events WHERE project_id=? AND subject=? AND actor_id=? ORDER BY seq LIMIT 4')
    .all(p,subject(id),LOCAL_ACTOR_ID);
  if(rows.length!==audits.length||rows.length>3)return unreadable();
  let l:Link|null=null;
  for(const [i,row] of rows.entries()){
    let e:Saved<Event>;
    try{e=checked(p,id,JSON.parse(String(row.value)),l);}catch{return unreadable();}
    if(audits[i]?.action!==linkProtocol+'.'+e.kind||audits[i]?.value!==JSON.stringify({hash:e.hash}))return unreadable();
    if(e.kind==='issue')l={issue:e as Saved<Issued>,claim:null,returned:null};
    else if(l&&e.kind==='claim')l.claim=e as Saved<Claimed>;
    else if(l)l.returned=e as Saved<Returned>;
  }
  return l;
}
export function appendLink<T extends Event>(d:AgentDeps,p:string,id:string,e:T):Saved<T>{
  if(!d.db.isTransaction)return unreadable();
  const saved={...e,hash:stamp(p,id,e)};
  checked(p,id,saved,link(d,p,id));
  d.events.append({projectId:p,taskId:id,type:linkProtocol,safePayload:saved});
  d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:subject(id),action:linkProtocol+'.'+e.kind,
    outcome:e.kind==='return'&&!e.usable?'denied':'success',safeMetadata:{hash:saved.hash}});
  return saved;
}
export function still(s:A05Session|null,l:Link){
  const h=s?.head;
  return h?.phase==='inventory'&&h.hash===l.issue.head&&h.revision===l.issue.revision&&h.generation===l.issue.generation&&
    s?.callLimit===2&&s.used===1&&s.calls.length===1;
}
export function status(d:AgentDeps,p:string,s:A05Session|null,now=Date.now()):A05LinkStatus|null{
  if(!s)return null;
  const l=link(d,p,s.runId);
  if(!l)return null;
  const {issue,claim,returned}=l;
  const registered=returned?.usable&&(
    still(s,l)||s.history.some(e=>e.action==='draft'&&e.previous===issue.head&&e.bridgeReceipt===returned.hash));
  const stage:A05LinkStatus['stage']=returned?
    returned.report.kind==='held'?'held':registered?'registered':'quarantined':
    claim?'claimed':!still(s,l)?'superseded':now>=issue.expiresAt?'expired':'issued';
  return {runId:s.runId,stage,mode:claim?.mode??null,report:returned?.report??null,
    receiptSha256:returned?.hash??null,externallyVerified:false,workbenchExternalRequests:0};
}
export function checkDraft(d:AgentDeps,p:string,s:A05Session,provided:unknown){
  const l=link(d,p,s.runId);
  if(!l){
    if(provided!==undefined)return unreadable();
    return;
  }
  if(!still(s,l)||!l.returned?.usable||provided!==l.returned.hash||l.returned.report.kind!=='review')return stale(
    '本轮已选择独立交接。只可确认采用当前已登记的建议；否则可取消演练，再显式新建离线轮次。');
  return l.returned.hash;
}
/** Verify consumed evidence by the preceding head, never run the old plan on GET. */
export function checkHistoricalDraft(d:AgentDeps,p:string,id:string,prev:string,value:unknown){
  const l=link(d,p,id);
  if(!l||l.issue.head!==prev||!l.returned?.usable||l.returned.hash!==value||l.returned.report.kind!=='review')return unreadable();
}
