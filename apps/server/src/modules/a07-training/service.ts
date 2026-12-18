import {randomUUID} from 'node:crypto';
import {A07_ACTIONS,type A07Action,type A07Comparison,type A07LearnerSubmit,type A07LearnerView,type A07Phase,type A07State} from '@datapilot/contracts';
import {LOCAL_ACTOR_ID as actor,LOCAL_WORKSPACE_ID} from '../../constants.js';
import {withReadTransaction,withTransaction} from '../../db/transaction.js';
import {AppError} from '../../errors.js';
import {identifier,invalid,object,stale} from '../etl/engine.js';
import type {ProjectService} from '../projects/service.js';
import {digest} from '../connector-lab/fixture.js';
import {a07Material,manifestHash} from './fixture.js';
import {learnerCommand,learnerLimit,learnerQuery,markLearner,progress,readLearner,storeLearner} from './learner.js';
import {compare,executeClean,importRaw,previewClean,readClean,readImport,seal,signInputs,validatedEvidence,
  type A07Final,type Pipes} from './pipeline.js';

const ns='a07-training-v1:',knownLearnerNs='a07-learner-v1:',eventType='training.a07.checkpoint.v1',learnerCheckpoint='training.a07.learner-checkpoint.v1';
const maxLog=10,hex=/^[a-f0-9]{64}$/;
type Do=A07Action|'recover';
type Saved=A07State & {batchId:string|null;stored:A07Final|null;learningMode?:'learner'};
type Body={revision:number;phase:A07Phase;requestId:string;commandHash:string;at:string;previous:string|null;
  fixtureHash:string;patch:Partial<Pick<Saved,'raw'|'batchId'|'preview'|'clean'|'signed'|'stored'|'problem'|'learningMode'>>};
type Entry=Body & {hash:string};
type History={state:Saved;steps:Entry[]};
type D=Pipes & {projectService:ProjectService};
const allowed:Record<A07Phase,readonly A07Phase[]>={
  start:['importing'],importing:['imported','blocked'],imported:['previewed'],previewed:['cleaning'],
  cleaning:['cleaned','blocked'],cleaned:['signed'],signed:['completed'],completed:[],blocked:[]
};
const required:Record<Do,A07Phase>={
  import:'start',preview:'imported',clean:'previewed',sign:'cleaned',seal:'signed',recover:'importing'
};
const gone=()=>new AppError(404,'PROJECT_NOT_FOUND','未找到 A07 独立合成项目；不会使用其他项目替代。');
const conflict=(what:string)=>new AppError(409,'REVISION_CONFLICT',what);
function command(raw:unknown){
  const b=object(raw,['requestId','revision','action','confirm','unit','comparisonHash']);
  const id=identifier(b.requestId),action=b.action as Do;
  if((!A07_ACTIONS.includes(action as A07Action)&&action!=='recover')||b.confirm!==true||
    typeof b.revision!=='number'||!Number.isInteger(b.revision)||b.revision<1||b.revision>maxLog)
    return invalid('请先核对当前步骤，再明确确认本机合成操作。');
  if(action==='sign'){
    if(b.unit!=='元'&&b.unit!=='万元')return invalid('请选择样例字典规定的金额单位。');
  }else if(b.unit!==undefined)return invalid('当前步骤不接收金额单位。');
  if(action==='seal'){
    if(typeof b.comparisonHash!=='string'||!hex.test(b.comparisonHash))return invalid('先看两期实际核验再留存。');
  }else if(b.comparisonHash!==undefined)return invalid('当前步骤不接收核验摘要。');
  return {requestId:id,revision:b.revision,action,unit:b.unit,comparisonHash:b.comparisonHash,
    commandHash:digest([id,b.revision,action,b.unit??null,b.comparisonHash??null])};
}
function blank(p:string):Saved {
  return {projectId:p,revision:0,phase:'start',at:'',raw:null,batchId:null,preview:null,clean:null,
    signed:null,stored:null,evidence:null,problem:null};
}


export class A07Training {
  constructor(private readonly d:D){}
  material(){return a07Material(this.d.bundleRoot).material;}
  fixture(raw:unknown){
    if(typeof raw!=='string')return invalid('请从 A07 素材列表选择固定文件。');
    const found=a07Material(this.d.bundleRoot).files.find(x=>x.meta.name===raw);
    if(!found)throw new AppError(404,'ROUTE_NOT_FOUND','没有该 A07 素材。');
    return found;
  }
  private read(value:unknown,write=false):History {
    const p=identifier(value),project=this.d.projects.findById(p);
    if(!project||project.directoryName!=='project-'+p||project.restoredFromBackupId!==null)throw gone();
    if(write&&project.status!=='active')throw new AppError(409,'PROJECT_ARCHIVED','归档练习只能回看，不能推进。');
    const rows=this.d.db.prepare('SELECT type,safe_payload AS payload FROM project_events WHERE project_id=? AND type IN (?,?) ORDER BY cursor LIMIT ?')
      .all(p,eventType,learnerCheckpoint,maxLog+1);
    if(!rows.length)throw gone();
    if(rows.length>maxLog)return stale('A07 保存点数量异常，已拒绝继续。');
    const state:Saved=blank(p),steps:Entry[]=[];
    for(const [i,r] of rows.entries()){
      const t=JSON.parse(String(r.payload)) as Entry,{hash,...b}=t;
      const wantsLearner=i===0?b.patch.learningMode==='learner':state.learningMode==='learner';
      if(r.type!==(wantsLearner?learnerCheckpoint:eventType)||i>0&&b.patch.learningMode!==undefined||
        !hex.test(hash)||!hex.test(b.commandHash)||!Number.isFinite(Date.parse(b.at))||
        digest([p,b])!==hash||b.revision!==i+1||b.previous!==(steps.at(-1)?.hash??null)||
        b.fixtureHash!==manifestHash||(i===0?b.phase!=='start':!allowed[state.phase].includes(b.phase)))return stale('A07 已保存步骤校验失败。');
      identifier(b.requestId);
      Object.assign(state,b.patch,{revision:b.revision,phase:b.phase,at:b.at});
      steps.push(t);
    }
    const key=state.learningMode==='learner'?knownLearnerNs:ns;
    if(this.d.projects.findByIdempotencyKey(key+steps[0]!.requestId)?.id!==p)throw gone();
    if(state.phase==='completed'){
      if(!state.stored)return stale('A07 回执缺失。');
      state.evidence=validatedEvidence(this.d,p,state.stored);
    }
    return {state,steps};
  }
  private append(h:History,requestId:string,commandHash:string,phase:A07Phase,patch:Body['patch']={}){
    // Only typed summaries, artifact identifiers and anonymous results, no raw student content or runtime paths.
    const p=h.state.projectId,b:Body={revision:h.state.revision+1,phase,requestId,commandHash,at:new Date().toISOString(),
      previous:h.steps.at(-1)?.hash??null,fixtureHash:manifestHash,patch};
    if(h.state.revision>=maxLog||h.state.revision>0&&!allowed[h.state.phase].includes(phase))return stale('不能越过 A07 保存点。');
    const journal={...b,hash:digest([p,b])};
    const topic=(h.state.learningMode??patch.learningMode)==='learner'?learnerCheckpoint:eventType;
    this.d.events.append({projectId:p,taskId:null,type:topic,safePayload:journal});
    this.d.audit.append({projectId:p,actorId:actor,subject:'training.a07:'+p,action:'training.a07.'+phase,
      outcome:phase==='blocked'?'denied':'success',safeMetadata:{revision:b.revision,fixtureHash:manifestHash,stepHash:journal.hash}});
  }

  recent(){
    return withReadTransaction(this.d.db,()=>{
      const rows=this.d.db.prepare("SELECT p.id FROM projects p WHERE (p.idempotency_key LIKE ? OR p.idempotency_key LIKE ?) AND EXISTS(SELECT 1 FROM project_events e WHERE e.project_id=p.id AND e.type IN (?,?)) ORDER BY p.created_at DESC,p.id DESC LIMIT 8")
        .all(ns+'%',knownLearnerNs+'%',eventType,learnerCheckpoint);
      return rows.map(x=>{const s=this.read(x.id).state;return {projectId:s.projectId,phase:s.phase,at:s.at};});
    });
  }
  view(id:unknown){return withReadTransaction(this.d.db,()=>this.mapped(this.read(id)));}
  private attempts(h:History){
    return h.state.learningMode==='learner'?readLearner(this.d,h.state.projectId):[];
  }
  private mapped(h:History):A07State{
    const {stored:_,batchId:__,learningMode,...out}=h.state;
    return learningMode==='learner'?{...out,learner:progress(this.attempts(h))}:out;
  }
  private basis(h:History){
    const s=h.state;
    if(s.phase!=='signed'||!s.raw||!s.clean||!s.signed)return conflictOrThrow('先核对清洗结果，签认字典与关系。');
    const checked=compare(this.d,s.projectId,s.raw,s.clean,s.signed);
    return {checked,asset:s.clean.asset,basisSha256:digest([manifestHash,h.steps.at(-1)?.hash,s.signed.hash,
      s.clean.asset.contentHash,checked.comparison.comparisonHash])};
  }
  learnerView(id:unknown):A07LearnerView {
    return withReadTransaction(this.d.db,()=>{
      const h=this.read(id);
      if(h.state.learningMode!=='learner')return conflictOrThrow('这个实训是指导路线，没有学员提交。');
      const records=this.attempts(h);
      return {projectId:h.state.projectId,progress:progress(records),attempts:records.map(x=>x.attempt)};
    });
  }
  learnerSummary(id:unknown){
    return withReadTransaction(this.d.db,()=>{
      const h=this.read(id);
      if(h.state.learningMode!=='learner')return conflictOrThrow('这个实训没有学员提交摘要。');
      const records=this.attempts(h);
      if(!records.length)return conflictOrThrow('先提交 SQL 和预测结果，再导出匿名摘要。');
      const body={format:'datapilot.a07.learner-summary.v1',synthetic:true,fixtureHash:manifestHash,
        attempts:records.map(({pointer:{header}})=>({sequence:header.sequence,passed:header.passed,code:header.code,attemptSha256:header.attemptSha256}))};
      return {...body,summarySha256:digest(body)};
    });
  }
  private prepareLearner(h:History,c:ReturnType<typeof learnerCommand>){
    const p=h.state.projectId;
    if(h.state.learningMode!=='learner')return conflictOrThrow('该项目不是先提交路线；请新建先提交实训。');
    const records=this.attempts(h),prior=records.find(x=>x.pointer.requestId===c.requestId);
    if(prior){
      if(prior.pointer.commandHash!==c.commandHash)throw new AppError(409,'IDEMPOTENCY_KEY_REUSED','本编号已用于另一份原样提交。');
      return {replay:{projectId:p,progress:progress(records),attempt:prior.attempt,replayed:true} satisfies A07LearnerSubmit};
    }
    if(c.revision!==h.state.revision||c.attemptCount!==records.length||h.state.phase!=='signed')
      return conflictOrThrow('签认或提交序号已变化。请先读取保存点，不会覆盖旧提交。');
    if(records.length>=learnerLimit||records.at(-1)?.pointer.header.passed)
      return conflictOrThrow('本次练习的提交已经锁定。可回看或新建独立练习。');
    const basis=this.basis(h);
    if(records.some(x=>x.pointer.basisSha256!==basis.basisSha256))
      return conflictOrThrow('学习口径已变化，旧提交仅供回看；不会按新输入改判旧记录。');
    return {basis,records};
  }
  async submitLearner(id:unknown,raw:unknown,signal:AbortSignal):Promise<A07LearnerSubmit>{
    const cmd=learnerCommand(raw),p=identifier(id);
    const start=withReadTransaction(this.d.db,()=>this.prepareLearner(this.read(p,true),cmd));
    if(start.replay)return start.replay;
    const query=await learnerQuery(this.d,p,start.basis.asset,cmd.sql,signal);
    return withTransaction(this.d.db,()=>{
      if(signal.aborted)return conflictOrThrow('本次试算已取消。没有留存或揭晓参考。');
      const latest=this.prepareLearner(this.read(p,true),cmd);
      if(latest.replay)return latest.replay;
      if(start.basis.basisSha256!==latest.basis.basisSha256)
        return conflictOrThrow('试算期间封存版本或签认已变化，未留存。');
      const code=markLearner(query.queryRows,cmd.predicted,latest.basis.checked.comparison);
      const attempt=storeLearner(this.d,p,cmd,latest.basis.basisSha256,latest.records,query,code);
      return {projectId:p,progress:progress(readLearner(this.d,p)),attempt,replayed:false};
    });
  }
  compare(id:unknown):A07Comparison{
    return withReadTransaction(this.d.db,()=>{
      const h=this.read(id),s=h.state,l=this.attempts(h);
      if(s.learningMode==='learner'&&!l.length)return conflictOrThrow('请先提交自己的 SQL 和两期预测，提交保存后才能看参考。');
      if(s.evidence)return s.evidence.comparison;
      const basis=this.basis(h);
      if(l.length&&l.at(-1)?.pointer.basisSha256!==basis.basisSha256)
        return conflictOrThrow('原提交口径已变化，旧提交可回看，不能当作当前参考。');
      return basis.checked.comparison;
    });
  }
  create(raw:unknown){
    const b=object(raw,['requestId','confirm','mode']),id=identifier(b.requestId),mode=b.mode;
    if(b.confirm!==true||mode!==undefined&&mode!=='learner')return invalid('请确认创建独立的 A07 合成项目并选择支持的路线。');
    const key=(mode==='learner'?knownLearnerNs:ns)+id,other=(mode==='learner'?ns:knownLearnerNs)+id;
    const hash=digest(mode==='learner'?['create',id,manifestHash,'learner']:['create',id,manifestHash]);
    return withTransaction(this.d.db,()=>{
      const old=this.d.projects.findByIdempotencyKey(key)??this.d.projects.findByIdempotencyKey(other);
      if(old){
        const h=this.read(old.id);
        if(h.steps[0]?.commandHash!==hash)throw new AppError(409,'IDEMPOTENCY_KEY_REUSED','该编号已用于另一条实训路线。');
        return {state:this.mapped(h),replayed:true};
      }
      this.material();
      const c=this.d.projectService.create({name:'A07 科研资助 · '+id.slice(0,12),
        description:'A07 固定合成科研资助实训。无真实个人资料，不是教学评分或对外发布。',
        actorId:actor,workspaceId:LOCAL_WORKSPACE_ID,idempotencyKey:key});
      this.append({state:blank(c.project.id),steps:[]},id,hash,'start',mode==='learner'?{learningMode:'learner'}:{});
      return {state:this.mapped(this.read(c.project.id)),replayed:false};
    });
  }

  run(id:unknown,raw:unknown){
    const c=command(raw),p=identifier(id),d=this.d;
    const {requestId,commandHash}=c;
    const stage=withTransaction(d.db,()=>{
      const h=this.read(p,true),s=h.state,prior=h.steps.find(e=>e.requestId===requestId);
      if(prior){
        if(prior.commandHash!==commandHash)throw new AppError(409,'IDEMPOTENCY_KEY_REUSED','此编号已用于另一项实训操作。');
        return {phase:'replay' as const,state:this.mapped(h)};
      }
      if(s.revision!==c.revision||
        (c.action==='recover'?s.phase!=='importing'&&s.phase!=='cleaning':s.phase!==required[c.action]))
        throw conflict('实训已变化或尚未到该步骤，请重新加载，不会重做旧步骤。');
      if(c.action==='import'){
        this.material();
        if(d.assets.listAssets(p,{}).total||d.assets.listDataSources(p).length)
          return conflictOrThrow('本练习已有其他素材，不会读取或覆盖，请另建 A07 项目。');
        const source=d.assets.createDataSource(p,{name:'A07 固定两片合成资料',kind:'local_file'},actor);
        const batch=d.assets.startBatch(p,source.id,{id:randomUUID(),request:{a07Fixture:manifestHash}});
        this.append(h,requestId,commandHash,'importing',{batchId:batch.id});
        return {phase:'import' as const,batchId:batch.id};
      }
      if(c.action==='preview'&&s.raw){
        const preview=previewClean(d,p,s.raw);
        this.append(h,requestId,commandHash,'previewed',{preview});
      }else if(c.action==='clean'&&s.raw&&s.preview){
        this.append(h,requestId,commandHash,'cleaning');
        return {phase:'clean' as const,raw:s.raw,preview:s.preview};
      }else if(c.action==='recover'){
        return {phase:'recover' as const,prior:s};
      }else if(c.action==='sign'&&s.raw&&s.clean){
        if(c.unit!=='元')return invalid('本样例清楚标注为元。未签认或换算；请核对原口径。');
        const signed=signInputs(d,p,s.raw,s.clean);
        this.append(h,requestId,commandHash,'signed',{signed});
      }else if(c.action==='seal'&&s.raw&&s.preview&&s.clean&&s.signed){
        const basis=this.basis(h),out=basis.checked;
        if(s.learningMode==='learner'){
          const last=this.attempts(h).at(-1)?.pointer;
          if(!last?.header.passed||last.basisSha256!==basis.basisSha256)
            return conflictOrThrow('先完成并保存合格的学员提交，再正式留存两期核验。');
        }
        if(c.comparisonHash!==out.comparison.comparisonHash)return conflictOrThrow('核验依据已变；重新比较，不能沿用旧确认。');
        const stored=seal(d,p,s.raw,s.preview,s.clean,s.signed,out);
        this.append(h,requestId,commandHash,'completed',{stored});
      }else return conflictOrThrow('本机保存点不完整，已拒绝推进。');
      return {phase:'done' as const,state:this.mapped(this.read(p))};
    });
    if(stage.phase==='replay'||stage.phase==='done')return {state:stage.state,replayed:stage.phase==='replay'};

    // T2/T3 publish local derived files outside the outer transaction. Claim is durable first.
    // Never auto-retry an uncertain write after restart; recover can only read its original artifacts.
    let phase:'imported'|'cleaned'|'blocked',patch:Body['patch'];
    try{
      if(stage.phase==='import'){
        phase='imported';patch={raw:importRaw(d,p,stage.batchId)};
      }else if(stage.phase==='clean'){
        phase='cleaned';patch={clean:executeClean(d,p,stage.raw,stage.preview)};
      }else if(stage.prior.phase==='importing'&&stage.prior.batchId){
        phase='imported';patch={raw:readImport(d,p,stage.prior.batchId)};
      }else if(stage.prior.raw&&stage.prior.preview){
        phase='cleaned';patch={clean:readClean(d,p,stage.prior.raw,stage.prior.preview)};
      }else return conflictOrThrow('没有可核对的保存点。');
    }catch{
      phase='blocked';patch={problem:'该步骤没有完整原生回执。保留先前记录和原件，不自动重试；可新建另一份练习。'};
    }
    return withTransaction(d.db,()=>{
      const h=this.read(p,true),expected=stage.phase==='recover'?stage.prior.revision:c.revision+1;
      if(h.state.revision!==expected)return conflictOrThrow('实训保存点已变化。');
      this.append(h,requestId,commandHash,phase,patch);
      return {state:this.mapped(this.read(p)),replayed:false};
    });
  }
}
function conflictOrThrow(message:string):never{throw conflict(message);}
