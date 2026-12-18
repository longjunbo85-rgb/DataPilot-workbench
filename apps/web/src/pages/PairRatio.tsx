import {useEffect, useRef, useState, type FormEvent, type ReactNode} from 'react';
import {Link} from 'react-router-dom';
import type {PairRatioDefinition, PairRatioQuery, PairRatioReport} from '@datapilot/contracts';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Skeleton} from '../components/ui/Skeleton';
import {apiPost, toApiClientError} from '../lib/api';
import {useRead} from './SqlPilotShared';
import type {Dictionary, Field, Relation, Relations} from './knowledgeTypes';
import {PairRatioArchive} from './PairRatioArchive';
import {PairRatioProof, ratioFocus} from './PairRatioProof';
import {assertRatioDefinition, assertRatioReport, ratioSame, ratioUrl} from './PairRatioSchemas';
import './PairRatio.css';

const bindingKeys=['contractAmount','contractDate','group','receiptId','receiptAmount','receiptDate'] as const;
type Role = typeof bindingKeys[number];
type Choices = Record<Role,string>;
const empty=():Choices=>({contractAmount:'',contractDate:'',group:'',receiptId:'',receiptAmount:'',receiptDate:''});
const signed=(f:Field)=>f.status==='confirmed'&&!!f.confirmed;
const eligible=(r:Relation)=>r.status==='confirmed'&&!r.report.blocked&&r.cardinality==='1:N'&&
  !r.window&&r.leftKeys.length===1&&r.rightKeys.length===1&&r.leftAssetId!==r.rightAssetId;
const pin=(f:Field)=>({key:f.fieldKey,revision:f.revision,knowledgeId:f.confirmed!.id});
const day=(s:string)=>/^[1-9]\d{3}-\d{2}-\d{2}$/.test(s)&&!Number.isNaN(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
const title:Record<Role,string>={
  contractAmount:'合同金额字段',contractDate:'合同生效日期',group:'按合同字段分组',
  receiptId:'流水业务编号',receiptAmount:'到账金额字段',receiptDate:'流水到账日期'
};

function Side({relation,pin:field,left,children}:{relation:Relation;pin:Field|undefined;left:boolean;children:ReactNode}){
  const version=left?relation.leftVersionId:relation.rightVersionId;
  const rows=left?relation.report.leftRows:relation.report.rightRows;
  return <section className="pr-input-card" aria-label={left?'合同主表':'到账明细表'}>
    <div className="pr-side-title">
      <span className="pr-step">{left?'01':'02'}</span>
      <div><h3>{left?'生效合同':'到账流水'}</h3>
        <p>{field?.assetName??'未确认字段'} · {rows} 行 · 版本 <code>{version.slice(0,8)}</code></p>
      </div>
    </div>
    <div className="pr-fixed-key">{left?'合同主键':'关联外键'} <code>{field?.fieldKey??'未签认'}</code>
      {field&&<span>签认 v{field.revision}</span>}
    </div>
    {children}
  </section>;
}

function RatioDraft({base,openDefinition,refresh}:{base:string;openDefinition:(id:string)=>void;refresh:()=>void}){
  const [offset,setOffset]=useState(0);
  const dictionary=useRead<Dictionary>(base+'/knowledge',0);
  const links=useRead<Relations>(base+'/relationships?offset='+offset+'&limit=100',0);
  const [relationId,pickRelation]=useState('');
  const [fields,pickFields]=useState<Choices>(empty);
  const [from,setFrom]=useState('');
  const [asOf,setThrough]=useState('');
  const [zero,setZero]=useState(false);
  const [report,setReport]=useState<PairRatioReport|null>(null);
  const [name,setName]=useState('');
  const [running,setRun]=useState(false),[saving,setSaving]=useState(false);
  const [error,warn]=useState(''),[saveError,warnSave]=useState('');
  const work=useRef<AbortController|null>(null);
  const intent=useRef<{key:string;requestId:string}|null>(null);
  const draft=useRef<HTMLElement>(null), result=useRef<HTMLDivElement>(null);
  useEffect(()=>()=>work.current?.abort(),[]);
  useEffect(()=>{if(report)ratioFocus(result.current);},[report]);

  const relations=links?.data?.items.filter(eligible)??[];
  const relation=relations.find(r=>r.id===relationId);
  const all=dictionary?.data?.items??[];
  const forSide=(left:boolean)=>all.filter(f=>signed(f)&&f.assetId===(left?relation?.leftAssetId:relation?.rightAssetId)&&
    f.assetVersionId===(left?relation?.leftVersionId:relation?.rightVersionId));
  const left=forSide(true),right=forSide(false);
  const master=left.find(f=>f.fieldKey===relation?.leftKeys[0]);
  const detail=right.find(f=>f.fieldKey===relation?.rightKeys[0]);
  const keyUnitsAgree=(master?.confirmed?.unit??'')===(detail?.confirmed?.unit??'');
  const onLeft=(k:Role)=>!k.startsWith('receipt');
  const choices=(role:Role,reserve=true)=>{
    const leftSide=onLeft(role);
    return (leftSide?left:right).filter(f=>f.fieldKey!==(leftSide?master:detail)?.fieldKey&&
      (!role.endsWith('Amount')||f.confirmed?.unit==='元')&&
      (!reserve||!bindingKeys.some(k=>k!==role&&onLeft(k)===leftSide&&fields[k]===f.fieldKey)));
  };
  const binding=Object.fromEntries(bindingKeys.map(k=>[k,choices(k).find(f=>f.fieldKey===fields[k])])) as Record<Role,Field|undefined>;
  const {contractAmount,contractDate,group,receiptId,receiptAmount,receiptDate}=binding;
  const period=day(from)&&day(asOf)&&from<=asOf;
  const ready=!!(relation&&master&&detail&&keyUnitsAgree&&contractAmount&&contractDate&&receiptId&&receiptAmount&&receiptDate&&
    (!fields.group||group)&&period);
  function clear(){
    setReport(null);warn('');warnSave('');setName('');intent.current=null;
  }
  function change(id:string){
    clear();pickRelation(id);pickFields(empty());
    // The accounting judgment belongs to these inputs, not an unrelated relation.
    setZero(false);
  }
  function field(role:Role,optional=false){
    const options=choices(role);
    return <label className="field">
      <span className="field-label">{title[role]}{role.endsWith('Amount')?' · 元':optional?' · 可选':''}</span>
      <select aria-label={title[role]} className="input" value={fields[role]} onChange={e=>{
        clear();const v=e.target.value;pickFields(old=>({...old,[role]:v}));
      }} disabled={!options.length&&!fields[role]}>
        <option value="">{optional?'不分组，仅看全体和合同':!options.length?'没有符合条件的列':'请选择签认字段'}</option>
        {!!fields[role]&&!options.some(f=>f.fieldKey===fields[role])&&
          <option value={fields[role]} disabled>{fields[role]} · 不再可用</option>}
        {options.map(f=><option key={f.fieldKey} value={f.fieldKey}>{f.fieldName} · v{f.revision}</option>)}
      </select>
    </label>;
  }
  async function check(e:FormEvent){
    e.preventDefault();
    if(!ready||!relation||!master||!detail||!contractAmount||!contractDate||!receiptId||!receiptAmount||!receiptDate||work.current)return;
    clear();setRun(true);
    const q:PairRatioQuery={rule:'pair-ratio-v1',relationId:relation.id,leftVersionId:relation.leftVersionId,
      rightVersionId:relation.rightVersionId,contractKey:pin(master),contractAmount:pin(contractAmount),contractDate:pin(contractDate),
      group:group?pin(group):null,receiptKey:pin(detail),receiptId:pin(receiptId),receiptAmount:pin(receiptAmount),
      receiptDate:pin(receiptDate),from,asOf,noReceipts:zero?'confirmed-zero':'missing'};
    const ctl=new AbortController();work.current=ctl;
    try{
      const {data}=await apiPost<PairRatioReport>(base+'/metrics/pair-ratio-check',q,{signal:ctl.signal,timeoutMs:30000});
      await assertRatioReport(data,base,q);
      if(data.source.left.assetId!==relation.leftAssetId||data.source.right.assetId!==relation.rightAssetId)throw Error("返回的证据不是所选关系的两张表。");
      if(!ctl.signal.aborted&&work.current===ctl){
        setReport(data);setName(q.from+' 至 '+q.asOf+' 回款率');
      }
    }catch(e){if(!ctl.signal.aborted)warn(toApiClientError(e).message);}
    finally{if(work.current===ctl){work.current=null;setRun(false);}}
  }
  async function save(){
    const value=name.trim();
    if(!report?.verified||!report.total.contracts||!value||work.current)return;
    warnSave('');setSaving(true);
    const ctl=new AbortController();work.current=ctl;
    const key=report.fingerprint+':'+value;
    if(intent.current?.key!==key)intent.current={key,requestId:crypto.randomUUID()};
    try{
      const {data}=await apiPost<{definition:PairRatioDefinition;created:boolean;replayed:boolean}>(ratioUrl(base),{
        name:value,query:report.query,expectedFingerprint:report.fingerprint,requestId:intent.current.requestId
      },{signal:ctl.signal,timeoutMs:30000});
      const d=data.definition;
      await assertRatioDefinition(d,base,report.query);
      if(data.created===data.replayed||d.name!==value||d.expectedFingerprint!==report.fingerprint||
        !ratioSame(d.source,report.source))throw Error('保存结果与试算的来源或口径不符。');
      if(!ctl.signal.aborted)openDefinition(d.id);
    }catch(e){if(!ctl.signal.aborted)warnSave(toApiClientError(e).message);}
    finally{if(work.current===ctl){work.current=null;setSaving(false);}}
  }
  if(!links||!dictionary)return <Skeleton lines={4}/>;
  if(!links.data||!dictionary.data)return <Alert title="无法读取来源或字典" tone="danger"
    action={<Button onClick={refresh}>重试</Button>}>{links.error??dictionary.error}</Alert>;
  const blockedKeys=relation&&(!master||!detail||!keyUnitsAgree);
  const missingFields=!!relation&&bindingKeys.filter(k=>k!=='group').some(k=>!choices(k,false).length);
  return <>
    <section ref={draft} tabIndex={-1} className="panel gm-panel mt-pair pr-pane" aria-labelledby="pr-draft-title" data-testid="pr-draft">
      <div className="mt-bar"><h2 id="pr-draft-title" className="panel-title">选择来源与口径</h2>
        <Badge tone="neutral">试算不留档</Badge>
      </div>
      <form onSubmit={e=>void check(e)} className="mt-stack">
        <fieldset className="mt-settings" disabled={running||saving} aria-label="双表回款率设置">
          {relations.length>0?<label className="field"><span className="field-label">签认关系 · 合同 → 流水</span>
            <select aria-label="回款率签认关系" value={relationId} onChange={e=>change(e.target.value)} className="input">
              <option value="">选择单键 1:N 关系</option>
              {relations.map(r=><option key={r.id} value={r.id}>{r.label} · {r.leftKeys[0]} → {r.rightKeys[0]} · {r.id.slice(0,8)}</option>)}
            </select>
          </label>:<Alert tone="warning" title={offset||links.data.hasMore?'此页没有可用关系':'尚无可用于回款率的关系'}
            action={<Link className="mt-link" to={base+'/knowledge'}>知识与关联</Link>}>
            请先确认合同主键到流水关联键的 1:N 关系。两张表各有一个键，且不使用关系日期窗。
          </Alert>}
          {(offset>0||links.data.hasMore)&&<div className="mt-actions">
            <Button type="button" size="sm" disabled={!offset} onClick={()=>{change('');setOffset(n=>n-100);}}>上一批关系</Button>
            <Button type="button" size="sm" disabled={!links.data.hasMore} onClick={()=>{change('');setOffset(n=>n+100);}}>下一批关系</Button>
          </div>}
          {relation&&<>
            {blockedKeys&&<Alert tone="warning" title="关联键缺少有效签认，或两侧单位不一致"
              action={<Link className="mt-link" to={base+'/knowledge'}>核实签认</Link>}/>}
            <div className="pr-sides">
              <Side relation={relation} left pin={master}>
                {field('contractAmount')}{field('contractDate')}{field('group',true)}
                <p className="mt-hint">输入应为有效合同；本口径不推断取消状态。</p>
              </Side>
              <Side relation={relation} left={false} pin={detail}>
                {field('receiptId')}{field('receiptAmount')}{field('receiptDate')}
              </Side>
            </div>
            {missingFields&&<Alert tone="warning" title="先签认待用字段"
              action={<Link className="mt-link" to={base+'/knowledge'}>前往字段字典</Link>}>
              两侧金额单位均须为元，流水编号和业务日期均须有有效签认；只有所选封存版本的字段可用。
            </Alert>}
            <div className="pr-period">
              <div><h3>业务期间</h3><p className="mt-hint">上海自然日，含首尾。只计本期生效合同和该期间到账，不含跨期存量合同。</p></div>
              <label className="field"><span className="field-label">开始日期</span>
                <input aria-label="开始日期" className="input" type="date" value={from} onChange={e=>{clear();setFrom(e.target.value);}}/>
              </label>
              <label className="field"><span className="field-label">截至日期</span>
                <input aria-label="截至日期" className="input" type="date" value={asOf} onChange={e=>{clear();setThrough(e.target.value);}}/>
              </label>
            </div>
            {from&&asOf&&!period&&<p className="mt-attention" role="status">请选择有效日期，结束日不能早于开始日。</p>}
            <fieldset className="pr-policy">
              <legend>无流水时</legend>
              <label className="pr-policy-option">
                <input name="no-receipts" type="radio" checked={!zero} onChange={()=>{clear();setZero(false);}}/>
                <span><strong>保留缺失，不计零</strong><small>默认。覆盖不完整时，不出具该范围的回款率。</small></span>
              </label>
              <label className="pr-policy-option">
                <input name="no-receipts" type="radio" checked={zero} onChange={()=>{clear();setZero(true);}}/>
                <span><strong>确认无流水即未到账</strong><small>只对当期无流水的合同计零。流水有记录但金额缺失时仍不计零。</small></span>
              </label>
            </fieldset>
          </>}
        </fieldset>
        <div className="mt-bar pr-submit">
          <p className="mt-hint">每表最多 5,000 行、4 MiB。不支持负合同额或早于生效日的预付款；负流水计作退款。</p>
          <Button variant="primary" type="submit" disabled={!ready||running||saving}>
            {running?'核对中…':'试算并独立复算'}
          </Button>
        </div>
      </form>
      {running&&<p role="status" className="mt-hint">正在按合同聚合流水并独立复算，尚未生成归档回执。</p>}
      {error&&<Alert tone="danger" title="回款率试算未完成" action={<Button size="sm" onClick={refresh}>刷新来源</Button>}>{error}</Alert>}
    </section>
    {report&&<div className="pr-result" ref={result} tabIndex={-1}>
      <PairRatioProof report={report} phase="trial">
        <Button size="sm" onClick={()=>ratioFocus(draft.current)}>返回设置</Button>
      </PairRatioProof>
      {report.verified&&report.total.contracts>0&&<section aria-label="保存口径" className="panel gm-panel mt-pair pr-pane">
        <div><h2 className="panel-title">保存为新口径</h2>
          <p className="mt-hint">保留来源、签认、期间与缺失策略。保存后仍需手动复算留档；一致不等于业务完整或已发布。</p>
        </div>
        <div className="pr-save">
          <label className="field"><span className="field-label">口径名称</span>
            <input aria-label="回款率口径名称" className="input" value={name} disabled={saving} maxLength={80}
              onChange={e=>{setName(e.target.value);warnSave('');}}/>
          </label>
          <Button variant="primary" disabled={!name.trim()||saving} onClick={()=>void save()}>{saving?'保存中…':'保存回款率口径'}</Button>
        </div>
        {saveError&&<Alert tone="danger" title="未保存口径">{saveError}</Alert>}
      </section>}
    </div>}
  </>;
}

export function PairRatio({base,saved,id,openSaved,openTrial,refresh}:{base:string;saved:boolean;id:string|null;
  openSaved:(id?:string)=>void;openTrial:()=>void;refresh:()=>void}){
  return <>
    <nav className="pr-switch" aria-label="回款率视图">
      <Button variant={saved?'ghost':'secondary'} aria-current={!saved?'page':undefined} onClick={openTrial}>新建试算</Button>
      <Button variant={saved?'secondary':'ghost'} aria-current={saved?'page':undefined} onClick={()=>openSaved()}>已存回款率口径</Button>
    </nav>
    {saved?<PairRatioArchive base={base} initial={id} back={openTrial}/>:
      <RatioDraft base={base} refresh={refresh} openDefinition={openSaved}/>}
  </>;
}
