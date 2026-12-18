import {useEffect,useRef,useState} from 'react';
import type {EvidenceCoordinate,MetricEvidenceRows,ProjectSearchRef,TrustedRepairDetail,TrustedRepairRef} from '@datapilot/contracts';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Modal} from '../components/ui/Modal';
import {Skeleton} from '../components/ui/Skeleton';
import {apiPost,apiUrl,toApiClientError} from '../lib/api';
import {formatDateTime} from '../lib/format';
import {ProjectCitation} from './ProjectSearch';
import {useRead} from './SqlPilotShared';
import {ratioSame} from './PairRatioSchemas';
import {h64,uuid} from './wikiUx';

const line=(c:EvidenceCoordinate)=>c.role+' · '+c.label+' · 分片 '+c.part+' / 行 '+c.row;
const pane={before:'修复前 · 明细错例',after:'修复后 · 合同粒度',detail:'合同重计差异'};
type Side=keyof typeof pane;
export const repairRoot=(base:string)=>base+'/knowledge/trusted-qa';

function scope(x:TrustedRepairDetail,p:string,r:TrustedRepairRef){
  return x.projectId===p&&x.format==='datapilot.trusted-repair.v1'&&x.state==='historical'&&x.usedForExecution===false&&
    ratioSame(x.reference,r)&&x.unit==='元'&&x.timezone==='Asia/Shanghai'&&
    [x.beforeFingerprint,x.afterFingerprint,x.proofHash,x.planHash].every(v=>h64.test(v))&&
    x.coordinates.every(c=>x.inputs.some(i=>c.assetId===i.assetId&&c.versionId===i.versionId&&c.role===i.role));
}
function TrackRows({base,p,d,subject}:{base:string;p:string;d:TrustedRepairDetail;subject?:string}){
  const [which,pick]=useState(''),[result,show]=useState<MetricEvidenceRows['items'][number]|null>(null);
  const [busy,read]=useState(false),[error,warn]=useState('');
  const running=useRef<AbortController|null>(null);
  useEffect(()=>()=>running.current?.abort(),[]);
  const basis=subject?d.subjects.find(x=>x.subjectId===subject):undefined;
  const points=basis?[basis.coordinate,...basis.contracts.map(x=>x.coordinate),...basis.contracts.flatMap(x=>x.receipts.map(r=>r.coordinate))].slice(0,64):d.coordinates;
  const selected=which!==''?points[Number(which)]:undefined;
  async function lookup(){
    if(!selected||running.current)return;
    const c=new AbortController();running.current=c;read(true);warn('');show(null);
    try{
      const {data}=await apiPost<MetricEvidenceRows>(repairRoot(base)+'/repair-rows',{repair:d.reference,selection:[selected],...(subject?{subjectId:subject}:{})},
        {signal:c.signal,timeoutMs:30000});
      const [r]=data.items;
      const bound=d.inputs.find(i=>i.assetId===selected.assetId&&i.versionId===selected.versionId&&i.role===selected.role);
      if(data.projectId!==p||data.usedForExecution!==false||data.items.length!==1||!ratioSame(r?.coordinate,selected)||!bound||
        (r!.status!=='present'&&r!.status!=='unavailable')||!Array.isArray(r!.values)||
        r!.status==='unavailable'&&r!.values.length||
        r!.status==='present'&&(r!.values.length!==bound.fields.length||!r!.values.every((v,i)=>
          v.field===bound.fields[i]&&typeof v.raw==='string'&&Array.from(v.raw).length<=512&&typeof v.truncated==='boolean')))
        throw Error('返回的原行不属于这一证据的精确字段和物理位置。');
      if(!c.signal.aborted)show(r!);
    }catch(e){if(!c.signal.aborted)warn(toApiClientError(e).message);}
    finally{if(running.current===c){running.current=null;read(false);}}
  }
  return <details className="ev-detail">
    <summary>追溯来源行</summary>
    <div className="ta-stack">
      <p className="ta-note">只读该封存版本。打开证据不自动读取业务行；若原行已不可用，不用其它版本替代。</p>
      {d.coordinatesLimited&&<p className="ta-note">仅提供部分原始坐标。</p>}
      <label className="field"><span className="field-label">选择差异来源行</span>
        <select className="input" aria-label="选择差异来源行" value={which} onChange={e=>{
          running.current?.abort();running.current=null;read(false);show(null);warn('');pick(e.target.value);
        }}>
          <option value="">选择原始坐标</option>
          {points.map((c,i)=><option key={i} value={i}>{line(c)}</option>)}
        </select>
      </label>
      <Button size="sm" disabled={!selected||busy} onClick={()=>void lookup()}>{busy?'正在核对…':'读取差异原文行'}</Button>
      {error&&<Alert tone="warning" title="不能核对所选行">{error}</Alert>}
      {result&&(result.status==='unavailable'?<Alert tone="warning" title="原始行不可用">{result.reason}</Alert>:
        <div className="ta-stack" data-testid="trusted-repair-row">
          <p className="ta-note">{line(result.coordinate)}</p>
          <dl className="ev-values">{result.values.map(v=><div key={v.field}>
            <dt>{v.field}</dt><dd><code>{v.raw||'（空串）'}</code>{v.truncated&&'（已截断）'}</dd>
          </div>)}</dl>
        </div>)}
    </div>
  </details>;
}

export function TrustedRepair({base,id,reference,side,close,subjectId=''}:{base:string;id:string;reference:TrustedRepairRef;side:Side;close:()=>void;subjectId?:string}){
  const [subject,pick]=useState(subjectId),[rel,inspect]=useState<ProjectSearchRef|null>(null);
  const [verified,trust]=useState<string|null>(null);
  const [bad,warn]=useState(false);
  const url=uuid.test(reference.id)&&h64.test(reference.sha256)?
    repairRoot(base)+'/repairs/'+reference.id+'?sha256='+reference.sha256:null;
  const view=useRead<TrustedRepairDetail>(url,0);
  const response=view?.data;
  useEffect(()=>{
    if(!response)return;
    let live=true;
    void (async()=>{
      try{
        if(!scope(response,id,reference))throw Error('scope');
        const {reference:_ref,confirmedAt:_when,state:_state,usedForExecution:_read,coordinates:_coords,coordinatesLimited:_limited,...proof}=response;
        const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(proof)));
        const hex=Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('');
        if(hex!==reference.sha256)throw Error('hash');
        if(live)trust(hex);
      }catch{if(live)warn(true);}
    })();
    return ()=>{live=false;};
  },[id,reference,response]);
  const r=response&&verified===reference.sha256?response:null;
  const row=r?.subjects.find(s=>s.subjectId===subject)??r?.subjects[0];
  return <Modal open title="原合同差异证据" description="留档的是当时的两路计算，不代表今天的口径或结果。" onClose={close}
    footer={<Button data-initial-focus onClick={close}>返回问答</Button>}>
    <div className="ev-body ta-stack" data-testid="trusted-repair-proof">
      {!view&&url?<Skeleton lines={4}/>:!r&&response&&!bad?<Skeleton lines={4}/>:!r?
        <Alert tone="warning" title="不能核对原始差异凭据">{view?.error??'指纹或归属不符；未换用其它证据。'}</Alert>:<>
          <section className="ev-hero">
            <div className="ta-between"><h3>{pane[side]}</h3><Badge tone="warning">历史证据</Badge></div>
            <p className="ta-note">{r.from} 至 {r.asOf} · 上海自然日 · 已于 {formatDateTime(r.confirmedAt)} 留存</p>
            <p className="ta-note">原明细金额是教学错例；修复和独立复算均未更改数据或业务签认。</p>
          </section>
          {row&&<>
            <label className="field"><span className="field-label">查看主体</span>
              <select className="input" aria-label="原证据主体" value={row.subjectId} onChange={e=>pick(e.target.value)}>
                {r.subjects.map(s=><option key={s.subjectId} value={s.subjectId}>{s.subjectId}</option>)}
              </select>
            </label>
            <dl className="ta-numbers">
              <div><dt>明细错例合同额</dt><dd>{row.before.contractAmount} 元</dd></div>
              <div><dt>重复计入金额</dt><dd>{row.extraAmount} 元</dd></div>
              <div><dt>按合同复算</dt><dd>{row.after.contractAmount} 元</dd></div>
            </dl>
            {!!row.contracts.length&&<div className="ta-stack">{row.contracts.map(x=><article className="ta-pin" key={x.id}>
              <h3>{x.id} · {x.contractAmount} 元</h3>
              <p className="ta-note">{x.receiptCount} 笔流水 · 多计 {x.extraCopies} 次 · 超计 {x.extraAmount} 元</p>
              <p className="ta-note">合同：{line(x.coordinate)}</p>
              <p className="ta-note">流水：{x.receipts.map(t=>line(t.coordinate)).join('、')||'当期无流水'}</p>
            </article>)}</div>}
          </>}
          <TrackRows key={row?.subjectId??''} base={base} p={id} d={r} subject={row?.subjectId}/>
          <details className="ev-detail"><summary>已签认关系和核验证据</summary>
            <div className="ta-stack">
              <p className="ta-note">修复前指纹 <code>{r.beforeFingerprint}</code></p>
              <p className="ta-note">独立一致的修复后指纹 <code>{r.afterFingerprint}</code></p>
              <p className="ta-note">原证据 SHA-256 <code>{r.reference.sha256}</code></p>
              {r.relationships.map((ref,i)=><Button size="sm" key={i} onClick={()=>inspect(ref)}>查看签认关系 {i+1}</Button>)}
            </div>
          </details>
          <a className="btn btn-secondary btn-sm" href={apiUrl(repairRoot(base)+'/repairs/'+r.reference.id+'/download?sha256='+r.reference.sha256)} download>下载原差异证据 JSON</a>
        </>}
    </div>
    {rel&&<ProjectCitation base={base} id={id} reference={rel} close={()=>inspect(null)} closeLabel="返回差异证据" archived/>}
  </Modal>;
}
