import {
  MODEL_LAB_LIMITS as limits, isModelLabCase, isModelLabProvider, isIsoUtcDateTime,
  type ModelLabCase, type ModelLabProfile, type ModelLabReceipt, type ModelLabSpec, type ModelLabStep,
  type ModelLabView
} from '@datapilot/contracts';
import { LOCAL_ACTOR_ID, MODEL_LAB_CONFIG_KEY } from '../../constants.js';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, requireProject, sha, stale } from '../etl/engine.js';
import type { AgentDeps } from '../local-agent/model.js';
import { runModelLab } from '../agent-provider/offline-probe.js';
import { SIMULATED_LIMITS } from '../agent-provider/index.js';

const maxRevision=1_000_000_000;
const settingsPath='$.'+MODEL_LAB_CONFIG_KEY;
const specKeys=['kind','timeoutMs','callLimit','tokenLimit'];
const configKeys=['revision','profiles','selectedId','last'];
type Config={revision:number;profiles:ModelLabProfile[];selectedId:string|null;last:null|{id:string;hash:string}};
type Command={expectedRevision:number;requestId:string};
type TestCommand=Command & {profileId:string;case:ModelLabCase;confirmSimulation:true};
const empty=():Config=>({revision:0,profiles:[],selectedId:null,last:null});
const integer=(v:unknown,min:number,max:number):v is number=>typeof v==='number' && Number.isSafeInteger(v) && v>=min && v<=max;
const oneOf=<T extends string>(v:unknown,options:readonly T[]):v is T=>options.some(k=>k===v);
function number(v:unknown,min:number,max:number) {
  if(!integer(v,min,max)) invalid('请填写范围内的整数设置');
  return v;
}
function spec(v:Record<string,unknown>):ModelLabSpec {
  if(!isModelLabProvider(v.kind)) invalid('请选择内置的模拟协议');
  return {kind:v.kind,timeoutMs:number(v.timeoutMs,limits.timeoutMin,limits.timeoutMax),
    callLimit:number(v.callLimit,1,limits.callMax),tokenLimit:number(v.tokenLimit,0,limits.tokenMax)};
}
function header(v:Record<string,unknown>):Command {
  return {expectedRevision:number(v.expectedRevision,0,maxRevision),requestId:identifier(v.requestId)};
}

function step(v:unknown,index:number):ModelLabStep {
  const q=object(v,['attempt','result','reason','accounting','tokens','attempted']);
  const {result,reason,accounting,attempted}=q;
  const tokens=number(q.tokens,0,limits.reservation);
  if(q.attempt!==index || !oneOf(result,['accepted','blocked','rejected'] as const) ||
    !(reason===null || oneOf(reason,['budget','timeout','illegal-tool','protocol'] as const)) ||
    !oneOf(accounting,['none','measured','reserved'] as const) || typeof attempted!=='boolean' ||
    (result==='accepted' && (!attempted || reason!==null || accounting!=='measured' || tokens===0)) ||
    (result==='blocked' && (attempted || reason!=='budget' || tokens!==0 || accounting!=='none')) ||
    (result==='rejected' && (!attempted || reason===null || reason==='budget' ||
      accounting!=='reserved' || tokens!==limits.reservation))) invalid('模拟明细不完整');
  return {attempt:index,result,reason,accounting,tokens,attempted};
}

/** Decode stored evidence and validate new receipts with the same whitelist.
 * The test report is not a billing ledger, credential store or execution permission. */
function receipt(v:unknown,p:Omit<ModelLabProfile,'lastTest'>):ModelLabReceipt {
  const r=object(v,['case','at','profileVersion','kind','evidence','status','transport','executedTools','realCalls',
    'usedTokens','usedCalls','transportCalls','steps']);
  const {case:mode,at,status}=r;
  const transport=p.kind==='ollama'?'loopback-fixture':'in-process-fixture';
  if(!isModelLabCase(mode) || typeof at!=='string' || !isIsoUtcDateTime(at) ||
    !oneOf(status,['passed','timeout','budget','illegal-tool','protocol'] as const) ||
    r.kind!==p.kind || r.profileVersion!==p.version || r.evidence!=='simulated' || r.transport!==transport ||
    r.executedTools!==0 || r.realCalls!==0 || !Array.isArray(r.steps) || !r.steps.length ||
    r.steps.length>(mode==='normal'?p.callLimit+1:1)) invalid('模拟回执不完整');
  const steps=r.steps.map((s,i)=>step(s,i+1));
  const last=steps.at(-1)!;
  const usedTokens=steps.reduce((n,s)=>n+s.tokens,0);
  const usedCalls=steps.filter(s=>s.attempted).length;
  const derived=last.reason===null || (steps.length>1 && last.reason==='budget')?'passed':last.reason;
  if (steps.slice(0,-1).some(s=>s.result!=='accepted') || status!==derived || usedCalls>p.callLimit ||
      usedTokens>p.tokenLimit || usedTokens!==r.usedTokens || usedCalls!==r.usedCalls ||
      !integer(r.transportCalls,0,usedCalls) ||
      ((status==='passed' || status==='illegal-tool') && r.transportCalls!==usedCalls)) invalid('模拟回执与预算不符');
  return {case:mode,at,profileVersion:p.version,kind:p.kind,evidence:'simulated',status,transport,
    executedTools:0,realCalls:0,usedTokens,usedCalls,transportCalls:r.transportCalls,steps};
}

function profile(v:unknown):ModelLabProfile {
  const p=object(v,['id','number','version','lastTest',...specKeys]);
  const clean={id:identifier(p.id),number:number(p.number,1,maxRevision),
    version:number(p.version,1,maxRevision),...spec(p)};
  return {...clean,lastTest:p.lastTest===null?null:receipt(p.lastTest,clean)};
}
function validated(v:unknown):Config {
  const data=object(v,configKeys);
  const revision=number(data.revision,0,maxRevision);
  if(!Array.isArray(data.profiles) || data.profiles.length>limits.profiles) invalid('模拟预设条数不符');
  const profiles=data.profiles.map(profile);
  if(new Set(profiles.map(p=>p.id)).size!==profiles.length || new Set(profiles.map(p=>p.number)).size!==profiles.length ||
    profiles.some(p=>p.number>revision || p.version>revision)) invalid('模拟预设标识不符');
  const selectedId=data.selectedId===null?null:identifier(data.selectedId);
  if(selectedId!==null && !profiles.some(p=>p.id===selectedId)) invalid('模拟预设选项不存在');
  const last=data.last===null?null:object(data.last,['id','hash']);
  if(last && !(typeof last.hash==='string' && /^[a-f0-9]{64}$/.test(last.hash))) invalid('模型设置请求指纹无效');
  return {revision,profiles,selectedId,last:last?{id:identifier(last.id),hash:String(last.hash)}:null};
}

function load(d:AgentDeps,p:string) {
  requireProject(d,p);
  const row=d.db.prepare('SELECT json_type(config,?) AS type,json_extract(config,?) AS state FROM projects WHERE id=?')
    .get(settingsPath,settingsPath,p);
  if(row?.type===null) return empty();
  try {
    if(!row || row.type!=='object' || typeof row.state!=='string' || Buffer.byteLength(row.state,'utf8')>24_000) throw Error();
    return validated(JSON.parse(row.state));
  } catch { stale('模型预演设置无法读取，项目核对仍使用本地规则'); }
}
const view=(p:string,c:Config):ModelLabView=>({projectId:p,revision:c.revision,selectedId:c.selectedId,profiles:c.profiles,
  execution:'local-rules',liveModel:false});
const response=(p:string,c:Config,replayed:boolean)=>({settings:view(p,c),replayed});

export function readModelLab(d:AgentDeps,p:string) {
  return withReadTransaction(d.db,()=>view(p,load(d,p)));
}

function found(s:Config,id:string) {
  const value=s.profiles.find(v=>v.id===id);
  if(!value) throw new AppError(404,'ROUTE_NOT_FOUND','本项目没有该模型预设');
  return value;
}
function check(s:Config,cmd:Command,hash:string) {
  if(s.last?.id===cmd.requestId) {
    if(s.last.hash!==hash) stale('同一操作标识不可用于不同模型设置');
    return true;
  }
  if(s.revision!==cmd.expectedRevision) throw new AppError(409,'REVISION_CONFLICT','模型预演设置已变化，请先刷新');
  if(s.revision>=maxRevision) stale('模型预演记录已到维护上限，未保存更改');
  return false;
}

// Synchronous transactions only. JSON value is reconstructed, never a patch
// from the client. Project metadata revision stays unchanged and rules can
// keep their existing stable scope. The internal state is not imported/exported.
function commit(d:AgentDeps,p:string,next:Config,c:Command,hash:string,meta:Record<string,unknown>,tested=false,passed=true) {
  const changed=validated({...next,revision:next.revision+1,last:{id:c.requestId,hash}});
  const saved=d.db.prepare("UPDATE projects SET config=json_set(config,?,json(?)) WHERE id=? AND status='active'")
    .run(settingsPath,JSON.stringify(changed),p);
  if(saved.changes!==1) stale('项目状态已改变，未保存模型预演结果');
  const action=tested?'agent.lab.checked':'agent.lab.configured';
  const safe={localOnly:true,simulateOnly:true,revision:changed.revision,...meta};
  d.events.append({projectId:p,taskId:null,type:action,safePayload:safe});
  d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:p,action,outcome:passed?'success':'denied',safeMetadata:safe});
  return response(p,changed,false);
}

export function mutateModelLab(d:AgentDeps,p:string,body:unknown) {
  const b=object(body,['action','expectedRevision','requestId','profileId','confirm',...specKeys]);
  const c=header(b);
  if(!oneOf(b.action,['create','edit','remove','select'] as const)) invalid('请选择模型预演的设置操作');
  const action=b.action;
  const edit=action==='create' || action==='edit';
  const keys=['action','expectedRevision','requestId',...(action==='create'?[]:['profileId']),
    ...(edit?specKeys:action==='remove'?['confirm']:[])];
  object(body,keys);
  if(action==='remove' && b.confirm!==true) invalid('删除模拟预设前须确认');
  const profileId=action==='create'?c.requestId:action==='select' && b.profileId===null?null:identifier(b.profileId);
  const settings=edit?spec(b):null;
  const hash=sha(JSON.stringify({p,c,action,profileId,settings}));
  return withTransaction(d.db,()=>{
    const current=load(d,p);
    if(check(current,c,hash)) return response(p,current,true);
    const present=action!=='create' && profileId?found(current,profileId):null;
    if(action==='create') {
      if(current.profiles.length>=limits.profiles) invalid('每个项目最多 6 份模拟预设');
      if(current.profiles.some(x=>x.id===profileId)) stale('此预设已存在，未重复创建');
      const item={id:c.requestId,number:current.revision+1,version:1,...settings!,lastTest:null};
      current.profiles.push(item);
    } else if(action==='edit' && present) {
      current.profiles=current.profiles.map(x=>x.id!==profileId?x:{...x,...settings!,version:x.version+1,lastTest:null});
    } else if(action==='remove') {
      current.profiles=current.profiles.filter(x=>x.id!==profileId);
      if(current.selectedId===profileId) current.selectedId=null;
    } else if(action==='select') current.selectedId=profileId;
    return commit(d,p,current,c,hash,{operation:action,profileId,kind:settings?.kind??present?.kind??null});
  });
}

export function modelLabTest(d:AgentDeps) {
  // All fake traffic is bounded and serial per app instance. Settings may
  // change while waiting, but then the old receipt can never be applied.
  let inFlight=false;
  return async (p:string,body:unknown)=>{
    const b=object(body,['expectedRevision','requestId','profileId','case','confirmSimulation']);
    if(b.confirmSimulation!==true || !isModelLabCase(b.case)) invalid('请明确选择并确认一次离线验证');
    const c:TestCommand={...header(b),profileId:identifier(b.profileId),case:b.case,confirmSimulation:true};
    const hash=sha(JSON.stringify({p,action:'check',c}));
    const start=withReadTransaction(d.db,()=>{
      const state=load(d,p);
      if(check(state,c,hash)) return {replay:response(p,state,true)};
      const chosen=found(state,c.profileId);
      if(chosen.id!==state.selectedId) stale('当前未选用此预设，请先选择预演目标');
      return {chosen};
    });
    if(start.replay) return start.replay;
    if(inFlight) throw new AppError(429,'VALIDATION_FAILED','已有模拟验证在运行，请稍后查看');
    inFlight=true;
    try {
      if(SIMULATED_LIMITS.reservation!==limits.reservation) throw Error('Reservation mismatch');
      const output=receipt({...await runModelLab(start.chosen,c.case),profileVersion:start.chosen.version,
        at:new Date().toISOString()},start.chosen);
      return withTransaction(d.db,()=>{
        const current=load(d,p);
        if(check(current,c,hash)) return response(p,current,true);
        const selected=found(current,c.profileId);
        if(selected.id!==current.selectedId || selected.version!==start.chosen.version) stale('模型预设已修改，未保存旧结果');
        selected.lastTest=output;
        return commit(d,p,current,c,hash,{profileId:selected.id,kind:output.kind,status:output.status,
          simulatedTokens:output.usedTokens,simulatedCalls:output.usedCalls},true,output.status==='passed');
      });
    } finally { inFlight=false; }
  };
}
