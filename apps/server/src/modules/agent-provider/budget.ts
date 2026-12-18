import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, sha, stale } from '../etl/engine.js';
import { LOCAL_PROVIDER, SIMULATED_LIMITS } from './provider.js';
import { TOOL_NAMES, type Budget, type BudgetInput, type Call, type Decision, type Outcome,
  type Provider, type ProviderInput, type Reason, type ToolName } from './types.js';

function count(n:unknown,max:number):number {
  if (typeof n!=='number' || !Number.isSafeInteger(n) || n<0 || n>max) invalid('预算或匿名统计超出允许范围');
  return n;
}
function active(db:DatabaseSync,p:string) {
  const project=db.prepare('SELECT status FROM projects WHERE id=?').get(identifier(p));
  if (!project) throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在');
  if (project.status!=='active') throw new AppError(409,'PROJECT_ARCHIVED','归档项目不能选步');
}
function missing():never { throw new AppError(404,'ROUTE_NOT_FOUND','当前项目中没有该运行预算'); }
export function normalized(input:ProviderInput):ProviderInput {
  const b=object(input,['projectId','runId','requestId','allowedTools','summary']);
  const s=object(b.summary,['assetCount','metricCount','completedSteps']);
  if (!Array.isArray(b.allowedTools) || !b.allowedTools.length || b.allowedTools.length>TOOL_NAMES.length ||
      b.allowedTools.some(v=>!TOOL_NAMES.includes(v)) || new Set(b.allowedTools).size!==b.allowedTools.length) {
    invalid('请选择本次实际可用的只读工具');
  }
  return {projectId:identifier(b.projectId),runId:identifier(b.runId),requestId:identifier(b.requestId),
    allowedTools:[...b.allowedTools] as ToolName[],
    summary:{assetCount:count(s.assetCount,1_000_000),metricCount:count(s.metricCount,1_000_000),
      completedSteps:count(s.completedSteps===undefined?0:s.completedSteps,100)}};
}
export function createBudget(db:DatabaseSync,config:BudgetInput):Budget {
  const b=object(config,['projectId','runId','tokenLimit','callLimit']);
  const p=identifier(b.projectId),run=identifier(b.runId);
  const tokenLimit=count(b.tokenLimit,1_000_000),callLimit=count(b.callLimit,100);
  function create() {
    active(db,p);
    db.prepare('INSERT INTO agent_provider_budgets(project_id,run_id,token_limit,call_limit) VALUES(?,?,?,?) '+
      'ON CONFLICT(project_id,run_id) DO NOTHING').run(p,run,tokenLimit,callLimit);
    const budget=getBudget(db,p,run);
    if (budget.tokenLimit!==tokenLimit || budget.callLimit!==callLimit) stale('同一运行的预算不可覆盖');
    return budget;
  }
  return db.isTransaction?create():withTransaction(db,create);
}

export function getBudget(db:DatabaseSync,projectId:string,runId:string):Budget {
  const row=db.prepare(`SELECT b.token_limit AS tokenLimit,b.call_limit AS callLimit,
      coalesce(sum(c.charged_tokens),0) AS spentTokens,
      sum(CASE WHEN c.state='reserved' THEN c.reserved_tokens ELSE 0 END) AS reservedTokens,
      sum(CASE WHEN c.state<>'blocked' THEN 1 ELSE 0 END) AS calls,
      sum(CASE WHEN c.state='failed' THEN 1 ELSE 0 END) AS failures,
      max(CASE WHEN c.accounting='overrun' THEN 1 ELSE 0 END) AS overrun
    FROM agent_provider_budgets b LEFT JOIN agent_provider_calls c
      ON c.project_id=b.project_id AND c.run_id=b.run_id
    WHERE b.project_id=? AND b.run_id=? GROUP BY b.project_id,b.run_id`)
    .get(identifier(projectId),identifier(runId));
  if (!row) missing();
  const tokenLimit=Number(row.tokenLimit),callLimit=Number(row.callLimit),calls=Number(row.calls);
  const spentTokens=Number(row.spentTokens),reservedTokens=Number(row.reservedTokens),failures=Number(row.failures);
  return {projectId,runId,tokenLimit,callLimit,spentTokens,reservedTokens,
    remainingTokens:Math.max(0,tokenLimit-spentTokens-reservedTokens),calls,
    remainingCalls:Math.max(0,callLimit-calls),failures,locked:!!row.overrun || failures>=SIMULATED_LIMITS.maxFailures};
}

type Stored=Omit<Call,'attempted'> & {requestHash:string};
const columns=`SELECT request_id AS requestId,run_id AS runId,request_hash AS requestHash,
  provider,evidence,state,tool,reason,reserved_tokens AS reservedTokens,charged_tokens AS chargedTokens,
  reported_tokens AS reportedTokens,accounting,started_at AS startedAt,finished_at AS finishedAt
  FROM agent_provider_calls WHERE project_id=? `;
function publicCall(row:Stored):Call {
  const {requestHash:_,...rest}=row;
  return {...rest,attempted:row.state!=='blocked'};
}
export function listProviderCalls(db:DatabaseSync,projectId:string,runId:string):Call[] {
  getBudget(db,projectId,runId);
  const rows=db.prepare(columns+'AND run_id=? ORDER BY rowid').all(projectId,runId) as unknown as Stored[];
  return rows.map(publicCall);
}
function stored(db:DatabaseSync,i:ProviderInput) {
  return db.prepare(columns+'AND request_id=?').get(i.projectId,i.requestId) as unknown as Stored|undefined;
}
function result(db:DatabaseSync,i:ProviderInput,replayed:boolean):Decision {
  const row=stored(db,i);
  if (!row || row.runId!==i.runId) missing();
  const data={...publicCall(row),replayed,budget:getBudget(db,i.projectId,i.runId)};
  if (row.state==='succeeded' && row.tool && i.allowedTools.includes(row.tool)) {
    return {...data,ok:true,tool:row.tool,reason:null};
  }
  if (!row.reason) stale('调用记录与授权工具不一致');
  return {...data,ok:false,tool:null,reason:row.reason};
}

// Crash recovery is explicit or piggybacks on a new dispatch. No network call is repeated.
// Until the deadline, a pending record still holds the entire worst-case reservation.
export function reconcileExpiredReservations(db:DatabaseSync,p:string,run:string) {
  const apply=()=>db.prepare(`UPDATE agent_provider_calls SET state='failed',reason='interrupted',
    accounting='conservative',charged_tokens=reserved_tokens,finished_at=?
    WHERE project_id=? AND run_id=? AND state='reserved' AND deadline_at<=?`)
    .run(Date.now(),identifier(p),identifier(run),Date.now()).changes;
  return db.isTransaction?apply():withTransaction(db,apply);
}

export function reserve(db:DatabaseSync,i:ProviderInput,provider:Provider,aborted:boolean):Decision|{deadline:number} {
  if (db.isTransaction) stale('必须先提交当前事务，才能持久预留调用预算');
  return reserveChecked(db,i,provider,aborted);
}

// The fixed offline exercise is synchronous and has no network boundary. Its
// local, zero-token choice and task event commit together. The ordinary path
// above still forbids invoking an external or simulated provider in a transaction.
export function localSelection(db:DatabaseSync,input:ProviderInput):Decision {
  if(!db.isTransaction) stale('离线选步与回执必须原子保存。');
  const result=reserveChecked(db,normalized(input),LOCAL_PROVIDER,false);
  if('deadline' in result) stale('本地规则不应产生待结算请求。');
  return result;
}
function reserveChecked(db:DatabaseSync,i:ProviderInput,provider:Provider,aborted:boolean):Decision|{deadline:number} {
  const local=provider.kind==='local';
  const cost=local?0:SIMULATED_LIMITS.reservation;
  const hash=sha(JSON.stringify({input:i,kind:provider.kind,model:local?null:provider.model,
    timeout:local?null:provider.timeoutMs,cost}));
  return withTransaction(db,()=>{
    const {projectId:p,runId:run}=i;
    active(db,p);
    reconcileExpiredReservations(db,p,run);
    const prior=stored(db,i);
    if (prior) {
      if (prior.requestHash!==hash || prior.runId!==run) stale('选步请求标识已绑定其他运行、输入或模型');
      return result(db,i,true);
    }
    const budget=getBudget(db,p,run);
    const entries=db.prepare('SELECT count(*) AS n FROM agent_provider_calls WHERE project_id=? AND run_id=?').get(p,run);
    if (Number(entries?.n)>=256) throw new AppError(429,'VALIDATION_FAILED','本次运行的选步记录已达 256 条');
    const blocked:Reason|null=aborted?'aborted':budget.locked?'locked':
      (!budget.remainingCalls || budget.remainingTokens<cost)?'budget':null;
    const now=Date.now(),deadline=now+(local?0:provider.timeoutMs);
    const pending=!blocked && !local;
    db.prepare(`INSERT INTO agent_provider_calls
      (project_id,run_id,request_id,request_hash,provider,evidence,state,tool,reason,reserved_tokens,
       charged_tokens,accounting,started_at,deadline_at,finished_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,0,?,?,?,?)`)
      .run(p,run,i.requestId,hash,provider.kind,local?'local':'simulated',
        blocked?'blocked':local?'succeeded':'reserved',!blocked && local?i.allowedTools[0]!:null,
        blocked??(pending?'pending':null),blocked?0:cost,pending?'reserved':'none',now,deadline,pending?null:now);
    return pending?{deadline}:result(db,i,false);
  });
}

export function settle(db:DatabaseSync,i:ProviderInput,outcome:Outcome) {
  return withTransaction(db,()=>{
    db.prepare(`UPDATE agent_provider_calls SET state=?,tool=?,reason=?,charged_tokens=?,
      reported_tokens=?,accounting=?,finished_at=?
      WHERE project_id=? AND run_id=? AND request_id=? AND state='reserved'`)
      .run(outcome.tool?'succeeded':'failed',outcome.tool,outcome.reason,outcome.chargedTokens,
        outcome.reportedTokens,outcome.accounting,Date.now(),i.projectId,i.runId,i.requestId);
    return result(db,i,false);
  });
}
