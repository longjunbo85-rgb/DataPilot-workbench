import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import type {
  GroupMetricDefinition, GroupMetricReceipt, GroupMetricReport, PairDefinition, PairReceipt, PairReport, PairRatioReceipt, PairRatioReport,
  MetricArtifactDetail, MetricArtifactSummary, MetricArtifactOmission, MetricArtifactPreflight, ProjectRestorePreview
} from '@datapilot/contracts';
import { apiGet, apiUrl, toApiClientError } from '../lib/api';
import { formatBytes, formatDateTime } from '../lib/format';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { Skeleton } from '../components/ui/Skeleton';
import { useRead } from './SqlPilotShared';
import { GroupResult, validateGroupReceipt, validateSavedDefinition } from './GroupMetricProof';
import { PairProof, validatePairDefinition, validatePairReceipt } from './PairProof';
import './MetricsPage.css';
import './GroupMetric.css';
import { PairRatioProof } from './PairRatioProof';
import { assertRatioDefinition, assertRatioReceipt, ratioPolicy } from './PairRatioSchemas';
import './ArchivedMetricPanel.css';

const hex=/^[a-f0-9]{64}$/;
const kinds={group:'单表分组',pair:'双表主从',ratio:'双表回款率'};
const path=(base:string,id:string)=>base+'/backup-metric-artifacts/'+encodeURIComponent(id);
const index=(base:string,id:string)=>base+'/backups#metric-history-'+id;
const version=(v:number|null)=>v===null?'固定口径':'v'+v;
const short=(id:string)=>id.slice(0,8);
const summary=(d:MetricArtifactSummary)=>kinds[d.kind]+' · '+version(d.revision)+' · '+d.name;
async function digest(bytes:ArrayBuffer) {
  const value=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(value),v=>v.toString(16).padStart(2,'0')).join('');
}
function checkFailed():never {throw Error('原文与所选历史、输入或校验值不符。请重新检查备份文件。');}

/** Only metadata and the chosen definition. Fetch original report bytes on explicit request. */
function useArtifact(base:string,id:string,retry:number) {
  const key=base+':'+id+':'+retry;
  const [value,set]=useState<{key:string;result?:MetricArtifactDetail;error?:string}|null>(null);
  useEffect(()=>{
    const ctl=new AbortController();
    async function read(){
      if(!hex.test(id))checkFailed();
      const {data}=await apiGet<MetricArtifactDetail>(path(base,id),{signal:ctl.signal});
      const {item:x,definition:d}=data;
      const origin='/projects/'+x.origin.projectId;
      if(data.readOnly!==true||x.id!==id||d.projectId!==x.origin.projectId||d.id!==x.origin.definitionId||
        d.definitionHash!==x.origin.definitionHash||x.name!==d.name||x.mapped.length!==x.origin.inputs.length||
        x.mapped.some((a,i)=>a.contentHash!==x.origin.inputs[i]?.contentHash||a.schemaHash!==x.origin.inputs[i]?.schemaHash||
          a.rows!==x.origin.inputs[i]?.rows||JSON.stringify(a.fields)!==JSON.stringify(x.origin.inputs[i]?.fields)))checkFailed();
      if('revision' in d){
        if(x.kind!=='group'||x.revision!==d.revision||x.mapped.length!==1)checkFailed();
        await validateSavedDefinition(d,origin);
      }else{
        if(d.rule==='pair-ratio-v1'){
          if(x.kind!=='ratio'||x.revision!==null||x.origin.rule!==d.rule||x.mapped.length!==2)checkFailed();
          await assertRatioDefinition(d,origin);
        }else{
          if(x.kind!=='pair'||x.revision!==null||x.mapped.length!==2)checkFailed();
          await validatePairDefinition(d,origin);
        }
      }
      const bytes=new TextEncoder().encode(JSON.stringify(d));
      if(bytes.length!==x.definition.sizeBytes||await digest(bytes.buffer)!==x.definition.sha256)checkFailed();
      if(!ctl.signal.aborted)set({key,result:data});
    }
    void read().catch((err:unknown)=>{if(!ctl.signal.aborted)set({key,error:toApiClientError(err).message});});
    return ()=>ctl.abort();
  },[key,base,id]);
  return value?.key===key?value:null;
}

type Body={group:GroupMetricReceipt;pair?:never;ratio?:never}|{pair:PairReceipt;group?:never;ratio?:never}|
  {ratio:PairRatioReceipt;group?:never;pair?:never};
type RecordRef=MetricArtifactSummary['receipts'][number];
async function verifiedReport(detail:MetricArtifactDetail,r:RecordRef,url:string,signal:AbortSignal):Promise<Body> {
  const res=await fetch(apiUrl(url),{signal,cache:'no-store',redirect:'error'});
  if(!res.ok)throw Error('无法读取这份回执。请检查原文是否完整，再重试。');
  const bytes=await res.arrayBuffer();
  if(bytes.byteLength!==r.sizeBytes||await digest(bytes)!==r.sha256)checkFailed();
  const report=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)) as GroupMetricReport|PairReport|PairRatioReport;
  const d=detail.definition,original='/projects/'+d.projectId;
  if(report.fingerprint!==r.fingerprint||report.fingerprint!==d.expectedFingerprint)checkFailed();
  if('revision' in d){
    if(!('version' in report))checkFailed();
    const group:GroupMetricReceipt={id:r.id,definitionId:d.id,revision:d.revision,createdAt:r.createdAt,
      fingerprint:r.fingerprint,definition:d,report,published:false};
    await validateGroupReceipt(group,original,d.id,r.id,d.revision);
    return {group};
  }
  if(d.rule==='pair-ratio-v1'){
    if(!('zone' in report)||!r.receiptHash||typeof r.coverageComplete!=='boolean')checkFailed();
    const ratio:PairRatioReceipt={summary:{id:r.id,projectId:d.projectId,definitionId:d.id,definitionHash:d.definitionHash,
      fingerprint:r.fingerprint,auditId:r.audit.id,createdAt:r.createdAt,coverageComplete:r.coverageComplete,
      receiptHash:r.receiptHash},definition:d,report};
    await assertRatioReceipt(ratio,d,original);
    return {ratio};
  }
  if(!('auditId' in report)||!r.receiptHash||r.audit.id!==report.auditId)checkFailed();
  const pair:PairReceipt={summary:{id:r.id,projectId:d.projectId,definitionId:d.id,definitionHash:d.definitionHash,
    fingerprint:r.fingerprint,auditId:r.audit.id,createdAt:r.createdAt,receiptHash:r.receiptHash},definition:d,report};
  await validatePairReceipt(pair,d,original);
  return {pair};
}

function Receipt({base,detail,r}:{base:string;detail:MetricArtifactDetail;r:RecordRef}){
  const [body,show]=useState<Body|null>(null),[err,warn]=useState('');
  const [busy,loading]=useState(false);
  const pending=useRef<AbortController|null>(null);
  const url=path(base,detail.item.id)+'/receipts/'+encodeURIComponent(r.id)+'/download';
  useEffect(()=>()=>pending.current?.abort(),[]);
  async function open(){
    if(body){show(null);return;}
    if(pending.current)return;
    const ctl=new AbortController();pending.current=ctl;loading(true);warn('');
    const timer=setTimeout(()=>ctl.abort(),30000);
    try{
      const data=await verifiedReport(detail,r,url,ctl.signal);
      if(!ctl.signal.aborted)show(data);
    }catch(error){
      warn(ctl.signal.aborted?'读取回执超时，请重试。':toApiClientError(error).message);
    }finally{clearTimeout(timer);pending.current=null;loading(false);}
  }
  return <>
    <div className="am-between">
      <details className="am-metadata">
        <summary>回执编号与校验值</summary>
        <p>原回执 <code>{r.id}</code></p>
        <p>审计记录 <code>{r.audit.id}</code> · {formatDateTime(r.audit.at)}</p>
        <p>原核验指纹 <code>{r.fingerprint}</code></p>
        {r.receiptHash&&<p>归档指纹 <code>{r.receiptHash}</code></p>}
        <p>原文 SHA-256 <code>{r.sha256}</code> · {r.sizeBytes} 字节</p>
      </details>
      <div className="am-row">
        <Button size="sm" disabled={busy} onClick={()=>void open()} aria-expanded={!!body}>
          {busy?'核对原文中…':body?'收起原回执':'查看原回执'}
        </Button>
        <a className="btn btn-secondary btn-sm" href={apiUrl(url)} download>下载原回执 · {formatBytes(r.sizeBytes)}</a>
      </div>
    </div>
    {err&&<Alert tone="danger" title="回执未通过检查">{err}</Alert>}
    {body&&<div className="mt-root am-report" data-testid="am-report">
      <p className="am-note">原项目当时的结果，未重新执行。原文校验通过不代表本项目可以沿用。</p>
      {body.group?<GroupResult data={body.group.report} stored imported/>:
        body.ratio?<PairRatioProof report={body.ratio.report} receipt={body.ratio} phase="historical" imported/>:
        <PairProof data={body.pair.report} name={body.pair.definition.query.master.key}
          archive={{receipt:body.pair,historical:true}} imported/>}
    </div>}
  </>;
}
function Receipts({base,detail,requested}:{base:string;detail:MetricArtifactDetail;requested:string}){
  const [id,pick]=useState(requested);
  const all=[...detail.item.receipts].sort((a,b)=>b.createdAt.localeCompare(a.createdAt)||a.id.localeCompare(b.id));
  const current=id?all.find(r=>r.id===id):all[0];
  if(!all.length&&!requested)return <p className="am-note">该版本未附复算回执。</p>;
  return <div className="am-stack am-receipts">
    <label className="field"><span className="field-label">原复算记录 · {all.length} 份</span>
      <select className="input" aria-label="选择迁入回执" value={current?.id??''} onChange={e=>pick(e.target.value)}>
        {!current&&<option value="">未找到指定回执</option>}
        {all.map(r=><option key={r.id} value={r.id}>{formatDateTime(r.createdAt)} · {short(r.id)}</option>)}
      </select>
    </label>
    {current?<Receipt base={base} detail={detail} r={current} key={current.id}/>:<Alert tone="warning" title="没有匹配的原回执">未用其他回执代替引用，请核对来源。</Alert>}
  </div>;
}

const role=(item:MetricArtifactSummary,i:number)=>item.kind==='group'?'分组表':item.kind==='ratio'?(i===0?'合同表':'流水表'):i===0?'主表':'明细表';
function SourcePins({base,d}:{base:string;d:MetricArtifactDetail}){
  const x=d.item;
  return <div className="am-pins">
    {x.mapped.map((p,i)=>{
      const from=x.origin.inputs[i]!;
      return <div className="am-stack" key={p.assetId}>
        <div className="am-between">
          <strong>{role(x,i)} · {p.rows} 行</strong>
          <Link className="mt-link" to={base+'/assets/'+p.assetId}>打开映射资产</Link>
        </div>
        <p>原版本 <code>{short(from.versionId)}</code> → 此处 <code>{short(p.versionId)}</code></p>
        <p className="am-note">{p.fields.join('、')}</p>
      </div>;
    })}
  </div>;
}
function Metadata({d}:{d:MetricArtifactDetail}){
  const {item:x,definition}=d;
  const o=x.origin;
  return <details className="am-metadata">
    <summary>原定义、签认依据与完整映射</summary>
    <p>原项目 <code>{o.projectId}</code> · 定义 <code>{o.definitionId}</code></p>
    <p>规则 <code>{o.rule}</code> · 保存于 {formatDateTime(o.createdAt)}</p>
    <p>审计记录 <code>{o.audit.id}</code> · {formatDateTime(o.audit.at)}</p>
    <p>定义指纹 <code>{o.definitionHash}</code></p>
    <p>原文 SHA-256 <code>{x.definition.sha256}</code> · {x.definition.sizeBytes} 字节</p>
    {x.mapped.map((p,i)=><div key={p.assetId} className="am-pairing">
      <strong>{role(x,i)}</strong>
      <p>原资产 <code>{o.inputs[i]!.assetId}</code> · 版本 <code>{o.inputs[i]!.versionId}</code></p>
      <p>映射至 <code>{p.assetId}</code> · 版本 <code>{p.versionId}</code></p>
      <p>内容 <code>{p.contentHash}</code><br/>结构 <code>{p.schemaHash}</code></p>
    </div>)}
    <pre tabIndex={0} aria-label="原指标定义 JSON">{JSON.stringify(definition,null,2)}</pre>
    <p>SHA-256 用来核对内容是否一致，不能代替身份认证。</p>
  </details>;
}
function Detail({base,id,archived,requested}:{base:string;id:string;archived:boolean;requested:string}){
  const [retry,refresh]=useState(0);
  const state=useArtifact(base,id,retry);
  if(!state)return <Skeleton lines={3}/>;
  const d=state.result;
  if(!d)return <Alert tone="danger" title="无法核对原定义" action={<Button onClick={()=>refresh(n=>n+1)}>重试</Button>}>
    {state.error}
  </Alert>;
  const {item:x,definition,derived}=d;
  return <div className="am-stack am-detail" data-testid="am-detail">
    <div className="am-between">
      <div><h3>{x.name}</h3>
        <p className="am-note">{'meaning' in definition?definition.meaning:definition.rule==='pair-ratio-v1'?
          definition.query.from+' 至 '+definition.query.asOf+' · 上海自然日 · '+ratioPolicy(definition.query):'主表按键汇总明细金额（元） · 1:N'}</p>
      </div>
      <div className="am-row">
        <a className="btn btn-secondary btn-sm" href={apiUrl(path(base,x.id)+'/download')} download>下载原定义</a>
        {!archived&&(x.kind==='ratio'?<Link className="btn btn-secondary btn-sm" to={base+'/metrics?view=ratio'}>独立新建回款率</Link>:
          <Link className="btn btn-primary btn-sm" to={base+'/metrics?view='+x.kind+'&history='+x.id}>基于历史新建草稿</Link>)}
      </div>
    </div>
    {x.kind==='ratio'&&<p className="am-note">比率历史仅供查证，不会恢复执行权限。要在本项目使用，请核对新关系和字段签认后独立建口径。</p>}
    <SourcePins base={base} d={d}/>
    <Metadata d={d}/>
    {derived.length>0&&<div className="am-row"><strong>已衍生</strong>
      {derived.map(v=><Link key={v.id} title={v.definitionHash} className="mt-link"
        to={base+'/metrics?view='+x.kind+'&pane=saved&metric='+v.id}>
        打开新定义 · {version(v.revision)} · {short(v.id)}
      </Link>)}
    </div>}
    <Receipts base={base} detail={d} requested={requested} key={requested}/>
  </div>;
}

export function ArchivedMetricPanel({base,archived}:{base:string;archived:boolean}){
  const {hash,search}=useLocation();
  const receipt=new URLSearchParams(search).get('receipt')??'';
  const exactReceipt=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(receipt)?receipt:'';
  const start=hash.match(/^#metric-history-([0-9a-f]{64})$/)?.[1]??'';
  const [choice,pick]=useState(''),[reload,retry]=useState(0);
  const panel=useRef<HTMLElement>(null);
  const list=useRead<{items:MetricArtifactSummary[]}>(base+'/backup-metric-artifacts',reload);
  const items=list?.data?.items;
  const target=choice||start;
  const selected=items?.find(x=>x.id===target)??(!target?items?.[0]:null);
  useEffect(()=>{pick('');},[start]);
  useEffect(()=>{
    const node=panel.current;
    const scroller=node?.closest('.workspace-scroll');
    if(!start||!items||!node||!scroller)return;
    node.focus({preventScroll:true});
    // Keep the shell's top bar in place; scrollIntoView also scrolls overflow:hidden ancestors.
    scroller.scrollTop+=node.getBoundingClientRect().top-scroller.getBoundingClientRect().top-14;
  },[items,start]);
  if(list?.error)return <Alert title="无法读取迁入指标" tone="danger"
    action={<Button onClick={()=>retry(v=>v+1)}>重试</Button>}>{list.error}</Alert>;
  if(!items||(!items.length&&!start))return null;
  return <section className="card am-card" ref={panel} tabIndex={-1} id={'metric-history-'+target}
    aria-labelledby="am-title" data-testid="metric-artifacts">
    <div className="card-header">
      <div className="card-title-group"><h2 id="am-title">迁入的单表与双表指标</h2><Badge tone="neutral">只读历史</Badge></div>
      <Button size="sm" variant="ghost" onClick={()=>retry(v=>v+1)}>刷新历史</Button>
    </div>
    <div className="card-body am-stack">
      <p className="am-note">共 {items.length} 个定义版本，{items.reduce((n,x)=>n+x.receipts.length,0)} 份回执。旧签认不会授予新项目执行或发布权限。</p>
      <select className="input" aria-label="选择迁入定义" value={selected?.id??''} onChange={e=>pick(e.target.value)}>
        {!selected&&<option value="">请重新选择</option>}
        {items.map(x=><option key={x.id} value={x.id}>{summary(x)} · {short(x.origin.definitionId)} · {x.receipts.length} 份回执</option>)}
      </select>
      {selected?<Detail base={base} id={selected.id} archived={archived} requested={selected.id===start?exactReceipt:''} key={selected.id+':'+reload}/>:
        <Alert tone="warning" title="该记录不在此项目中">请核对项目并重新选择定义。</Alert>}
    </div>
  </section>;
}

type ArtifactDraft<D extends GroupMetricDefinition|PairDefinition> = {
  historyId:string;original:D;mapped:MetricArtifactSummary['mapped'];relationshipIds:string[];
};
export type GroupOrigin=ArtifactDraft<GroupMetricDefinition>;
export type PairOrigin=ArtifactDraft<PairDefinition>;

function Rebind({base,d,refresh,children}:{base:string;d:MetricArtifactDetail;refresh:()=>void;children:ReactNode}){
  const [accepted,set]=useState<Set<string>>(new Set());
  const [approved,allow]=useState(false);
  const {item:x,rebind}=d;
  const expected=x.mapped.flatMap((pin,i)=>pin.fields.map(key=>{
    const field=rebind.fields.find(f=>f.assetId===pin.assetId&&f.versionId===pin.versionId&&f.key===key);
    return {key,i,token:pin.assetId+':'+key,ready:field?.ready===true};
  }));
  const fieldsOK=expected.length>0&&expected.every(v=>v.ready);
  const pair=x.kind==='pair';
  const relationOK=!pair||(rebind.relationshipRequired&&rebind.relationshipIds.length>0);
  const fresh=!!rebind.inputsActive&&fieldsOK&&relationOK;
  const confirmed=fresh&&expected.every(v=>accepted.has(v.token));
  const canEdit=confirmed&&approved;
  function toggle(token:string){
    allow(false);
    set(old=>{
      const a=new Set(old);
      if(a.has(token))a.delete(token);else a.add(token);
      return a;
    });
  }
  return <div className="am-stack">
    <section className="card am-card" aria-label="重新确认映射" data-testid="am-rebind">
      <div className="card-header">
        <div className="card-title-group"><h2>基于历史新建草稿</h2><Badge tone="neutral">不继承旧签认</Badge></div>
        <Link className="mt-link" to={index(base,x.id)}>回看历史</Link>
      </div>
      <div className="card-body am-stack">
        <div><strong>{summary(x)}</strong>
          <p className="am-note">{'meaning' in d.definition?d.definition.meaning:'按主键汇总明细金额（元） · 1:N，保留无明细主键'}</p>
        </div>
        <SourcePins base={base} d={d}/>
        {!canEdit?<><p className="am-note">逐项确认本项目的封存版本和字段。{'amount' in d.definition.query&&d.definition.query.amount&&'金额单位须为元。'}只使用恢复后的新签认{pair?'和重新确认的 1:N 关系':''}。</p>
          <div className="am-fields">
            {expected.map(f=><label key={f.token} className="am-field">
              <input type="checkbox" disabled={!rebind.inputsActive||!f.ready} checked={accepted.has(f.token)}
                onChange={()=>toggle(f.token)}/>
              <span>{role(x,f.i)}：<code>{f.key}</code></span>
              <span data-ready={f.ready}>{f.ready?'已重新签认':'须重新签认'}</span>
            </label>)}
          </div>
          {!fresh&&<Alert tone="warning" title="当前还不能重算" action={<Link className="btn btn-secondary btn-sm" to={base+'/knowledge'}>知识与关联</Link>}>
            {!rebind.inputsActive?'映射的封存版本已不是当前版本。请独立新建指标，不要沿用此草稿。':
              !fieldsOK?'请在本项目重新签认上方待处理字段，再返回此页。':'请用上述字段新建并确认单键 1:N 关系，再刷新映射。'}
          </Alert>}
          <div className="am-between">
            <Button size="sm" onClick={refresh}>刷新映射</Button>
            <Button variant="primary" disabled={!confirmed} onClick={()=>allow(true)}>确认映射与口径</Button>
          </div>
        </>:<p role="status" className="am-note">已确认映射。请核对下方设置、试算并保存为新定义，再手动复算留档。旧定义和回执不会改变。</p>}
      </div>
    </section>
    {canEdit&&children}
  </div>;
}
type DraftProps={base:string;id:string;refresh:()=>void}&(
  {kind:'group';render:(value:GroupOrigin)=>ReactNode}|{kind:'pair';render:(value:PairOrigin)=>ReactNode});
export function ArchiveDraft(props:DraftProps){
  const {base,id,refresh}=props;
  const state=useArtifact(base,id,0);
  const d=state?.result;
  if(!state)return <Skeleton lines={3}/>;
  if(!d||props.kind!==d.item.kind)return <Alert tone="danger" title="历史定义不可用"
    action={<Link className="btn btn-secondary btn-sm" to={base+'/backups'}>返回备份与恢复</Link>}>
    {state.error??'类型或项目不符，请从迁入记录重新选择。'}
  </Alert>;
  const meta={historyId:id,mapped:d.item.mapped,relationshipIds:d.rebind.relationshipIds};
  return <Rebind base={base} d={d} refresh={refresh}>
    {'revision' in d.definition?props.kind==='group'&&props.render({...meta,original:d.definition}):
      props.kind==='pair'&&d.definition.rule==='left-1n-yuan-v1'&&props.render({...meta,original:d.definition})}
  </Rebind>;
}

export function OmissionList({items}:{items:MetricArtifactOmission[]}){
  const receipts=items.reduce((n,v)=>n+v.receiptIds.length,0);
  if(!items.length)return null;
  return <details className="am-metadata am-omit">
    <summary>精简包省略清单 · {items.length} 个定义版本、{receipts} 份回执</summary>
    <ul>
      {items.map(x=><li key={[x.kind,x.projectId,x.definitionId,x.revision].join(':')}>
        <strong>{kinds[x.kind]} · {version(x.revision)}</strong>
        <p>原项目 <code>{x.projectId}</code> · 定义 <code>{x.definitionId}</code></p>
        {x.receiptIds.length>0&&<p>回执 <code>{x.receiptIds.join('、')}</code></p>}
      </li>)}
    </ul>
  </details>;
}
export function RestoreMetricSummary({preview}:{preview:ProjectRestorePreview}){
  const c=preview.metricArtifacts;
  return <div className="am-preview">
    {c&&<p>迁入为只读历史：单表 {c.groupDefinitions} 个定义版本、{c.groupReceipts} 份回执；双表 {c.pairDefinitions} 个口径、{c.pairReceipts} 份回执
      {c.ratioDefinitions?'；双表回款率 '+c.ratioDefinitions+' 个口径、'+(c.ratioReceipts??0)+' 份回执':''}。</p>}
    {preview.omittedMetricArtifacts&&<OmissionList items={preview.omittedMetricArtifacts}/>}
  </div>;
}

export function BackupCapacity({data,busy,refresh,light}:{data:MetricArtifactPreflight;busy:boolean;refresh:()=>void;light:()=>void}){
  const [consent,agree]=useState(false);
  const receiptCount=data.omitted.reduce((n,v)=>n+v.receiptIds.length,0);
  return <section className="card am-card" aria-label="备份容量与范围" data-testid="am-preflight">
    <div className="card-header">
      <div className="card-title-group">
        <h2>备份容量与范围</h2>
        <Badge tone={data.completeAllowed?'neutral':'warning'}>{data.completeAllowed?'预估未超限':'完整备份受限'}</Badge>
      </div>
      <Button size="sm" variant="ghost" disabled={busy} onClick={refresh}>重新估算</Button>
    </div>
    <div className="card-body am-stack">
      <div className="am-stats">
        <div><span>预计指标证据</span><strong>{formatBytes(data.estimatedArchiveBytes)}</strong></div>
        <div><span>证据与资产预计解压</span><strong>{formatBytes(data.estimatedTotalBytes)} / {formatBytes(data.limits.totalBytes)}</strong></div>
        <div><span>可迁入的指标历史</span><strong>{data.omitted.length} 个定义版本 · {receiptCount} 份回执</strong></div>
      </div>
      {!data.completeAllowed&&<Alert title="不会自动改为精简包" tone="warning">{data.reason??'完整备份超出容量限制。'}</Alert>}
      <p className="am-note">ZIP 上限为 {formatBytes(data.limits.zipBytes)}，暂不支持分卷。可在已存指标中逐份下载，再决定是否精简。最终大小和条目数在创建时校验。</p>
      {data.omitted.length>0&&<>
        <OmissionList items={data.omitted}/>
        <div className="am-between">
          <label className="mt-consent">
            <input type="checkbox" checked={consent} onChange={e=>agree(e.target.checked)} disabled={busy}/>
            我同意在精简包中省略以上指标定义及回执，保留资产等其他备份内容。
          </label>
          <Button size="sm" disabled={!consent||busy} onClick={()=>{agree(false);light();}}>创建精简包</Button>
        </div>
      </>}
    </div>
  </section>;
}
