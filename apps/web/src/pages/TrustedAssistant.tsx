import {useEffect,useRef,useState} from 'react';
import {Link,useSearchParams} from 'react-router-dom';
import type {CatalogItem,ProjectImpactSource,TrustedQaEntry,TrustedQaReference,TrustedQaRequest,
  TrustedQaResult,TrustedQaStatement,TrustedRepairList} from '@datapilot/contracts';
import {Alert} from '../components/ui/Alert';
import {Badge,type BadgeTone} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {EmptyState} from '../components/ui/EmptyState';
import {Icon} from '../components/Icon';
import {Skeleton} from '../components/ui/Skeleton';
import {apiPost,toApiClientError} from '../lib/api';
import {formatDateTime} from '../lib/format';
import {navigateTabs} from '../lib/tabNavigation';
import {MetricEvidenceButton} from './MetricEvidence';
import {ProjectCitation} from './ProjectSearch';
import {LookupSource} from './ProjectImpact';
import {saveGroupJson} from './GroupMetricProof';
import {catalogTarget,impactSourcePath,TrustedPicker,trustedPath} from './TrustedPicker';
import {repairRoot,TrustedRepair} from './TrustedRepair';
import {TrustedTools} from './TrustedTools';
import {useRead} from './SqlPilotShared';
import {h64,uuid} from './wikiUx';
import './TrustedAssistant.css';

const modes={explain:'解释数字',definition:'查口径',difference:'找差异',impact:'看影响'} as const;
const questions={
  explain:'例如：这个主体的合同额怎样得出？',definition:'例如：这条口径使用哪张表、哪个期间？',
  difference:'例如：合同金额为什么对不上？',impact:'例如：改变这个字段的单位会影响什么？'
};
const options=Object.keys(modes) as TrustedQaEntry[];
const facts:Record<TrustedQaStatement['kind'],{label:string;tone:BadgeTone}>={
  fact:{label:'已核对事实',tone:'neutral'},assumption:{label:'业务假设',tone:'warning'},
  suggestion:{label:'处理建议',tone:'info'},missing:{label:'缺少证据',tone:'warning'}
};
const labels={verified:'基于已核对证据',historical:'只解释原记录',missing:'当前没有足够证据'} as const;
const qRoot=(base:string)=>repairRoot(base);
const refKey=(r:TrustedQaReference)=>JSON.stringify(r);
const refLabel=(r:TrustedQaReference)=>r.type==='repair'?(r.side==='before'?'查看原错例':r.side==='after'?'查看修复后证据':'查看原差异证据'):
  r.type==='search'?'核对项目引用':r.type==='impact'?'查此来源的影响':'查看依据';
const number=(v:string)=>/^-?\d+(?:\.\d+)?$/.test(v);
function safe(r:TrustedQaReference){
  if(r.type==='repair')return uuid.test(r.id)&&h64.test(r.sha256)&&['before','after','detail'].includes(r.side);
  if(r.type==='evidence'){
    const t=r.target;
    return uuid.test(t.definitionId)&&(t.origin==='receipt'?uuid.test(t.receiptId)&&h64.test(t.fingerprint):h64.test(t.definitionHash));
  }
  if(r.type==='impact')return !!r.source&&['field','relationship','document'].includes(r.source.kind);
  return r.type==='search'&&!!r.reference;
}
function resultShape(a:TrustedQaResult,id:string,entry:TrustedQaEntry){
  return a.projectId===id&&a.models===false&&a.usedForExecution===false&&a.entry===entry&&Object.hasOwn(labels,a.state)&&
    Array.isArray(a.statements)&&a.statements.length<=160&&a.statements.every(s=>
      Object.hasOwn(facts,s.kind)&&typeof s.text==='string'&&s.references.every(safe)&&
      (s.kind==='fact'||s.values.length===0)&&s.values.every(v=>
        typeof v.value==='string'&&number(v.value)&&['元','%','笔','行','项'].includes(v.unit)&&typeof v.field==='string'&&
        !!v.field&&safe(v.basis)));
}

function EvidenceLink({x,base,id,open}:{x:TrustedQaReference;base:string;id:string;
  open:(r:TrustedQaReference,el:HTMLButtonElement)=>void}){
  if(x.type==='evidence')return <MetricEvidenceButton projectId={id} target={x.target}/>;
  if(x.type==='impact')return <Link className="btn btn-secondary btn-sm" to={impactSourcePath(base,x.source)}>{refLabel(x)}</Link>;
  return <Button size="sm" onClick={e=>open(x,e.currentTarget)}>{refLabel(x)}</Button>;
}

function Answer({data,base,id,subject}:{data:TrustedQaResult;base:string;id:string;subject:string}){
  const [citation,pick]=useState<TrustedQaReference|null>(null);
  const trigger=useRef<HTMLButtonElement|null>(null);
  function activate(r:TrustedQaReference,b:HTMLButtonElement){trigger.current=b;pick(r);}
  function close(){pick(null);requestAnimationFrame(()=>{if(trigger.current?.isConnected)trigger.current.focus({preventScroll:true});});}
  return <section className="card ta-card ta-stack" aria-label="可信问答结果" data-testid="trusted-qa-answer">
    <div className="ta-between"><div>
      <p className="ta-kicker">本地证据回答</p><h2>{data.title}</h2>
    </div><Badge tone={data.state==='verified'?'neutral':'warning'}>{labels[data.state]}</Badge></div>
    {data.state==='historical'&&<p className="ta-note">以下内容只说明原来的记录，不代表当前数据通过复核。</p>}
    {data.state==='missing'&&<p className="ta-note">没有据此推断金额、流水或结果。选到准确口径或留档后可再查。</p>}
    <ol className="ta-statements">
      {data.statements.map((s,i)=><li key={i} data-kind={s.kind} className="ta-statement">
        <Badge tone={facts[s.kind].tone}>{facts[s.kind].label}</Badge>
        <p>{s.text}</p>
        {!!s.values.length&&<dl className="ta-numbers">
          {s.values.map((v,i)=><div key={i}>
            <dt>{v.label}</dt><dd>{v.value}{v.unit==='%'?'%':' '+v.unit}</dd>
            <small>证据字段 <code>{v.field}</code></small>
          </div>)}
        </dl>}
        {!!(s.references.length||s.values.length)&&<div className="ta-row">
          {[...new Map([...s.references,...s.values.map(v=>v.basis)].map(x=>[refKey(x),x])).values()]
            .map(x=><EvidenceLink key={refKey(x)} x={x} base={base} id={id} open={activate}/>)}
        </div>}
      </li>)}
    </ol>
    <div className="ta-between">
      <p className="ta-note">生成于 {formatDateTime(data.checkedAt)}。问答不运行指标，不调用模型。</p>
      <Button size="sm" onClick={()=>saveGroupJson('DataPilot-可信问答-'+data.entry+'-'+data.checkedAt.slice(0,10),data)}>下载问答 JSON</Button>
    </div>
    {citation?.type==='search'&&<ProjectCitation base={base} id={id} reference={citation.reference} close={close}
      closeLabel="返回问答" archived/>}
    {citation?.type==='repair'&&<TrustedRepair base={base} id={id} reference={{id:citation.id,sha256:citation.sha256}}
      side={citation.side} subjectId={subject} close={close}/>}
  </section>;
}

function Question({base,id,seed,archived}:{base:string;id:string;seed:string;archived:boolean}){
  const [entry,changeEntry]=useState<TrustedQaEntry>('explain');
  const [q,type]=useState('');
  const [scope,chooseScope]=useState<'repair'|'receipt'>(archived?'receipt':'repair');
  const [repair,pickRepair]=useState(seed);
  const [subject,pickSubject]=useState('');
  const [metric,pickMetric]=useState<CatalogItem|null>(null);
  const [answer,setAnswer]=useState<TrustedQaResult|null>(null);
  const [answeredSubject,rememberSubject]=useState('');
  const [busy,read]=useState(false),[error,warn]=useState('');
  const [reload,refresh]=useState(0);
  const flight=useRef<AbortController|null>(null);
  useEffect(()=>()=>flight.current?.abort(),[]);
  const needRepair=(entry==='explain'||entry==='difference')&&scope==='repair';
  const list=useRead<TrustedRepairList>(needRepair?qRoot(base)+'/repairs':null,reload);
  const repairs=list?.data?.projectId===id&&list.data.readOnly===true?list.data:null;
  const selected=repairs?.items.find(x=>x.id===repair);
  function reset(){flight.current?.abort();flight.current=null;setAnswer(null);warn('');read(false);}
  function switchEntry(t:TrustedQaEntry){
    if(t===entry)return;
    reset();changeEntry(t);pickMetric(null);pickSubject('');
  }
  async function ask(impact?:ProjectImpactSource){
    if(flight.current)return;
    const question=q.trim();
    const input:TrustedQaRequest={entry,...(question?{question}:{}),...(subject.trim()?{subjectId:subject.trim()}:{})};
    if(impact)input.impact=impact;
    else if(needRepair&&selected)input.repair={id:selected.id,sha256:selected.sha256};
    else if(!needRepair&&metric){
      const t=catalogTarget(metric,entry!=='definition');
      if(t&&t.origin!=='history')input.target=t;
    }
    const c=new AbortController();flight.current=c;read(true);setAnswer(null);warn('');
    try{
      const {data}=await apiPost<TrustedQaResult>(qRoot(base),input,{signal:c.signal,timeoutMs:30000});
      if(!resultShape(data,id,entry))throw Error('回答不属于这个项目、入口或证据范围。');
      if(!c.signal.aborted){setAnswer(data);rememberSubject(subject.trim());}
    }catch(e){if(!c.signal.aborted)warn(toApiClientError(e).message);}
    finally{if(flight.current===c){flight.current=null;read(false);}}
  }
  return <>
    <div className="ta-entry" role="tablist" aria-label="可信问题入口" onKeyDown={navigateTabs}>
      {options.map(x=><button type="button" key={x} id={'trust-'+x} role="tab" aria-selected={entry===x}
        aria-controls={'trust-panel-'+x} tabIndex={entry===x?0:-1} className="ta-tab" onClick={()=>switchEntry(x)}>{modes[x]}</button>)}
    </div>
    <div className="ta-stack" id={'trust-panel-'+entry} role="tabpanel" aria-labelledby={'trust-'+entry}>
      <section className="card ta-card ta-stack" aria-label="问答来源选择">
        <div><p className="ta-kicker">{modes[entry]}</p><h2>选定证据，再问</h2>
          <p className="ta-note">按当前项目的原记录查证。没有依据时直接说明缺失，不会为了回答替你复算。</p></div>
        <label className="field"><span className="field-label">问题</span><input className="input" aria-label="可信问题"
          value={q} autoComplete="off" maxLength={500} placeholder={questions[entry]}
          onChange={e=>{reset();type(e.target.value);}} onKeyDown={e=>{
            if(e.key==='Enter'&&!e.nativeEvent.isComposing&&entry!=='impact'){e.preventDefault();void ask();}
          }}/></label>
        {(entry==='explain'||entry==='difference')&&<div className="ta-grid">
          <label className="field"><span className="field-label">证据来源</span>
            <select className="input" aria-label="问答证据来源" value={scope} onChange={e=>{
              reset();chooseScope(e.target.value as 'repair'|'receipt');pickSubject('');pickMetric(null);
            }}>
              <option value="repair">已留档的差异修复</option><option value="receipt">已存核验回执</option>
            </select>
          </label>
          {needRepair?<label className="field"><span className="field-label">核验主体</span>
            <select className="input" aria-label="核验主体" value={subject} disabled={!selected} onChange={e=>{reset();pickSubject(e.target.value);}}>
              <option value="">请选择主体</option>{selected?.subjects.map(x=><option key={x} value={x}>{x}</option>)}
            </select>
          </label>:<label className="field"><span className="field-label">主体编号（可选）</span>
            <input className="input" aria-label="主体编号" value={subject} maxLength={100} autoComplete="off"
              onChange={e=>{reset();pickSubject(e.target.value);}}/></label>}
        </div>}
        {needRepair&&<>
          {!list?<Skeleton lines={2}/>:!repairs?<Alert tone="warning" title="无法读取差异留档"
            action={<Button size="sm" onClick={()=>refresh(n=>n+1)}>重试</Button>}>{list.error}</Alert>:
            repairs.items.length?<label className="field"><span className="field-label">已留档的差异修复</span>
              <select className="input" aria-label="选择已存修复证据" value={selected?.id??''} onChange={e=>{
                reset();pickRepair(e.target.value);pickSubject('');
              }}>
                <option value="">请选择一份已留档的原凭据</option>
                {repairs.items.map(x=><option key={x.id} value={x.id}>
                  {x.from} 至 {x.asOf} · {formatDateTime(x.confirmedAt)} · {x.id.slice(0,8)}
                </option>)}
              </select>
            </label>:<Alert tone="warning" title="还没有留档的差异证据">
              可先在指标核验页运行明细错例，再确认同源复算与留存。这里只会说明缺少证据。
            </Alert>}
          {(repairs?.limited||selected?.subjectsLimited)&&<p className="ta-note">只列出一部分已经核对的留档或主体。</p>}
        </>}
        {entry!=='impact'&&!needRepair&&<TrustedPicker key={entry+':'+scope} base={base} id={id} value={metric}
          change={x=>{reset();pickMetric(x);}} receipts={entry!=='definition'} label={entry==='definition'?'选择已存口径':'选择原核验回执'}/>}
        {entry!=='impact'&&<div className="ta-between">
          <Link className="ta-link" to={base+'/metrics'}>前往指标核验</Link>
          <Button variant="primary" disabled={busy} onClick={()=>void ask()}>{busy?'核对依据中…':'查找依据'}</Button>
        </div>}
      </section>
      {entry==='impact'&&<LookupSource base={base} seed={null} load={x=>void ask(x)} busy={busy} label="查找影响依据"/>}
      {busy&&<Skeleton lines={3}/>}
      {error&&<Alert tone="warning" title="没有取得可核对的回答">{error}</Alert>}
      {answer?<Answer key={answer.checkedAt+entry} data={answer} base={base} id={id} subject={answeredSubject}/>:
        !busy&&!error&&<EmptyState icon="book" title="还未进行查证" description="选择实际回执后，金额、单位和对应出处会一起显示。"/>}
    </div>
  </>;
}

export function TrustedAssistant({base,id,archived}:{base:string;id:string;archived:boolean}){
  const [p,route]=useSearchParams();
  const tools=p.get('pane')==='tools',seed=p.get('repair')??'',requested=p.get('run')??'';
  const record=uuid.test(requested)?requested:'';
  return <div className="page ta-page" data-testid="trusted-assistant">
    <header className="page-header">
      <div><p className="page-eyebrow"><Icon name="shield" size={15}/> 本地规则</p><h1>可信助手</h1>
        <p className="page-description">先翻出可核对的原证据，再决定要不要动手复算。问答和工具执行分开。</p></div>
      <div className="page-actions"><Badge tone="neutral">无模型 · 不外发</Badge>
        <Link className="btn btn-secondary btn-md" to={base+'/knowledge'}>知识与关联</Link>
        <Link className="btn btn-secondary btn-md" to={base+'/metrics?view=catalog'}>全部指标</Link>
      </div>
    </header>
    <nav className="ta-nav" aria-label="可信助手视图">
      <Link className="btn btn-secondary btn-sm" aria-current={!tools?'page':undefined} to={trustedPath(base)}>可信问答</Link>
      <Link className="btn btn-secondary btn-sm" aria-current={tools?'page':undefined} to={trustedPath(base,'tools')}>受控工具 v2</Link>
    </nav>
    {tools?<TrustedTools key={id+':'+record} base={base} id={id} archived={archived} runId={record}
      open={run=>route({view:'trusted',pane:'tools',...(run?{run}:{})})}/>:
      <Question key={id+':'+seed} base={base} id={id} seed={uuid.test(seed)?seed:''} archived={archived}/>}
  </div>;
}
