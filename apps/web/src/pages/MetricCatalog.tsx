import { useEffect,useRef,useState } from 'react';
import { Link } from 'react-router-dom';
import type { CatalogDetail, CatalogItem, CatalogList, GroupMetricReceipt, PairReceipt, PairRatioReceipt } from '@datapilot/contracts';
import { Alert } from '../components/ui/Alert';
import { Button } from '../components/ui/Button';
import { Icon } from '../components/Icon';
import { Skeleton } from '../components/ui/Skeleton';
import { formatDateTime } from '../lib/format';
import { apiGet, toApiClientError } from '../lib/api';
import { useRead } from './SqlPilotShared';
import { GroupResult, saveGroupJson, validateGroupReceipt } from './GroupMetricProof';
import { PairProof, validatePairReceipt } from './PairProof';
import { checkRegistryReceipt, SnapshotTable, type RegistryReceipt } from './MetricsRegistry';
import { PairRatioProof } from './PairRatioProof';
import { assertRatioDefinition, assertRatioReceipt } from './PairRatioSchemas';
import { MetricEvidenceButton } from './MetricEvidence';
import './MetricCatalog.css';

const kinds={group:'单表分组',pair:'双表主从',ratio:'双表回款率',triple:'三表回款',history:'迁入历史'};
const source={unchecked:'未复核',valid:'有效',drift:'漂移',conflict:'冲突',unavailable:'不可访问'};
const verified={unrun:'未运行',matched:'一致',different:'差异',blocked:'阻断'};
const archive={unsigned:'未签认',signed:'已签认',published:'已项目内发布',foreign:'外来只读历史',unsupported:'不支持签认发布'};
const filters=[['kind','全部类型',kinds],['source','全部来源状态',source],['verification','全部核验状态',verified],['archive','全部归档状态',archive]] as const;
const version=(x:CatalogItem)=>x.revision===null?'固定口径':'v'+x.revision;
const fullKey=(x:CatalogItem)=>[x.projectId,x.kind,x.id,x.definitionHash].join(':');
const path=(base:string,x:CatalogItem)=>base+'/metrics?'+(x.kind==='triple'?'':'view='+x.kind+'&pane=saved&')+'metric='+x.id;
const fail=():never=>{throw Error('这份回执与所选指标不符，请刷新目录。');};
const title=(x:CatalogItem)=>x.kind==='history'?'历史核验':x.source!=='valid'&&x.verification!=='unrun'?'当时核验':'最近核验';

type Proof={kind:'ratio';value:PairRatioReceipt}|{kind:'pair';value:PairReceipt}|{kind:'group';value:GroupMetricReceipt}|{kind:'triple';value:RegistryReceipt};
function LastReceipt({base,item}:{base:string;item:CatalogItem}) {
  const [proof,show]=useState<Proof|null>(null);
  const [message,warn]=useState(''),[loading,busy]=useState(false);
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  const r=item.latest;
  if(!r||item.kind==='history')return null;
  async function read() {
    if(!r||flight.current)return;
    busy(true);warn('');
    const c=new AbortController();
    flight.current=c;
    const root=item.kind==='triple'?'definitions':item.kind==='ratio'?'pair-ratio-definitions':item.kind+'-definitions';
    const url=base+'/metrics/'+root+'/'+item.id+'/receipts/'+r.id;
    const opts={signal:c.signal,timeoutMs:30000};
    try {
      let next:Proof;
      if(item.kind==='ratio'){
        const {data:{receipt:v,snapshotOnly}}=await apiGet<{receipt:PairRatioReceipt;snapshotOnly:true}>(url,opts);
        if(snapshotOnly!==true||v.summary.id!==r.id||v.definition.id!==item.id)fail();
        await assertRatioDefinition(v.definition,base);
        await assertRatioReceipt(v,v.definition,base);
        next={kind:'ratio',value:v};
      }else if(item.kind==='pair'){
        const {data:{receipt:v}}=await apiGet<{receipt:PairReceipt}>(url,opts);
        if(v.summary.id!==r.id||v.definition.id!==item.id)fail();
        await validatePairReceipt(v,v.definition,base);
        next={kind:'pair',value:v};
      }else if(item.kind==='group'){
        const {data:{receipt:v}}=await apiGet<{receipt:GroupMetricReceipt}>(url,opts);
        await validateGroupReceipt(v,base,item.id,r.id,r.revision??undefined);
        next={kind:'group',value:v};
      }else{
        const {data:{receipt:v}}=await apiGet<{receipt:RegistryReceipt}>(url,opts);
        if(v.definition.id!==item.id||v.revision!==r.revision||v.definition.projectId!==item.projectId)fail();
        checkRegistryReceipt(v,v.definition,r.id);
        next={kind:'triple',value:v};
      }
      if(next.value.report.fingerprint!==r.fingerprint ||
        r.revision===item.revision&&next.value.definition.definitionHash!==item.definitionHash)fail();
      if(!c.signal.aborted)show(next);
    } catch(e){if(!c.signal.aborted)warn(toApiClientError(e).message);}
    finally{if(!c.signal.aborted){flight.current=null;busy(false);}}
  }
  return <div className="mt-stack">
    <div className="mt-actions">
      <Button size="sm" disabled={loading} onClick={()=>proof?show(null):void read()}>{loading?'核对中…':proof?'收起回执':'查看最近回执'}</Button>
      {proof&&proof.kind!=='pair'&&proof.kind!=='ratio'&&<Button size="sm" onClick={()=>saveGroupJson('核验回执-'+r.id,proof.value)}>下载回执</Button>}
    </div>
    {message&&<Alert tone="warning" title="回执打开失败">{message}</Alert>}
    {proof&&<section className="mc-proof mt-stack" aria-label="原始回执">
      <p className="mt-hint">仅回看当时结果，不代表当前可用。{formatDateTime(r.createdAt)} · {r.id.slice(0,8)}</p>
      {proof.kind==='group'?<GroupResult data={proof.value.report} receipt={proof.value} stored/>:proof.kind==='pair'?
        <PairProof data={proof.value.report} name={proof.value.definition.query.master.key} archive={{receipt:proof.value,historical:true}}/>:
        proof.kind==='ratio'?<PairRatioProof report={proof.value.report} receipt={proof.value} phase="historical"/>:
        <SnapshotTable report={proof.value.report} receipt={proof.value}/>}
    </section>}
  </div>;
}

function Detail({base,selected,close,reload}:{base:string;selected:CatalogItem;close:()=>void;reload:()=>void}){
  const node=useRef<HTMLElement>(null);
  useEffect(()=>{node.current?.focus();},[]);
  const lookup=useRead<CatalogDetail>(base+'/metrics/catalog/'+selected.kind+'/'+selected.id+'?hash='+selected.definitionHash,0);
  const data=lookup?.data,x=data?.item;
  return <aside className="mc-detail mt-stack" tabIndex={-1} aria-label="指标详情" ref={node}
    onKeyDown={e=>{if(e.key==='Escape')close();}}>
    <div className="mt-bar"><span className="mt-hint">指标详情</span><Button size="sm" variant="ghost" onClick={close}>返回列表</Button></div>
    {!lookup?<Skeleton lines={4}/>:!x||!data||fullKey(x)!==fullKey(selected)?<Alert tone="danger" title="无法打开指标"
      action={<Button onClick={reload}>刷新目录</Button>}>{lookup.error??'版本不符，请刷新。'}</Alert>:
      <>
        <div><p className="mt-hint">{kinds[x.kind]} · {version(x)} · {x.id.slice(0,8)}</p><h2>{x.name}</h2></div>
        <p>{data.rule}</p>
        <dl className="mc-status">
          <div><dt>来源</dt><dd>{source[x.source]}</dd></div>
          <div><dt>{title(x)}</dt><dd>{verified[x.verification]}</dd></div>
          <div><dt>归档记录</dt><dd>{archive[x.archive]}</dd></div>
        </dl>
        {x.reason&&<p className="mt-attention" role="status">{x.reason}</p>}
        {x.latest?<p className="mt-hint">最近回执 · {x.latest.revision?'v'+x.latest.revision+' · ':''}{formatDateTime(x.latest.createdAt)}
          {x.latest.revision!==x.revision&&'（上一版本，当前版本尚未运行）'}</p>:<p className="mt-hint">已保存口径，尚无核验回执。</p>}
        <div className="mt-stack mc-sources">
          <h3>{data.historyOnly?'本项目映射来源':'输入来源'}</h3>
          {data.inputs.map((a,i)=><div key={i}>
            <Link className="mt-link" to={base+'/assets/'+a.assetId}>{a.role} · 版本 {a.versionId.slice(0,8)} <Icon name="arrowRight" size={13}/></Link>
            <p className="mt-hint">{a.fields.join('、')||'内容摘要 '+a.contentHash.slice(0,16)}</p>
          </div>)}
        </div>
        <details><summary>{data.historyOnly?'查看原始摘要与映射':'查看定义与完整指纹'}</summary>
          <pre>{JSON.stringify(data.definition,null,2)}</pre>
          <Button size="sm" onClick={()=>saveGroupJson((data.historyOnly?'历史摘要-':'指标口径-')+x.id,data.definition)}>下载 JSON</Button>
        </details>
        {data.historyOnly?<Link className="mt-link" to={base+'/backups'+(data.historyArtifactId?'#metric-history-'+data.historyArtifactId:'')}>前往备份与恢复</Link>:<>
          <div className="mt-actions">
            <Link to={path(base,x)} className="btn btn-primary btn-sm">打开{x.kind==='group'?'单表':x.kind==='pair'?'双表':x.kind==='ratio'?'双表回款率':'三表'}编辑器</Link>
            {x.kind!=='history'&&<MetricEvidenceButton projectId={x.projectId} label="查看定义依据"
              target={{kind:x.kind,origin:'definition',definitionId:x.id,definitionHash:x.definitionHash,revision:x.revision}}/>}
            <Link to={base+'/knowledge'} className="mt-link">检查签认</Link>
          </div>
          <p className="mt-hint">{x.source==='valid'?'到编辑器确认复算，不会自动执行。':'请在原编辑器重新核对输入和口径。'}
            {x.kind==='pair'&&'变更需重新试算另存，不能直接发布。'}</p>
          <LastReceipt base={base} item={x}/>
        </>}
      </>}
  </aside>;
}

export function MetricCatalog({base,projectId}:{base:string;projectId:string}){
  const [refresh,rev]=useState(0),[q,query]=useState('');
  const [options,choose]=useState<Record<string,string>>({});
  const [stack,move]=useState(['']);
  const [selected,pick]=useState<CatalogItem|null>(null);
  const prior=useRef<HTMLButtonElement|null>(null);
  const cursor=stack.at(-1);
  const params=new URLSearchParams(Object.entries({...options,q,...(cursor?{cursor}:{})}).filter(([,v])=>!!v));
  const lookup=useRead<CatalogList>(base+'/metrics/catalog?'+params.toString(),refresh);
  const list=lookup?.data?.projectId===projectId?lookup.data:null;
  const counts=list?.counts;
  function reset(){pick(null);move(['']);}
  function reload(){reset();rev(n=>n+1);}
  function close(){pick(null);requestAnimationFrame(()=>prior.current?.focus());}
  return <>
    <header className="page-header">
      <div>
        <p className="page-eyebrow"><Icon name="chart" size={15}/> 指标核验</p>
        <h1>全部指标</h1>
        <p className="page-description">按定义查看口径和最近核验。打开详情会复核来源，不新增回执。</p>
      </div>
      <div className="page-actions">
        <Link className="btn btn-secondary btn-sm" to={base+'/metrics?view=group'}>单表分组</Link>
        <Link className="btn btn-secondary btn-sm" to={base+'/metrics?view=pair'}>双表主从</Link>
        <Link className="btn btn-secondary btn-sm" to={base+'/metrics?view=ratio'}>双表回款率</Link>
        <Link className="btn btn-secondary btn-sm" to={base+'/metrics'}>三表回款</Link>
        <Button size="sm" onClick={reload} icon={<Icon name="refresh" size={14}/>}>刷新目录</Button>
      </div>
    </header>
    <section className="panel mt-pair mt-stack" aria-label="指标目录">
      {counts&&<>
        <dl className="mt-measures mc-counts" data-testid="mc-counts">
          <div><dt>活动定义</dt><dd>{counts.definitions}</dd></div><div><dt>定义版本</dt><dd>{counts.versions}</dd></div>
          <div><dt>核验回执</dt><dd>{counts.receipts}</dd></div><div><dt>迁入只读历史</dt><dd>{counts.history}</dd></div>
        </dl>
        <div className="mt-bar mt-hint">
          <span>单表 {counts.group}　双表 {counts.pair}{counts.ratio?'　双表回款率 '+counts.ratio:''}　三表 {counts.triple}</span>
          <span>共 {counts.definitions} 个定义，其中 {counts.assistant} 个可由助手复算</span>
        </div>
      </>}
      <div className="mc-filters" role="search" aria-label="筛选指标">
        <input className="input" type="search" aria-label="搜索指标名称" placeholder="搜索指标名称" maxLength={80}
          value={q} onChange={e=>{query(e.target.value);reset();}}/>
        {filters.map(([key,label,values])=><select className="input" key={key} value={options[key]??''} aria-label={label}
          onChange={e=>{choose({...options,[key]:e.target.value});reset();}}>
          <option value="">{label}</option>
          {Object.entries(values).map(([v,text])=><option key={v} value={v}>{text}</option>)}
        </select>)}
      </div>
      {!lookup?<Skeleton lines={5}/>:!list?<Alert tone="danger" title="目录暂不可用"
        action={<Button onClick={reload}>重试</Button>}>{lookup.error??'请刷新后再试。'}</Alert>:<>
        <p className="mt-hint" role="status">找到 {list.total} 项 · 来源仅查元数据，核验和归档是当时的记录。</p>
        {!list.items.length?<div className="mc-empty">
          {!list.counts.definitions&&!list.counts.history?<><h2>还没有已保存指标</h2>
            <p>可以先从一张表开始，签认分组字段后保存口径。</p><Link className="mt-link" to={base+'/metrics?view=group'}>开始单表分组</Link></>:
            <><p>没有符合这些条件的指标。</p><Button size="sm" onClick={()=>{query('');choose({});reset();}}>清空筛选</Button></>}
        </div>:
        <div className="mc-body" data-selected={!!selected}>
          <div className="mc-list">
            {list.items.map(x=><button type="button" className="mc-row" key={fullKey(x)} data-kind={x.kind}
              aria-pressed={!!selected&&fullKey(x)===fullKey(selected)} onClick={e=>{prior.current=e.currentTarget;pick(x);}}>
              <span className="mc-kind">{kinds[x.kind]} · {version(x)}</span>
              <span className="mt-hint">{x.id.slice(0,8)}</span>
              <strong>{x.name}</strong>
              <span className="mc-tags"><span data-status={x.source}>来源{source[x.source]}</span>
                <span>{title(x)}{verified[x.verification]}</span><span>{archive[x.archive]}</span></span>
            </button>)}
          </div>
          {selected?<Detail key={fullKey(selected)} base={base} selected={selected} close={close} reload={reload}/>:
            <div className="mc-empty mc-prompt"><Icon name="chart" size={22}/><h2>选择指标查看详情</h2>
              <p>核对来源、版本和最近一次回执，再决定是否复算。</p></div>}
        </div>}
        {(cursor||list.nextCursor)&&<div className="mt-actions">
          <Button size="sm" disabled={!cursor} onClick={()=>{move(stack.slice(0,-1));pick(null);}}>上一页</Button>
          <span>第 {stack.length} 页</span>
          <Button size="sm" disabled={!list.nextCursor} onClick={()=>{if(list.nextCursor)move([...stack,list.nextCursor]);pick(null);}}>下一页</Button>
        </div>}
      </>}
    </section>
  </>;
}
