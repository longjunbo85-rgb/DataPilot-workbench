import { randomUUID } from 'node:crypto';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, stale } from '../etl/engine.js';
import { decodeResult, type AgentDeps, type MetricPin } from '../local-agent/model.js';
import type { Gate, Tool } from '../local-workflow-gate/index.js';
import { TASK, TEMPLATE, changed, corrupt, digest, graph, metricPin, planHash, states, summarize,
  type Basis, type Command, type Node, type Outcome, type Receipt, type Run, type State, type Workflow } from './model.js';

function absent():never {
  throw new AppError(404,'ROUTE_NOT_FOUND','本项目没有该工作流或运行');
}
type RecordRow=Omit<Receipt,'result'|'gate'> & {
  resultJson:string|null;gateJson:string|null;basisJson:string|null;requestHash:string
};
type Event=Outcome & {kind:Receipt['kind']|'saved';tool:Tool|null;gate:Gate|null;dependencyHash:string|null};
const empty={tool:null,gate:null,dependencyHash:null,reason:null,result:null,basis:null};

export function workflow(d:Pick<AgentDeps,'db'>,p:string,id:string):Workflow {
  const row=d.db.prepare(`SELECT definition_id AS definitionId,metric_revision AS revision,definition_hash AS definitionHash,
    expected_fingerprint AS expectedFingerprint,nodes_json AS nodes,plan_hash AS planHash,created_at AS createdAt
    FROM local_workflow_definitions WHERE project_id=? AND workflow_id=?`).get(p,identifier(id));
  if (!row) absent();
  const metric=metricPin({definitionId:row.definitionId,revision:row.revision,definitionHash:row.definitionHash});
  const nodes=graph(JSON.parse(String(row.nodes))),expectedFingerprint=String(row.expectedFingerprint);
  const hash=planHash(p,metric,expectedFingerprint,nodes);
  if (row.planHash!==hash) corrupt();
  return {projectId:p,id,template:TEMPLATE,metric,expectedFingerprint,nodes,planHash:hash,createdAt:String(row.createdAt)};
}
export function prior(d:AgentDeps,p:string,c:Command) {
  const row=d.db.prepare(`SELECT workflow_id AS workflowId,run_id AS runId,request_hash AS hash
    FROM local_workflow_receipts WHERE project_id=? AND request_id=?`).get(p,c.requestId);
  if (!row) return null;
  if (row.hash!==c.hash) stale('请求标识已用于另一项操作');
  return {workflowId:String(row.workflowId),runId:row.runId===null?null:String(row.runId)};
}

function seal(p:string,w:Workflow,id:string|null,r:Omit<RecordRow,'receiptHash'|'kind'> & {kind:Event['kind']}) {
  return digest([p,w.id,w.planHash,id,r.revision,r.requestId,r.requestHash,r.kind,r.tool,r.reason,
    r.resultJson,r.basisJson,r.gateJson,r.dependencyHash,r.cursor,r.at]);
}
function record(d:AgentDeps,w:Workflow,id:string|null,c:Command,revision:number,event:Event) {
  const {kind,tool,reason,dependencyHash}=event;
  const p=w.projectId,action='workflow.local.'+kind;
  const safe={workflowId:w.id,runId:id,requestId:c.requestId,revision,tool,reason,dependencyHash};
  const appended=d.events.append({projectId:p,taskId:id,type:action,safePayload:safe});
  const audit=d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:'workflow:'+(id??w.id),action,
    outcome:reason===null?'success':reason==='unavailable'?'failure':'denied',safeMetadata:safe});
  const encode=(v:object|null)=>v===null?null:JSON.stringify(v);
  const resultJson=encode(event.result),basisJson=encode(event.basis),gateJson=encode(event.gate);
  const {cursor,occurredAt:at}=appended;
  const receiptHash=seal(p,w,id,{revision,requestId:c.requestId,requestHash:c.hash,kind,tool,reason,
    resultJson,basisJson,gateJson,dependencyHash,cursor,at});
  d.db.prepare(`INSERT INTO local_workflow_receipts(project_id,workflow_id,run_id,request_id,request_hash,
    revision,kind,tool,reason,result_json,basis_json,gate_json,dependency_hash,receipt_hash,event_cursor,audit_id,occurred_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(p,w.id,id,c.requestId,c.hash,revision,kind,tool,reason,
      resultJson,basisJson,gateJson,dependencyHash,receiptHash,cursor,audit.id,at);
  return at;
}

export function insert(d:AgentDeps,p:string,c:Command,metric:MetricPin,fingerprint:string,nodes:Node[]) {
  const hash=planHash(p,metric,fingerprint,nodes);
  const old=d.db.prepare('SELECT workflow_id AS id FROM local_workflow_definitions WHERE project_id=? AND plan_hash=?').get(p,hash);
  const id=old?String(old.id):randomUUID();
  if (!old) d.db.prepare(`INSERT INTO local_workflow_definitions(project_id,workflow_id,template,definition_id,
    metric_revision,definition_hash,expected_fingerprint,nodes_json,plan_hash,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(p,id,TEMPLATE,metric.definitionId,metric.revision,metric.definitionHash,
      fingerprint,JSON.stringify(nodes),hash,new Date().toISOString());
  const w=workflow(d,p,id);
  record(d,w,null,c,0,{...empty,kind:'saved'});
  return w;
}

function after(kind:Receipt['kind'],finished:number):State {
  if (kind==='expanded') return 'ready';
  if (kind==='executed') return finished===3?'completed':'ready';
  return kind;
}

/** Replay only the bounded, committed ledger. Clients cannot provide a result,
 * a gate sample, a different predecessor, or their own next execution cursor. */
export function loadRun(d:Pick<AgentDeps,'db'>,p:string,id:string):{run:Run;basis:Basis|null;dependencyHash:string|null} {
  const task=d.db.prepare(`SELECT t.expected_version AS revision,t.state,t.created_at AS createdAt,t.updated_at AS updatedAt,
    r.workflow_id AS workflowId FROM tasks t JOIN local_workflow_runs r ON r.project_id=t.project_id AND r.run_id=t.id
    WHERE t.project_id=? AND t.id=? AND t.type=?`).get(p,identifier(id),TASK);
  if (!task) absent();
  const w=workflow(d,p,String(task.workflowId));
  const rows=d.db.prepare(`SELECT request_id AS requestId,request_hash AS requestHash,revision,kind,tool,reason,
    result_json AS resultJson,basis_json AS basisJson,gate_json AS gateJson,dependency_hash AS dependencyHash,
    receipt_hash AS receiptHash,event_cursor AS cursor,occurred_at AS at FROM local_workflow_receipts
    WHERE project_id=? AND run_id=? ORDER BY revision`).all(p,id) as unknown as RecordRow[];
  let state:State='ready',finished=0,basis:Basis|null=null,dependencyHash:string|null=null;
  const timeline:Receipt[]=[];
  for (const r of rows) {
    if (r.revision!==timeline.length+1 || r.receiptHash!==seal(p,w,id,r) ||
        (state!=='ready' && state!=='waiting')) corrupt();
    const {revision,kind,requestId,cursor,at,tool,reason,receiptHash}=r;
    const gate:Gate|null=r.gateJson===null?null:JSON.parse(r.gateJson);
    if (tool===null) {
      if (r.dependencyHash!==null || (kind!=='expanded' && kind!=='stopped')) corrupt();
    } else if (w.nodes[finished]?.tool!==tool || r.dependencyHash!==dependencyHash || !gate || gate.tool!==tool ||
        (kind==='waiting')===gate.allowed || (gate.allowed && (gate.state!=='fresh' || gate.source!=='local'))) corrupt();
    let result:Receipt['result']=null;
    if (tool==='reference.summary') {
      if (kind==='executed') {
        if (!basis) corrupt();
        result=summarize(basis);
      }
    } else result=decodeResult(tool,r.resultJson);
    if ((result===null?null:JSON.stringify(result))!==r.resultJson) corrupt();
    if (kind==='executed') {
      if (!result) corrupt();
      if (tool==='metric.verify') {
        if (!('verified' in result) || !result.verified || result.fingerprint!==w.expectedFingerprint || !r.basisJson) corrupt();
        basis=JSON.parse(r.basisJson) as Basis;
        if (basis.fingerprint!==result.fingerprint || basis.subjectCount!==result.subjectCount) corrupt();
      }
      dependencyHash=receiptHash;
      finished++;
    }
    timeline.push({revision,kind,requestId,cursor,at,tool,reason,receiptHash,dependencyHash:r.dependencyHash,result,gate});
    state=after(kind,finished);
  }
  if (!timeline.length || timeline.length!==task.revision || states[state]!==task.state) corrupt();
  const nextTool=state==='ready' || state==='waiting'?w.nodes[finished]!.tool:null;
  const run:Run={id,projectId:p,workflow:w,revision:timeline.length,createdAt:String(task.createdAt),
    updatedAt:String(task.updatedAt),state,nextTool,timeline};
  return {run,basis,dependencyHash};
}

function append(d:AgentDeps,w:Workflow,id:string,c:Command,previous:number,e:Event & {kind:Receipt['kind']}):Run {
  const at=record(d,w,id,c,previous+1,e);
  const state=after(e.kind,w.nodes.findIndex(n=>n.tool===e.tool)+1);
  const saved=d.db.prepare(`UPDATE tasks SET expected_version=expected_version+1,state=?,updated_at=?
    WHERE project_id=? AND id=? AND type=? AND expected_version=?`).run(states[state],at,w.projectId,id,TASK,previous);
  if (saved.changes!==1) changed();
  return loadRun(d,w.projectId,id).run;
}
export function expandPlan(d:AgentDeps,w:Workflow,c:Command) {
  const id=randomUUID(),at=new Date().toISOString();
  d.db.prepare(`INSERT INTO tasks(id,project_id,type,state,idempotency_key,created_at,updated_at)
    VALUES(?,?,?,'draft',?,?,?)`).run(id,w.projectId,TASK,'workflow-local:'+c.requestId,at,at);
  d.db.prepare('INSERT INTO local_workflow_runs(project_id,workflow_id,run_id) VALUES(?,?,?)').run(w.projectId,w.id,id);
  return append(d,w,id,c,0,{...empty,kind:'expanded'});
}
export function stop(d:AgentDeps,run:Run,c:Command) {
  return append(d,run.workflow,run.id,c,run.revision,{...empty,kind:'stopped'});
}
export function settle(d:AgentDeps,run:Run,c:Command,gate:Gate,dependencyHash:string|null,outcome:Outcome) {
  const kind=outcome.reason===null?'executed':outcome.reason==='resource'?'waiting':'blocked';
  return append(d,run.workflow,run.id,c,run.revision,{...outcome,kind,gate,tool:run.nextTool,dependencyHash});
}

export function list(d:AgentDeps,p:string,query:unknown,runs:boolean) {
  const {offset='0'}=object(query,['offset']);
  if (typeof offset!=='string' || !/^\d{1,8}$/.test(offset)) invalid('分页位置无效');
  const items=runs?d.db.prepare(`SELECT id FROM tasks WHERE project_id=? AND type=?
    ORDER BY updated_at DESC,id LIMIT 11 OFFSET ?`).all(p,TASK,Number(offset)):
    d.db.prepare(`SELECT workflow_id AS id FROM local_workflow_definitions WHERE project_id=?
    ORDER BY created_at DESC,workflow_id LIMIT 11 OFFSET ?`).all(p,Number(offset));
  return {items:items.slice(0,10).map(item=>runs?loadRun(d,p,String(item.id)).run:workflow(d,p,String(item.id))),
    nextOffset:items.length>10?Number(offset)+10:null};
}
