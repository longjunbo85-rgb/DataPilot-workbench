import { useEffect, useRef, useState } from 'react';
import type { GroupMetricDefinition, GroupMetricReceipt, GroupMetricRegistryHistory, GroupMetricRegistryList } from '@datapilot/contracts';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Skeleton } from '../components/ui/Skeleton';
import { apiGet, apiPost, toApiClientError } from '../lib/api';
import { useRead } from './SqlPilotShared';
import { GroupResult, saveGroupJson, validateGroupReceipt, validateSavedDefinition } from './GroupMetricProof';

const utc=(s:string)=>new Date(s).toLocaleString('zh-CN',{hour12:false});
function DefinitionSummary({d}:{d:GroupMetricDefinition}) {
  const [dimension,amount,denominator]=d.source.bindings;
  return <div className="gm-summary">
    <p className="gm-meaning">{d.meaning}</p>
    <dl>
      <div><dt>统计粒度</dt><dd>{dimension?.name} 原文分组</dd></div>
      <div><dt>公式与单位</dt><dd>{denominator?amount!.name+' 合计 ÷ '+denominator.name+' 合计 × 100%':amount?'记录数（条）及 '+amount.name+' 合计（元）':'每组记录数（条）'}</dd></div>
      <div><dt>范围</dt><dd>封存版本全量 · {d.source.inputRows} 条 · 不限日期</dd></div>
      <div><dt>算法</dt><dd>SQLite 与台账独立复算{amount?'；整数分求和':''}</dd></div>
    </dl>
    {denominator&&<p className="mt-hint">限分子和分母均有金额的记录。无成对记录或分母合计为零时，不出比率。百分比保留两位小数，恰好居中时远离零舍入。</p>}
    {amount&&!denominator&&<p className="mt-hint">金额空值不参与求和，全空组无金额；0.00 是有效金额合计。非法金额不按零处理。</p>}
    <details className="mt-hint">
      <summary>锁定的依据与指纹</summary>
      <p>资产 <code>{d.query.assetId}</code></p>
      <p>版本 <code>{d.query.versionId}</code></p>
      {d.source.bindings.map(f=><p key={f.key}>{f.name} · 口径修订 {f.revision} · <code>{f.knowledgeId}</code></p>)}
      <p>内容 <code>{d.source.contentHash}</code></p>
      <p>定义 <code>{d.definitionHash}</code></p>
      <p>试算 <code>{d.expectedFingerprint}</code></p>
    </details>
  </div>;
}
function RegistryDetail({base,id,revise,enabled}:{base:string;id:string;revise:(d:GroupMetricDefinition)=>void;enabled:boolean}) {
  const root=base+'/metrics/group-definitions/'+encodeURIComponent(id);
  const [generation,refresh]=useState(0);
  const snapshot=useRead<GroupMetricRegistryHistory>(root,generation);
  const [view,setView]=useState<{r:GroupMetricReceipt;fresh:boolean;label:string}|null>(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState('');
  const connection=useRef<AbortController|null>(null);
  const request=useRef<{key:string;id:string}|null>(null);
  useEffect(()=>()=>connection.current?.abort(),[]);
  const history=snapshot?.data;
  const latest=history?.definition;
  async function transact(action:'revise'|'execute'|'open'|'export',rid?:string,definition=latest) {
    if(!latest||!definition||connection.current) return;
    setError('');setBusy(action);
    const c=new AbortController();connection.current=c;
    try {
      if(action==='export'||action==='revise'){
        await validateSavedDefinition(definition,base);
        if(!c.signal.aborted) {
          if(action==='revise') revise(definition);
          else saveGroupJson('分组定义-v'+definition.revision+'-'+definition.definitionHash.slice(0,12),definition);
        }
        return;
      }
      setView(null);
      let r:GroupMetricReceipt;
      let label='';
      if(action==='execute'){
        await validateSavedDefinition(latest,base);
        if(c.signal.aborted)return;
        const key=latest.id+':'+latest.definitionHash;
        if(request.current?.key!==key) request.current={key,id:crypto.randomUUID()};
        const response=await apiPost<{receipt:GroupMetricReceipt;created:boolean}>(root+'/execute',{requestId:request.current.id,
          revision:latest.revision,definitionHash:latest.definitionHash},{signal:c.signal,timeoutMs:30000});
        r=response.data.receipt;
        await validateGroupReceipt(r,base,id,undefined,latest.revision);
        if(r.definition.definitionHash!==latest.definitionHash) throw Error('回执不是本次选择的指标版本。');
        label=response.data.created?'本次复算一致，已保存回执':'本次重新复算一致，沿用该版本的原回执';
        request.current=null;
      } else {
        if(!rid)return;
        const response=await apiGet<{receipt:GroupMetricReceipt;snapshotOnly:true}>(root+'/receipts/'+encodeURIComponent(rid),
          {signal:c.signal,timeoutMs:30000});
        r=response.data.receipt;
        await validateGroupReceipt(r,base,id,rid,definition.revision);
        label='历史核验回执 · 不代表当前数据';
      }
      if(!c.signal.aborted){setView({r,fresh:action==='execute',label});if(action==='execute')refresh(n=>n+1);}
    } catch(err) {
      if(!c.signal.aborted) setError(toApiClientError(err).message);
    } finally {
      if(connection.current===c){connection.current=null;setBusy('');}
    }
  }
  return <>
    {!snapshot&&<Skeleton lines={4}/>}
    {snapshot?.error&&<Alert tone="danger" title="未能打开分组指标" action={<Button onClick={()=>refresh(n=>n+1)}>重试</Button>}>{snapshot.error}</Alert>}
    {latest&&history&&<section className="panel gm-detail" data-testid="gm-definition" aria-label="指标定义与版本">
      <div className="mt-bar">
        <h2 className="panel-title">{latest.name}</h2>
        <Badge tone="neutral">v{latest.revision} · 仅本地</Badge>
      </div>
      <DefinitionSummary d={latest}/>
      <div className="mt-bar gm-detail-actions">
        <span className="mt-hint">重新读取和复算后才会确认是否仍适用，不会自动执行或发布。</span>
        <div className="mt-actions">
          {enabled&&<Button size="sm" variant="primary" disabled={!!busy} onClick={()=>void transact('execute')}>
            执行独立复算</Button>}
          {enabled&&<Button size="sm" disabled={!!busy} onClick={()=>void transact('revise')}>采用新口径修订</Button>}
        </div>
      </div>
      {busy&&<p className="mt-hint" role="status">{busy==='execute'?'正在重新核对完整版本…':'核对已存记录…'}</p>}
      {error&&<Alert tone="danger" title={enabled?'操作未完成，未发布任何结果':'历史记录不可用'}
        action={<Button size="sm" onClick={()=>{setError('');setView(null);refresh(n=>n+1);}}>刷新已存版本</Button>}>{error}</Alert>}
      <div className="gm-history">
        <h3 className="panel-title">定义版本与回执</h3>
        <p className="mt-hint">旧版本不可执行，也不会被覆盖。完整项目备份可迁入只读历史，精简包不含这些记录。</p>
        <ul>
          {history.versions.map(d=>{
            const r=history.receipts.find(x=>x.revision===d.revision);
            return <li key={d.revision} className="mt-bar">
              <div><strong>v{d.revision} · {d.name}</strong><small className="mt-hint">{utc(d.createdAt)} · {r?'有复算回执':'未执行'}</small></div>
              <div className="mt-actions">
                <Button size="sm" disabled={!!busy} onClick={()=>void transact('export',undefined,d)}>下载定义 v{d.revision}</Button>
                {r&&<Button size="sm" disabled={!!busy} onClick={()=>void transact('open',r.id,d)}>查看回执 v{d.revision}</Button>}
              </div>
            </li>;
          })}
        </ul>
      </div>
    </section>}
    {view&&<section className="panel gm-detail" data-testid="gm-saved-receipt">
      <div className="mt-bar">
        <h2 className="panel-title">{view.label}</h2>
        <Button size="sm" onClick={()=>saveGroupJson('分组复算-v'+view.r.revision+'-'+view.r.fingerprint.slice(0,12),view.r)}>下载复算回执</Button>
      </div>
      <p className="mt-hint">定义 v{view.r.revision} · 首次复算 {utc(view.r.createdAt)} · 未发布。</p>
      <GroupResult key={view.r.id+':'+view.fresh} data={view.r.report} receipt={view.r} stored/>
    </section>}
  </>;
}
export function GroupMetricLibrary({base,id,choose,revise,enabled}:{
  base:string;id:string|null;choose:(s:string|null)=>void;revise:(d:GroupMetricDefinition)=>void;enabled:boolean;
}) {
  const [offset,page]=useState(0),[version,refresh]=useState(0);
  const lookup=useRead<GroupMetricRegistryList>(base+'/metrics/group-definitions?offset='+offset,version);
  return <>
    <section className="panel gm-library" aria-label="已存单表指标">
      <div className="mt-bar">
        <div><h2 className="panel-title">已存分组指标</h2><p className="mt-hint">使用已锁定的输入和口径。打开记录不会触发计算。</p></div>
        <Button size="sm" onClick={()=>refresh(n=>n+1)}>刷新列表</Button>
      </div>
      {!lookup&&<Skeleton lines={3}/>}
      {lookup?.error&&<Alert tone="danger" title="无法读取已存指标">{lookup.error}</Alert>}
      {lookup?.data&&(!lookup.data.items.length?<p className="mt-hint">还没有指标定义。先试算与签认字段，再保存可重复核验的定义。</p>:
        <div className="gm-library-list">
          {lookup.data.items.map(d=><button className="gm-item" type="button" key={d.id}
            aria-pressed={id===d.id} onClick={()=>choose(id===d.id?null:d.id)}>
            <strong>{d.name}</strong><small>v{d.revision} · {d.source.inputRows} 条 · {d.query.ratio?'成对金额比率':d.query.amount?'计数与求和':'计数'}</small>
          </button>)}
        </div>)}
      {(offset>0||lookup?.data?.nextOffset!=null)&&<div className="mt-actions">
        <Button size="sm" disabled={!offset} onClick={()=>page(n=>Math.max(n-20,0))}>上一页指标</Button>
        <Button size="sm" disabled={lookup?.data?.nextOffset==null} onClick={()=>page(lookup?.data?.nextOffset??0)}>下一页指标</Button>
      </div>}
    </section>
    {id&&<RegistryDetail key={id} base={base} id={id} revise={revise} enabled={enabled}/>}
  </>;
}
