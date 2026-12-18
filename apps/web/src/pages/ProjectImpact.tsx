import {useEffect,useRef,useState} from 'react';
import {Link,useSearchParams} from 'react-router-dom';
import type {CatalogList,LocalDocumentList,ProjectImpactNode,ProjectImpactResult,ProjectImpactSource,ProjectImpactTarget,ProjectUpstreamResult} from '@datapilot/contracts';
import {Alert} from '../components/ui/Alert';
import {Badge,type BadgeTone} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Icon} from '../components/Icon';
import {Modal} from '../components/ui/Modal';
import {Skeleton} from '../components/ui/Skeleton';
import {apiPost,toApiClientError} from '../lib/api';
import {ExactExcerpt} from './EvidenceDocument';
import {MetricEvidenceButton} from './MetricEvidence';
import {useRead} from './SqlPilotShared';
import {tablesOf,type Dictionary,type Relations} from './knowledgeTypes';
import {ratioSame} from './PairRatioSchemas';
import {h64,uuid,wikiPageUrl} from './wikiUx';
import './ProjectWiki.css';

const relationships:Record<ProjectImpactNode['relation'],string>={
  inferred:'机器推断',signed:'人工签认',design:'设计依赖',execution:'实际执行',history:'历史记录'
};
const nodeState:Record<ProjectImpactNode['state'],string>={
  current:'当前',changed:'口径已变',missing:'来源缺失',historical:'仅历史',unchecked:'未复核'
};
const work:Record<string,{title:string;tone:BadgeTone}>={
  recompute:{title:'需要重新核验',tone:'warning'},'review-only':{title:'仅复核依据',tone:'warning'},
  none:{title:'无需重算',tone:'neutral'},'history-only':{title:'仅历史',tone:'neutral'}
};
const kinds={group:'单表分组',pair:'双表主从',ratio:'双表回款率',triple:'三表回款',history:'迁入历史'};
const url=(base:string,op:'used-by'|'upstream')=>base+'/knowledge/impact/'+op;
const sourceKinds={field:'字段签认',relationship:'关联关系',document:'文档版本'} as const;
const units=(n:ProjectImpactNode)=>'unit' in n&&n.unit!==n.currentUnit?
  (n.unit??'无单位')+' → '+(n.currentUnit??'未签认'):'unit' in n&&n.unit?n.unit:null;
function signedId(v:string|null){return v&&uuid.test(v)?v:null;}
function validRevision(value:string|null){return value&&/^[1-9]\d{0,6}$/.test(value)?Number(value):null;}

export function impactTarget(route:URLSearchParams):ProjectImpactTarget|null{
  const k=route.get('kind'),d=route.get('definitionHash'),f=route.get('fingerprint'),r=signedId(route.get('receiptId'));
  if(!d||!h64.test(d))return null;
  if(k==='history'){
    const historyId=route.get('historyId');

    if(!historyId||!(uuid.test(historyId)||h64.test(historyId)))return null;
    const pin={kind:k,origin:'history',historyId,definitionHash:d} as const;
    return r&&f&&h64.test(f)?{...pin,receiptId:r,fingerprint:f}:pin;
  }
  if(k!=='group'&&k!=='pair'&&k!=='ratio'&&k!=='triple')return null;
  const definitionId=signedId(route.get('definitionId'));
  if(!definitionId)return null;
  if(r&&f&&h64.test(f))return {kind:k,origin:'receipt',definitionId,receiptId:r,fingerprint:f};
  const revision=k==='pair'||k==='ratio'?null:validRevision(route.get('revision'));
  return (k==='pair'||k==='ratio'||revision!==null)?{kind:k,origin:'definition',definitionId,definitionHash:d,revision}:null;
}
function seededField(route:URLSearchParams):ProjectImpactSource|null{
  const kind=route.get('sourceKind'),id=signedId(route.get('sourceId'));
  if(kind==='relationship')return id?{kind,id}:null;
  if(kind==='document'){
    const revision=validRevision(route.get('sourceRevision')),sha256=route.get('sourceSha256');
    return id&&revision&&sha256&&h64.test(sha256)?{kind,id,revision,sha256}:null;
  }
  const assetId=signedId(route.get('assetId')),versionId=signedId(route.get('versionId')),fieldKey=route.get('fieldKey');
  const revision=validRevision(route.get('fieldRevision'));
  return assetId&&versionId&&fieldKey&&fieldKey.length<=128?
    {kind:'field',assetId,versionId,fieldKey,...(revision?{revision}:{})}:null;
}

function sourceMatches(actual:ProjectImpactSource|undefined,requested:ProjectImpactSource|ProjectImpactTarget){
  if(!actual)return false;
  if(actual.kind==='field'&&requested.kind==='field'&&requested.revision===undefined)
    return actual.assetId===requested.assetId&&actual.versionId===requested.versionId&&actual.fieldKey===requested.fieldKey;
  return ratioSame(actual,requested);
}
export function LookupSource({base,seed,load,busy,label='查看被哪些指标使用'}:{base:string;seed:ProjectImpactSource|null;load:(s:ProjectImpactSource)=>void;busy:boolean;label?:string}){
  const [kind,pick]=useState<ProjectImpactSource['kind']>(seed?.kind??'field');
  const [asset,chooseAsset]=useState(seed?.kind==='field'?seed.assetId:'');
  const [field,chooseField]=useState(seed?.kind==='field'?seed.fieldKey:'');
  const [rel,chooseRel]=useState(seed?.kind==='relationship'?seed.id:'');
  const [doc,chooseDoc]=useState(seed?.kind==='document'?seed.id:''),[rev,chooseRev]=useState(seed?.kind==='document'?String(seed.revision):'');
  const [offset,move]=useState(0);
  const [original,useOriginal]=useState(seed);
  const dictionary=useRead<Dictionary>(kind==='field'?base+'/knowledge':null,0);
  const relationships=useRead<Relations>(kind==='relationship'?base+'/relationships?offset='+offset+'&limit=100':null,0);
  const docs=useRead<LocalDocumentList>(kind==='document'?base+'/knowledge/documents':null,0);
  const tables=tablesOf(dictionary?.data?.items??[]);
  const table=tables.find(t=>t.id===asset);
  const queried=table?.fields.find(f=>f.fieldKey===field);
  const library=docs?.data;
  const docNow=library&&library.projectId===base.split('/').at(-1)?library.documents.find(d=>d.id===doc):undefined;
  const version=docNow?.revisions.find(x=>String(x.revision)===rev);
  const source:ProjectImpactSource|null=original&&original.kind===kind?original:
    kind==='field'?(queried?{kind,assetId:queried.assetId,versionId:queried.assetVersionId,fieldKey:queried.fieldKey}:null):
    kind==='relationship'?(rel?{kind,id:rel}:null):docNow&&version?
      {kind,id:docNow.id,revision:version.revision,sha256:version.sha256}:null;
  return <section className="card wk-card wk-stack" aria-label="选择影响分析来源">
    <div className="wk-between"><h2>选择来源</h2><Badge tone="neutral">依赖盘点 · 不重算</Badge></div>
    <label className="field"><span className="field-label">来源类别</span>
      <select className="input" aria-label="影响分析来源类别" disabled={busy} value={kind} onChange={e=>{
        pick(e.target.value as ProjectImpactSource['kind']);useOriginal(null);
      }}>
        {Object.entries(sourceKinds).map(([k,v])=><option key={k} value={k}>{v}</option>)}
      </select>
    </label>
    {kind==='field'&&(!dictionary?<Skeleton lines={2}/>:!dictionary.data?<Alert tone="warning" title="无法读取字段">{dictionary.error}</Alert>:
      <div className="wk-source-grid">
        <label className="field"><span className="field-label">资产</span>
          <select className="input" aria-label="影响分析资产" value={asset} disabled={busy} onChange={e=>{
            chooseAsset(e.target.value);chooseField('');useOriginal(null);
          }}>
            <option value="">选择数据资产</option>{tables.map(t=><option key={t.id} value={t.id}>{t.name} · {t.version.slice(0,8)}</option>)}
          </select>
        </label>
        <label className="field"><span className="field-label">字段</span>
          <select className="input" aria-label="影响分析字段" value={field} disabled={busy||!table} onChange={e=>{
            chooseField(e.target.value);useOriginal(null);
          }}>
            <option value="">选择字段</option>
            {table?.fields.map(v=><option key={v.fieldKey} value={v.fieldKey}>{v.fieldName} · {v.confirmed?.unit??'无单位'}</option>)}
          </select>
        </label>
      </div>)}
    {kind==='field'&&original?.kind==='field'&&<p className="wk-note">
      正在核对指定来源 <code>{original.fieldKey}</code> · <code>{original.versionId}</code>{original.revision?' · 修订 '+original.revision:''}，不会替换为其它版本。
    </p>}
    {kind==='relationship'&&(!relationships?<Skeleton lines={2}/>:!relationships.data?<Alert tone="warning" title="无法读取表间关系">{relationships.error}</Alert>:
      <>
        <label className="field"><span className="field-label">表间关系</span>
          <select className="input" aria-label="影响分析关系" value={rel} disabled={busy} onChange={e=>{chooseRel(e.target.value);useOriginal(null);}}>
            <option value="">选择关系记录</option>
            {relationships.data.items.map(r=><option key={r.id} value={r.id}>{r.label} · {r.cardinality} · {r.id.slice(0,8)}</option>)}
          </select>
        </label>
        {(!!offset||relationships.data.hasMore)&&<div className="wk-row">
          <Button size="sm" disabled={busy||!offset} onClick={()=>{move(n=>n-100);chooseRel('');}}>上一批</Button>
          <Button size="sm" disabled={busy||!relationships.data.hasMore} onClick={()=>{move(n=>n+100);chooseRel('');}}>下一批</Button>
        </div>}
      </>)}
    {kind==='document'&&(!docs?<Skeleton lines={2}/>:!docs.data?<Alert tone="warning" title="无法读取文档版本">{docs.error}</Alert>:
      <div className="wk-source-grid">
        <label className="field"><span className="field-label">文档</span>
          <select className="input" aria-label="影响分析文档" value={doc} disabled={busy} onChange={e=>{
            chooseDoc(e.target.value);chooseRev('');useOriginal(null);
          }}>
            <option value="">选择本地说明</option>
            {docs.data.documents.map(d=><option key={d.id} value={d.id}>{d.latest.filename}</option>)}
          </select>
        </label>
        <label className="field"><span className="field-label">文档版本</span>
          <select className="input" aria-label="影响分析文档版本" value={rev} disabled={busy||!docNow} onChange={e=>{chooseRev(e.target.value);useOriginal(null);}}>
            <option value="">选择准确版本</option>
            {docNow?.revisions.map(v=><option key={v.revision} value={v.revision}>v{v.revision} · {v.sha256.slice(0,12)}</option>)}
          </select>
        </label>
      </div>)}
    <Button variant="primary" className="wk-fit" disabled={!source||busy} onClick={()=>{if(source)load(source);}}>{label}</Button>
  </section>;
}

function MetricPicker({base,id,load,busy}:{base:string;id:string;load:(t:ProjectImpactTarget)=>void;busy:boolean}){
  const [chosen,pick]=useState('');
  const [forward,page]=useState<string[]>(['']);
  const cursor=forward.at(-1);
  const cat=useRead<CatalogList>(base+'/metrics/catalog'+(cursor?'?cursor='+encodeURIComponent(cursor):''),0);
  const items=cat?.data?.projectId===id?cat.data.items:[];
  const key=(x:CatalogList['items'][number])=>[x.kind,x.id,x.definitionHash].join(':');
  const x=items.find(x=>key(x)===chosen);
  const t:ProjectImpactTarget|null=x?(x.kind==='history'?{kind:'history',origin:'history',historyId:x.id,definitionHash:x.definitionHash}:
    {kind:x.kind,origin:'definition',definitionId:x.id,definitionHash:x.definitionHash,revision:x.revision}):null;
  return <section className="card wk-card wk-stack" aria-label="选择要追溯的口径">
    <h2>从口径追溯来源</h2>
    {!cat?<Skeleton lines={2}/>:!cat.data?<Alert tone="warning" title="无法读取指标目录">{cat.error}</Alert>:
      <label className="field"><span className="field-label">指标定义或历史</span>
        <select className="input" aria-label="选择追溯口径" value={chosen} disabled={busy} onChange={e=>pick(e.target.value)}>
          <option value="">选择精确口径版本</option>
          {items.map(x=><option key={key(x)} value={key(x)}>{kinds[x.kind]} · {x.name} · {x.definitionHash.slice(0,8)}</option>)}
        </select>
      </label>}
    <div className="wk-row">
      {(forward.length>1||cat?.data?.nextCursor)&&<>
        <Button size="sm" disabled={busy||forward.length<=1} onClick={()=>{page(x=>x.slice(0,-1));pick('');}}>上一批</Button>
        <Button size="sm" disabled={busy||!cat?.data?.nextCursor} onClick={()=>{if(cat?.data?.nextCursor){page(x=>[...x,cat.data!.nextCursor!]);pick('');}}}>下一批</Button>
      </>}
      <Button variant="primary" disabled={!t||busy} onClick={()=>{if(t)load(t);}}>查看上游来源</Button>
    </div>
  </section>;
}

function NodeTree({node,base,id,source,depth=0}:{node:ProjectImpactNode;base:string;id:string;
  source:(s:ProjectImpactSource)=>void;depth?:number}){
  const [doc,show]=useState(false);
  const ptr=node.source?.kind==='document'?node.source:null;
  const unit=units(node);
  const body=<div className="wk-stack wk-tree-facts">
    <p>{node.reason}</p>
    {unit&&<p className="wk-note">标记单位：<strong>{unit}</strong>。不自动换算。</p>}
    {!!node.fingerprint&&<p className="wk-note">摘要 <code>{node.fingerprint}</code></p>}
    <div className="wk-row">
      {node.target&&node.target.kind!=='history'&&<MetricEvidenceButton projectId={id} target={node.target}/>}
      {node.source&&<Button size="sm" onClick={()=>source(node.source!)}>查看此来源的下游</Button>}
      {ptr&&node.state!=='missing'&&<Button size="sm" onClick={()=>show(true)}>查看文档原版本</Button>}
    </div>
    {depth<6&&node.children.length>0&&<ul className="wk-tree-children">
      {node.children.map((c,i)=><li key={c.id+':'+i}><NodeTree node={c} base={base} id={id} source={source} depth={depth+1}/></li>)}
    </ul>}
  </div>;
  const label=<span className="wk-tree-label">
    <strong>{node.title}</strong><Badge tone={node.state==='changed'||node.state==='missing'?'warning':'neutral'}>{nodeState[node.state]}</Badge>
    <span className="wk-kicker">{relationships[node.relation]}</span>
  </span>;
  return <div className="kd-node wk-tree-node">
    {node.children.length?<details className="wk-detail" open={depth<1}><summary>{label}</summary>{body}</details>:
      <section className="wk-stack" aria-label={node.title}>{label}{body}</section>}
    {doc&&ptr&&<Modal title="文档原版本" open onClose={()=>show(false)} footer={<Button onClick={()=>show(false)}>返回来源树</Button>}>
      <div className="ev-body"><ExactExcerpt base={base} pointer={node.document??{id:ptr.id,revision:ptr.revision,sha256:ptr.sha256,fromLine:1,toLine:1}}/></div>
    </Modal>}
  </div>;
}
function Coverage({c}: {c:ProjectImpactResult['coverage']}){
  return <>
    <p className="wk-note">检查 {c.examined} 项 · 命中 {c.matched} 项。处理建议不构成复算或执行指令。</p>
    {c.limited&&<Alert tone="warning" title="仅检查部分依赖">结果有扫描上限，未命中不代表没有依赖。</Alert>}
  </>;
}
export function ProjectImpact({base,id}:{base:string;id:string}){
  const [route]=useSearchParams();
  const seeded=seededField(route);
  const [mode,setMode]=useState<'used-by'|'upstream'>(impactTarget(route)?'upstream':'used-by');
  const [busy,setBusy]=useState(false),[err,warn]=useState('');
  const [uses,showUses]=useState<ProjectImpactResult|null>(null),[tree,showTree]=useState<ProjectUpstreamResult|null>(null);
  const flight=useRef<AbortController|null>(null);
  const path=route.toString();
  useEffect(()=>()=>flight.current?.abort(),[]);
  useEffect(()=>{
    const t=impactTarget(new URLSearchParams(path));
    // A direct evidence link reads metadata only. It cannot run or publish anything.
    if(t)void read('upstream',t);
    // Intentionally keyed by exact URL; form changes only submit on explicit button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[path,base]);
  async function read(op:'used-by'|'upstream',source:ProjectImpactSource|ProjectImpactTarget){
    flight.current?.abort();
    const c=new AbortController();flight.current=c;setMode(op);setBusy(true);warn('');showUses(null);showTree(null);
    try{
      if(op==='used-by'){
        const {data}=await apiPost<ProjectImpactResult>(url(base,op),{source},{signal:c.signal,timeoutMs:30000});
        if(data.projectId!==id||data.usedForExecution!==false||!h64.test(data.fingerprint)||
          !data.items.every(i=>i.metric.projectId===id)||!sourceMatches(data.source.source,source))
          throw Error('返回的影响范围不是指定的本项目来源。');
        if(!c.signal.aborted)showUses(data);
      }else{
        const {data}=await apiPost<ProjectUpstreamResult>(url(base,op),{target:source},{signal:c.signal,timeoutMs:30000});
        if(data.projectId!==id||data.metric.projectId!==id||data.metric.kind!==source.kind||
          data.usedForExecution!==false||!h64.test(data.fingerprint)||
          ('definitionId' in source&&data.metric.id!==source.definitionId)||
          ('historyId' in source&&data.metric.id!==source.historyId)||
          ('definitionHash' in source&&data.metric.definitionHash!==source.definitionHash))
          throw Error('返回的来源树不属于当前项目或精确口径。');
        if(!c.signal.aborted)showTree(data);
      }
    }catch(e){if(!c.signal.aborted)warn(toApiClientError(e).message);}
    finally{if(flight.current===c){flight.current=null;setBusy(false);}}
  }
  function modeTo(t:typeof mode){setMode(t);warn('');showUses(null);showTree(null);}
  const reverse=(x:ProjectImpactSource)=>void read('used-by',x);
  const forward=(x:ProjectImpactTarget)=>void read('upstream',x);
  const explain=uses&&units(uses.source);
  return <div className="page wk-page" data-testid="project-impact">
    <header className="page-header">
      <div><p className="page-eyebrow"><Icon name="workflow" size={15}/> 项目知识</p><h1>影响分析</h1>
        <p className="page-description">从变更的精确字段、关系或文档版本出发找到受影响项，或从一条口径回查上游来源。</p>
      </div>
      <div className="page-actions">
        <Link className="btn btn-secondary btn-md" to={wikiPageUrl(base)}>项目 Wiki</Link>
        <Link className="btn btn-secondary btn-md" to={base+'/knowledge'}>知识与关联</Link>
      </div>
    </header>
    <div className="wk-row">
      <Button aria-pressed={mode==='used-by'} disabled={busy} onClick={()=>modeTo('used-by')}>来源影响</Button>
      <Button aria-pressed={mode==='upstream'} disabled={busy} onClick={()=>modeTo('upstream')}>上游来源</Button>
    </div>
    {mode==='used-by'?<LookupSource key={path} base={base} seed={seeded} load={reverse} busy={busy}/>:
      <MetricPicker base={base} id={id} load={forward} busy={busy}/>}
    <aside className="wk-legend" aria-label="判断类型">
      {Object.values(relationships).map(x=><Badge key={x} tone={x==='机器推断'?'warning':'neutral'}>{x}</Badge>)}
      <span>推断和文档引用不等于实际执行依赖。</span>
    </aside>
    {busy&&<Skeleton lines={4}/>}
    {err&&<Alert tone="warning" title="无法核对该依赖">{err}</Alert>}
    {uses&&<section className="card wk-card wk-stack" aria-label="使用此来源的指标" data-testid="impact-used-by">
      <div className="wk-between"><h2>被哪些指标使用</h2><strong>{uses.source.title}</strong></div>
      {explain&&<p className="wk-pin">绑定单位 {explain}。不自动换算，须核对业务口径。</p>}
      <Coverage c={uses.coverage}/>
      {!uses.items.length?<p className="wk-note">在本次覆盖范围内没有找到精确依赖。不因文件同名、字段同名或文档改标题而判定受影响。</p>:
        <ul className="wk-ref-list">{uses.items.map((x,i)=>{
          const move=work[x.action]??work.none!,m=x.metric;
          const t:ProjectImpactTarget=m.kind==='history'?{kind:'history',origin:'history',historyId:m.id,definitionHash:m.definitionHash}:
            {kind:m.kind,origin:'definition',definitionId:m.id,definitionHash:m.definitionHash,revision:m.revision};
          return <li key={m.kind+':'+m.id+':'+i}>
            <div className="wk-between"><div><p className="wk-kicker">{kinds[m.kind]}</p><strong>{m.name}</strong></div>
              <Badge tone={move.tone}>{move.title}</Badge>
            </div>
            <p className="wk-note">{x.reason}</p>
            <details className="wk-detail"><summary>查看引用关系</summary>
              <ul className="wk-tree-children">{x.uses.map((u,n)=><li key={u.id+':'+n}>
                <NodeTree node={u} base={base} id={id} source={reverse} depth={1}/>
              </li>)}</ul>
            </details>
            <Button size="sm" className="wk-fit" aria-label={'追溯上游 '+m.name} onClick={()=>forward(t)}>追溯上游</Button>
          </li>;
        })}</ul>}
    </section>}
    {tree&&<section className="card wk-card wk-stack" aria-label="上游来源树" data-testid="impact-upstream">
      <h2>上游来源树</h2><Coverage c={tree.coverage}/>
      <NodeTree node={tree.tree} base={base} id={id} source={reverse}/>
    </section>}
  </div>;
}
