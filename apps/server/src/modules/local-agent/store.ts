import { LOCAL_ACTOR_ID } from '../../constants.js';
import { AppError } from '../../errors.js';
import { getBudget, listProviderCalls } from '../agent-provider/index.js';
import { identifier, invalid, object, requireProject, stale } from '../etl/engine.js';
import { conflict, decodeResult, hashPlan, inconsistent, parsePin, planFor, positive,
  type AgentDeps, type Command, type Entry, type Kind, type MetricPin, type State, type Tool } from './model.js';

export const TASK_TYPE='agent.local.read.v1';
export const taskState:Record<State,string>={
  planned:'draft',selecting:'queued',suggested:'approval',completed:'verified',blocked:'blocked',stopped:'cancelled'
};
interface Stored {
  id:string;projectId:string;createdAt:string;updatedAt:string;state:string;revision:number;callLimit:number;
  definitionId:string|null;metricRevision:number|null;definitionHash:string|null;expected:string|null;planHash:string;
}
type Step=Omit<Entry,'result'> & {encoded:string|null};
type Next=Pick<Entry,'kind'|'tool'|'step'|'reason'|'result'>;

function decode(s:Stored) {
  const callLimit=positive(s.callLimit,2);
  const metric=s.definitionId===null?null:parsePin({
    definitionId:s.definitionId,revision:s.metricRevision,definitionHash:s.definitionHash
  });
  // The sealed plan hash selects its exact count policy, including resumed v1 tasks.
  const countsVersion:1|2=hashPlan(s.projectId,s.id,metric,callLimit,s.expected,undefined)===s.planHash?1:2;
  if(countsVersion===2&&hashPlan(s.projectId,s.id,metric,callLimit,s.expected,undefined,2)!==s.planHash)inconsistent();
  return {metric,plan:planFor(metric),countsVersion};
}

function stateAfter(kind:Kind,step:number,length:number):State {
  return kind==='executed'?(step===length?'completed':'planned'):kind;
}
function checkedHistory(steps:Step[],plan:Tool[],s:Stored,countsVersion:1|2) {
  let step=0;
  let status:State='planned';
  const timeline:Entry[]=[];
  for (const {encoded,...row} of steps) {
    if (row.revision!==timeline.length+1 || row.step!==step || row.tool!==(step===0?null:plan[step-1])) inconsistent();
    const prev=timeline.at(-1);
    if (!prev) {
      if (row.kind!=='planned') inconsistent();
    } else if (status==='completed' || status==='stopped' || status==='blocked') inconsistent();
    else if (row.kind!=='stopped') {
      if (status==='planned' && row.kind!=='selecting') inconsistent();
      if (status==='selecting' && ((row.kind!=='suggested' && row.kind!=='blocked') ||
          row.requestId!==prev.requestId)) inconsistent();
      if (status==='suggested' && row.kind!=='executed' && row.kind!=='blocked') inconsistent();
    }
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
    pending:status==='selecting'?{requestId:last.requestId,revision:last.revision-1}:null};
}

/** Must be inside the caller's transaction, with project access already checked. */
export function view(d:AgentDeps,p:string,id:string) {
  const row=d.db.prepare(`SELECT t.id,t.project_id AS projectId,t.created_at AS createdAt,t.updated_at AS updatedAt,
    t.state,t.expected_version AS revision,r.call_limit AS callLimit,r.definition_id AS definitionId,
    r.metric_revision AS metricRevision,r.definition_hash AS definitionHash,r.expected_fingerprint AS expected,
    r.plan_hash AS planHash FROM tasks t JOIN local_agent_runs r ON r.run_id=t.id AND r.project_id=t.project_id
    WHERE t.project_id=? AND t.id=? AND t.type=?`).get(p,identifier(id),TASK_TYPE) as unknown as Stored|undefined;
  if (!row) throw new AppError(404,'ROUTE_NOT_FOUND','当前项目没有该助手计划');
  const {metric,plan,countsVersion}=decode(row);
  const entries=d.db.prepare(`SELECT revision,event_cursor AS cursor,occurred_at AS at,kind,tool,
    request_id AS requestId,step,reason,result_json AS encoded
    FROM local_agent_steps WHERE project_id=? AND run_id=? ORDER BY revision`).all(p,id) as unknown as Step[];
  const budget=getBudget(d.db,p,id);
  if (budget.tokenLimit!==0 || budget.callLimit!==row.callLimit) inconsistent();
  const calls=listProviderCalls(d.db,p,id).map(c=>{
    if (c.provider!=='local' || c.evidence!=='local') inconsistent();
    return {requestId:c.requestId,provider:c.provider,evidence:c.evidence,state:c.state,tool:c.tool,
      attempted:c.attempted,chargedTokens:c.chargedTokens,startedAt:c.startedAt,finishedAt:c.finishedAt};
  });
  return {id,projectId:p,revision:row.revision,createdAt:row.createdAt,updatedAt:row.updatedAt,
    provider:'local' as const,plan,metric,...(countsVersion===2?{countsVersion}:{}),...checkedHistory(entries,plan,row,countsVersion),budget,calls};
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

export function prior(d:AgentDeps,p:string,c:Command):Run|null {
  requireProject(d,p);
  const old=d.db.prepare(`SELECT run_id AS id,action,request_hash AS hash FROM local_agent_commands
    WHERE project_id=? AND request_id=?`).get(p,c.requestId);
  // Both entry points share the provider's (project_id,request_id) ledger.
  // Reserve a fresh key in the same IMMEDIATE transaction as selecting, even
  // if the other controller has not yet called the provider. Keep a v10-only
  // database readable for migration tests before the T8 table is installed.
  if (!old) {
    const occupied=d.db.prepare('SELECT 1 FROM agent_provider_calls WHERE project_id=? AND request_id=?')
      .get(p,c.requestId);
    const controlled=d.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='agent_control_commands'").get()
      && d.db.prepare('SELECT 1 FROM agent_control_commands WHERE project_id=? AND request_id=?').get(p,c.requestId);
    if (occupied || controlled) stale('请求标识已用于其他助手计划，请更换新的请求标识');
    return null;
  }
  if (old.action!==c.action || old.hash!==c.hash) stale('请求标识已用于另一项操作');
  const run=view(d,p,String(old.id));
  // A pre-fix, already-stuck request can be stopped, but cannot be retried
  // against a receipt belonging to another run. Genuine recovery is unchanged.
  if (run.pending?.requestId===c.requestId && d.db.prepare(
    'SELECT 1 FROM agent_provider_calls WHERE project_id=? AND request_id=? AND run_id<>?'
  ).get(p,c.requestId,run.id)) stale('选步标识与其他计划冲突，请停止该旧计划后重新创建');
  return run;
}

export function insertPlan(d:AgentDeps,p:string,id:string,c:Command,pin:MetricPin|null,expected:string|null,limit:number,countsVersion:1|2=1) {
  const time=new Date().toISOString();
  d.db.prepare(`INSERT INTO tasks(id,project_id,type,state,idempotency_key,created_at,updated_at)
    VALUES(?,?,?,'draft',?,?,?)`).run(id,p,TASK_TYPE,'agent:'+c.requestId,time,time);
  d.db.prepare(`INSERT INTO local_agent_runs
    (project_id,run_id,call_limit,definition_id,metric_revision,definition_hash,expected_fingerprint,plan_hash)
    VALUES(?,?,?,?,?,?,?,?)`).run(p,id,limit,pin?.definitionId??null,pin?.revision??null,pin?.definitionHash??null,
      expected,hashPlan(p,id,pin,limit,expected,undefined,countsVersion));
}

/** One command may have two events: selecting (durable intent) and its decision.
 * No writes to the workspace's inputs, metric registry, review or publication. */
export function append(d:AgentDeps,p:string,id:string,c:Command,revision:number,length:number,next:Next,settle=false) {
  const {kind,tool,step,reason,result}=next;
  if (!settle) d.db.prepare(`INSERT INTO local_agent_commands(project_id,run_id,request_id,action,request_hash)
    VALUES(?,?,?,?,?)`).run(p,id,c.requestId,c.action,c.hash);
  const state=stateAfter(kind,step,length);
  const action='agent.local.'+kind;
  const safe={runId:id,revision:revision+1,step,tool,reason,requestId:c.requestId};
  const event=d.events.append({projectId:p,taskId:id,type:action,safePayload:safe});
  const outcome=kind!=='blocked'?'success':reason==='unavailable'?'failure':'denied';
  const audit=d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:'agent:'+id,action,outcome,safeMetadata:safe});
  d.db.prepare(`INSERT INTO local_agent_steps
    (project_id,run_id,revision,request_id,event_cursor,audit_id,kind,tool,step,reason,result_json,occurred_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(p,id,revision+1,c.requestId,event.cursor,audit.id,kind,tool,step,
      reason,result===null?null:JSON.stringify(result),event.occurredAt);
  const changed=d.db.prepare(`UPDATE tasks SET state=?,expected_version=expected_version+1,updated_at=?
    WHERE project_id=? AND id=? AND type=? AND expected_version=?`)
    .run(taskState[state],event.occurredAt,p,id,TASK_TYPE,revision);
  if (changed.changes!==1) conflict();
  return view(d,p,id);
}
