import { JoinEtlHistory } from './JoinEtlHistory';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import type { AssetDetail, AssetSummary } from '@datapilot/contracts';
import { useWorkspace } from '../context/workspace';
import { apiPost, toApiClientError } from '../lib/api';
import { Icon } from '../components/Icon';
import { Alert } from '../components/ui/Alert';
import { Badge } from '../components/ui/Badge';
import { Button } from '../components/ui/Button';
import { EmptyState } from '../components/ui/EmptyState';
import { Skeleton } from '../components/ui/Skeleton';
import { useRead } from './SqlPilotShared';
import { EtlReview, getPreview, operations, type FilterOp, type Preview, type Task } from './EtlReview';
import './EtlPage.css';

type OpenTask=(task:Task,preview:Preview|null)=>void;
type Spec=Task['plan']['spec'];
const keyName=(asset:AssetDetail)=>asset.name.replace(/[^\p{L}\p{N}_· .()（）-]/gu,'_').slice(0,32)+'_加工';
const layers=['ODS','DWD','DWS','ADS','DIM'];
const status={draft:'已保存',published:'已生成',failed:'未发布'};

function Editor({asset,copy,open}:{asset:AssetDetail;copy:Spec|null;open:OpenTask}) {
  const version=asset.activeVersion!.version;
  const [name,setName]=useState(copy?.name??keyName(asset));
  const [layer,setLayer]=useState(copy?.layer??'DWD');
  const [field,setField]=useState(copy?.filter?.field??'');
  const [op,setOp]=useState<FilterOp>(copy?.filter?.op??'eq');
  const [sum,setSum]=useState(copy?.aggregate?.sum??'');
  const [value,setValue]=useState(copy?.filter?.value??'');
  const [search,setSearch]=useState('');
  const [columns,setColumns]=useState(()=>asset.fields.map(f=>{
    const prior=copy?.columns.find(c=>c.source===f.stableKey);
    return {source:f.stableKey,name:f.name,as:prior?.as??f.name,checked:copy?!!prior:f.ordinal<32};
  }));
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [saved,setSaved]=useState(false);
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  const maxSelected=sum?30:32;
  const selected=columns.filter(c=>c.checked && c.source!==sum);
  const eligible=columns.filter(c=>c.source!==sum).length;
  function groupBy(key:string) {
    setSum(key);
    if (key) {
      const first=columns.find(c=>c.source!==key && c.checked)??columns.find(c=>c.source!==key);
      setColumns(old=>old.map(c=>({...c,checked:c.source===first?.source})));
    }
  }
  const shown=columns.filter(c=>(c.name+' '+c.source).toLowerCase().includes(search.trim().toLowerCase()));
  const hasValue=op!=='isEmpty' && op!=='notEmpty';
  const coverage=version.coverage;
  const problem=coverage.missingParts || coverage.rejectedRows || coverage.unreadRanges.length
    ?'当前版本有缺片、拒绝行或未读区间，请先处理。':coverage.scannedRows>5000
      ?'当前版本超过 5,000 行，请先选择较小的输入资产。':'';
  const valid=!problem && name.trim() && layer.trim() && selected.length && selected.length<=maxSelected &&
    selected.every(c=>c.as.trim()) && !(field && op==='contains' && !value);
  function edit(source:string,patch:{checked?:boolean;as?:string}) {
    setColumns(old=>old.map(c=>c.source===source?{...c,...patch}:c));
  }
  async function submit() {
    if (!valid || pending.current) return;
    const controller=new AbortController();
    pending.current=controller;
    setBusy(true);
    setError('');
    setSaved(false);
    const spec:Spec={
      name,layer,assetId:asset.id,assetVersionId:version.id,
      ...(sum?{aggregate:{sum}}:{}),
      columns:selected.map(c=>({source:c.source,as:c.as})),
      filter:field?{field,op,...(hasValue?{value}:{})}:null
    };
    try {
      const {data}=await apiPost<Task>('/projects/'+asset.projectId+'/etl/tasks',spec,{signal:controller.signal});
      if (controller.signal.aborted) return;
      if (data.plan.projectId!==asset.projectId || data.plan.spec.assetId!==asset.id ||
          data.plan.spec.assetVersionId!==version.id) throw new Error('任务输入与所选资产不一致');
      setSaved(true);
      const preview=await getPreview(data,controller.signal);
      if (!controller.signal.aborted) open(data,preview);
    } catch(e) {
      if (!controller.signal.aborted) setError(toApiClientError(e).message);
    } finally {
      pending.current=null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <form className="etl-layout" onSubmit={e=>{e.preventDefault();void submit();}}>
    <section className="panel etl-pick">
      <div className="etl-between">
        <h2 className="panel-title">{sum?'分组字段与列名':'保留与重命名'}</h2>
        <div className="etl-inline">
          <Badge tone="accent">已选 {selected.length} / {eligible}</Badge>
          {eligible<=maxSelected && <Button variant="ghost" size="sm" disabled={busy}
            onClick={()=>setColumns(old=>old.map(c=>({...c,checked:selected.length!==eligible && c.source!==sum})))}>
            {selected.length===eligible?'清空':'全选'}</Button>}
        </div>
      </div>
      {columns.length>8 && <input type="search" className="input" aria-label="查找字段"
        placeholder="查找字段名称或字段键" value={search} onChange={e=>setSearch(e.target.value)}/>}
      <div className="etl-cols etl-note"><span>输入字段</span><span>输出列名</span></div>
      <div className="etl-options" aria-label="字段选择">
        {shown.map(c=><div key={c.source} className="etl-cols">
          <label className="etl-key">
            <input type="checkbox" checked={c.checked && c.source!==sum} disabled={busy || c.source===sum || (!c.checked && selected.length>=maxSelected)}
              onChange={e=>edit(c.source,{checked:e.target.checked})}/>
            <span>{c.name}<code>{c.source===sum?'求和字段':c.source}</code></span>
          </label>
          <input className="input" aria-label={c.name+' 的输出列名'} value={c.as} maxLength={80}
            disabled={busy || c.source===sum || !c.checked} onChange={e=>edit(c.source,{as:e.target.value})}/>
        </div>)}
        {!shown.length && <p className="etl-note">没有匹配字段</p>}
      </div>
      {eligible>maxSelected && <p className="etl-note">最多选择 {maxSelected} 列。可先取消一列，再选择其他字段。</p>}
    </section>
    <section className="panel etl-config">
      <h2 className="panel-title">筛选记录</h2>
      <label className="field"><span className="field-label">筛选字段</span>
        <select className="input" data-testid="etl-filter-field" value={field} disabled={busy}
          onChange={e=>setField(e.target.value)}>
          <option value="">保留全部记录</option>
          {columns.map(c=><option key={c.source} value={c.source}>{c.name}</option>)}
        </select>
      </label>
      {field && <div className="etl-duo">
        <label className="field"><span className="field-label">条件</span>
          <select className="input" data-testid="etl-operator" value={op} disabled={busy}
            onChange={e=>setOp(e.target.value as FilterOp)}>
            {Object.entries(operations).map(([k,v])=><option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        {hasValue && <label className="field"><span className="field-label">匹配文本</span>
          <input className="input" data-testid="etl-value" value={value} disabled={busy}
            placeholder={op==='contains'?'请输入子串':'留空即空串'} maxLength={512} onChange={e=>setValue(e.target.value)}/>
        </label>}
      </div>}
      <p className="etl-note">按原始文本匹配，区分大小写，保留前导零与空格。</p>
      <h2 className="panel-title panel-footer">输出设置</h2>
      {columns.length>1 && <label className="field"><span className="field-label">分组汇总 · 求和字段</span>
        <select className="input" data-testid="etl-sum" value={sum} disabled={busy}
          onChange={e=>groupBy(e.target.value)}>
          <option value="">不汇总，逐行输出</option>
          {columns.map(c=><option key={c.source} value={c.source}>{c.name}</option>)}
        </select>
      </label>}
      {sum && <p className="etl-note">选择分组字段，默认保留首列。每组统计全部行；相同金额分别累加，空串与空值不计入合计。全空组的合计留空。</p>}
      <div className="etl-duo etl-names">
        <label className="field"><span className="field-label">任务名称</span>
          <input className="input" data-testid="etl-name" maxLength={40} disabled={busy} value={name}
            onChange={e=>setName(e.target.value)}/>
        </label>
        <label className="field"><span className="field-label">层级或自定义</span>
          <input className="input" data-testid="etl-layer" list="etl-layers" value={layer} disabled={busy}
            maxLength={16} onChange={e=>setLayer(e.target.value)}/>
          <datalist id="etl-layers">{layers.map(l=><option key={l} value={l}/>)}</datalist>
        </label>
      </div>
      {problem && <Alert tone="warning" title="暂不能预览">{problem}</Alert>}
      {error && <Alert tone="danger" title={saved?'任务已保存，预览失败':'未能保存任务'}>{error}</Alert>}
      <Button type="submit" variant="primary" data-testid="etl-preview" disabled={!valid || busy}>
        {busy?'正在核对输入…':'保存并预览'}
      </Button>
      <p className="etl-note">先看结果，确认后才生成新资产。不修改输入表。</p>
    </section>
  </form>;
}

function CreateTask({projectId,copy,open}:{projectId:string;copy:Spec|null;open:OpenTask}) {
  const path='/projects/'+projectId+'/assets';
  const [offset,setOffset]=useState(0);
  const [selected,setSelected]=useState(copy?.assetId??'');
  const [refresh,setRefresh]=useState(0);
  const list=useRead<{items:AssetSummary[];total:number}>(path+'?limit=100&offset='+offset,refresh);
  const choices=list?.data?.items??[];
  const id=selected || choices[0]?.id;
  const detail=useRead<AssetDetail>(id?path+'/'+id:null,refresh);
  const asset=detail?.data;
  const version=asset?.activeVersion?.version;
  const error=list?.error??detail?.error;
  const page=(start:number)=>{setSelected('');setOffset(start);};
  if (!list) return <Skeleton lines={5}/>;
  if (error) return <Alert tone="danger" title="无法读取输入资产" action={<Button onClick={()=>setRefresh(n=>n+1)}>重试</Button>}>{error}</Alert>;
  if (!id && offset===0) return <EmptyState icon="database" title="还没有输入资产"
    description="先导入 CSV 或 XLSX，再保存并预览加工任务。"
    action={<Link className="btn btn-primary btn-md" to={path}>打开数据资产</Link>}/>;
  return <>
    <section className="panel etl-source">
      <label className="etl-inline"><span>输入资产</span>
        <select className="input" data-testid="etl-asset" value={id} onChange={e=>setSelected(e.target.value)}>
          {selected && !choices.some(x=>x.id===selected) && <option value={selected}>{asset?.name??'所选资产'}</option>}
          {choices.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      {version && <span className="etl-note">v{version.versionNumber} · {version.coverage.scannedRows} 行
        {asset?.completeness==='unknown' && ' · 未声明分片总数'}</span>}
      {(offset>0 || (list.data?.total??0)>100) && <div className="etl-inline">
        <Button size="sm" disabled={!offset} onClick={()=>page(offset-100)}>上一批</Button>
        <Button size="sm" disabled={(list.data?.total??0)<=offset+100} onClick={()=>page(offset+100)}>下一批</Button>
      </div>}
    </section>
    {copy && id===copy.assetId && version && copy.assetVersionId!==version.id &&
      <Alert tone="warning" title="输入资产已更新">已载入当前活动版本。请重新核对字段映射和筛选条件。</Alert>}
    {!detail && id?<Skeleton lines={5}/>:!asset || !version || asset.projectId!==projectId ||
      asset.id!==id || version.id!==asset.activeVersionId || version.assetId!==id?
      <Alert tone="warning" title="没有可用的活动版本">请在数据资产中检查版本。</Alert>:
      <Editor key={version.id} asset={asset} copy={copy?.assetId===asset.id?copy:null} open={open}/>}
  </>;
}

function Studio({projectId}:{projectId:string}) {
  const [active,setActive]=useState<{task:Task;preview:Preview|null}|null>(null);
  const [copy,setCopy]=useState<Spec|null>(null);
  const [offset,setOffset]=useState(0);
  const [refresh,setRefresh]=useState(0);
  const tasks=useRead<{items:Task[];nextOffset:number|null}>('/projects/'+projectId+'/etl/tasks?offset='+offset,refresh);
  const items=tasks?.data?.items??[];
  const reload=()=>setRefresh(n=>n+1);
  const create=(spec:Spec|null)=>{setActive(null);setCopy(spec);setOffset(0);reload();};
  const open:OpenTask=(task,preview)=>{
    if (task.plan.projectId!==projectId) return;
    setActive({task,preview});
    if (preview) {setOffset(0);reload();}
  };
  return <div className="page etl-page">
    <header className="page-header">
      <div>
        <p className="page-eyebrow"><Icon name="workflow" size={14}/> 数据工程</p>
        <h1>数据加工</h1>
        <p className="page-description">从一张表选列、改名、筛选或分组汇总。保存任务，随时按同一版本重新执行。</p>
      </div>
      <div className="etl-inline etl-switch">
        <select className="input" aria-label="已保存的加工任务" value={active?.task.id??''} data-testid="etl-saved"
          onChange={e=>{
            const selected=items.find(t=>t.id===e.target.value);
            if (selected) open(selected,null);
            else if (!e.target.value) create(null);
          }}>
          <option value="">{items.length?'选择已保存的任务':'新建加工任务'}</option>
          {active && !items.some(t=>t.id===active.task.id) &&
            <option value={active.task.id}>{active.task.plan.spec.name}</option>}
          {items.map(t=><option key={t.id} value={t.id}>
            {t.plan.spec.name} · {t.plan.spec.layer} · {status[t.state]} · {t.id.slice(0,6)}
          </option>)}
        </select>
        {(offset>0 || tasks?.data?.nextOffset) ? <>
          <Button size="sm" disabled={!offset} onClick={()=>setOffset(offset-50)}>上一页</Button>
          <Button size="sm" disabled={!tasks?.data?.nextOffset} onClick={()=>setOffset(offset+50)}>下一页</Button>
        </>:null}
        {active && <Button size="sm" icon={<Icon name="plus" size={14}/>} onClick={()=>create(null)}>新建任务</Button>}
      </div>
    </header>
    {tasks?.error && <Alert tone="danger" title="无法读取已保存任务" action={<Button onClick={reload}>重试</Button>}>{tasks.error}</Alert>}
    {active?<EtlReview key={active.task.id} task={active.task} initial={active.preview}
      onCopy={()=>create(active.task.plan.spec)} onRefresh={reload}/>:
      <CreateTask projectId={projectId} copy={copy} open={open}/>}
    <JoinEtlHistory projectId={projectId} />
    <details className="etl-note">
      <summary>当前能力与限制</summary>
      <p>单表全量加工限 5,000 行、4 MiB 规范化内容、32 个输出字段。保留原值，导入后重新推断列类型。全空记录无法无损写入，请保留标识列。</p>
      <p>支持一个文本条件，按原始字段分组统计行数，并精确求和一列十进制金额（总位数 ≤ 38，小数 ≤ 18 位）。此编辑器不执行关联、多步编排或断点续跑；双表关联产物可从 SQL 试算确认生成。分层用于产物命名。任务和回执保存在本机项目库，不随项目备份迁移；实际血缘只追踪到资产版本。</p>
    </details>
  </div>;
}

export function EtlPage():ReactNode {
  const {projectId}=useParams();
  const {currentProject,currentError,refreshCurrent}=useWorkspace();
  if (!projectId) return <EmptyState title="请先选择项目"/>;
  if (currentError) return <Alert tone="danger" title="读取项目失败"
    action={<Button onClick={refreshCurrent}>重试</Button>}>{currentError.message}</Alert>;
  if (currentProject?.id!==projectId) return <Skeleton lines={4}/>;
  if (currentProject.status==='archived') return <div className="page">
    <h1>数据加工</h1><Alert tone="warning" title="项目已归档">请先恢复项目。</Alert>
  </div>;
  return <Studio key={projectId} projectId={projectId}/>;
}
