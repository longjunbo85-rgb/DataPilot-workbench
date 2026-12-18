import { useEffect, useRef, useState } from 'react';
import type { PairArchive, PairReceipt } from '@datapilot/contracts';
import { Alert } from '../components/ui/Alert';
import { Button } from '../components/ui/Button';
import { Skeleton } from '../components/ui/Skeleton';
import { apiGet, apiPost, toApiClientError } from '../lib/api';
import { saveGroupJson } from './GroupMetricProof';
import { PairProof, validatePairDefinition, validatePairReceipt, validatePairSummary } from './PairProof';

type Item=PairArchive['items'][number];
type Outcome={receipt:PairReceipt;historical:boolean};
const stamp=(s:string)=>new Date(s).toLocaleString('zh-CN',{hour12:false});
function refuse():never{throw new Error('归档口径或回执与当前项目不一致，已停止读取。');}

export function PairArchivePanel({base,initial,back}:{base:string;initial:string;back:()=>void}){
  const root=base+'/metrics/pair-definitions';
  const [items,setItems]=useState<Item[]|null>(null);
  const [selected,select]=useState(initial);
  const [error,setError]=useState('');
  const [reload,setReload]=useState(0);
  const [busy,setBusy]=useState(false);
  const [picked,pick]=useState('');
  const [outcome,setOutcome]=useState<Outcome|null>(null);
  const flight=useRef<AbortController|null>(null);
  const intent=useRef<{definition:string;requestId:string}|null>(null);
  const item=items?.find(x=>x.definition.id===selected);
  const d=item?.definition;
  const current=item?.receipts.find(x=>x.id===picked)??item?.receipts[0];
  useEffect(()=>{
    const c=new AbortController();
    void apiGet<PairArchive>(root,{signal:c.signal}).then(async({data})=>{
      const ids=new Set<string>();
      if(!Array.isArray(data.items)||data.items.length>50)refuse();
      let count=0;
      for(const {definition,receipts} of data.items){
        if(ids.has(definition.id)||!Array.isArray(receipts)||(count+=receipts.length)>250)refuse();
        ids.add(definition.id);
        await validatePairDefinition(definition,base);
        for(const r of receipts){
          if(ids.has(r.id))refuse();
          ids.add(r.id);
          await validatePairSummary(r,definition);
        }
      }
      if(c.signal.aborted)return;
      if(initial&&!data.items.some(x=>x.definition.id===initial))throw Error('口径不属于当前项目，请返回目录刷新。');
      setItems(data.items);
      select(old=>data.items.some(x=>x.definition.id===old)?old:data.items[0]?.definition.id??'');
    }).catch(e=>{if(!c.signal.aborted)setError(toApiClientError(e).message);});
    return ()=>{c.abort();flight.current?.abort();};
  },[base,root,reload]);
  function clear(){setOutcome(null);setError('');}
  function change(id:string){
    clear();select(id);pick('');intent.current=null;
  }
  async function act(historical:boolean){
    if(!d||!item||flight.current||(historical&&!current))return;
    clear();setBusy(true);
    const c=new AbortController();flight.current=c;
    const path=root+'/'+d.id,options={signal:c.signal,timeoutMs:30000};
    try{
      let receipt:PairReceipt;
      if(historical&&current){
        const {data}=await apiGet<{receipt:PairReceipt;snapshotOnly:true}>(path+'/receipts/'+current.id,options);
        if(data.snapshotOnly!==true)refuse();
        receipt=data.receipt;
      }else{
        // Keep a request identity across uncertain network failures, not across deliberate new executions.
        if(intent.current?.definition!==d.id)intent.current={definition:d.id,requestId:crypto.randomUUID()};
        const {data}=await apiPost<{receipt:PairReceipt;created:boolean;replayed:boolean}>(path+'/execute',
          {requestId:intent.current.requestId,definitionHash:d.definitionHash},options);
        if(!((data.created===true&&data.replayed===false)||(data.replayed===true&&data.created===false)))refuse();
        receipt=data.receipt;
        if(!data.replayed&&item.receipts.some(x=>x.id===receipt.summary.id))refuse();
      }
      await validatePairReceipt(receipt,d,base,historical?current:undefined);
      if(c.signal.aborted||flight.current!==c)return;
      if(!historical){
        intent.current=null;
        const summary=receipt.summary;
        setItems(prev=>prev?.map(x=>x.definition.id===d.id?{definition:d,
          receipts:[summary,...x.receipts.filter(r=>r.id!==summary.id)]}:x)??null);
        pick(summary.id);
      }
      setOutcome({receipt,historical});
    }catch(e){
      if(!c.signal.aborted&&flight.current===c)setError(toApiClientError(e).message);
    }finally{if(flight.current===c){flight.current=null;setBusy(false);}}
  }
  return <>
    <section className="panel mt-pair gm-panel" aria-label="双表口径库" data-testid="pair-library">
      <div className="mt-bar">
        <h2 className="panel-title">已存双表口径{items?' · '+items.length:''}</h2>
        <div className="mt-actions">
          <Button size="sm" disabled={busy} onClick={()=>{clear();setItems(null);setReload(n=>n+1);}}>刷新口径</Button>
          <Button size="sm" disabled={busy} onClick={back}>返回双表试算</Button>
        </div>
      </div>
      {!items&&!error&&<Skeleton lines={3}/>}
      {items?.length===0&&<p className="mt-hint">还没有保存的口径。返回试算，完成双表核对后即可保存。</p>}
      {items&&d&&item&&<>
        <label className="field"><span className="field-label">选择口径</span>
          <select className="input" aria-label="选择双表口径" value={d.id} disabled={busy} onChange={e=>change(e.target.value)}>
            {items.map(({definition:x,receipts})=><option key={x.id} value={x.id}>
              {x.name} · {receipts.length} 份回执 · {x.id.slice(0,8)}
            </option>)}
          </select>
        </label>
        <div className="gm-summary">
          <dl>
            <div><dt>主表 · v{d.source.left.versionNumber}</dt><dd>{d.source.left.scannedRows} 条</dd></div>
            <div><dt>明细 · v{d.source.right.versionNumber}</dt><dd>{d.source.right.scannedRows} 笔</dd></div>
            <div><dt>签认键 · 主表 → 明细</dt><dd>{d.query.master.key} → {d.query.detail.key}</dd></div>
            <div><dt>金额 · 元</dt><dd>{d.query.amount.key}</dd></div>
          </dl>
          <details className="mt-hint">
            <summary>查看冻结版本和签认依据</summary>
            <p>保存于 {stamp(d.createdAt)} · 关系签认于 {stamp(d.confirmedAt)}</p>
            <p>主表 {d.source.left.versionId} · 主键签认 {d.query.master.revision}</p>
            <p>明细 {d.source.right.versionId} · 关联键签认 {d.query.detail.revision} · 金额签认 {d.query.amount.revision}</p>
            <p>关系 {d.query.relationId} · 试算审计 {d.originAuditId}</p>
            <p>口径指纹 <code>{d.definitionHash}</code></p>
          </details>
        </div>
        <div className="mt-bar">
          <p className="mt-hint">仅按原版本复算。换表、重签或内容变更时，请重新试算并另存口径。</p>
          <div className="mt-actions gm-detail-actions">
            <Button size="sm" disabled={busy} onClick={()=>saveGroupJson('双表口径-'+d.id.slice(0,12),d)}>下载双表口径</Button>
            <Button variant="primary" disabled={busy} onClick={()=>void act(false)}>按原口径复算并留档</Button>
          </div>
        </div>
        <div className="gm-history">
          {current?<div className="mt-bar">
            <label className="field"><span className="field-label">复算记录 · {item.receipts.length} 份</span>
              <select className="input" aria-label="双表历史回执" disabled={busy} value={current.id}
                onChange={e=>{clear();pick(e.target.value);}}>
                {item.receipts.map(r=><option key={r.id} value={r.id}>{stamp(r.createdAt)} · {r.id.slice(0,8)}</option>)}
              </select>
            </label>
            <Button size="sm" disabled={busy} onClick={()=>void act(true)}>查看历史回执</Button>
          </div>:<p className="mt-hint" role="status">口径已保存，尚未留档。复算一致后才会新增回执。</p>}
          <p className="mt-hint">打开历史回执不会重新计算。每次显式复算成功后会追加留档，完整项目备份可迁入只读历史，精简包不含这些记录。</p>
        </div>
      </>}
      {busy&&<p className="mt-hint" role="status">正在核对归档依据…</p>}
      {error&&<Alert tone="danger" title="未能完成双表操作">{error}</Alert>}
    </section>
    {outcome&&d&&<PairProof key={outcome.receipt.summary.id+String(outcome.historical)}
      data={outcome.receipt.report} name={d.query.master.key} archive={outcome}/>}
  </>;
}
