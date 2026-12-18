import type { A05Action,A05Attempt,A05Mode,A05Phase,A05Session,A05Step,A05View } from '@datapilot/contracts';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { AppError } from '../../errors.js';
import { A05_FIXTURE_SHA256 } from '../agent-provider/a05-preflight.js';
import { checkedA03 } from '../agent-provider/a05-readiness.js';
import { getBudget,listProviderCalls } from '../agent-provider/budget.js';
import { stale } from '../etl/engine.js';
import { conflict,type AgentDeps } from '../local-agent/model.js';
import { checkHistoricalDraft,status as linkStatus } from './bridge-store.js';
import { allowed,digest,inventory,protocol,sqlHash } from './calculation.js';

const taskState:Record<A05Phase,string>={
  inventory:'draft',review:'approval',difference:'validating',paused:'paused',revoked:'paused',
  matched:'verified',budget:'blocked',cancelled:'cancelled'
};
export const terminal=(phase:A05Phase)=>phase==='budget'||phase==='cancelled'||phase==='matched';
const bad=():never=>stale('演练保存点、选步账本或回执不一致。已停止，不自动重跑。');
const subject=(id:string)=>protocol+':'+id;
const outcome=(phase:A05Phase)=>phase==='budget'?'denied':phase==='difference'?'failure':'success';
const maxSteps=64;

export function transition(prev:A05Step|undefined,action:A05Action,limit:1|2,edit:A05Mode|null,
  passed:boolean|null,alreadyTried:boolean) {
  const from=prev?.phase;
  let phase:A05Phase,mode=prev?.mode??null,planVersion=prev?.planVersion??0,generation=prev?.generation??1;
  if(action==='start'&&!prev) phase='inventory';
  else if(!prev||!from||terminal(from))return conflict();
  else if(action==='cancel'){phase='cancelled';generation++;}
  else if(action==='revoke'&&from!=='revoked'){phase='revoked';generation++;}
  else if(action==='grant'&&from==='revoked'){phase='paused';generation++;}
  else if(action==='pause'&&['inventory','review','difference'].includes(from)){phase='paused';generation++;}
  else if(action==='resume'&&from==='paused'){phase=!mode?'inventory':alreadyTried?'difference':'review';generation++;}
  else if(action==='draft'&&from==='inventory'){
    if(limit===1)phase='budget';
    else{phase='review';mode='detail-join';planVersion=1;}
  }else if(action==='edit'&&from==='paused'&&mode&&edit&&mode!==edit){
    phase='paused';planVersion++;mode=edit;generation++;
  }else if(action==='verify'&&from==='review'&&mode&&passed!==null&&!alreadyTried){
    phase=passed?'matched':'difference';
  }else return conflict();
  return {phase,generation,mode,planVersion};
}

function readHistory(d:AgentDeps,p:string,id:string,limit:1|2,revision:number){
  const events=d.db.prepare('SELECT safe_payload AS data FROM project_events WHERE project_id=? AND task_id=? AND type=? ORDER BY cursor LIMIT ?')
    .all(p,id,protocol,maxSteps+1);
  const audit=d.db.prepare('SELECT action,outcome,safe_metadata AS data FROM audit_events WHERE project_id=? AND subject=? AND actor_id=? ORDER BY seq LIMIT ?')
    .all(p,subject(id),LOCAL_ACTOR_ID,maxSteps+1);
  if(!events.length||events.length!==revision||events.length!==audit.length||events.length>maxSteps)return bad();
  const history:A05Step[]=[],requests=new Set<string>(),tried=new Set<number>();
  const pin=inventory(p,id);
  for(const [i,r] of events.entries()){
    const e=JSON.parse(String(r.data)) as A05Step;
    const {hash,...payload}=e,prior=history.at(-1),item=audit[i];
    if(hash!==digest([p,id,limit,payload])||e.previous!==(prior?.hash??null)||e.revision!==i+1||
      e.inventory!==pin||requests.has(e.requestId)||item?.action!==protocol+'.'+e.action||
      item.outcome!==outcome(e.phase)||item.data!==JSON.stringify({revision:e.revision,hash})||
      (e.action==='verify')!==(e.result!==null))return bad();
    if(e.bridgeReceipt!==undefined){
      if(e.action!=='draft'||!prior)return bad();
      checkHistoricalDraft(d,p,id,prior.hash,e.bridgeReceipt);
    }
    const next=transition(prior,e.action,limit,e.mode,e.result?.passed??null,tried.has(prior?.planVersion??0));
    if(e.generation!==next.generation||e.phase!==next.phase||e.planVersion!==next.planVersion||e.mode!==next.mode)return bad();
    if(e.result){
      if(!e.mode||e.result.inventory!==pin||e.result.sqlSha256!==sqlHash(e.mode)||e.result.planVersion!==e.planVersion||
        e.result.passed!==(e.mode==='contract-grain'&&!e.result.june.differenceCount&&!e.result.july.differenceCount))return bad();
      tried.add(e.planVersion);
    }
    requests.add(e.requestId);history.push(e);
  }
  return history;
}

export function load(d:AgentDeps,p:string,id:string):A05Session {
  const t=d.db.prepare('SELECT state,expected_version AS rev FROM tasks WHERE project_id=? AND type=? AND id=?').get(p,protocol,id);
  if(!t)throw new AppError(404,'ROUTE_NOT_FOUND','本项目无该演练记录。');
  try{
    const b=getBudget(d.db,p,id),limit=b.callLimit;
    if((limit!==1&&limit!==2)||b.tokenLimit||b.spentTokens||b.reservedTokens||b.failures||b.locked)return bad();
    const history=readHistory(d,p,id,limit,Number(t.rev)),head=history.at(-1)!;
    if(taskState[head.phase]!==t.state)return bad();
    const choices=history.filter(e=>e.action==='start'||e.action==='draft');
    const calls:A05Attempt[]=listProviderCalls(d.db,p,id).map((c,i)=>{
      const blocked=i>=limit;
      if(c.requestId!==choices[i]?.requestId||c.provider!=='local'||c.evidence!=='local'||c.accounting!=='none'||
        c.state!==(blocked?'blocked':'succeeded')||c.tool!==(blocked?null:i?'metric.verify':'project.counts')||
        c.reason!==(blocked?'budget':null)||c.finishedAt===null||c.reservedTokens||c.chargedTokens)return bad();
      return {requestId:c.requestId,tool:c.tool,state:blocked?'blocked':'succeeded',reason:blocked?'budget':null};
    });
    if(calls.length!==choices.length||b.calls!==Math.min(limit,calls.length))return bad();
    return {runId:id,callLimit:limit,calls,used:b.calls,head,history};
  }catch{return bad();}
}

export function recent(d:AgentDeps,p:string):A05View['recent'] {
  const rows=d.db.prepare('SELECT id AS runId,created_at AS at,state FROM tasks WHERE project_id=? AND type=? ORDER BY rowid DESC LIMIT 6')
    .all(p,protocol);
  return rows.map(({runId,at,state})=>{
    const h=d.db.prepare('SELECT json_extract(safe_payload,\'$.phase\') AS phase FROM project_events WHERE project_id=? AND task_id=? AND type=? ORDER BY cursor DESC LIMIT 1')
      .get(p,runId!,protocol);
    const phase=h?.phase as A05Phase;
    if(!phase||taskState[phase]!==state)return bad();
    return {runId:String(runId),at:String(at),phase};
  });
}
export function view(d:AgentDeps,p:string,root:string,id?:string,replayed=false):A05View {
  const list=recent(d,p),selected=id??list[0]?.runId;
  const current=selected?load(d,p,selected):null,bridge=linkStatus(d,p,current);
  return {projectId:p,scope:'fixed-A03',fixture:checkedA03(root).state,
    provider:'local',realCalls:0,spentTokens:0,externalWrite:false,published:false,
    sha256:A05_FIXTURE_SHA256,sql:allowed,current,recent:list,replayed,...(bridge?{link:bridge}:{})};
}

export function append(d:AgentDeps,p:string,id:string,limit:1|2,entry:Omit<A05Step,'hash'>) {
  const e={...entry,hash:digest([p,id,limit,entry])};
  if(!d.db.isTransaction||e.revision>maxSteps)return bad();
  if(e.revision===maxSteps&&!terminal(e.phase))stale('已达演练步骤上限，请结束本次演练再新建。');
  if(e.revision===1){
    d.db.prepare('INSERT INTO tasks(id,project_id,type,state,expected_version,idempotency_key,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?)')
      .run(id,p,protocol,taskState[e.phase],protocol+':'+e.requestId,e.at,e.at);
  }else{
    const change=d.db.prepare('UPDATE tasks SET state=?,expected_version=?,updated_at=? WHERE project_id=? AND type=? AND id=? AND expected_version=?')
      .run(taskState[e.phase],e.revision,e.at,p,protocol,id,e.revision-1);
    if(change.changes!==1)return conflict();
  }
  d.events.append({projectId:p,taskId:id,type:protocol,safePayload:e});
  d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:subject(id),action:protocol+'.'+e.action,
    outcome:outcome(e.phase),safeMetadata:{revision:e.revision,hash:e.hash}});
}
