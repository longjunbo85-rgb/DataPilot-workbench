import { randomUUID } from 'node:crypto';
import type { A05Action,A05Impact,A05Mode,A05Session,A05Step } from '@datapilot/contracts';
import { withReadTransaction,withTransaction } from '../../db/transaction.js';
import { createBudget,localSelection } from '../agent-provider/budget.js';
import { identifier,invalid,object,requireProject,stale } from '../etl/engine.js';
import { conflict,toolName,type AgentDeps } from '../local-agent/model.js';
import { policies } from '../local-agent-control/tool-policy.js';
import { allowed,calculate,digest,inventory,parsePayment,parseSource,protocol,source } from './calculation.js';
import { checkDraft } from './bridge-store.js';
import { append,load,recent,terminal,transition,view } from './store.js';

const pinKeys=['runId','revision','generation','head'];
function pins(body:Record<string,unknown>,s:A05Session|null){
  if(body.runId!==(s?.runId??null)||body.revision!==(s?.head.revision??0)||
    body.generation!==(s?.head.generation??0)||body.head!==(s?.head.hash??null))return conflict();
}
function latest(d:AgentDeps,p:string){
  const id=recent(d,p)[0]?.runId;
  return id?load(d,p,id):null;
}

function impact(p:string,s:A05Session|null,raw:unknown):A05Impact {
  if(!s||s.head.phase!=='paused'||!s.head.mode)return conflict();
  const mode=parsePayment(raw);
  if(mode===s.head.mode)return invalid('新旧方案相同，不需要保存新版本。');
  const data={runId:s.runId,previous:s.head.hash,mode,sql:allowed[mode],nextVersion:s.head.planVersion+1,
    reused:s.head.inventory,affected:['june','july'] as ['june','july']};
  return {...data,impactSha256:digest([p,data])};
}
export function preview(d:AgentDeps,p:string,root:string,raw:unknown){
  const body=object(raw,[...pinKeys,'sql']);
  return withReadTransaction(d.db,()=>{
    requireProject(d,p);
    const s=latest(d,p);
    pins(body,s);
    source(root);
    return impact(p,s,body.sql);
  });
}

const actions:A05Action[]=['start','draft','verify','pause','edit','resume','revoke','grant','cancel'];
function command(raw:unknown){
  const b=object(raw,[...pinKeys,'action','requestId','confirm','sql','impactSha256','callLimit','bridgeReceipt']);
  const action=b.action as A05Action;
  if(!actions.includes(action)||b.confirm!==true)return invalid('请明确确认本次离线操作。');
  const extra=action==='start'?['callLimit']:action==='edit'?['sql','impactSha256']:action==='draft'&&Object.hasOwn(b,'bridgeReceipt')?['bridgeReceipt']:[];
  object(b,[...pinKeys,'action','requestId','confirm',...extra]);
  const requestId=identifier(b.requestId);
  if(action==='start'&&b.callLimit!==1&&b.callLimit!==2)return invalid('本地规则仅允许一或两次选步。');
  const hash=digest([action,requestId,...pinKeys.map(k=>[Object.hasOwn(b,k),b[k]]),...extra.map(k=>b[k])]);
  return {b,requestId,action,hash};
}

// No async boundary inside the local write transaction. No hidden dispatch on
// resume, opening a receipt, replay, or after a failed comparison.
export function change(d:AgentDeps,p:string,root:string,raw:unknown){
  const {b,action,requestId,hash}=command(raw);
  return withTransaction(d.db,()=>{
    requireProject(d,p);
    const replay=d.db.prepare('SELECT task_id AS id FROM project_events WHERE project_id=? AND type=? AND json_extract(safe_payload,\'$.requestId\')=? LIMIT 1')
      .get(p,protocol,requestId);
    if(replay){
      const id=String(replay.id),old=load(d,p,id).history.find(x=>x.requestId===requestId);
      if(old?.commandHash!==hash)return conflict();
      // A replay is a read of the committed state; it cannot revive an old grant.
      return view(d,p,root,id,true);
    }
    const current=latest(d,p);
    pins(b,current);
    const start=action==='start';
    if(start?(current&&!terminal(current.head.phase)):(!current||terminal(current.head.phase)))return conflict();
    const session=start?null:current;
    const prev=session?.head;
    const id=session?.runId??randomUUID(),pin=inventory(p,id);
    const limit=session?.callLimit??b.callLimit as 1|2;
    let edit:A05Mode|null=null,result:A05Step['result']=null,bridgeReceipt:string|undefined;
    const tried=session?.history.some(e=>e.result&&e.planVersion===prev?.planVersion)??false;
    // Withdrawal and cancellation still work when the fixture has disappeared.
    if(!['pause','revoke','cancel'].includes(action)){
      const f=source(root);
      if(start||action==='draft'){
        if(!start){
          if(!session||prev?.phase!=='inventory')return conflict();
          bridgeReceipt=checkDraft(d,p,session,b.bridgeReceipt);
        }
        if(start)createBudget(d.db,{projectId:p,runId:id,tokenLimit:0,callLimit:limit});
        const tool=toolName(start?'project.counts':'metric.verify');
        if(policies[tool].dependsOn.length!==(start?0:1)||(!start&&
          (session?.calls[0]?.tool!=='project.counts'||prev?.inventory!==pin)))return conflict();
        const input=parseSource(f);
        if(input.subjects.length!==2||input.contracts.length!==3||input.receipts.length!==3)return stale();
        const select=localSelection(d.db,{projectId:p,runId:id,requestId,allowedTools:[tool],
          summary:{...f.anonymous.summary,completedSteps:start?0:1}});
        const blocked=!start&&limit===1;
        if(select.replayed||select.evidence!=='local'||(blocked?
          select.ok||select.reason!=='budget'||select.attempted:!select.ok||select.tool!==tool))return conflict();
      }else if(action==='edit'){
        const plan=impact(p,session,b.sql);
        if(b.impactSha256!==plan.impactSha256)return stale('请先预览并确认此次改动的影响范围。');
        edit=plan.mode;
      }else if(action==='verify'){
        if(prev?.phase!=='review'||!prev.mode||tried||prev.inventory!==pin||
          session?.calls[1]?.tool!=='metric.verify'||parsePayment(allowed[prev.mode])!==prev.mode)return conflict();
        result=calculate(f,prev.mode,prev.planVersion,pin);
      }
    }
    const next=transition(prev,action,limit,edit,result?.passed??null,tried);
    append(d,p,id,limit,{revision:(prev?.revision??0)+1,at:new Date().toISOString(),requestId,action,...next,
      inventory:pin,result,previous:prev?.hash??null,commandHash:hash,...(bridgeReceipt?{bridgeReceipt}:{})});
    return view(d,p,root,id);
  });
}
export function read(d:AgentDeps,p:string,root:string,query:unknown){
  const q=object(query,['runId']);
  return withReadTransaction(d.db,()=>{
    requireProject(d,p);
    return view(d,p,root,q.runId===undefined?undefined:identifier(q.runId));
  });
}
