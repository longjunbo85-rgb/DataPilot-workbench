import {useEffect,useRef,useState} from 'react';
import {Link} from 'react-router-dom';
import type {
  CatalogItem,ProjectImpactSource,ProjectImpactTarget,TrustedToolCommand,TrustedToolMutation,TrustedToolName,
  TrustedToolPolicy,TrustedToolRun,TrustedToolTarget
} from '@datapilot/contracts';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Skeleton} from '../components/ui/Skeleton';
import {apiGet,apiPost,toApiClientError} from '../lib/api';
import {formatDateTime} from '../lib/format';
import {MetricEvidenceButton} from './MetricEvidence';
import {LookupSource} from './ProjectImpact';
import {catalogTarget,docTarget,impactSourcePath,TrustedPicker,trustedPath} from './TrustedPicker';
import {useRead} from './SqlPilotShared';
import {ratioSame} from './PairRatioSchemas';
import {h64,impactPath,uuid} from './wikiUx';

const messages:Record<TrustedToolRun['state'],string>={
  planned:'尚未授权',authorized:'已授权，尚未执行',confirmation:'等待本次执行确认',completed:'已完成',
  blocked:'已阻断',paused:'已暂停',revoked:'授权已撤回',stopped:'已停止'
};
const effects={read:'只读原凭据或依赖，不新增核验回执','write-receipt':'只在本项目按冻结口径复算；成功会新增或返回对应回执'};
const kinds={group:'单表分组',pair:'双表主从',ratio:'双表回款率',triple:'三表回款',history:'迁入历史'};
const commands=['grant','prepare','execute','pause','resume','revoke','stop'] as const;
const tokens={'evidence.read':'打开原证据','impact.read':'追溯来源','metric.group.verify':'单表核验',
  'metric.pair.verify':'双表主从核验','metric.ratio.verify':'双表回款率核验'};
type Policy={version:2;provider:'local';tools:TrustedToolPolicy[];callLimit:[0,1]};
type Create={requestId:string;target:TrustedToolTarget;callLimit:0|1};
type Intent={projectId:string;runId:string;command:'create';body:Create}|
  {projectId:string;runId:string;command:TrustedToolCommand;body:{requestId:string;expectedRev:number;planHash:string};generation:number};
const runs=(base:string)=>base+'/agent/trusted-tool-runs';
const storeKey=(id:string,run:string)=>'datapilot.trusted-tool.v2.'+id+'.'+(run||'new');
const lastKey=(id:string)=>'datapilot.trusted-tool.last.v2.'+id;
const planLabel=(r:TrustedToolRun)=>tokens[r.plan.target.tool]+' · '+r.id.slice(0,8);
function storageGet(key:string){try{return localStorage.getItem(key);}catch{return null;}}
function storageSet(key:string,value:string|null){
  try{if(value===null)localStorage.removeItem(key);else localStorage.setItem(key,value);}catch{/* server remains durable */}
}
function recover(id:string,run:string){
  try{
    const v=JSON.parse(storageGet(storeKey(id,run))??'null') as Intent|null;
    if(!v||v.projectId!==id||v.runId!==run||!uuid.test(v.body?.requestId??''))return null;
    if(v.command==='create')return !run&&!!v.body.target&&[0,1].includes(v.body.callLimit)?v:null;
    return uuid.test(run)&&commands.includes(v.command)&&h64.test(v.body.planHash)&&
      Number.isSafeInteger(v.body.expectedRev)&&Number.isSafeInteger(v.generation)?v:null;
  }catch{return null;}
}
const effectOf=(t:TrustedToolTarget):keyof typeof effects=>t.tool.startsWith('metric.')?'write-receipt':'read';
const selectedOf=(name:TrustedToolName,x:CatalogItem,receipt:boolean):TrustedToolTarget|null=>{
  const t=catalogTarget(x,receipt);
  if(name==='evidence.read')return t?{tool:name,target:t}:null;
  if(name==='impact.read')return t?{tool:name,target:t}:null;
  const d=docTarget(x);
  return d&&x.source==='valid'?(name==='metric.group.verify'&&d.kind==='group'?{tool:name,definition:{...d,kind:'group'}}:
    name==='metric.pair.verify'&&d.kind==='pair'?{tool:name,definition:{...d,kind:'pair'}}:
    name==='metric.ratio.verify'&&d.kind==='ratio'?{tool:name,definition:{...d,kind:'ratio'}}:null):null;
};
function verified(r:TrustedToolRun,id:string,runId:string){
  return r.projectId===id&&uuid.test(r.id)&&(!runId||r.id===runId)&&r.protocol===2&&Number.isSafeInteger(r.revision)&&
    r.revision>0&&Number.isSafeInteger(r.generation)&&r.generation>=0&&Object.hasOwn(messages,r.state)&&
    r.plan?.toolPolicy===2&&Object.hasOwn(tokens,r.plan.target.tool)&&h64.test(r.planHash)&&h64.test(r.plan.scopeHash)&&
    uuid.test(r.plan.operationId)&&[0,1].includes(r.plan.callLimit)&&[0,1].includes(r.calls)&&r.calls<=r.plan.callLimit;
}
function points(base:string,r:ProjectImpactTarget){
  if(r.origin==='history')return base+'/backups'+(h64.test(r.historyId)?
    (r.receiptId?'?receipt='+encodeURIComponent(r.receiptId):'')+'#metric-history-'+r.historyId:'');
  return impactPath(base,{type:'metric',kind:r.kind,definitionId:r.definitionId,
    definitionHash:r.origin==='definition'?r.definitionHash:'',revision:r.origin==='definition'?r.revision:null,
    ...(r.origin==='receipt'?{receiptId:r.receiptId,fingerprint:r.fingerprint}:{})});
}
function TargetText({t}:{t:TrustedToolTarget}){
  if('definition' in t){
    const d=t.definition;
    return <p>{kinds[d.kind]} · {d.revision===null?'固定口径':'v'+d.revision} · 定义 <code>{d.definitionId}</code><br/>
      指纹 <code>{d.definitionHash}</code></p>;
  }
  if(t.target){
    const d=t.target;
    if(d.origin==='history')return <p>迁入只读历史 · <code>{d.historyId}</code> · <code>{d.definitionHash}</code>
      {d.receiptId&&<> · 原回执 <code>{d.receiptId}</code></>}</p>;
    return <p>{kinds[d.kind]} · 定义 <code>{d.definitionId}</code><br/>
      {d.origin==='receipt'?<>原回执 <code>{d.receiptId}</code> · 指纹 <code>{d.fingerprint}</code></>:
        <>口径指纹 <code>{d.definitionHash}</code></>}</p>;
  }
  const s=t.source;
  return <p>绑定来源：{s.kind==='field'?<>字段 {s.fieldKey} · 版本 <code>{s.versionId}</code></>:
    s.kind==='document'?<>文档 v{s.revision} · 源指纹 <code>{s.sha256}</code></>:<>签认关系 <code>{s.id}</code></>}</p>;
}

export function TrustedTools({base,id,archived,runId,open}:{base:string;id:string;archived:boolean;runId:string;open:(id:string)=>void}){
  const readPolicy=useRead<Policy>(base+'/agent/trusted-tools',0);
  const policy=readPolicy?.data?.version===2&&readPolicy.data.provider==='local'?readPolicy.data:null;
  const [tool,setTool]=useState<TrustedToolName>('evidence.read');
  const [kind,pickResult]=useState<'definition'|'receipt'|'source'>('receipt');
  const [item,pick]=useState<CatalogItem|null>(null),[impact,select]=useState<ProjectImpactSource|null>(null);
  const [limit,bound]=useState<0|1>(1);
  const [run,show]=useState<TrustedToolRun|null>(null);
  const [progress,wait]=useState<string|null>(null),[loaded,loadedRun]=useState(!runId);
  const [issue,warn]=useState(''),[notice,tell]=useState('');
  const [pending,stash]=useState(()=>recover(id,runId));
  const [grantOK,agreeGrant]=useState(false),[executeOK,agreeExecute]=useState(false);
  const [findId,find]=useState(runId),[offset,move]=useState(0),[epoch,reload]=useState(0);
  const registry=useRead<{items:TrustedToolRun[];nextOffset:number|null}>(runs(base)+'?offset='+offset,epoch);
  const known=registry?.data?.items.filter(x=>verified(x,id,x.id))??[];
  const work=useRef<AbortController|null>(null);
  const load=useRef<AbortController|null>(null);
  const key=storeKey(id,runId);
  const recent=storageGet(lastKey(id));
  useEffect(()=>()=>{work.current?.abort();load.current?.abort();},[]);
  useEffect(()=>{
    if(runId)void reread();
    // Exact run is read on route entry; no pending operation is replayed automatically.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[base,id,runId]);
  const current=policy?.tools.find(x=>x.tool===tool);
  const write=tool.startsWith('metric.');
  const filter=tool==='metric.group.verify'?'group':tool==='metric.pair.verify'?'pair':tool==='metric.ratio.verify'?'ratio':undefined;
  const target:TrustedToolTarget|null=tool==='impact.read'&&kind==='source'?(impact?{tool,source:impact}:null):
    item?selectedOf(tool,item,!write&&kind==='receipt'):null;
  function setPending(x:Intent|null){
    stash(x);storageSet(key,x?JSON.stringify(x):null);
  }
  function adopt(r:TrustedToolRun){
    show(r);storageSet(lastKey(id),r.id);agreeGrant(false);agreeExecute(false);reload(n=>n+1);
  }
  async function reread(){
    if(!runId)return;
    load.current?.abort();
    const c=new AbortController();load.current=c;warn('');
    try{
      const {data:{run:r}}=await apiGet<{run:TrustedToolRun}>(runs(base)+'/'+encodeURIComponent(runId),{signal:c.signal,timeoutMs:15000});
      if(!verified(r,id,runId))throw Error('此计划不属于本项目或版本。');
      if(!c.signal.aborted){
        adopt(r);
        if(pending&&pending.command!=='create'&&pending.body.expectedRev<r.revision&&
          (pending.command==='execute'&&r.state==='completed'||['revoked','stopped'].includes(r.state))){
          setPending(null);tell('已按保存状态对账，没有重新提交工具。');
        }
      }
    }catch(e){if(!c.signal.aborted)warn(toApiClientError(e).message);}
    finally{if(!c.signal.aborted)loadedRun(true);}
  }
  function command(t:TrustedToolCommand){
    if(!run||pending||progress||archived)return;
    if(t==='grant'&&!grantOK||t==='execute'&&(!executeOK||!run.nonce))return;
    const v:Intent={projectId:id,runId:run.id,command:t,generation:run.generation,
      body:{requestId:crypto.randomUUID(),expectedRev:run.revision,planHash:run.planHash}};
    void transact(v);
  }
  function create(){
    if(!target||!policy||pending||progress||archived||!current)return;
    void transact({projectId:id,runId:'',command:'create',body:{requestId:crypto.randomUUID(),target,callLimit:limit}});
  }
  async function transact(v:Intent){
    if(work.current||archived)return;
    if(v.command!=='create'&&v.command==='execute'&&
      (!run?.nonce||run.revision!==v.body.expectedRev||run.generation!==v.generation)){
      warn('这次执行的原确认已不可用。先重新读取计划对账，不会发起新的执行。');return;
    }
    const c=new AbortController();work.current=c;wait(v.command);warn('');tell('');
    // Keep the original request ID across refresh/restart. The confirmation nonce stays on the server, never in storage.
    setPending(v);
    const body=v.command==='create'?v.body:{...v.body,...(v.command==='grant'?{confirm:true}:
      v.command==='execute'?{confirm:true,nonce:run?.nonce}:{})};
    const url=runs(base)+(v.command==='create'?'':'/'+encodeURIComponent(v.runId)+'/'+v.command);
    try{
      const {data}=await apiPost<TrustedToolMutation>(url,body,{signal:c.signal,timeoutMs:30000});
      const r=data.run;
      if(!verified(r,id,v.runId)||(v.command==='create'&&!ratioSame(r.plan.target,v.body.target))||
        (v.command!=='create'&&r.planHash!==v.body.planHash))throw Error('返回的结果与冻结计划不一致，请重新对账。');
      if(c.signal.aborted)return;
      setPending(null);adopt(r);
      if(v.command==='create')open(r.id);
      else if(data.replayed)tell('已取回原请求的结果，没有再次执行。');
    }catch(e){
      if(!c.signal.aborted){
        const err=toApiClientError(e);
        if(err.httpStatus&&err.httpStatus<500){setPending(null);warn(err.message);if(runId)void reread();}
        else warn(err.message+' 已保留原请求，请先对账，不要另发同一操作。');
      }
    }finally{if(work.current===c){work.current=null;wait(null);}}
  }

  const active=run&&!['completed','blocked','stopped'].includes(run.state);
  const readOnly=archived||!!pending||!!progress;
  const mode=run&&effectOf(run.plan.target);
  const completed=run?.result;
  const detail=completed?.reference;
  return <div className="ta-stack">
    <section className="card ta-card ta-stack" aria-label="受控工具 v2 版本">
      <div className="ta-between"><div><p className="ta-kicker">工具策略 v2</p><h2>一次只授权一个动作</h2></div>
        <Badge tone="neutral">本机 · 无模型</Badge></div>
      <p className="ta-note">先看范围和效果，再分别授权与确认执行。旧任务不沿用到这里；查看记录不会运行工具。</p>
      {!readPolicy?<Skeleton lines={2}/>:!policy?<Alert tone="warning" title="本机工具策略无法确认">{readPolicy.error}</Alert>:
        <details className="ev-detail"><summary>查看受控工具权限表</summary>
          <ul className="ta-permissions">{policy.tools.map(x=><li key={x.tool}>
            <strong>{x.label}</strong><span>{x.effect==='read'?'只读':'可新增回执'}</span><code>{x.permission}</code>
          </li>)}</ul>
        </details>}
      <div className="ta-open-run">
        <label className="field"><span className="field-label">读取已存计划</span><input aria-label="读取已存计划编号" className="input"
          value={findId} maxLength={36} onChange={e=>find(e.target.value)} placeholder="选择最近记录或输入计划编号"/></label>
        <Button size="sm" disabled={!uuid.test(findId)||!!progress||!!pending} onClick={()=>open(findId)}>打开计划</Button>
        {!runId&&recent&&uuid.test(recent)&&<Button size="sm" disabled={!!progress||!!pending} onClick={()=>open(recent)}>上次计划</Button>}
      </div>
      {known.length>0&&<details className="ev-detail">
        <summary>最近的 v2 计划记录</summary>
        <ul className="ta-permissions">{known.map(r=><li key={r.id}>
          <strong>{planLabel(r)} · {messages[r.state]}</strong>
          <span>{formatDateTime(r.updatedAt)}</span>
          <Button size="sm" className="ta-fit" disabled={!!progress||!!pending} onClick={()=>open(r.id)}>读取此计划</Button>
        </li>)}</ul>
        {(!!offset||registry?.data?.nextOffset!=null)&&<div className="ta-row">
          <Button size="sm" disabled={!offset||!!progress||!!pending} onClick={()=>move(v=>Math.max(0,v-12))}>较新记录</Button>
          <Button size="sm" disabled={registry?.data?.nextOffset==null||!!progress||!!pending}
            onClick={()=>move(registry?.data?.nextOffset??0)}>较早记录</Button>
        </div>}
      </details>}
    </section>
    {archived&&<Alert tone="warning" title="项目已归档，工具计划只读。"/>}
    {!!notice&&<Alert tone="success" title={notice}/>}
    {!!issue&&<Alert tone="warning" title="工具操作未完成">{issue}</Alert>}
    {pending&&<Alert tone="warning" title="原请求需要先对账">
      <p>不接受并发提交，也不会生成新的执行请求。只读取已保存状态，或用原请求标识取回。</p>
      <div className="ta-row">
        {!!runId&&<Button size="sm" disabled={!!progress} onClick={()=>void reread()}>先读已存状态</Button>}
        <Button size="sm" disabled={archived||!!progress||pending.command==='execute'&&!run?.nonce}
          onClick={()=>void transact(pending)}>按原请求取回</Button>
      </div>
    </Alert>}
    {!runId&&policy&&!archived&&<section className="card ta-card ta-stack" aria-label="第 1 步：创建计划" data-testid="trusted-tool-draft">
      <div className="ta-between"><h2>1. 选择单一动作</h2><Badge tone={write?'warning':'neutral'}>{write?'可新增回执':'只读'}</Badge></div>
      <div className="ta-grid">
        <label className="field"><span className="field-label">工具动作</span>
          <select aria-label="工具动作" className="input" value={tool} disabled={readOnly} onChange={e=>{
            const next=e.target.value as TrustedToolName;setTool(next);pick(null);select(null);
            pickResult(next==='impact.read'?'definition':next==='evidence.read'?'receipt':'definition');
          }}>
            {policy.tools.map(t=><option key={t.tool} value={t.tool}>{tokens[t.tool]??t.label}</option>)}
          </select>
        </label>
        <label className="field"><span className="field-label">调用上限</span>
          <select aria-label="工具调用上限" className="input" value={limit} disabled={readOnly} onChange={e=>bound(e.target.value==='0'?0:1)}>
            <option value={1}>1 次</option><option value={0}>0 次 · 只演练预算阻断</option>
          </select>
        </label>
      </div>
      <p className="ta-note">{effects[write?'write-receipt':'read']}。令牌使用：0，费用：0。</p>
      {!write&&<label className="field"><span className="field-label">目标类型</span>
        <select aria-label="工具目标类型" className="input" disabled={readOnly} value={kind}
          onChange={e=>{pickResult(e.target.value as typeof kind);pick(null);select(null);}}>
          <option value="definition">已存定义或历史</option><option value="receipt">已存原回执</option>
          {tool==='impact.read'&&<option value="source">字段、关系或文档</option>}
        </select>
      </label>}
      {tool==='impact.read'&&kind==='source'?<LookupSource base={base} seed={null} load={select} busy={readOnly} label="绑定所选来源"/>:
        <TrustedPicker key={tool+':'+kind} base={base} id={id} value={item} change={pick} includeHistory={!write}
          only={filter} receipts={!write&&kind==='receipt'} disabled={readOnly}
          label={!write&&kind==='receipt'?'选择工具目标回执':'选择工具目标定义'}/>}
      {target&&<div className="ta-pin ta-note"><TargetText t={target}/></div>}
      <Button variant="primary" disabled={readOnly||!target} onClick={create}>创建工具计划</Button>
    </section>}
    {!!runId&&!loaded&&<Skeleton lines={4}/>}
    {run&&<section className="card ta-card ta-stack" aria-label="已存工具计划" data-testid="trusted-tool-run">
      <div className="ta-between"><div><p className="ta-kicker">已存工具计划</p><h2>{planLabel(run)}</h2></div>
        <Badge tone={run.state==='blocked'||run.state==='revoked'?'warning':'neutral'}>{messages[run.state]}</Badge>
      </div>
      <p className="ta-note">编号 <code>{run.id}</code> · 修订 {run.revision} · 授权代次 {run.generation} · 工具 v{run.plan.toolPolicy}</p>
      <div className="ta-pin ta-stack">
        <TargetText t={run.plan.target}/>
        <p className="ta-note">{mode&&effects[mode]}</p>
        <p className="ta-note">本次调用 {run.calls} / {run.plan.callLimit} · 截止 {formatDateTime(run.plan.expiresAt)}</p>
        <details className="ev-detail"><summary>核对计划和范围指纹</summary>
          <p className="ta-note">计划 <code>{run.planHash}</code></p>
          <p className="ta-note">范围 <code>{run.plan.scopeHash}</code></p>
          <p className="ta-note">原操作 <code>{run.plan.operationId}</code></p>
        </details>
      </div>
      {run.reason&&<Alert tone={run.state==='blocked'?'warning':'info'} title={run.state==='blocked'?'没有继续执行工具':'本地状态'}>
        {run.reason}
      </Alert>}
      {(run.state==='planned'||run.state==='revoked')&&!archived&&<section className="ta-pin ta-stack" aria-label="授权范围">
        <h3>2. 授权此动作</h3>
        <label className="ta-check"><input type="checkbox" checked={grantOK} disabled={readOnly}
          onChange={e=>agreeGrant(e.target.checked)}/>
          我只授权以上项目、版本和本次范围，不外发数据。</label>
        <Button variant="primary" disabled={!grantOK||readOnly} onClick={()=>command('grant')}>授权此步骤</Button>
      </section>}
      {run.state==='authorized'&&!archived&&<section className="ta-pin ta-stack">
        <h3>3. 准备本次确认</h3>
        <p className="ta-note">预检只检查额度、授权和版本。此操作还不会执行工具。</p>
        <Button variant="primary" disabled={readOnly} onClick={()=>command('prepare')}>生成一次执行确认</Button>
      </section>}
      {run.state==='confirmation'&&!archived&&<section className="ta-pin ta-stack">
        <h3>4. 明确确认执行</h3>
        <p className="ta-note">该确认有效至 {formatDateTime(run.nonceExpiresAt)}。撤回或暂停后原确认不能复用。</p>
        <label className="ta-check"><input type="checkbox" checked={executeOK} disabled={readOnly}
          onChange={e=>agreeExecute(e.target.checked)}/>
          {mode==='write-receipt'?'我确认按原口径复算并记录回执。':'我确认只读此处所列证据。'}
        </label>
        <Button variant="primary" disabled={!executeOK||!run.nonce||readOnly} onClick={()=>command('execute')}>
          {mode==='write-receipt'?'确认复算并留档':'确认读取'}
        </Button>
      </section>}
      <div className="ta-row">
        {active&&!archived&&(run.state==='authorized'||run.state==='confirmation')&&<Button size="sm" disabled={readOnly} onClick={()=>command('pause')}>暂停工具</Button>}
        {run.state==='paused'&&!archived&&<Button size="sm" disabled={readOnly} onClick={()=>command('resume')}>恢复并重新授权</Button>}
        {active&&!archived&&['authorized','confirmation','paused'].includes(run.state)&&<Button size="sm" disabled={readOnly} onClick={()=>command('revoke')}>撤回工具授权</Button>}
        {active&&!archived&&<Button size="sm" disabled={readOnly} onClick={()=>command('stop')}>停止工具</Button>}
        <Button size="sm" disabled={!!progress} onClick={()=>void reread()}>读取已存状态</Button>
        <Button size="sm" disabled={!!pending||!!progress} onClick={()=>open('')}>返回新计划</Button>
      </div>
      {completed&&<section className="ta-pin ta-stack" data-testid="trusted-tool-result" aria-label="已存工具结果">
        <h3>{completed.createdReceipt===true?'已新增核验回执':completed.kind==='verification'?'已取回核验回执':'已取得只读结果'}</h3>
        <p>{completed.summary}</p><p className="ta-note">结果指纹 <code>{completed.fingerprint}</code></p>
        <div className="ta-row">
          {detail&&detail.origin!=='history'&&<MetricEvidenceButton projectId={id} target={detail}/>}
          {detail?.origin==='history'&&<Link className="btn btn-secondary btn-sm" to={points(base,detail)}>打开原历史</Link>}
          {detail?.origin==='definition'&&<Link className="btn btn-secondary btn-sm" to={points(base,detail)}>查看上游来源</Link>}
          {!detail&&run.plan.target.tool==='impact.read'&&run.plan.target.source&&<Link className="btn btn-secondary btn-sm"
            to={impactSourcePath(base,run.plan.target.source)}>查看来源影响</Link>}
        </div>
      </section>}
      <p className="ta-note">重新打开只读取已经持久化的状态；不会自动续跑。</p>
    </section>}
    {!run&&!!runId&&loaded&&<Link className="btn btn-secondary btn-sm ta-fit" to={trustedPath(base,'tools')}>返回新计划</Link>}
  </div>;
}
