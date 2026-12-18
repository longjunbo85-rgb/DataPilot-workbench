import {useEffect, useRef, useState} from 'react';
import type {PairRatioArchive as Archive, PairRatioReceipt, PairRatioReceiptSummary} from '@datapilot/contracts';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Skeleton} from '../components/ui/Skeleton';
import {apiGet, apiPost, toApiClientError} from '../lib/api';
import {formatDateTime} from '../lib/format';
import {saveGroupJson} from './GroupMetricProof';
import {PairRatioProof, ratioFocus} from './PairRatioProof';
import {assertRatioDefinition, assertRatioReceipt, assertRatioSummary, ratioPolicy, ratioUrl} from './PairRatioSchemas';

type Item=Archive['items'][number];
type Result={receipt:PairRatioReceipt;historical:boolean};
const reject=():never=>{throw Error('此口径或回执不属于当前项目，未显示结果。');};

export function PairRatioArchive({base,initial,back}:{base:string;initial:string|null;back:()=>void}){
  const url=ratioUrl(base);
  const [items,list]=useState<Item[]|null>(null);
  const [selected,select]=useState(initial??'');
  const [receiptId,pick]=useState('');
  const [epoch,rev]=useState(0),[error,warn]=useState('');
  const [result,show]=useState<Result|null>(null);
  const [busy,run]=useState(false);
  const flight=useRef<AbortController|null>(null),out=useRef<HTMLDivElement>(null);
  const intent=useRef<{hash:string;id:string}|null>(null);
  useEffect(()=>{if(result)ratioFocus(out.current);},[result]);
  useEffect(()=>{
    const ctl=new AbortController();
    async function load(){
      const {data}=await apiGet<Archive>(url,{signal:ctl.signal,timeoutMs:30000});
      if(!Array.isArray(data.items)||data.items.length>50)reject();
      const ids=new Set<string>();
      let receipts=0;
      for(const {definition,receipts:rs} of data.items){
        if(ids.has(definition.id)||!Array.isArray(rs)||(receipts+=rs.length)>250)reject();
        ids.add(definition.id);await assertRatioDefinition(definition,base);
        for(const s of rs){
          if(ids.has(s.id))reject();
          ids.add(s.id);await assertRatioSummary(s,definition);
        }
      }
      if(!ctl.signal.aborted){
        list(data.items);
        select(prev=>prev||data.items[0]?.definition.id||'');
      }
    }
    void load().catch(e=>{if(!ctl.signal.aborted)warn(toApiClientError(e).message);});
    return ()=>{ctl.abort();flight.current?.abort();};
  },[url,base,epoch]);

  const current=items?.find(x=>x.definition.id===selected);
  const d=current?.definition;
  const q=d?.query;
  const receipts=current?.receipts??[];
  const record=receipts.find(x=>x.id===receiptId)??receipts[0];
  function reset(){show(null);warn('');}
  function choose(id:string){reset();select(id);pick('');intent.current=null;}
  async function work(historical:boolean,expected?:PairRatioReceiptSummary){
    if(!d||!current||flight.current||historical&&!expected)return;
    reset();run(true);
    const ctl=new AbortController();flight.current=ctl;
    const options={signal:ctl.signal,timeoutMs:30000},root=url+'/'+encodeURIComponent(d.id);
    try{
      let receipt:PairRatioReceipt;
      if(historical&&expected){
        const {data}=await apiGet<{receipt:PairRatioReceipt;snapshotOnly:true}>(root+'/receipts/'+encodeURIComponent(expected.id),options);
        if(data.snapshotOnly!==true)reject();
        receipt=data.receipt;
      }else{
        if(intent.current?.hash!==d.definitionHash)intent.current={hash:d.definitionHash,id:crypto.randomUUID()};
        const {data}=await apiPost<{receipt:PairRatioReceipt;replayed:boolean;created:boolean}>(root+'/execute',
          {requestId:intent.current.id,definitionHash:d.definitionHash},options);
        if(!((data.created===true&&data.replayed===false)||(data.created===false&&data.replayed===true))||
          data.created&&receipts.some(x=>x.id===data.receipt.summary.id))reject();
        receipt=data.receipt;
      }
      await assertRatioReceipt(receipt,d,base,expected);
      if(ctl.signal.aborted)return;
      if(!historical){
        const s=receipt.summary;
        list(prev=>prev?.map(x=>x.definition.id!==d.id?x:{definition:d,receipts:[s,...x.receipts.filter(p=>p.id!==s.id)]})??null);
        pick(s.id);intent.current=null;
      }
      show({receipt,historical});
    }catch(e){if(!ctl.signal.aborted)warn(toApiClientError(e).message);}
    finally{if(flight.current===ctl){flight.current=null;run(false);}}
  }
  return <>
    <section className="panel gm-panel mt-pair pr-pane" aria-labelledby="pr-library-title" data-testid="pr-library">
      <div className="mt-bar"><h2 id="pr-library-title" className="panel-title">已存回款率口径{items?' · '+items.length:''}</h2>
        <Button size="sm" onClick={()=>{reset();list(null);rev(n=>n+1);}} disabled={busy}>刷新口径</Button>
      </div>
      {!items&&!error&&<Skeleton lines={3}/>}
      {items?.length===0&&<div className="pr-empty"><p>还没有已存口径，完成试算与独立复算后即可保存。</p><Button size="sm" onClick={back}>返回新建试算</Button></div>}
      {items&&items.length>0&&<label className="field">
        <span className="field-label">选择已存口径</span>
        <select className="input" aria-label="选择回款率口径" disabled={busy} value={d?.id??''} onChange={e=>choose(e.target.value)}>
          {!d&&<option value="">当前口径不可用，请重选</option>}
          {items.map(x=><option key={x.definition.id} value={x.definition.id}>
            {x.definition.name} · {x.receipts.length} 份回执 · {x.definition.id.slice(0,8)}
          </option>)}
        </select>
      </label>}
      {items&&selected&&!d&&<Alert tone="warning" title="这个口径不在当前项目中，未切换到其他口径。"/>}
      {d&&q&&<>
        <div className="pr-saved-info">
          <div><Badge tone="neutral">冻结口径</Badge><h3>{d.name}</h3></div>
          <dl>
            <div><dt>时期 · 上海自然日</dt><dd>{q.from} 至 {q.asOf}</dd></div>
            <div><dt>无流水策略</dt><dd>{ratioPolicy(q)}</dd></div>
            <div><dt>分组字段</dt><dd>{q.group?.key??'不分组'}</dd></div>
          </dl>
          <details className="pr-evidence">
            <summary>查看封存版本、字段签认与审计</summary>
            <div className="pr-evidence-body">
              <p>保存于 {formatDateTime(d.createdAt)} · 关系确认于 {formatDateTime(d.confirmedAt)}</p>
              <p>合同 <code>{d.source.left.versionId}</code> · 关联键 {q.contractKey.key} · 金额 {q.contractAmount.key} · 生效日 {q.contractDate.key}</p>
              <p>流水 <code>{d.source.right.versionId}</code> · 关联键 {q.receiptKey.key} · 业务编号 {q.receiptId.key} · 金额 {q.receiptAmount.key} · 到账日 {q.receiptDate.key}</p>
              <p>关系签认 <code>{d.relationshipHash}</code> · 试算审计 <code>{d.originAuditId}</code></p>
              <p>口径指纹 <code>{d.definitionHash}</code></p>
            </div>
          </details>
        </div>
        <div className="mt-bar">
          <p className="mt-hint">只按原封存版本重新计算。关系、字段签认或资产漂移时，需要另建口径，不会悄悄替换。</p>
          <div className="mt-actions">
            <Button size="sm" disabled={busy} onClick={()=>saveGroupJson('双表回款率口径-'+d.id.slice(0,12),d)}>下载口径</Button>
            <Button variant="primary" disabled={busy} onClick={()=>void work(false)}>按原口径复算并留档</Button>
          </div>
        </div>
        <div className="pr-receipts">
          {record?<div className="mt-bar">
            <label className="field"><span className="field-label">核验记录 · {receipts.length} 份</span>
              <select className="input" aria-label="回款率历史回执" value={record.id} disabled={busy} onChange={e=>{reset();pick(e.target.value);}}>
                {receipts.map(s=><option key={s.id} value={s.id}>{formatDateTime(s.createdAt)} · {s.coverageComplete?'覆盖完整':'覆盖不全'} · {s.id.slice(0,8)}</option>)}
              </select>
            </label>
            <Button size="sm" disabled={busy} onClick={()=>void work(true,record)}>查看历史回执</Button>
          </div>:<p role="status" className="mt-hint">口径已保存，尚未留档。请手动复算。</p>}
          <p className="mt-hint">查看旧回执只读，不会重新执行。完整备份可带走只读回执；精简包会列明省略对象。</p>
        </div>
      </>}
      {busy&&<p role="status" className="mt-hint">正在核对来源或已封存回执…</p>}
      {error&&<Alert tone="danger" title="未完成回款率操作">{error}</Alert>}
    </section>
    {result&&<div ref={out} className="pr-result" tabIndex={-1}>
      <PairRatioProof key={result.receipt.summary.id+':'+result.historical} phase={result.historical?'historical':'saved'}
        report={result.receipt.report} receipt={result.receipt}/>
    </div>}
  </>;
}
