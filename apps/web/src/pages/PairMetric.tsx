import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { PairDefinition, PairQuery, PairReport } from '@datapilot/contracts';
import { apiPost, toApiClientError } from '../lib/api';
import { Alert } from '../components/ui/Alert';
import { Button } from '../components/ui/Button';
import { Skeleton } from '../components/ui/Skeleton';
import { useRead } from './SqlPilotShared';
import type { Dictionary, Field, Relation, Relations } from './knowledgeTypes';
import { PairProof, validatePair, validatePairDefinition } from './PairProof';
import { PairArchivePanel } from './PairArchivePanel';
import type { PairOrigin } from './ArchivedMetricPanel';

const eligible=(r:Relation)=>r.status==='confirmed'&&!r.report.blocked&&r.cardinality==='1:N'&&!r.window&&
  r.leftKeys.length===1&&r.rightKeys.length===1&&r.leftAssetId!==r.rightAssetId;
const signed=(f:Field)=>f.status==='confirmed'&&!!f.confirmed;
const pin=(f:Field)=>({key:f.fieldKey,revision:f.revision,knowledgeId:f.confirmed!.id});
export function PairMetric({base,refresh,initial,origin,openNew}:{base:string;refresh:()=>void;initial?:string|null;
  origin?:PairOrigin;openNew?:(id:string)=>void}){
  const [archive,setArchive]=useState<string|null>(initial??null);
  const [name,setName]=useState('');
  const [saving,setSaving]=useState(false);
  const [saveError,setSaveError]=useState('');
  const intent=useRef<{key:string;id:string}|null>(null);
  const [offset,setOffset]=useState(0);
  const links=useRead<Relations>(base+'/relationships?offset='+offset+'&limit=100',0);
  const dictionary=useRead<Dictionary>(base+'/knowledge',0);
  const [id,setId]=useState('');
  const [money,setMoney]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [result,setResult]=useState<PairReport|null>(null);
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  const relations=links?.data?.items.filter(r=>eligible(r)&&(!origin||(
    origin.relationshipIds.includes(r.id)&&r.leftAssetId===origin.mapped[0]?.assetId&&
    r.rightAssetId===origin.mapped[1]?.assetId&&r.leftVersionId===origin.mapped[0]?.versionId&&
    r.rightVersionId===origin.mapped[1]?.versionId&&r.leftKeys[0]===origin.original.query.master.key&&
    r.rightKeys[0]===origin.original.query.detail.key)))??[];
  const relation=relations.find(r=>r.id===id);
  const fields=dictionary?.data?.items??[];
  const master=fields.find(f=>f.assetId===relation?.leftAssetId&&f.assetVersionId===relation.leftVersionId&&
    f.fieldKey===relation.leftKeys[0]&&signed(f));
  const items=fields.filter(f=>f.assetId===relation?.rightAssetId&&f.assetVersionId===relation.rightVersionId&&signed(f));
  const detail=items.find(f=>f.fieldKey===relation?.rightKeys[0]);
  const amounts=items.filter(f=>f.fieldKey!==relation?.rightKeys[0]&&f.confirmed?.unit==='元'&&
    (!origin||f.fieldKey===origin.original.query.amount.key));
  const amount=amounts.find(f=>f.fieldKey===money);
  const unitsMatch=(master?.confirmed?.unit??'')===(detail?.confirmed?.unit??'');
  function reset(){
    flight.current?.abort();flight.current=null;setBusy(false);setResult(null);setError('');
    setSaving(false);setSaveError('');setName('');intent.current=null;
  }
  function change(next:string){
    reset();setMoney(next&&origin?origin.original.query.amount.key:'');setId(next);
  }
  async function check(){
    if(!relation||!master||!detail||!amount||!unitsMatch||flight.current)return;
    reset();setBusy(true);
    const c=new AbortController();flight.current=c;
    const q:PairQuery={relationId:relation.id,leftVersionId:relation.leftVersionId,rightVersionId:relation.rightVersionId,
      master:pin(master),detail:pin(detail),amount:pin(amount)};
    try {
      const {data}=await apiPost<PairReport>(base+'/metrics/pair-check',q,{signal:c.signal,timeoutMs:30000});
      await validatePair(data,base,q,relation);
      if(!c.signal.aborted&&flight.current===c){
        setResult(data);setName(origin?.original.name??Array.from(relation.label+' · '+amount.fieldName).slice(0,40).join(''));
      }
    } catch(e) {
      if(!c.signal.aborted&&flight.current===c)setError(toApiClientError(e).message);
    } finally {
      if(flight.current===c){flight.current=null;setBusy(false);}
    }
  }
  async function save(){
    if(!result||!name.trim()||flight.current)return;
    const c=new AbortController();flight.current=c;setSaving(true);setSaveError('');
    const key=result.auditId+':'+name.trim();
    if(intent.current?.key!==key)intent.current={key,id:crypto.randomUUID()};
    try {
      const {data}=await apiPost<{definition:PairDefinition}>(base+'/metrics/pair-definitions',
        {name:name.trim(),requestId:intent.current.id,query:result.query,originAuditId:result.auditId,
          ...(origin?{historyId:origin.historyId}:{}),expectedFingerprint:result.fingerprint},{signal:c.signal,timeoutMs:30000});
      const d=data.definition;
      await validatePairDefinition(d,base);
      if((origin&&origin.original.id===d.id)||d.name!==name.trim()||d.originAuditId!==result.auditId||d.expectedFingerprint!==result.fingerprint||
        d.relationshipHash!==result.relationshipHash||JSON.stringify(d.query)!==JSON.stringify(result.query)||
        JSON.stringify(d.source)!==JSON.stringify(result.source))throw new Error('保存的口径与试算不一致，请刷新检查。');
      if(!c.signal.aborted&&flight.current===c){intent.current=null;if(origin&&openNew)openNew(d.id);else setArchive(d.id);}
    }catch(e){
      if(!c.signal.aborted&&flight.current===c)setSaveError(toApiClientError(e).message);
    }finally{if(flight.current===c){flight.current=null;setSaving(false);}}
  }
  if(archive!==null)return <PairArchivePanel base={base} initial={archive} back={()=>{reset();setArchive(null);}}/>;
  const enter=<Button size="sm" disabled={busy||saving} onClick={()=>setArchive('')}>已存双表口径</Button>;
  if(!links||!dictionary)return <Skeleton lines={4}/>;
  if(!links.data||!dictionary.data)return <>{enter}<Alert tone="danger" title="无法读取核对来源"
    action={<Button onClick={refresh}>重试</Button>}>{links.error??dictionary.error}</Alert></>;
  return <>
    <section className="panel mt-pair gm-panel" aria-label="双表设置">
      <div className="mt-bar"><h2 className="panel-title">按主表逐项核对</h2>{origin?<Link className="mt-link" to={base+'/metrics?view=pair'}>独立新建双表口径</Link>:enter}</div>
      {origin&&<p className="mt-hint">只列出与确认映射一致的新签认关系。选择关系后，请再次核对金额字段。</p>}
      <fieldset className="mt-settings" aria-label="按主表逐项核对" disabled={busy||saving}>
        {!relations.length?<Alert tone="warning" title={offset||links.data.hasMore?'本页没有可用的签认关系':'还没有可用的签认关系'}
          action={<Link className="mt-link" to={base+'/knowledge'}>前往知识与关联</Link>}>
          先签认两表的关联键和明细金额（元），再确认一条主键唯一、单键、无日期窗口的 1:N 关系。
        </Alert>:
        <div className="gm-fields gm-pair-fields">
          <label className="field"><span className="field-label">签认关系 · 主表 → 明细表</span>
            <select className="input" aria-label="双表签认关系" value={id} onChange={e=>change(e.target.value)}>
              <option value="">选择一条 1:N 关系</option>
              {relations.map(r=><option key={r.id} value={r.id}>{r.label} · {r.leftKeys[0]} / {r.rightKeys[0]} · {r.id.slice(0,8)}</option>)}
            </select>
          </label>
          <label className="field"><span className="field-label">明细金额 · 元</span>
            <select className="input" aria-label="双表明细金额" disabled={!relation||!amounts.length} value={money}
              onChange={e=>{reset();setMoney(e.target.value);}}>
              <option value="">选择已签认金额字段</option>
              {amounts.map(f=><option key={f.fieldKey} value={f.fieldKey}>{f.fieldName} · 签认版本 {f.revision}</option>)}
            </select>
          </label>
        </div>}
        {(offset>0||links.data.hasMore)&&<div className="mt-actions">
          <Button size="sm" disabled={!offset} onClick={()=>{change('');setOffset(offset-100);}}>上一批关系</Button>
          <Button size="sm" disabled={!links.data.hasMore} onClick={()=>{change('');setOffset(offset+100);}}>下一批关系</Button>
        </div>}
        {relation&&(!master||!detail||!amounts.length||!unitsMatch)&&
          <Alert tone="warning" title="请先核实关联字段和金额"
            action={<Link className="mt-link" to={base+'/knowledge'}>核实字典</Link>}>
            {!master?'主表关联键尚未签认。':''}{!detail?'明细关联键尚未签认。':''}
            {master&&detail&&!unitsMatch?'两侧键单位不一致。':''}{!amounts.length?'缺少另一个单位签认为元的明细金额列。':''}
          </Alert>}
      </fieldset>
      <div className="mt-bar">
        <span className="mt-hint">{relation?'主表 '+relation.report.leftRows+' 条 · 明细 '+relation.report.rightRows+' 笔。':''}
          核对全表，不限日期。每表最多 5,000 行、4 MiB；每笔计一次，缺失金额不按零处理。</span>
        <Button variant="primary" disabled={!master||!detail||!amount||!unitsMatch||busy||saving} onClick={()=>void check()}>
          {busy?'核对中…':'按主键汇总并复算'}
        </Button>
      </div>
      {error&&<Alert tone="danger" title="未生成双表回执" action={<Button size="sm" onClick={refresh}>刷新来源后重选</Button>}>{error}</Alert>}
    </section>
    {result&&master&&<PairProof data={result} name={master.fieldName}>
      <div className="gm-save">
        <label className="field"><span className="field-label">口径名称</span>
          <input className="input" aria-label="双表口径名称" maxLength={80} value={name} disabled={saving}
            onChange={e=>{setName(e.target.value);setSaveError('');}}/>
        </label>
        <div className="mt-bar">
          <p className="mt-hint">冻结两表版本、签认关系和字段。保存不会留存试算明细，需另行复算留档。</p>
          <Button disabled={!name.trim()||saving} onClick={()=>void save()}>{saving?'保存中…':'保存双表口径'}</Button>
        </div>
        {saveError&&<Alert tone="danger" title="未能保存双表口径">{saveError}</Alert>}
      </div>
    </PairProof>}
  </>;
}
