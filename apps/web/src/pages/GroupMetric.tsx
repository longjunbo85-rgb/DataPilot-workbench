import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { GROUP_RATIO_RULE,type GroupMetricDefinition,type GroupMetricReport,type GroupMetricQuery } from '@datapilot/contracts';
import { apiPost, toApiClientError } from '../lib/api';
import { Alert } from '../components/ui/Alert';
import { GroupMetricLibrary } from './GroupMetricLibrary';
import { GroupResult, validateGroup, validateSavedDefinition } from './GroupMetricProof';
import { Button } from '../components/ui/Button';
import { Skeleton } from '../components/ui/Skeleton';
import { useRead } from './SqlPilotShared';
import { tablesOf, type Dictionary, type Field } from './knowledgeTypes';
import { ArchiveDraft, type GroupOrigin } from './ArchivedMetricPanel';
import './GroupMetric.css';

const stable=(f:Field)=>f.status==='confirmed'||f.status==='missing';
const fieldPin=(f:Field)=>({key:f.fieldKey,revision:f.revision});
function GroupDraft({base,refresh,seed,origin,openDefinition}:{origin?:GroupOrigin;base:string;refresh:()=>void;seed:GroupMetricDefinition|null;openDefinition:(id:string)=>void}) {
  const lookup=useRead<Dictionary>(base+'/knowledge',0);
  const tables=useMemo(()=>tablesOf(lookup?.data?.items??[]),[lookup]);
  const template=seed??origin?.original;
  const [assetId,setAsset]=useState(origin?.mapped[0]?.assetId??seed?.query.assetId??'');
  const [key,setGroup]=useState(template?.query.group.key??'');
  const [sum,setAmount]=useState(template?.query.amount?.key??'');
  const [isRatio,setRatio]=useState(!!template?.query.ratio);
  const [denKey,setDenKey]=useState(template?.query.ratio?.denominator.key??'');
  const [data,setData]=useState<GroupMetricReport|null>(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  const selected=tables.find(t=>t.id===assetId);
  const group=selected?.fields.find(f=>f.fieldKey===key&&stable(f));
  const available=selected?.fields.filter(f=>f.fieldKey!==key&&f.status==='confirmed'&&f.confirmed?.unit==='元')??[];
  const amount=available.find(f=>f.fieldKey===sum);
  const denominator=isRatio?available.find(f=>f.fieldKey===denKey&&f.fieldKey!==sum):undefined;
  const ready=!!group&&(!origin||selected?.version===origin.mapped[0]?.versionId&&group.status==='confirmed')&&
    (isRatio?!!amount&&!!denominator&&group.status==='confirmed':!sum||!!amount);
  function chooseMode(mode:string) {
    reset();setRatio(mode==='$ratio');setAmount(mode==='$ratio'?'':mode);setDenKey('');
  }
  function reset() {
    flight.current?.abort();flight.current=null;setData(null);setError('');setBusy(false);
  }
  async function check() {
    if (!selected || !group || !ready || flight.current) return;
    reset();setBusy(true);
    const c=new AbortController();flight.current=c;
    const query:GroupMetricQuery={assetId:selected.id,versionId:selected.version,group:fieldPin(group),amount:amount?fieldPin(amount):null};
    if(denominator) query.ratio={denominator:fieldPin(denominator),rule:GROUP_RATIO_RULE};
    const fields=amount?[group,amount]:[group];
    if(denominator) fields.push(denominator);
    try {
      const {data:report}=await apiPost<GroupMetricReport>(base+'/metrics/group-check',query,{signal:c.signal,timeoutMs:30000});
      await validateGroup(report,base,query,fields.map(f=>({
        key:f.fieldKey,name:f.fieldName,revision:f.revision,knowledgeId:f.confirmed?.id??null,unit:f.confirmed?.unit??null
      })));
      if(!c.signal.aborted && flight.current===c) setData(report);
    } catch(e) {
      if(!c.signal.aborted && flight.current===c) setError(toApiClientError(e).message);
    } finally {
      if(flight.current===c){flight.current=null;setBusy(false);}
    }
  }
  if(!lookup) return <Skeleton lines={4}/>;
  if(!lookup.data) return <Alert tone="danger" title="无法读取分组来源" action={<Button onClick={refresh}>重试</Button>}>{lookup.error}</Alert>;
  if(!tables.length) return <Alert tone="warning" title="没有可分组的资产"
    action={<Link className="mt-link" to={base+'/assets'}>前往导入</Link>}>导入一份表即可试算，不需要先建关联。</Alert>;
  return <section className="panel mt-pair gm-panel" aria-label="单表分组设置">
    {origin&&<p className="mt-hint">仅按已确认映射建立新定义。若要改表、改列或改统计方式，请选“新建分组试算”。</p>}
    {origin&&!ready&&<Alert tone="warning" title="当前签认或映射已改变" action={<Button onClick={refresh}>刷新映射</Button>}/>}
    <fieldset className="mt-settings" disabled={busy||!!origin}>
      <legend className="panel-title">{seed?'修订 '+seed.name+' · v'+seed.revision:'选择统计口径'}</legend>
      {seed&&<p className="mt-hint">使用当前资产重新试算。保存后生成新版，不改变已有定义与回执。</p>}
      <div className="gm-fields">
        <label className="field"><span className="field-label">当前资产</span>
          <select aria-label="分组数据表" className="input" value={assetId}
            onChange={e=>{chooseMode('');setAsset(e.target.value);setGroup('');}}>
            <option value="">选择一张表</option>
            {assetId&&!selected&&<option value={assetId}>原表已不可用，请重新选择</option>}
            {tables.map(t=><option key={t.id} value={t.id}>{t.name} · {t.version.slice(0,8)}</option>)}
          </select>
        </label>
        <label className="field"><span className="field-label">分组字段</span>
          <select aria-label="分组字段" className="input" value={key} disabled={!selected}
            onChange={e=>{chooseMode('');setGroup(e.target.value);}}>
            <option value="">按哪一列分组？</option>
            {key&&!selected?.fields.some(f=>f.fieldKey===key)&&<option value={key}>原分组字段已不可用</option>}
            {selected?.fields.map(f=><option key={f.fieldKey} value={f.fieldKey} disabled={!stable(f)}>
              {f.fieldName}{stable(f)?'':' · 待核实'}</option>)}
          </select>
        </label>
        <label className="field"><span className="field-label">统计内容</span>
          <select aria-label="统计内容" className="input" value={isRatio?'$ratio':sum} disabled={!group}
            onChange={e=>chooseMode(e.target.value)}>
            <option value="">仅计记录数</option>
            <option value="$ratio">成对金额比率（%）</option>
            {!isRatio&&sum&&!amount&&<option value={sum}>原金额口径不可用，请重新选择</option>}
            {available.map(f=><option key={f.fieldKey} value={f.fieldKey}>记录数 + {f.fieldName} 合计（元）</option>)}
          </select>
        </label>
      </div>
      {isRatio&&<div className="gm-fields gm-pair-fields">
        <label className="field"><span className="field-label">分子字段</span>
          <select className="input" aria-label="分子字段" value={sum}
            onChange={e=>{reset();setAmount(e.target.value);if(denKey===e.target.value)setDenKey('');}}>
            <option value="">选择金额列（元）</option>
            {sum&&!amount&&<option value={sum}>原分子不可用，请重新选择</option>}
            {available.map(f=><option key={f.fieldKey} value={f.fieldKey}>{f.fieldName}</option>)}
          </select>
        </label>
        <label className="field"><span className="field-label">分母字段</span>
          <select className="input" aria-label="分母字段" value={denKey}
            onChange={e=>{reset();setDenKey(e.target.value);}}>
            <option value="">选择另一金额列（元）</option>
            {denKey&&!denominator&&<option value={denKey}>原分母不可用，请重新选择</option>}
            {available.filter(f=>f!==amount).map(f=><option key={f.fieldKey} value={f.fieldKey}>{f.fieldName}</option>)}
          </select>
        </label>
      </div>}
    </fieldset>
    <div className="mt-hint">
      <p>统计当前版本全部记录，不限日期。分组按原文精确匹配，空串单列为 ""，不去重。</p>
      {isRatio&&<>
        {(group?.status!=='confirmed'||available.length<2)&&<p>请先在<Link className="mt-link" to={base+'/knowledge'}>知识字典</Link>签认分组字段，另签认两列金额为「元」，再刷新来源。</p>}
        <p className="gm-formula">每组比率 = {amount?.fieldName??'分子'} 合计 ÷ {denominator?.fieldName??'分母'} 合计 × 100%。只取两列都有金额的记录，不对逐行比率求平均。</p>
        <p>按分累加，百分比保留两位小数，恰好居中时向远离零的方向舍入。无成对记录或分母合计为零时不出比率。非法金额阻断整表。</p>
      </>}
      {!isRatio&&group&&!available.length&&<p>要同时求和，请先在知识字典为另一个金额字段签认单位「元」。</p>}
      {!isRatio&&amount&&<p>按分精确累加。空串和系统空值不求和，全空组显示「无金额」；非法金额或超过两位小数会阻断。</p>}
      <details><summary>限制与核验方法</summary>
        <p>封存表最多 5,000 行、4 MiB 规范化内容，分组键最多 512 字节。超限整表拒绝，绝不只算预览页。</p>
        <p>SQLite 以整数分分组，独立台账从原文重新换算并逐组复核。金额只接受十进制原值，整数位至多 36 位，不接受单位、空格、千分位或占位符。</p>
        <p>金额空值包含空串、NULL、\N、None、NaT、nil（空值标记忽略大小写和首尾空白）。同名文本作为分组键时保留原样。</p>
      </details>
    </div>
    {error&&<Alert tone="danger" title="本次未通过核验" action={<Button size="sm" onClick={refresh}>刷新来源后重选</Button>}>{error}</Alert>}
    <div className="mt-bar mt-submit">
      <span className="mt-hint" role="status">{busy?'正在读取完整版本并独立复算…':'先试算，明确保存后才创建定义。'}</span>
      <div className="mt-actions">
        {busy&&<Button onClick={reset}>停止等待</Button>}
        <Button variant="primary" disabled={!ready||busy} onClick={()=>void check()}>分组并复算</Button>
      </div>
    </div>
    {data&&<>
      <GroupResult key={data.fingerprint} data={data}/>
      <GroupSave key={data.fingerprint} base={base} data={data} seed={seed} origin={origin} onSaved={openDefinition}/>
    </>}
  </section>;
}

function GroupSave({base,data,seed,origin,onSaved}:{origin?:GroupOrigin;base:string;data:GroupMetricReport;seed:GroupMetricDefinition|null;onSaved:(id:string)=>void}) {
  const [name,setName]=useState(seed?.name??origin?.original.name??'');
  const [meaning,setMeaning]=useState(seed?.meaning??origin?.original.meaning??'');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const flight=useRef<AbortController|null>(null);
  const intent=useRef<{k:string;id:string}|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  if(data.source.bindings.some(f=>!f.knowledgeId)) return <Alert tone="info" title="试算已完成，暂不能保存定义"
    action={<Link className="mt-link" to={base+'/knowledge'}>签认字段口径</Link>}>分组字段也须签认。签认后回到这里刷新来源并重新试算。</Alert>;
  async function save() {
    if(flight.current||!name.trim()||!meaning.trim())return;
    const c=new AbortController();flight.current=c;setBusy(true);setError('');
    const body={name:name.trim(),meaning:meaning.trim(),query:data.query,expectedFingerprint:data.fingerprint,
      ...(origin?{historyId:origin.historyId}:{}),
      definitionId:seed?.id??null,expectedRevision:seed?.revision??0,expectedDefinitionHash:seed?.definitionHash??null};
    const k=JSON.stringify(body);
    if(intent.current?.k!==k) intent.current={k,id:crypto.randomUUID()};
    try{
      const {data:result}=await apiPost<{definition:GroupMetricDefinition}>(base+'/metrics/group-definitions',
        {...body,requestId:intent.current.id},{signal:c.signal,timeoutMs:30000});
      const d=result.definition;
      await validateSavedDefinition(d,base);
      if(d.expectedFingerprint!==body.expectedFingerprint||JSON.stringify(d.query)!==JSON.stringify(body.query)||
          d.name!==body.name||d.meaning!==body.meaning||d.revision!==body.expectedRevision+1||
          (origin&&d.id===origin.original.id)||(seed&&d.id!==seed.id)) throw Error('服务器返回的定义与预期不符。');
      if(!c.signal.aborted)onSaved(d.id);
    }catch(err){
      if(!c.signal.aborted)setError(toApiClientError(err).message);
    }finally{
      if(flight.current===c){flight.current=null;setBusy(false);}
    }
  }
  return <form className="gm-save" aria-label="保存分组定义" onSubmit={event=>{event.preventDefault();void save();}}>
    <h2 className="panel-title">{seed?'确认修订':'保存为指标定义'}</h2>
    <p className="mt-hint">保存锁定当前封存资产、字段口径及试算指纹。不会生成发布或自动执行。</p>
    <fieldset className="gm-save-fields" disabled={busy}>
      <label className="field"><span className="field-label">分组指标名称</span>
        <input className="input" required maxLength={80} value={name} onChange={e=>setName(e.target.value)}/></label>
      <label className="field"><span className="field-label">业务含义</span>
        <input className="input" required maxLength={240} value={meaning} onChange={e=>setMeaning(e.target.value)}/></label>
    </fieldset>
    {error&&<Alert tone="danger" title="未能保存定义">{error}</Alert>}
    <Button type="submit" variant="primary" disabled={busy||!name.trim()||!meaning.trim()}>{seed?'保存分组指标新版':'保存分组指标'}</Button>
  </form>;
}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function GroupMetric({base,refresh,archived=false}:{base:string;refresh:()=>void;archived?:boolean}) {
  const [params,setParams]=useSearchParams();
  const [seed,setSeed]=useState<GroupMetricDefinition|null>(null);
  const historyId=params.get('history');
  const library=archived||historyId===null&&params.get('pane')==='saved';
  const requested=params.get('metric');
  const id=requested&&uuid.test(requested)?requested:null;
  function pane(saved:boolean,target:string|null) {
    const q=new URLSearchParams(params);
    q.set('view','group');q.delete('history');
    if(saved)q.set('pane','saved');else q.delete('pane');
    if(saved&&target)q.set('metric',target);else q.delete('metric');
    setParams(q,{replace:true});
  }
  return <div className="gm-stack">
    <div className="mt-actions gm-tab" role="group" aria-label="单表分组页面">
      <Button size="sm" disabled={archived} variant={!library?'primary':'secondary'} aria-pressed={!library}
        onClick={()=>{setSeed(null);pane(false,null);}}>新建分组试算</Button>
      <Button size="sm" variant={library?'primary':'secondary'} aria-pressed={library}
        onClick={()=>{setSeed(null);pane(true,id);}}>已存指标</Button>
    </div>
    {archived&&<Alert tone="warning" title="项目已归档，只能查阅和下载已存记录。"/>}
    {library?<GroupMetricLibrary base={base} id={id} choose={target=>pane(true,target)} enabled={!archived}
      revise={d=>{setSeed(d);pane(false,null);}}/>:
      historyId!==null?<ArchiveDraft kind="group" base={base} id={historyId} refresh={refresh}
        render={origin=><GroupDraft base={base} seed={null} origin={origin} refresh={refresh} openDefinition={target=>pane(true,target)}/>}/>:
      <GroupDraft key={seed?.definitionHash??'trial'} base={base} seed={seed} refresh={refresh}
        openDefinition={target=>{setSeed(null);pane(true,target);}}/>}
  </div>;
}
