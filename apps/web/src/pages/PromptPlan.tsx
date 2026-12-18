import type { CatalogCounts } from '@datapilot/contracts';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from '../components/ui/Button';
import { apiPost, toApiClientError } from '../lib/api';
import { matchesContext, SignedContext, type Context } from './SignedContext';
import { shortenId } from '../lib/format';
import type { Definition, DraftTicket } from './ProjectAgentModel';

type Asset={id:string;name:string;versionId:string;version:number};
type Draft=DraftTicket & {countsVersion:2;catalog:CatalogCounts;context:Context|null;projectId:string;source:'local-rules';mode:'inventory'|'verify';
  expiresAt:number;goal:string;risks:string[];assetCount:number;metricCount:number;assets:Asset[];
  input:(Asset & {role:string;fields:string[]})[];
  metric:(NonNullable<DraftTicket['metric']> & {name:string;from:string;through:string})|null;
  steps:{step:number;tool:'project.counts'|'metric.verify';name:string;dependsOn:string[];expected:string;check:string;
    requiresConfirmation:true}[]};

function sound(d:Draft,projectId:string,selected:Definition|undefined,callLimit:number) {
  const plan=d.mode==='inventory'?['project.counts']:['project.counts','metric.verify'];
  return (d.mode==='inventory' || d.mode==='verify') && d.projectId===projectId && d.source==='local-rules' &&
    d.countsVersion===2 && d.catalog?.definitions===d.metricCount && d.callLimit===callLimit && /^[a-f0-9]{64}$/.test(d.scopeHash) && /^[a-f0-9]{64}$/.test(d.planHash) &&
    d.expiresAt>Date.now() && d.steps.length===plan.length &&
    d.steps.every((s,i)=>s.step===i+1 && s.tool===plan[i] && s.requiresConfirmation===true) &&
    (d.mode==='inventory'?d.metric===null && !d.input.length:
      d.metric?.definitionId===selected?.id && d.metric?.definitionHash===selected?.definitionHash &&
      d.metric?.revision===selected?.revision && d.input.length===3);
}

const samples=['盘点当前项目的数据表','检查当前指标结果是否可信'];
const version=(a:Asset)=>a.name+' · v'+a.version+' · '+shortenId(a.versionId);

function PlanCard({value}:{value:Draft}):ReactNode {
  return <div className="pa-plan-card" data-testid="pa-plan-card">
    <div className="pa-row"><strong>{value.goal}</strong><span className="pa-plan-chip">待确认</span></div>
    {value.metric && <p>{value.metric.name} · v{value.metric.revision} · {value.metric.from} 至 {value.metric.through}</p>}
    <p>当前项目有 {value.assetCount} 项可用资产、{value.metricCount} 个指标定义。最多 {value.callLimit} 次建议，0 模型令牌。</p>
    <p>单表 {value.catalog.group} · 双表 {value.catalog.pair} · 三表 {value.catalog.triple}。助手可复算 {value.catalog.assistant} 个，另有 {value.catalog.history} 份只读历史。</p>
    <details className="pa-plan-inputs">
      <summary>{value.input.length?'输入版本与字段':'资产范围（最多预览 5 项）'}</summary>
      {value.input.length?<ul>{value.input.map(a=><li key={a.id}><strong>{a.role}：{version(a)}</strong>
        <p>{a.fields.join('、')}</p></li>)}</ul>:value.assets.length?
        <ul>{value.assets.map(a=><li key={a.id}>{version(a)}</li>)}</ul>:<p>本项目尚无可用资产。</p>}
    </details>
    {value.context && <SignedContext value={value.context}/>}
    <ol aria-label="草案步骤">{value.steps.map(s=><li key={s.tool}>
      <strong>{s.name}</strong><small>{s.dependsOn.length?' · 盘点完成后':' · 第一步'}</small>
      <p>预期：{s.expected}。</p><p>核对：{s.check}。</p>
    </li>)}</ol>
    <p>{value.risks.join(' ')}</p>
    <p>确认只创建待执行任务；实际操作仍需逐步确认。</p>
  </div>;
}

export function PromptPlan({projectId,metric,limit,disabled,lock,confirm}:{
  projectId:string;metric:Definition|undefined;limit:number;disabled:boolean;lock:(v:boolean)=>void;
  confirm:(t:DraftTicket)=>void;
}):ReactNode {
  const [text,setText]=useState('');
  const [draft,setDraft]=useState<Draft|null>(null);
  const [consent,setConsent]=useState(false);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const active=useRef<AbortController|null>(null);
  const input=useRef<HTMLTextAreaElement|null>(null);
  const summary=useRef<HTMLElement|null>(null);
  // The edit control exists only after the async cancellation has committed. A single
  // requestAnimationFrame can fire while the previous draft card is still mounted.
  const returnFocus=useRef<'edit'|'summary'|null>(null);
  useLayoutEffect(()=>{
    if(!returnFocus.current||draft||busy||disabled)return;
    const destination=returnFocus.current==='edit'?input.current:summary.current;
    returnFocus.current=null;
    if(summary.current?.closest('details')?.open)destination?.focus();
  },[draft,busy,disabled]);
  const base='/projects/'+encodeURIComponent(projectId)+'/agent/plan-drafts';
  useEffect(()=>()=>active.current?.abort(),[]);
  async function make() {
    if(disabled || busy || active.current || !text.trim()) return;
    const ctl=new AbortController();active.current=ctl;
    setBusy(true);setMessage('');lock(true);
    let validated=false;
    try {
      const pin=metric?{definitionId:metric.id,revision:metric.revision,definitionHash:metric.definitionHash}:undefined;
      const {data}=await apiPost<{draft:Draft}>(base,{prompt:text,metric:pin,callLimit:limit,countsVersion:2},{signal:ctl.signal});
      if(ctl.signal.aborted) return;
      const draft=data.draft;
      if(!sound(draft,projectId,metric,limit) || (draft.mode==='inventory'?draft.context!==null:
        !await matchesContext(draft.context,projectId,draft.metric,draft.scopeHash))) throw Error('Invalid draft');
      if(ctl.signal.aborted) return;
      validated=true;setDraft(data.draft);setConsent(false);
    } catch(e) {
      if(!ctl.signal.aborted) {
        const error=toApiClientError(e);
        setMessage(error.httpStatus&&error.httpStatus>=400&&error.httpStatus<500?error.message:'未取得草案，请检查本机服务后重试。');
      }
    } finally {
      if(!ctl.signal.aborted) {setBusy(false);active.current=null;if(!validated) lock(false);}
    }
  }
  async function cancel(edit:boolean) {
    if(!draft || disabled || busy || active.current) return;
    const ctl=new AbortController();active.current=ctl;setBusy(true);setMessage('');
    let cleared=false;
    try {
      const {data}=await apiPost<{cancelled:true}>(base+'/cancel',{draftId:draft.id,planHash:draft.planHash},{signal:ctl.signal});
      cleared=data.cancelled===true;
    } catch(e) {
      if(!ctl.signal.aborted) {
        const code=toApiClientError(e).httpStatus;
        cleared=code===404 || code===409;
        setMessage(!cleared?'未能取消草案，请重试。':code===409?'若已经确认，请在任务记录里查看或停止。':'草案已关闭。');
      }
    } finally {
      if(!ctl.signal.aborted) {
        setBusy(false);active.current=null;
        if(cleared) {
          returnFocus.current=edit?'edit':'summary';
          setDraft(null);setConsent(false);lock(false);
          if(!edit)setText('');
        }
      }
    }
  }
  return <details className="pa-plan" data-testid="pa-prompt-plan">
    <summary ref={summary}>用一句话生成草案<span>本地规则 · 不联网</span></summary>
    <div className="pa-plan-body">
      {!draft?<><label htmlFor="pa-prompt">这次想核对什么？</label>
        <textarea ref={input} id="pa-prompt" rows={2} maxLength={180} value={text} disabled={busy||disabled}
          aria-describedby="pa-prompt-note" placeholder={samples[0]} onChange={e=>setText(e.target.value)}/>
        <div className="pa-plan-examples" aria-label="任务示例">{samples.map((s,i)=><Button key={s} size="sm"
          disabled={busy||disabled} onClick={()=>{setText(s);input.current?.focus();}}>{i?'核验回款指标':'盘点项目'}</Button>)}</div>
        <p id="pa-prompt-note">仅支持项目盘点和复算已保存的回款指标。复算前先在「核对范围」选指标。不要输入明细或密钥。</p>
        <Button size="sm" disabled={busy || disabled || !text.trim()} onClick={()=>void make()}>
          {busy?'正在准备…':'生成本地草案'}</Button></>:
        <><PlanCard value={draft}/>
          <label className="pa-grant"><input type="checkbox" checked={consent} disabled={busy || disabled}
            onChange={e=>setConsent(e.target.checked)}/>我同意按这份草案只读核对</label>
          <Button variant="primary" disabled={!consent || busy || disabled}
            onClick={()=>confirm({id:draft.id,planHash:draft.planHash,scopeHash:draft.scopeHash,metric:draft.metric,
              callLimit:draft.callLimit})}>确认草案并创建任务</Button>
          <div className="pa-plan-examples"><Button size="sm" variant="ghost" disabled={busy || disabled}
            onClick={()=>void cancel(true)}>调整需求</Button><Button size="sm" variant="ghost" disabled={busy || disabled}
            onClick={()=>void cancel(false)}>取消草案</Button></div>
        </>}
      {message && <p role="status" className="pa-warn">{message}</p>}
    </div>
  </details>;
}
