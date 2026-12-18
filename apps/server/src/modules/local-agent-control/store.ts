import { LOCAL_ACTOR_ID } from '../../constants.js';
import type { Proof } from './tool-policy.js';
import { AppError } from '../../errors.js';
import { getBudget, listProviderCalls } from '../agent-provider/index.js';
import { identifier, invalid, object, requireProject, stale } from '../etl/engine.js';
import { conflict, decodeResult, hashPlan, inconsistent, parsePin, planFor, positive,
  type AgentDeps, type Entry as Original, type Kind as BaseKind, type MetricPin, type State as BaseState,
  type Tool } from '../local-agent/model.js';
import { readLease } from '../agent-handoff/index.js';

export type Control='pause'|'resume'|'revoke'|'grant'|'stop';
export type Command={action:'create'|'suggest'|'execute'|Control;requestId:string;hash:string};
export type Kind=BaseKind|'paused'|'resumed'|'revoked'|'granted';
export type Entry=Omit<Original,'kind'> & {kind:Kind;generation:number};
export type State=BaseState|'paused';

export const TASK_TYPE='agent.control.read.v1';
export const taskState:Record<State,string>={
  planned:'draft',selecting:'queued',suggested:'approval',completed:'verified',blocked:'blocked',stopped:'cancelled',paused:'paused'
};
interface Stored {
  id:string;projectId:string;createdAt:string;updatedAt:string;state:string;revision:number;callLimit:number;
  definitionId:string|null;metricRevision:number|null;definitionHash:string|null;expected:string|null;planHash:string;draftScope:string|null;
}
type Step=Omit<Entry,'result'> & {encoded:string|null};
type Next=Pick<Entry,'generation'|'kind'|'tool'|'step'|'reason'|'result'> & {draftScope?:string;proof?:Proof};

function decode(s:Stored) {
  const callLimit=positive(s.callLimit,8);
  const metric=s.definitionId===null?null:parsePin({
    definitionId:s.definitionId,revision:s.metricRevision,definitionHash:s.definitionHash
  });
  if(s.draftScope!==null&&!/^[a-f0-9]{64}$/.test(s.draftScope))inconsistent();
  // The sealed plan hash selects its exact count policy, including resumed v1 tasks.
  const countsVersion:1|2=hashPlan(s.projectId,s.id,metric,callLimit,s.expected,s.draftScope??undefined)===s.planHash?1:2;
  if(countsVersion===2&&hashPlan(s.projectId,s.id,metric,callLimit,s.expected,s.draftScope??undefined,2)!==s.planHash)inconsistent();
  return {metric,plan:planFor(metric),countsVersion};
}

function stateAfter(kind:Kind,step:number,length:number):State {
  if (kind==='executed') return step===length?'completed':'planned';
  if (kind==='revoked' || kind==='granted') return 'paused';
  if (kind==='resumed') return 'planned';
  return kind;
}
const controlEvents=new Set<Kind>(['paused','resumed','revoked','granted','stopped']);

/** Derive the next tool from committed executions only, never from an old
 * suggestion, a control event, a client request or the provider response. */
function checkedHistory(steps:Step[],plan:Tool[],s:Stored,countsVersion:1|2) {
  let step=0,generation=1,granted=true;
  let status:State='planned';
  const timeline:Entry[]=[];
  for (const {encoded,...row} of steps) {
    if (row.revision!==timeline.length+1 || row.step!==step || row.tool!==(step===0?null:plan[step-1])) inconsistent();
    const prev=timeline.at(-1);
    if (!prev) {
      if (row.kind!=='planned') inconsistent();
    } else if (status==='completed' || status==='stopped' || status==='blocked') inconsistent();
    else if (controlEvents.has(row.kind)) {
      generation++;
      if (row.kind==='paused' && (status==='paused' || !granted)) inconsistent();
      if (row.kind==='resumed' && (status!=='paused' || !granted)) inconsistent();
      if (row.kind==='revoked') {if (!granted) inconsistent(); granted=false;}
      if (row.kind==='granted') {if (granted || status!=='paused') inconsistent(); granted=true;}
    } else {
      if (status==='paused' || !granted) inconsistent();
      if (status==='planned' && row.kind!=='selecting') inconsistent();
      if (status==='selecting' && ((row.kind!=='suggested' && row.kind!=='blocked') ||
          row.requestId!==prev.requestId)) inconsistent();
      if (status==='suggested' && row.kind!=='executed' && row.kind!=='blocked') inconsistent();
    }
    if (row.generation!==generation) inconsistent();
    const result=decodeResult(row.tool,encoded,countsVersion);
    if (row.kind==='executed' && (!result || ('verified' in result && !result.verified))) inconsistent();
    timeline.push({...row,result});
    status=stateAfter(row.kind,step,plan.length);
    if (row.kind==='planned' || row.kind==='executed') step++;
  }
  const last=timeline.at(-1);
  if (!last || timeline.length!==s.revision || s.state!==taskState[status]) inconsistent();
  const active=status==='planned' || status==='selecting' || status==='suggested';
  return {state:status,timeline,nextTool:active?plan[step-1]!:null,
    suggestionId:status==='suggested'?last.requestId:null,
    pending:status==='selecting'?{requestId:last.requestId,revision:last.revision-1,generation}:null};
}

/** Must be inside the caller's transaction, with project access already checked. */
export function view(d:AgentDeps,p:string,id:string) {
  const row=d.db.prepare(`SELECT t.id,t.project_id AS projectId,t.created_at AS createdAt,t.updated_at AS updatedAt,
    t.state,t.expected_version AS revision,r.call_limit AS callLimit,r.definition_id AS definitionId,
    r.metric_revision AS metricRevision,r.definition_hash AS definitionHash,r.expected_fingerprint AS expected,
    r.plan_hash AS planHash, json_extract(e.safe_payload,'$.draftScope') AS draftScope
    FROM tasks t JOIN agent_control_runs r ON r.run_id=t.id AND r.project_id=t.project_id
    JOIN agent_control_steps s ON s.run_id=t.id AND s.project_id=t.project_id AND s.revision=1
    JOIN project_events e ON e.project_id=s.project_id AND e.cursor=s.event_cursor
    WHERE t.project_id=? AND t.id=? AND t.type=?`).get(p,identifier(id),TASK_TYPE) as unknown as Stored|undefined;
  if (!row) throw new AppError(404,'ROUTE_NOT_FOUND','当前项目没有该助手计划');
  const {metric,plan,countsVersion}=decode(row);
  const entries=d.db.prepare(`SELECT revision,generation,event_cursor AS cursor,occurred_at AS at,kind,tool,
    request_id AS requestId,step,reason,result_json AS encoded
    FROM agent_control_steps WHERE project_id=? AND run_id=? ORDER BY revision`).all(p,id) as unknown as Step[];
  const history=checkedHistory(entries,plan,row,countsVersion);
  const lease=readLease(d.db,p,id);
  if (lease.revision!==row.revision || lease.generation!==entries.at(-1)?.generation ||
      (history.state==='paused' && !lease.paused) ||
      (history.state==='stopped')!==lease.stopped ||
      (history.nextTool!==null)!==lease.canDispatch) inconsistent();
  const budget=getBudget(d.db,p,id);
  if (budget.tokenLimit!==0 || budget.callLimit!==row.callLimit) inconsistent();
  const calls=listProviderCalls(d.db,p,id).map(c=>{
    if (c.provider!=='local' || c.evidence!=='local') inconsistent();
    return {requestId:c.requestId,provider:c.provider,evidence:c.evidence,state:c.state,tool:c.tool,
      attempted:c.attempted,chargedTokens:c.chargedTokens,startedAt:c.startedAt,finishedAt:c.finishedAt};
  });
  return {id,projectId:p,revision:row.revision,createdAt:row.createdAt,updatedAt:row.updatedAt,
    provider:'local' as const,plan,metric,...(countsVersion===2?{countsVersion}:{}),...history,lease,budget,calls,draftScope:row.draftScope};
}
export type Run=ReturnType<typeof view>;

export function list(d:AgentDeps,p:string,query:unknown) {
  requireProject(d,p);
  const {offset='0'}=object(query,['offset']);
  if (typeof offset!=='string' || !/^\d{1,8}$/.test(offset)) invalid('分页位置无效');
  const rows=d.db.prepare(`SELECT id FROM tasks WHERE project_id=? AND type=?
    ORDER BY updated_at DESC,id LIMIT 11 OFFSET ?`).all(p,TASK_TYPE,Number(offset));
  return {items:rows.slice(0,10).map(r=>view(d,p,String(r.id))),nextOffset:rows.length>10?Number(offset)+10:null};
}

export function prior(d:AgentDeps,p:string,c:Command,legacyExecuteHash?:string):Run|null {
  requireProject(d,p);
  const old=d.db.prepare(`SELECT run_id AS id,action,request_hash AS hash FROM agent_control_commands
    WHERE project_id=? AND request_id=?`).get(p,c.requestId);
  if (!old) {
    // T7 and T8 have separate HTTP entry points but share a project-wide
    // provider ledger. Reject a reused legacy key before entering 'selecting'.
    if (d.db.prepare(`SELECT 1 FROM local_agent_commands WHERE project_id=? AND request_id=?
      UNION ALL SELECT 1 FROM agent_provider_calls WHERE project_id=? AND request_id=? LIMIT 1`)
      .get(p,c.requestId,p,c.requestId)) stale('请求标识已用于其他计划');
    return null;
  }
  if (old.action!==c.action || (old.hash!==c.hash && !(c.action==='execute' && old.hash===legacyExecuteHash))) {
    stale('请求标识已用于另一项操作');
  }
  return view(d,p,String(old.id));
}

export function insertPlan(d:AgentDeps,p:string,id:string,c:Command,pin:MetricPin|null,expected:string|null,limit:number,draftScope?:string,countsVersion:1|2=1) {
  const time=new Date().toISOString();
  d.db.prepare(`INSERT INTO tasks(id,project_id,type,state,idempotency_key,created_at,updated_at)
    VALUES(?,?,?,'draft',?,?,?)`).run(id,p,TASK_TYPE,'agent-control:'+c.requestId,time,time);
  d.db.prepare(`INSERT INTO agent_control_runs
    (project_id,run_id,call_limit,definition_id,metric_revision,definition_hash,expected_fingerprint,plan_hash)
    VALUES(?,?,?,?,?,?,?,?)`).run(p,id,limit,pin?.definitionId??null,pin?.revision??null,pin?.definitionHash??null,
      expected,hashPlan(p,id,pin,limit,expected,draftScope,countsVersion));
}

/** One command may have two events: selecting (durable intent) and its decision.
 * No writes to the workspace's inputs, metric registry, review or publication. */
export function append(d:AgentDeps,p:string,id:string,c:Command,revision:number,length:number,next:Next,settle=false) {
  const {kind,tool,step,reason,result,generation}=next;
  // Always leave room for a final pause, revocation and stop, even after repeated controls.
  if ((kind==='selecting' && revision>250) || (revision>=253 && !['paused','revoked','stopped'].includes(kind))) {
    stale('本次会话已达操作上限，请停止并重新建立受控计划');
  }
  if (!settle) d.db.prepare(`INSERT INTO agent_control_commands(project_id,run_id,request_id,action,request_hash)
    VALUES(?,?,?,?,?)`).run(p,id,c.requestId,c.action,c.hash);
  const state=stateAfter(kind,step,length);
  const action='agent.control.'+kind;
  if(next.draftScope && kind!=='planned') inconsistent();
  const safe={runId:id,revision:revision+1,generation,step,tool,reason,requestId:c.requestId,
    ...(next.draftScope?{draftScope:next.draftScope}:{}),...(next.proof?{proof:next.proof}:{})};
  const event=d.events.append({projectId:p,taskId:id,type:action,safePayload:safe});
  const outcome=kind!=='blocked'?'success':reason==='unavailable'?'failure':'denied';
  const audit=d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:'agent-control:'+id,action,outcome,safeMetadata:safe});
  d.db.prepare(`INSERT INTO agent_control_steps
    (project_id,run_id,revision,generation,request_id,event_cursor,audit_id,kind,tool,step,reason,result_json,occurred_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(p,id,revision+1,generation,c.requestId,event.cursor,audit.id,kind,tool,step,
      reason,result===null?null:JSON.stringify(result),event.occurredAt);
  const changed=d.db.prepare(`UPDATE tasks SET state=?,expected_version=expected_version+1,updated_at=?
    WHERE project_id=? AND id=? AND type=? AND expected_version=?`)
    .run(taskState[state],event.occurredAt,p,id,TASK_TYPE,revision);
  if (changed.changes!==1) conflict();
  return view(d,p,id);
}
