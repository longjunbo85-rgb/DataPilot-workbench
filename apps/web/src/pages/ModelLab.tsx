import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { isModelLabProvider, MODEL_LAB_LIMITS as limits, MODEL_LAB_MODELS, MODEL_LAB_PROVIDERS,
  type ModelLabCase,type ModelLabProfile,type ModelLabProvider,type ModelLabReceipt,type ModelLabView } from '@datapilot/contracts';
import { Button } from '../components/ui/Button';
import { Badge } from '../components/ui/Badge';
import { apiGet,apiPost,toApiClientError } from '../lib/api';
import { formatDateTime } from '../lib/format';
import './ModelLab.css';

const title={ollama:'Ollama',deepseek:'DeepSeek','openai-compatible':'OpenAI 兼容'};
const states={passed:'模拟验证通过',budget:'预算不足，未发送',timeout:'模拟超时', 'illegal-tool':'越权建议已拒绝',protocol:'模拟协议异常'};
const cases={normal:'正常协议与预算边界',timeout:'响应超时','illegal-tool':'拒绝越权建议'};
const display=(p:ModelLabProfile)=>title[p.kind]+' · #'+p.number;
const reasons={budget:'预算阻断，未发送',timeout:'超时，按预留占用','illegal-tool':'越权，未执行',protocol:'协议异常'};
const sane=(s:ModelLabView,p:string)=>s.projectId===p && Number.isSafeInteger(s.revision) && s.revision>=0 &&
  s.execution==='local-rules' && s.liveModel===false && Array.isArray(s.profiles) && s.profiles.length<=limits.profiles &&
  s.profiles.every(x=>isModelLabProvider(x.kind) && (x.lastTest===null || x.lastTest.evidence==='simulated' &&
    x.lastTest.realCalls===0 && x.lastTest.executedTools===0 && x.lastTest.profileVersion===x.version)) &&
  (s.selectedId===null || s.profiles.some(x=>x.id===s.selectedId));
type Form={revision:number;profileId?:string;kind:ModelLabProvider;timeoutMs:string;callLimit:string;tokenLimit:string};
const parse=(v:string)=>/^\d+$/.test(v)?Number(v):NaN;
const inRange=(v:number,min:number,max:number)=>Number.isSafeInteger(v) && v>=min && v<=max;

function Result({result}:{result:ModelLabReceipt}) {
  return <div className="ml-result" data-testid="ml-result">
    <div className="pa-row"><strong>{states[result.status]}</strong><span>模拟回执</span></div>
    <p>{formatDateTime(result.at)} · {cases[result.case]} · {result.transport==='loopback-fixture'?'临时回环替身':'进程内替身'}</p>
    <p>使用 {result.usedCalls} 次 · 模拟令牌 {result.usedTokens} · 替身请求 {result.transportCalls} 次</p>
    <p>真实调用 0 次 · 执行工具 0 次</p>
    <details className="ml-trace"><summary>查看逐次记录</summary>
      <ol>{result.steps.map(s=><li key={s.attempt}>
        第 {s.attempt} 次：{s.reason?reasons[s.reason]:'收到合法选步，无执行'} · {s.tokens} 令牌
      </li>)}</ol>
    </details>
  </div>;
}

function LabBody({projectId}:{projectId:string}) {
  const path='/projects/'+encodeURIComponent(projectId)+'/agent/model-lab';
  const [state,setState]=useState<ModelLabView|null>(null);
  const [message,setMessage]=useState('');
  const [busy,setBusy]=useState<'read'|'change'|'test'|null>('read');
  const [form,setForm]=useState<Form|null>(null);
  const [remove,setRemove]=useState<string|null>(null);
  const [mode,setMode]=useState<ModelLabCase>('normal');
  const active=useRef<AbortController|null>(null);
  function lease(kind:NonNullable<typeof busy>) {
    active.current?.abort();
    const ctl=new AbortController();active.current=ctl;
    setBusy(kind);setMessage('');
    return ctl.signal;
  }
  async function read(signal:AbortSignal) {
    const r=await apiGet<ModelLabView>(path,{signal});
    if(!sane(r.data,projectId)) throw Error('preflight mismatch');
    if(!signal.aborted) setState(r.data);
  }
  async function refresh() {
    const signal=lease('read');
    try { await read(signal); }
    catch { if(!signal.aborted) { setMessage('无法读取本项目的模型预演设置。核对任务仍使用本地规则。');setState(null); } }
    finally { if(!signal.aborted) {active.current=null;setBusy(null);} }
  }
  useEffect(()=>{
    void refresh();
    return ()=>active.current?.abort();
    // LabBody is keyed by project, with no persistence in the browser.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[path]);
  async function send(body:Record<string,unknown>,test=false) {
    if(!state || busy || active.current) return;
    const signal=lease(test?'test':'change');
    try {
      const r=await apiPost<{settings:ModelLabView;replayed:boolean}>(path+(test?'/test':''),{
        ...body,expectedRevision:state.revision,requestId:crypto.randomUUID()
      },{signal,timeoutMs:15000});
      if(!sane(r.data.settings,projectId) || r.data.settings.revision!==state.revision+1) throw Error('revision mismatch');
      if(!signal.aborted) {
        setState(r.data.settings);setForm(null);setRemove(null);
        if(!test) setMessage('设置已保存。业务核对仍用本地规则。');
      }
    } catch(error) {
      if(signal.aborted) return;
      const e=toApiClientError(error);
      if(e.httpStatus===409 || e.retryable || e.httpStatus===undefined) {
        try { await read(signal); } catch { if(!signal.aborted) setState(null); }
        if(!signal.aborted) setMessage('已尝试补读当前设置，未自动重试上次操作。请核对状态再决定。');
      } else setMessage('未更改设置。'+e.message);
    } finally {
      if(!signal.aborted) {active.current=null;setBusy(null);}
    }
  }
  function edit(p?:ModelLabProfile) {
    if(!state || busy) return;
    setRemove(null);
    setForm({revision:state.revision,profileId:p?.id,kind:p?.kind??'ollama',timeoutMs:String(p?.timeoutMs??1500),
      callLimit:String(p?.callLimit??2),tokenLimit:String(p?.tokenLimit??1200)});
    requestAnimationFrame(()=>document.getElementById('ml-kind')?.focus());
  }
  function save(e:FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if(!form || !state || form.revision!==state.revision) return;
    const {profileId,kind}=form;
    const timeoutMs=parse(form.timeoutMs),callLimit=parse(form.callLimit),tokenLimit=parse(form.tokenLimit);
    if(!inRange(timeoutMs,limits.timeoutMin,limits.timeoutMax) || !inRange(callLimit,1,limits.callMax) || !inRange(tokenLimit,0,limits.tokenMax)) {
      setMessage('请填写限制内的整数。');return;
    }
    void send({action:profileId?'edit':'create',...(profileId?{profileId}:{}),kind,timeoutMs,callLimit,tokenLimit});
  }
  const selected=state?.profiles.find(p=>p.id===state.selectedId);
  return <div className="ml-body" data-testid="ml-body" aria-busy={!!busy}>
    <div className="ml-home"><strong>业务执行始终用本地规则</strong>
      <p>预设只用于验证模拟接口。不会连接真实模型，不收集接口地址、模型名或 API Key。</p></div>
    {!!message && <p className="pa-message" role="status">{message}</p>}
    <div className="pa-row">
      <Button size="sm" id="ml-add" disabled={!!busy || !state || state.profiles.length>=limits.profiles || !!form}
        onClick={()=>edit()}>新增模拟预设</Button>
      <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>void refresh()}>刷新配置</Button>
    </div>
    {!state && busy==='read' && <p role="status">正在读取项目预设…</p>}
    {state && !state.profiles.length && !form && <p>尚无模拟预设。无需配置也可以正常核对项目。</p>}
    {form && <form className="ml-form" onSubmit={save} aria-label="编辑模拟预设">
      <label htmlFor="ml-kind">模拟协议</label>
      <select id="ml-kind" value={form.kind} disabled={!!busy}
        onChange={e=>{const v=e.target.value;if(isModelLabProvider(v)) setForm({...form,kind:v});}}>
        {MODEL_LAB_PROVIDERS.map(p=><option key={p} value={p}>{title[p]}</option>)}
      </select>
      <p>测试用模型：{MODEL_LAB_MODELS[form.kind]}</p>
      <div className="ml-fields">{([
        ['timeoutMs','超时（毫秒）',limits.timeoutMin,limits.timeoutMax],
        ['callLimit','每轮调用上限',1,limits.callMax],['tokenLimit','每轮令牌上限',0,limits.tokenMax]
      ] as const).map(([k,label,min,max])=><label key={k}>{label}
        <input type="number" min={min} max={max} step={1} required disabled={!!busy} value={form[k]}
          onChange={e=>setForm({...form,[k]:e.target.value})}/>
      </label>)}</div>
      <p>一次尝试先预留 {limits.reservation} 模拟令牌。超时不自动重试。</p>
      {state && form.revision!==state.revision && <p className="pa-warn">设置版本已变化。请取消后重开编辑。</p>}
      <div className="pa-row"><Button type="submit" variant="primary" size="sm"
        disabled={!!busy || !state || form.revision!==state.revision}>保存预设</Button>
        <Button size="sm" variant="ghost" disabled={!!busy}
          onClick={()=>{setForm(null);requestAnimationFrame(()=>document.getElementById('ml-add')?.focus());}}>取消编辑</Button></div>
    </form>}
    <ul className="ml-list" aria-label="项目模型预设">{state?.profiles.map(p=><li key={p.id} className="ml-profile">
      <div className="pa-row"><strong>{display(p)}</strong>
        <Badge tone={selected?.id===p.id?'accent':'neutral'}>{selected?.id===p.id?'已选用于预演':'仅模拟'}</Badge>
      </div>
      <p>{p.timeoutMs} ms · {p.callLimit} 次 · {p.tokenLimit} 模拟令牌</p>
      <p>{p.lastTest?states[p.lastTest.status]:'还未验证'}</p>
      {remove===p.id?<div className="ml-remove">
        <p>移除本预设及其最近回执？不会改变已有核对任务。</p>
        <div className="pa-row"><Button size="sm" disabled={!!busy}
          onClick={()=>void send({action:'remove',profileId:p.id,confirm:true})}>确认删除预设</Button>
          <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>setRemove(null)}>取消删除</Button></div>
      </div>:<div className="ml-controls">
        <Button size="sm" disabled={!!busy || !!form || selected?.id===p.id}
          aria-label={'选择 '+display(p)+' 用于预演'}
          onClick={()=>void send({action:'select',profileId:p.id})}>选择</Button>
        <Button variant="ghost" size="sm" disabled={!!busy || !!form} aria-label={'编辑 '+display(p)}
          onClick={()=>edit(p)}>编辑</Button>
        <Button variant="ghost" size="sm" disabled={!!busy || !!form} aria-label={'删除 '+display(p)}
          onClick={()=>setRemove(p.id)}>删除</Button>
      </div>}
    </li>)}</ul>
    {selected && <section className="ml-check" aria-label="模拟连接验证">
      <div className="pa-row"><strong>验证 {display(selected)}</strong>
        <Button size="sm" variant="ghost" disabled={!!busy || !!form}
          onClick={()=>void send({action:'select',profileId:null})}>清除预演选择</Button></div>
      <label htmlFor="ml-mode">模拟场景</label>
      <select id="ml-mode" disabled={!!busy || !!form} value={mode} onChange={e=>setMode(e.target.value as ModelLabCase)}>
        {Object.entries(cases).map(([v,l])=><option key={v} value={v}>{l}</option>)}
      </select>
      <p>仅使用内置合成数据。测试结果不会下发给核对任务。</p>
      <Button size="sm" variant="primary" disabled={!!busy || !!form || !!remove}
        onClick={()=>void send({profileId:selected.id,case:mode,confirmSimulation:true},true)}>
        {busy==='test'?'正在模拟验证…':'运行模拟验证'}</Button>
      {selected.lastTest && <Result result={selected.lastTest}/>}
    </section>}
    {state && <p>预设只保存在本机此项目中，不随项目 ZIP 迁移。</p>}
  </div>;
}

export function ModelLab({projectId}:{projectId:string}):ReactNode {
  const [open,setOpen]=useState(false);
  return <details className="pa-plan ml" data-testid="model-lab" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>模型配置与预演<span>无真实调用</span></summary>
    {open && <LabBody key={projectId} projectId={projectId}/>}
  </details>;
}
