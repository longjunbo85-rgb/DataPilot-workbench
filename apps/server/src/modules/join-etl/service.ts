import { randomBytes, randomUUID } from 'node:crypto';
import { AppError } from '../../errors.js';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { ETL_LIMITS, identifier, invalid, object, sha, stale } from '../etl/engine.js';
import { Publication } from '../etl/publish.js';
import type { EtlDeps } from '../etl/service.js';
import { canceled } from '../multi-pilot/executor.js';
import { calculate, readSpec, revalidate, type Computation } from './plan.js';
import { log, publish, receipt, record, save, show, task, type Attempt } from './repository.js';

function changed():never { stale('签认、字段、输入版本或完整 SQL 结果已变化，请重新保存并核对'); }
function stopped(signal:AbortSignal) {if (signal.aborted) throw canceled();}

export async function previewJoin(d:EtlDeps,p:string,input:unknown,signal:AbortSignal,taskId?:string) {
  const saved=taskId!==undefined ? withReadTransaction(d.db,()=>task(d,p,taskId)) : null;
  if (saved) object(input===undefined?{}:input,[]);
  const {spec,expectedFingerprint}=saved ?
    {spec:saved.plan.spec,expectedFingerprint:saved.plan.fingerprint} : readSpec(input);
  const c=await calculate(d,p,spec,signal,expectedFingerprint);
  return withTransaction(d.db,()=>{
    stopped(signal);
    revalidate(d,p,c.plan);
    const t=saved ? task(d,p,saved.id) : save(d,p,c);
    if (t.planHash!==c.planHash) changed();
    const previewHash=randomBytes(32).toString('hex');
    const expiresAt=new Date(Date.now()+ETL_LIMITS.confirmationMinutes*60_000).toISOString();
    d.db.prepare('INSERT INTO etl_previews(project_id,task_id,token_hash,result_hash,expires_at) '+
      'VALUES(?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET token_hash=excluded.token_hash,'+
      'result_hash=excluded.result_hash,expires_at=excluded.expires_at')
      .run(p,t.id,sha(previewHash),c.output.resultHash,expiresAt);
    return {task:show(t),mode:'preview',previewHash,expiresAt,executionId:c.executionId,
      ...c.output,truncated:false,requiresImpactAcknowledgment:!!c.plan.impacts.length};
  });
}

function confirmation(p:string,id:string,body:unknown):Attempt {
  const b=object(body,['confirm','previewHash','requestId','acceptedImpact']);
  if (b.confirm!==true || typeof b.previewHash!=='string' || !/^[0-9a-f]{64}$/.test(b.previewHash) ||
      (b.acceptedImpact!==undefined && typeof b.acceptedImpact!=='boolean')) {
    invalid('请先预览完整结果，再确认正式生成新资产');
  }
  return {id:randomUUID(),projectId:p,taskId:identifier(id),requestId:identifier(b.requestId),
    tokenHash:sha(b.previewHash),startedAt:new Date().toISOString(),acceptedImpact:b.acceptedImpact===true};
}

function gate(d:EtlDeps,a:Attempt) {
  const t=task(d,a.projectId,a.taskId);
  const old=d.db.prepare('SELECT id,task_id,token_hash,status,error_message FROM etl_attempts '+
    'WHERE project_id=? AND request_id=?').get(a.projectId,a.requestId);
  if (old) {
    if (old.task_id!==a.taskId || old.token_hash!==a.tokenHash) stale('本次执行标识已用于其他任务或预览');
    if (old.status==='failed') stale(String(old.error_message));
    return {t,prior:receipt(d,t,String(old.id),true)};
  }
  const live=d.db.prepare('SELECT expires_at,result_hash FROM etl_previews WHERE project_id=? AND task_id=? AND token_hash=?')
    .get(a.projectId,a.taskId,a.tokenHash);
  if (!live || String(live.expires_at)<=new Date().toISOString() || live.result_hash!==t.plan.resultHash) {
    stale('预览已过期、已使用或内容不一致，请重新预览');
  }
  if (t.plan.impacts.length && !a.acceptedImpact) {
    stale('预览包含重复、未匹配或被筛除的记录，请先核对影响并明确接受');
  }
  return {t,prior:null};
}

function sanitized(error:unknown) {
  return error instanceof AppError && error.statusCode<500 ? error :
    new AppError(500,'STORAGE_UNAVAILABLE','双表执行或产物校验失败，本次未发布');
}

/** Two gates around the worker allow concurrent API calls, but never duplicate
 * publication. Token consumption, success receipt and both edges share one commit. */
export async function executeJoin(d:EtlDeps,p:string,id:string,body:unknown,signal:AbortSignal) {
  const a=confirmation(p,id,body);
  const initial=withReadTransaction(d.db,()=>gate(d,a));
  if (initial.prior) return initial.prior;
  const plan=initial.t.plan;
  const pub=new Publication(d,p);
  let computation:Computation|undefined;
  let failure:AppError|undefined;
  try {
    computation=await calculate(d,p,plan.spec,signal,plan.fingerprint);
  } catch (e) { failure=sanitized(e); }

  const commit=()=>{
    const current=gate(d,a);
    if (current.prior) return current.prior;
    const consumed=d.db.prepare('DELETE FROM etl_previews WHERE project_id=? AND task_id=? AND token_hash=?')
      .run(p,a.taskId,a.tokenHash);
    if (consumed.changes!==1) changed();
    const c=computation;
    try {
      return withTransaction(d.db,()=>{
        stopped(signal);
        if (failure) throw failure;
        if (!c || c.planHash!==current.t.planHash || c.planHash!==initial.t.planHash ||
            c.output.resultHash!==plan.resultHash) changed();
        revalidate(d,p,c.plan);
        publish(d,a,c,pub);
        revalidate(d,p,c.plan);
        return receipt(d,current.t,a.id,false);
      });
    } catch (error) {
      if (!d.db.isTransaction) throw error;
      pub.rollback();
      const safe=sanitized(error);
      record(d,a,c?.output.inputRows??null,null,safe.message);
      log(d,p,id,'etl.join.failed',{attemptId:a.id,code:safe.code});
      return safe;
    }
  };
  let result:ReturnType<typeof commit>;
  try { result=withTransaction(d.db,commit); }
  catch (error) {
    if (!d.db.isTransaction) withTransaction(d.db,()=>pub.rollback());
    throw error;
  }
  if (result instanceof AppError) throw result;
  return result;
}
