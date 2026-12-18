import {useEffect,useRef,useState} from 'react';
import {Link} from 'react-router-dom';
import type {DocumentRangePointer,EvidenceCoordinate,MetricEvidenceResult,MetricEvidenceRows,MetricEvidenceTarget} from '@datapilot/contracts';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Icon} from '../components/Icon';
import {Modal} from '../components/ui/Modal';
import {Skeleton} from '../components/ui/Skeleton';
import {useWorkspace} from '../context/workspace';
import {apiPost,toApiClientError} from '../lib/api';
import {formatDateTime} from '../lib/format';
import {EvidenceDocumentLinkForm,ExactExcerpt,lineRange} from './EvidenceDocument';
import {ratioSame} from './PairRatioSchemas';
import './ProjectEvidence.css';

export type PortableEvidence=Pick<MetricEvidenceResult,'title'|'rule'|'summary'|'inputs'|'coordinates'|'coordinatesLimited'>;
const names={current:'当前封存来源',historical:'历史快照',stale:'待复核',unavailable:'来源不可用'} as const;
const linkNames={current:'当前文档引用','review-needed':'资料已变 · 待复核',missing:'原文不可用'} as const;
const id=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest=/^[a-f0-9]{64}$/;
type Body={value?:MetricEvidenceResult;error?:string};
const position=(x:EvidenceCoordinate)=>x.role+' · '+x.label+' · 分片 '+x.part+' / 行 '+x.row;
function coordinatesOf(d:MetricEvidenceResult){
  return d.coordinates.every(c=>Number.isSafeInteger(c.row)&&c.row>0&&Number.isSafeInteger(c.part)&&c.part>0&&
    d.inputs.some(i=>i.role===c.role&&i.assetId===c.assetId&&i.versionId===c.versionId));
}
function shape(d:MetricEvidenceResult,p:string,t:MetricEvidenceTarget){
  return d.projectId===p&&d.usedForExecution===false&&d.inspectedRows===false&&ratioSame(d.target,t)&&
    Object.hasOwn(names,d.state)&&d.inputs.every(v=>id.test(v.assetId)&&id.test(v.versionId)&&digest.test(v.contentHash))&&
    coordinatesOf(d)&&d.links.every(x=>x.projectId===p&&x.usedForExecution===false&&!!d.metric&&ratioSame(d.metric,x.metric));
}

function SourceRows({result,base,p}:{result:MetricEvidenceResult;base:string;p:string}){
  const [selected,pick]=useState('');
  const [data,show]=useState<MetricEvidenceRows['items'][number]|null>(null);
  const [error,warn]=useState(''),[busy,setBusy]=useState(false);
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  const row=selected!==''?result.coordinates[Number(selected)]:undefined;
  function update(value:string){
    pending.current?.abort();pending.current=null;
    setBusy(false);show(null);warn('');pick(value);
  }
  async function read(){
    if(!row||busy||pending.current)return;
    show(null);warn('');setBusy(true);
    const c=new AbortController();pending.current=c;
    try{
      const {data:value}=await apiPost<MetricEvidenceRows>(base+'/knowledge/evidence/rows',
        {target:result.target,selection:[row]},{signal:c.signal,timeoutMs:30000});
      const [item]=value.items;
      const input=result.inputs.find(v=>v.role===row.role&&v.assetId===row.assetId&&v.versionId===row.versionId);
      if(value.projectId!==p||value.usedForExecution!==false||value.items.length!==1||!item||
        !ratioSame(item.coordinate,row)||!['present','unavailable'].includes(item.status)||
        !Array.isArray(item.values)||!input||
        item.status==='unavailable'&&item.values.length||
        item.status==='present'&&(item.values.length!==input.fields.length||
          !item.values.every((v,i)=>v.field===input.fields[i]&&typeof v.raw==='string'&&typeof v.truncated==='boolean'&&Array.from(v.raw).length<=512)))throw Error('原文未返回同一个项目、版本或行坐标。');
      if(!c.signal.aborted)show(item);
    }catch(e){if(!c.signal.aborted)warn(toApiClientError(e).message);}
    finally{if(pending.current===c){pending.current=null;setBusy(false);}}
  }
  return <details className="ev-detail" data-testid="evidence-rows">
    <summary>参与行</summary>
    <div className="ev-stack ev-section">
      {!result.coordinates.length?<p className="ev-note">这条记录未保留逐行坐标，不能据此还原业务行。仍可核对封存版本和独立复算。</p>:<>
        <p className="ev-note">仅通过所选封存版本和物理坐标读取。打开侧栏不会读取原始业务行。</p>
        {result.coordinatesLimited&&<Badge tone="warning">部分坐标 · 不是完整覆盖</Badge>}
        <div className="ev-pick-row">
          <label className="field"><span className="field-label">选择参与行</span>
            <select className="input" aria-label="选择参与行" value={selected} onChange={e=>update(e.target.value)}>
              <option value="">选择一个可核对坐标</option>
              {result.coordinates.map((x,i)=><option key={i} value={i}>{position(x)}</option>)}
            </select>
          </label>
          <Button size="sm" disabled={!row||busy} onClick={()=>void read()}>{busy?'正在核对…':'读取所选原文行'}</Button>
        </div>
      </>}
      {error&&<Alert tone="warning" title="无法读取该行原文">{error}</Alert>}
      {data&&(data.status==='unavailable'?<Alert tone="warning" title="该版本的原始记录不可用">{data.reason}</Alert>:
        <section className="ev-stack" data-testid="evidence-record" aria-label="核对后的原始行">
          <p className="ev-note">{position(data.coordinate)} · 版本 <code>{data.coordinate.versionId.slice(0,8)}</code></p>
          <dl className="ev-values">{data.values.map((v,i)=><div key={i}>
            <dt>{v.field}</dt><dd><code>{v.raw===''?'（空串）':v.raw}</code>{v.truncated&&'（已截断）'}</dd>
          </div>)}</dl>
        </section>)}
    </div>
  </details>;
}

function Core({d,base,open,attach,allowAttach}:{d:PortableEvidence|MetricEvidenceResult;base:string;open:(p:DocumentRangePointer)=>void;
  attach:()=>void;allowAttach:boolean}){
  const live='target' in d?d:null;
  const status=live?.state??'historical';
  const s=d.summary;
  return <div className="ev-stack" data-testid="metric-evidence">
    <section className="ev-hero">
      <div className="ev-between">
        <p className="ev-kicker">核验记录</p>
        <Badge tone={status==='current'?'neutral':'warning'}>{names[status]}</Badge>
      </div>
      <h3>{d.title}</h3>
      <p className="ev-conclusion">{s.conclusion}</p>
      <dl className="ev-overview">
        <div><dt>核验期间</dt><dd>{s.period}</dd></div>
        <div><dt>单位</dt><dd>{s.unit}</dd></div>
        <div><dt>覆盖范围</dt><dd>{s.coverage}</dd></div>
      </dl>
    </section>
    <p className="ev-note">{live?.stateReason??'仅查看迁入前的记录，不读取原项目的业务行，不能验证新项目是否可以执行。'}</p>
    <section className="ev-stack ev-section" aria-label="业务规则">
      <h3>业务规则</h3><p>{d.rule}</p>
      {live?.links.length?<ul className="ev-link-list">{live.links.map(x=><li key={x.id}>
        <div className="ev-between"><strong>资料 v{x.document.revision} · {lineRange(x.document)}</strong>
          <Badge tone={x.status==='current'?'neutral':'warning'}>{linkNames[x.status]}</Badge></div>
        <p>{x.reason}</p><p className="ev-note">{x.statusReason} · 确认于 {formatDateTime(x.createdAt)}</p>
        {x.status!=='missing'&&<Button size="sm" onClick={()=>open(x.document)}>查看关联原文</Button>}
      </li>)}</ul>:<p className="ev-note">{live?'暂无关联文档。引用不属于计算签认。':'只读历史不恢复本地文档关联。'}</p>}
      {allowAttach&&live?.metric&&<Button size="sm" className="ev-fit" onClick={attach}>关联文档段落</Button>}
    </section>
    <details className="ev-detail">
      <summary>输入版本</summary>
      <div className="ev-stack ev-section">
        {d.inputs.map(i=><div className="ev-pin" key={i.role+':'+i.assetId+':'+i.versionId}>
          <div className="ev-between"><strong>{i.role} · {i.rows} 行</strong>
            {live&&<Link className="ev-link" to={base+'/assets/'+i.assetId}>打开本项目资产</Link>}
          </div>
          <p className="ev-note">版本 <code>{i.versionId}</code></p>
          <p className="ev-note">{i.fields.join('、')}</p>
          <p className="ev-note">内容 SHA-256 <code>{i.contentHash}</code></p>
        </div>)}
        {!d.inputs.length&&<p className="ev-note">没有可核对的输入版本。</p>}
        {live&&<p className="ev-note">资产页可能显示新版本。回源时请按上面的封存版本选择。</p>}
      </div>
    </details>
    {live?<SourceRows result={live} base={base} p={live.projectId}/>:
      <details className="ev-detail">
        <summary>参与行 · 仅原坐标</summary>
        <div className="ev-stack ev-section">
          <p className="ev-note">导入的证据只显示原坐标。原项目的业务行不会在这里重新读取。</p>
          {d.coordinatesLimited&&<p className="ev-note">仅显示部分原始坐标。</p>}
          {d.coordinates.length>0&&<ul className="ev-position-list">{d.coordinates.map((x,i)=><li key={i}>{position(x)}</li>)}</ul>}
        </div>
      </details>}
    <section className="ev-stack ev-section" aria-label="独立复算和处理建议">
      <h3>独立复算</h3><p>{s.independent}</p><h3>处理建议</h3><p>{s.next}</p>
    </section>
  </div>;
}

type Props={projectId:string;target:MetricEvidenceTarget;snapshot?:never}|{projectId:string;target?:never;snapshot:PortableEvidence};

export function MetricEvidenceButton({label='查看依据',...props}:Props&{label?:string}){
  const {currentProject}=useWorkspace();
  const [open,show]=useState(false);
  const [issue,setIssue]=useState('');
  const target=props.target;
  const trigger=useRef<HTMLButtonElement|null>(null);
  function close(){
    show(false);setIssue('');
    requestAnimationFrame(()=>{if(trigger.current?.isConnected)trigger.current.focus({preventScroll:true});});
  }
  return <>
    <Button size="sm" variant="secondary" icon={<Icon name="book" size={14}/>} onClick={event=>{
      trigger.current=event.currentTarget;
      if(target&&currentProject?.id!==props.projectId){setIssue('项目已变化，请返回当前项目确认归属。');return;}
      show(true);
    }}>{label}</Button>
    {issue&&<p className="ev-note" role="alert">{issue}</p>}
    {open&&<EvidenceDrawer {...props} close={close} allowLinks={currentProject?.status==='active'}/>}
  </>;
}

function EvidenceDrawer({close,...props}:Props&{close:()=>void;allowLinks:boolean}){
  return <Modal open title="计算与业务依据" description="查看依据不会保存、重新签认或发布指标。" onClose={close}
    footer={<Button size="sm" data-initial-focus onClick={close}>关闭依据</Button>}>
    <MetricEvidencePanel {...props}/>
  </Modal>;
}

export function MetricEvidencePanel({allowLinks,...props}:Props&{allowLinks:boolean}){
  const {currentProject}=useWorkspace();
  if(props.target&&currentProject?.id!==props.projectId)
    return <Alert tone="warning" title="项目已切换，原回执依据未打开。"/>;
  return <EvidenceContent key={props.projectId+':'+JSON.stringify(props.target??null)} {...props}
    allowLinks={allowLinks&&currentProject?.status==='active'}/>;
}

function EvidenceContent({allowLinks,...props}:Props&{allowLinks:boolean}){
  const {target,projectId,snapshot}=props,base='/projects/'+encodeURIComponent(projectId);
  const [res,result]=useState<Body|null>(null),[rev,reload]=useState(0);
  const [sub,go]=useState<'attach'|DocumentRangePointer|null>(null);
  const [notice,tell]=useState('');
  useEffect(()=>{
    if(!target)return;
    const c=new AbortController();
    void apiPost<MetricEvidenceResult>(base+'/knowledge/evidence/resolve',{target},{signal:c.signal,timeoutMs:30000})
      .then(({data})=>{
        if(!shape(data,projectId,target))throw Error('引用不属于当前项目、版本或回执。');
        if(!c.signal.aborted)result({value:data});
      }).catch(e=>{if(!c.signal.aborted)result({error:toApiClientError(e).message});});
    return ()=>c.abort();
  },[target,base,projectId,rev]);
  const d=snapshot??res?.value, metric=res?.value?.metric??null;
  const canLink=!!(allowLinks&&metric&&res?.value?.state==='current');
  return <div className="ev-body ev-stack">
      {sub&&<Button size="sm" className="ev-fit" onClick={()=>go(null)}>返回依据</Button>}
      {!!notice&&<Alert tone="success" title={notice}/>}
      {sub==='attach'&&metric?<EvidenceDocumentLinkForm base={base} fixedMetric={metric} metricName={d?.title} onSaved={()=>{
        go(null);tell('文档引用已关联，计算口径未改变。');result(null);reload(n=>n+1);
      }}/>:sub&&sub!=='attach'?<ExactExcerpt pointer={sub} base={base}/>:
        !d&&!res?<Skeleton lines={5}/>:!d?<Alert tone="warning" title="未能核对指标依据"
          action={<Button size="sm" onClick={()=>{result(null);reload(n=>n+1);}}>重试</Button>}>{res?.error}</Alert>:
        <Core d={d} base={base} open={go} attach={()=>go('attach')} allowAttach={canLink}/>}
    </div>;
}
