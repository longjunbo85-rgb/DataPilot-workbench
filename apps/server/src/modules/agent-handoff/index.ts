import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, stale } from '../etl/engine.js';

export type LeaseAction='pause'|'resume'|'revoke'|'grant'|'stop';
export interface Lease {
  projectId:string;
  runId:string;
  generation:number;
  /** Current tasks.expected_version, NOT the revision at the last grant. */
  revision:number;
  paused:boolean;
  granted:boolean;
  stopped:boolean;
  /** Local read-only grant, not approval to issue commands or execute a tool. */
  canDispatch:boolean;
}
export interface LeaseCommand {
  requestId:string;
  action:LeaseAction;
  generation:number;
  revision:number;
}
interface Row {
  status:string; state:string; revision:number;
  generation:number|null; basis:number|null; action:LeaseAction|'init'|null;
  paused:number|null; granted:number|null; stopped:number|null;
}
const TYPE='agent.control.read.v1';
const active=new Set(['draft','queued','approval']);
function revisionConflict():never {
  throw new AppError(409,'REVISION_CONFLICT','协作授权或运行版本已变化，请重新查看当前步骤');
}
function positive(n:unknown):number {
  if (typeof n!=='number' || !Number.isSafeInteger(n) || n<1) invalid('协作授权及运行版本必须为正整数');
  return n;
}
function readCommand(value:unknown):LeaseCommand {
  const v=object(value,['requestId','action','generation','revision']);
  const {action}=v;
  if (action!=='pause' && action!=='resume' && action!=='revoke' && action!=='grant' && action!=='stop') {
    invalid('不支持此协作操作');
  }
  return {requestId:identifier(v.requestId),action,generation:positive(v.generation),revision:positive(v.revision)};
}

/** One read snapshot even outside a transaction. Never attach to a T7 run,
 * another project's task, an archived project or an arbitrary ETL job. */
function snapshot(db:DatabaseSync,p:string,id:string):Row {
  const row=db.prepare(`SELECT p.status,t.state,t.expected_version AS revision,
    l.generation,l.revision AS basis,l.action,l.paused,l.granted,l.stopped
    FROM tasks t JOIN projects p ON p.id=t.project_id
    LEFT JOIN agent_handoff_current l ON l.project_id=t.project_id AND l.run_id=t.id
    WHERE t.project_id=? AND t.id=? AND t.type=?`)
    .get(identifier(p),identifier(id),TYPE) as unknown as Row|undefined;
  if (!row) throw new AppError(404,'ROUTE_NOT_FOUND','当前项目没有该受控运行');
  if (row.status!=='active') throw new AppError(409,'PROJECT_ARCHIVED','归档项目不可协作');
  return row;
}
function decode(p:string,id:string,r:Row):Lease {
  if (r.generation===null || r.basis===null || r.basis>r.revision || !Number.isSafeInteger(r.revision)) {
    stale('本地只读授权记录缺失或不一致');
  }
  const paused=r.paused===1,granted=r.granted===1,stopped=r.stopped===1;
  // No dispatch between recording the grant and committing the controller's
  // state transition. Resume alone never grants permission to run a tool.
  const canDispatch=granted && !paused && !stopped && active.has(r.state) &&
    r.revision>=1 && (r.action==='init' || r.revision>r.basis);
  return {projectId:p,runId:id,generation:r.generation,revision:r.revision,paused,granted,stopped,canDispatch};
}
export function readLease(db:DatabaseSync,p:string,id:string):Lease {
  return decode(p,id,snapshot(db,p,id));
}
function append(db:DatabaseSync,p:string,id:string,generation:number,revision:number,
  action:LeaseAction|'init',requestId:string|null) {
  const paused=action==='pause' || action==='revoke' || action==='grant';
  const granted=action!=='revoke' && action!=='stop';
  db.prepare(`INSERT INTO agent_handoff_leases
    (project_id,run_id,generation,request_id,action,revision,paused,granted,stopped,occurred_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(p,id,generation,requestId,action,revision,
      +paused,+granted,+(action==='stop'),new Date().toISOString());
  return readLease(db,p,id);
}

/** Only the creation path for an explicitly requested read-only run may
 * initialize it. Replays do not regrant, unpause, or reset a terminal run. */
export function ensureLease(db:DatabaseSync,p:string,id:string):Lease {
  return withTransaction(db,()=>{
    const r=snapshot(db,p,id);
    if (r.generation!==null) return decode(p,id,r);
    if (r.state!=='draft' || (r.revision!==0 && r.revision!==1)) revisionConflict();
    return append(db,p,id,1,r.revision,'init',null);
  });
}

/** Called BEFORE the controller advances tasks.expected_version. The caller
 * commits this transition, the task CAS, its event and audit in one transaction.
 * A duplicate request observes the live lease; it never revives an old epoch. */
export function changeLease(db:DatabaseSync,p:string,id:string,input:LeaseCommand):{lease:Lease;replayed:boolean} {
  if (!db.isTransaction) stale('须在同一事务中变更授权、运行状态与审计记录');
  const c=readCommand(input);
  const r=snapshot(db,p,id);
  const current=decode(p,id,r);
  const old=db.prepare(`SELECT run_id AS runId,action,generation,revision FROM agent_handoff_leases
    WHERE project_id=? AND request_id=?`).get(p,c.requestId);
  if (old) {
    if (old.runId!==id || old.action!==c.action || old.generation!==c.generation+1 ||
        old.revision!==c.revision) stale('协作请求标识已用于其他命令');
    return {lease:current,replayed:true};
  }
  if (current.revision!==c.revision || current.generation!==c.generation || current.stopped ||
      (r.action!=='init' && r.basis===current.revision) ||
      (!active.has(r.state) && r.state!=='paused') ||
      (r.state==='paused')!==current.paused) revisionConflict();
  switch (c.action) {
    case 'pause': if (!current.canDispatch) revisionConflict(); break;
    case 'resume': if (!current.paused || !current.granted) revisionConflict(); break;
    case 'revoke': if (!current.granted) revisionConflict(); break;
    case 'grant': if (!current.paused || current.granted) revisionConflict(); break;
    case 'stop': break;
  }
  const lease=append(db,p,id,positive(current.generation+1),c.revision,c.action,c.requestId);
  return {lease,replayed:false};
}

/** A generation/revision fence, NOT a bearer token. Obtain the pins from the
 * persisted command or suggestion, not just the request body. Validate the
 * proposal id, tool, budget, confirmation and one-time step in the caller.
 * Do not await between this check, the local read, and its receipt. */
export function assertDispatch(db:DatabaseSync,p:string,id:string,generation:number,revision:number):Lease {
  if (!db.isTransaction) stale('派发前须在执行事务中核验只读授权');
  // Acquire the writer lock even if a caller used BEGIN DEFERRED. In WAL mode
  // this fails on a stale read snapshot; WHERE 0 writes no rows or audit events.
  db.prepare('UPDATE agent_handoff_leases SET generation=generation WHERE 0').run();
  const lease=readLease(db,p,id);
  if (lease.generation!==positive(generation) || lease.revision!==positive(revision)) revisionConflict();
  if (!lease.canDispatch) stale('已暂停、已撤回授权或运行已结束，禁止派发');
  return lease;
}
