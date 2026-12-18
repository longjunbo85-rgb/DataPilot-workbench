import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import type {TrustedToolCommand,TrustedToolMutation,TrustedToolPlan,TrustedToolPolicy,TrustedToolRun} from '@datapilot/contracts';
import {withReadTransaction,withTransaction} from '../../db/transaction.js';
import {AppError} from '../../errors.js';
import {identifier,invalid,object,stale} from '../etl/engine.js';
import type {EtlDeps} from '../etl/service.js';
import type {DocumentLibrary} from '../knowledge/documents-store.js';
import {bindTrustedTool,invokeTrustedTool,validateTrustedTarget} from './trusted-tool-adapters.js';
import {
  appendStep,checkedOutcome,checkProject,isHash,nextFor,nonceLifetimeMs,planLifetimeMs,prior,readStored,reconcile,
  REVISIONS,savePlan,sha,TRUSTED_POLICY,TRUSTED_TASK_TYPE,type Action,type Command,type Transition
} from './trusted-tool-store.js';

const policies:TrustedToolPolicy[]=[
  {tool:'evidence.read',permission:'project:trusted:evidence:read',effect:'read',label:'打开原始依据'},
  {tool:'impact.read',permission:'project:trusted:impact:read',effect:'read',label:'追溯明确来源'},
  {tool:'metric.group.verify',permission:'project:trusted:group:verify',effect:'write-receipt',label:'单表分组复算'},
  {tool:'metric.pair.verify',permission:'project:trusted:pair:verify',effect:'write-receipt',label:'双表主从复算'},
  {tool:'metric.ratio.verify',permission:'project:trusted:ratio:verify',effect:'write-receipt',label:'双表回款率复算'}
];
export const policyView=()=>({version:TRUSTED_POLICY,provider:'local' as const,tools:policies,
  callLimit:[0,1] as const,tokenLimit:0,automaticDispatch:false});
const command=(action:Action,id:unknown,body:object):Command=>({
  action,requestId:identifier(id),requestHash:sha([TRUSTED_POLICY,action,body])
});
const mutation=(run:TrustedToolRun,replayed=false):TrustedToolMutation=>({run,replayed});
const empty=(state:Transition['state'],generation:number):Transition=>({
  state,generation,calls:0,nonce:null,nonceExpiresAt:null,result:null,block:null
});
function pin(v:unknown) {
  if(!isHash(v))invalid('必须提交此确切计划的完整摘要。');
  return v;
}
function revision(v:unknown) {
  if(typeof v!=='number'||!Number.isSafeInteger(v)||v<1||v>REVISIONS)invalid('请输入确切的计划修订号。');
  return v;
}
function available(plan:TrustedToolPlan){
  if(Date.now()>=Date.parse(plan.expiresAt))stale('此计划已过期，未授权继续。请停止后根据确切依据重新建立计划。');
}

function replay(old:NonNullable<ReturnType<typeof prior>>,action:Action){
  const {run,originalGeneration,originalRevision}=old;
  if(run.generation!==originalGeneration)stale('原请求属于已结束的授权代次，请刷新；不会返回下一代的确认码。');
  if(action==='execute'&&(originalRevision!==run.revision||!(run.state==='completed'||run.state==='blocked')))
    throw reconcile();
  if(action==='prepare'&&originalRevision===run.revision)return mutation(run,true);
  return mutation({...run,nonce:null,nonceExpiresAt:null},true);
}

export function createTrustedRun(d:EtlDeps,docs:DocumentLibrary,p:string,raw:unknown) {
  const c=object(raw,['requestId','target','callLimit']),target=validateTrustedTarget(c.target);
  const limit=c.callLimit;
  if(limit!==0&&limit!==1)invalid('本地为单项受控计划，须明确允许 0 或 1 次工具调用；不允许模型额度。');
  const intent=command('create',c.requestId,{target,callLimit:limit});
  return withTransaction(d.db,()=>{
    checkProject(d,p,true);
    const existing=prior(d,p,intent);
    if(existing)return replay(existing,'create');
    const {fingerprint}=bindTrustedTool(d,docs,p,target);
    if(!isHash(fingerprint))throw reconcile();
    const id=randomUUID(),operationId=randomUUID(),now=Date.now();
    const plan:TrustedToolPlan={toolPolicy:TRUSTED_POLICY,target,scopeHash:fingerprint,operationId,callLimit:limit,
      createdAt:new Date(now).toISOString(),expiresAt:new Date(now+planLifetimeMs).toISOString()};
    const planHash=savePlan(d,p,id,intent,plan,randomUUID());
    return mutation(appendStep(d,p,id,intent,plan,planHash,0,empty('planned',1)));
  });
}
export function listTrustedRuns(d:EtlDeps,p:string,q:unknown) {
  const {offset='0'}=object(q,['offset']);
  if(typeof offset!=='string'||!/^\d{1,4}$/.test(offset))invalid('受控计划分页位置无效。');
  const start=Number(offset);
  return withReadTransaction(d.db,()=>{
    checkProject(d,p);
    const rows=d.db.prepare("SELECT id FROM tasks WHERE project_id=? AND type=? ORDER BY updated_at DESC,id LIMIT 13 OFFSET ?")
      .all(p,TRUSTED_TASK_TYPE,start);
    return {items:rows.slice(0,12).map(r=>readStored(d,p,identifier(r.id),false).run),
      nextOffset:rows.length>12?start+12:null};
  });
}
export function openTrustedRun(d:EtlDeps,p:string,id:string) {
  return withReadTransaction(d.db,()=>{
    checkProject(d,p);
    return {run:readStored(d,p,id).run};
  });
}

function closeOnError(e:unknown):Transition['block']{
  if(e instanceof AppError){
    if(e.statusCode===404||e.statusCode===409)return 'stale';
    if([400,403,413,422,429].includes(e.statusCode))return 'unavailable';
  }
  return 'reconcile';
}
function nonceMatches(a:string,b:string|null) {
  return b!==null&&isHash(b)&&timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
}

export function advanceTrustedRun(d:EtlDeps,docs:DocumentLibrary,p:string,id:string,action:TrustedToolCommand,input:unknown){
  identifier(id);
  const booleans=action==='grant'||action==='execute';
  const b=object(input,['requestId','expectedRev','planHash',...(booleans?['confirm']:[]),...(action==='execute'?['nonce']:[])]);
  if(booleans&&b.confirm!==true)invalid(action==='grant'?'须单独确认授权此项目的确切作用范围。':
    '须另行明确确认这一项只读查询或新增核验回执，不能把授权当作执行确认。');
  const expectedRev=revision(b.expectedRev),planHash=pin(b.planHash);
  const nonce=action==='execute'?typeof b.nonce!=='string'||!isHash(b.nonce)?
    invalid('需要本次计划中当前代次的单次确认码。'):b.nonce:null;
  const intent=command(action,b.requestId,{id,expectedRev,planHash,...(nonce?{nonce}:{})});
  return withTransaction(d.db,()=>{
    checkProject(d,p,true);
    const previous=prior(d,p,intent);
    if(previous){
      if(previous.run.id!==id)stale('请求已用于另一计划。');
      // Returning a ticket is only permitted when replaying the current prepare
      // in this epoch. Other old requests cannot yield a newer confirmation.
      return replay(previous,action);
    }
    const {run,current,privateKey}=readStored(d,p,id);
    if(run.revision!==expectedRev||run.planHash!==planHash)stale('计划摘要或修订已变化。请刷新后重新确认。');
    const {plan}=run,transition=nextFor(run.state,action,run.generation);
    let changed:Transition=empty(transition.state??'completed',transition.generation);
    if(action!=='stop'&&action!=='pause'&&action!=='revoke')available(plan);
    if(action==='grant'){
      if(bindTrustedTool(d,docs,p,plan.target).fingerprint!==plan.scopeHash)
        stale('当前来源已与冻结计划的确切指纹不同，不能授权。');
    }else if(action==='prepare'){
      const expires=new Date(Math.min(Date.parse(plan.expiresAt),Date.now()+nonceLifetimeMs));
      if(+expires-Date.now()<1000)stale('计划即将过期，未签发新的单次确认。');
      changed={...changed,nonce:randomBytes(32).toString('hex'),nonceExpiresAt:expires.toISOString()};
    }else if(action==='execute'){
      const expiration=current.nonceExpiresAt?Date.parse(current.nonceExpiresAt):0;
      if(!nonce||!nonceMatches(nonce,current.nonce)||Date.now()>=expiration)
        stale('单次确认码无效、已撤回或已过期。没有派发工具。');
      if(run.calls>=plan.callLimit){
        changed={...changed,state:'blocked',block:'budget'};
      }else{
        try{
          // A savepoint encloses native receipt + dynamic result validation.
          // No remote provider, filesystem write or await is allowed here.
          d.db.exec('SAVEPOINT trusted_native_dispatch');
        }catch{
          throw reconcile();
        }
        try{
          const result=checkedOutcome(plan,invokeTrustedTool(d,docs,p,plan.target,privateKey,plan.scopeHash));
          d.db.exec('RELEASE SAVEPOINT trusted_native_dispatch');
          changed={...changed,calls:1,result};
        }catch(e){
          try{d.db.exec('ROLLBACK TO SAVEPOINT trusted_native_dispatch; RELEASE SAVEPOINT trusted_native_dispatch');}
          catch{throw reconcile();} // Never commit a blocked state if business rollback was not verified.
          changed={...changed,state:'blocked',calls:1,block:closeOnError(e)};
        }
      }
      // A lease expiring during a long bounded calculation must roll back the
      // whole dispatch and leave the request unexplained, never report success.
      if(Date.now()>=expiration)stale('确认码在提交前已过期，本次工具结果已回滚。请重新授权后再确认。');
    }
    return mutation(appendStep(d,p,id,intent,plan,run.planHash,run.revision,changed));
  });
}
