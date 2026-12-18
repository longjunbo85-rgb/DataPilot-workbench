import {useEffect,useRef,useState,type ReactNode} from 'react';
import {Link,useLocation,useParams} from 'react-router-dom';
import type {AssetDetail,CleaningPlan,QuickCheckApply,QuickCheckPreview,QuickCheckReport,QuickCheckSettings} from '@datapilot/contracts';
import {useWorkspace} from '../context/workspace';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Modal} from '../components/ui/Modal';
import {Skeleton} from '../components/ui/Skeleton';
import {ApiClientError,apiGet,apiPost,apiUrl,toApiClientError} from '../lib/api';
import {belongs,exportFile,exportLabel,exportScope,knownPlan,matchesApply,matchesPreview,safeVersion,type ExportKind} from '../lib/quickCheckView';
import {QuickCheckResults} from './QuickCheckResults';
import './QuickCheckPage.css';

type Ticket={planId:string;baseVersionId:string};
function ticketFrom(key:string):Ticket|null {try{const x=JSON.parse(sessionStorage.getItem(key)||'null');return x&&typeof x.planId==='string'&&typeof x.baseVersionId==='string'?{planId:x.planId,baseVersionId:x.baseVersionId}:null}catch{return null}}
function saveTicket(key:string,x:Ticket|null){try{if(x)sessionStorage.setItem(key,JSON.stringify(x));else sessionStorage.removeItem(key)}catch{/* Browser storage may be unavailable. */}}
const en=encodeURIComponent;
export function QuickCheckPage():ReactNode{
  const {projectId,assetId}=useParams(), {currentProject,currentLoading,currentError}=useWorkspace(), {search}=useLocation();
  const pin=new URLSearchParams(search).get('versionId');
  if(!projectId||!assetId)return <Alert tone="danger" title="未选择表格">请从项目的表格详情重新进入。</Alert>;
  if(currentLoading&&!currentProject)return <div className="page"><Skeleton lines={3}/></div>;
  if(currentError||currentProject?.id!==projectId)return <div className="page"><Alert tone="warning" title="尚未确认当前项目">请从所选项目重新打开表格；不会读取其他项目的结果。</Alert></div>;
  return <CheckWorkspace key={[projectId,assetId,pin,currentProject.status].join('/')} project={projectId} assetId={assetId} projectName={currentProject.name} archived={currentProject.status!=='active'} pin={pin}/>;
}
function CheckWorkspace({project,assetId,projectName,archived,pin}:{project:string;assetId:string;projectName:string;archived:boolean;pin:string|null}){
  const path='/projects/'+en(project)+'/assets/'+en(assetId),base=path+'/quick-check',receiptKey='DataPilot.P02.pending/'+project+'/'+assetId;
  const [asset,setAsset]=useState<AssetDetail|null>(null),[err,setErr]=useState(''),[notice,setNotice]=useState('');
  const [loadEpoch,reload]=useState(0),[busy,setBusy]=useState(''),[row,setRow]=useState<QuickCheckSettings['rowMeaning']|''>('');
  const [keyField,setKeyField]=useState(''),[requiredField,setRequiredField]=useState('');
  const [report,setReport]=useState<QuickCheckReport|null>(null),[preview,setPreview]=useState<QuickCheckPreview|null>(null);
  const [consent,setConsent]=useState(false),[download,setDownload]=useState<ExportKind|null>(null);
  const [ticket,setTicket]=useState<Ticket|null>(()=>ticketFrom(receiptKey)),[resultVersion,setResultVersion]=useState<string|null>(null);
  const live=useRef(false),gate=useRef(false),recheckRef=useRef(false);
  useEffect(()=>{live.current=true;return()=>{live.current=false}},[]);
  useEffect(()=>{const controller=new AbortController(); setErr('');setAsset(null); const get=async()=>{
    try{const {data}=await apiGet<AssetDetail>(path,{signal:controller.signal});
      if(!controller.signal.aborted){if(data.id!==assetId||data.projectId!==project)throw Error('表格与此项目不一致。');setAsset(data);}}
    catch(e){if(!controller.signal.aborted)setErr(toApiClientError(e).message)}
  }; void get();return()=>controller.abort()},[path,project,assetId,loadEpoch]);
  const selectedVersion=resultVersion||pin||asset?.activeVersionId||null;
  const stale=!!(pin&&!resultVersion&&asset?.activeVersionId!==pin);
  const blocked=archived||stale||!!ticket||!!busy||!asset;
  const historical=!!report&&!!resultVersion&&report.versionId!==resultVersion;
  const field=(k:string)=>asset?.fields.find(f=>f.stableKey===k)?.name??k;
  const versionName=(id:string|null|undefined)=>{const v=asset?.versions.find(a=>a.id===id);return v?'版本 '+v.versionNumber:'版本 '+safeVersion(id)};
  const begin=(action:string)=>{if(gate.current)return false;gate.current=true;setBusy(action);setErr('');setNotice('');return true};
  const end=()=>{gate.current=false;if(live.current)setBusy('')};
  function clearChecks(){setReport(null);setPreview(null);setDownload(null);setConsent(false);setErr('');setNotice('');}
  function rejectOld(e:unknown){const failure=toApiClientError(e);if(!live.current)return; if(failure.httpStatus===409||failure.httpStatus===410){clearChecks();setResultVersion(null);recheckRef.current=false;setNotice(failure.message+' 已撤下旧结果，请按当前版本重新检查。');reload(n=>n+1);}else setErr(failure.message);}
  function cancelPreview(){setPreview(null);setConsent(false);requestAnimationFrame(()=>{if(live.current)document.querySelector<HTMLButtonElement>('[data-testid="p02-preview"]')?.focus()});}
  function cancelExport(){const k=download;setDownload(null);requestAnimationFrame(()=>{if(live.current&&k)document.querySelector<HTMLButtonElement>('[data-testid="p02-'+k+'"]')?.focus()});}
  function uncertain(t:Ticket|null){if(live.current)setTicket(t);saveTicket(receiptKey,t)}
  async function runCheck(isRecheck:boolean){
    if(blocked||!selectedVersion||!row||!keyField||!requiredField||keyField===requiredField||!begin('正在检查'))return;
    const rules:QuickCheckSettings={versionId:selectedVersion,keyField,requiredField,rowMeaning:row};
    try{
      if(isRecheck){const {data}=await apiGet<AssetDetail>(path);if(data.projectId!==project||data.id!==assetId||data.activeVersionId!==selectedVersion)throw Error('当前版本已变化，请从表格详情重新进入。');if(live.current)setAsset(data);}
      const {data}=await apiPost<QuickCheckReport>(base+'/scan',rules,{timeoutMs:60000});if(!live.current)return;
      if(!belongs(data,project,assetId,rules))throw Error('返回结果与当前表、版本或规则不一致，未展示。');
      setReport(data);setPreview(null);setDownload(null);setConsent(false);setNotice(isRecheck?'已按新版本重新检查。结果仅适用于本次规则。':'本次扫描已结束。请先看问题和可查的原行。');
      setTimeout(()=>{if(live.current)document.getElementById('p02-report-title')?.focus()},0);
    }catch(e){if(live.current){setReport(null);rejectOld(e)}}finally{end()}
  }
  async function doPreview(){
    if(blocked||historical||!report?.canClean||!begin('正在准备预览'))return;
    try{const {data}=await apiPost<QuickCheckPreview>(base+'/preview',{...report.settings,stamp:report.stamp},{timeoutMs:60000});if(!live.current)return;
      if(!matchesPreview(data,report))throw Error('预览与当前扫描不一致；请重新检查。');
      setConsent(false);setPreview(data);
    }catch(e){rejectOld(e)}finally{end()}
  }
  function acknowledge(target:string){
    if(!live.current)return;setPreview(null);setConsent(false);setResultVersion(target);setDownload(null);recheckRef.current=true;
    setNotice('新版本已生成，原版本保留。还没有按本次规则检查新版本。');}
  async function apply(){
    if(blocked||historical||!report||!preview||!consent||!begin('正在保存新版本'))return;
    const t={planId:preview.planId,baseVersionId:preview.versionId};saveTicket(receiptKey,t);
    try{const {data}=await apiPost<QuickCheckApply>(base+'/apply',{...report.settings,stamp:report.stamp,planId:t.planId,confirm:true},{timeoutMs:60000});
      if(!matchesApply(data,t))throw Error('未取得匹配的执行回执。');
      uncertain(null);acknowledge(data.resultVersionId);
    }catch(e){if(live.current){setPreview(null);setConsent(false);const failure=toApiClientError(e);if(failure.code==='CLEANING_PLAN_STALE'&&failure.httpStatus===409){uncertain(null);rejectOld(e)}else{uncertain(t);setErr('未取得有效执行回执，不能判断是否已生成新版本。请先查本次回执，不要再次提交。')}}}finally{end()}
  }
  async function queryReceipt(){
    if(!ticket||!begin('正在查询回执'))return;
    try{const {data}=await apiGet<CleaningPlan>('/projects/'+en(project)+'/quality/cleaning-plans/'+en(ticket.planId));if(!live.current)return;
      if(!knownPlan(data,ticket,project,assetId))throw Error('回执与这张表或本次操作不一致。');
      if(data.status==='executed'&&data.resultVersionId&&data.resultVersionId!==ticket.baseVersionId){uncertain(null);acknowledge(data.resultVersionId);}
      else if(data.status==='stale'){uncertain(null);clearChecks();setNotice('原方案已过期，旧报告不可继续执行。请重新读取当前表格。');reload(n=>n+1);}
      else {setNotice('当前回执尚未记录执行成功。可稍后再查，不自动重提。');}
    }catch(e){if(live.current)setErr(toApiClientError(e).message)}finally{end()}
  }
  async function doDownload(){
    if(blocked||!download||historical||!report||!begin('正在生成文件'))return;
    const kind=download;
    try{const response=await fetch(apiUrl(base+'/export'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...report.settings,stamp:report.stamp,kind}),signal:AbortSignal.timeout(60000)});
      if(!response.ok){const failure=await response.json().catch(()=>null);throw new ApiClientError(failure?.error?.code??'EXPORT_ERROR',failure?.error?.message??'导出失败，请重新检查当前版本。',{httpStatus:response.status})}
      const type=response.headers.get('content-type')?.toLowerCase()??'';
      if(kind==='summary'?!type.includes('json'):!type.includes('csv'))throw Error('返回的文件类型不匹配，未下载。');
      const blob=await response.blob();if(!live.current)return;if(!blob.size)throw Error('导出文件为空，未下载。');
      const link=document.createElement('a'),url=URL.createObjectURL(blob);link.href=url;link.download=exportFile[kind];document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
      setDownload(null);setNotice('已交给浏览器下载：'+exportFile[kind]+'。');
    }catch(e){if(live.current){setDownload(null);rejectOld(e)}}finally{end()}
  }
  const checkAction=()=>void runCheck(!!resultVersion||recheckRef.current);
  const visibleRecheck=resultVersion&&report?.versionId!==resultVersion?checkAction:null;
  return <div className="page p02-page">
    <header className="p02-heading"><div><Link className="back-link" to={path}>‹ 返回表格详情</Link><p className="p02-kicker">单表工作台 / 数据检查</p><h1>检查一张表</h1>
    <p>先说明一行代表什么，再看哪些记录值得核实。扫描和预览不会修改原表。</p></div><Badge tone="neutral">本机处理</Badge></header>
    {err&&<Alert tone="danger" title="本次操作未得到确认">{err}{!asset&&<Button size="sm" onClick={()=>reload(n=>n+1)}>重新读取表格</Button>}</Alert>}
    {notice&&<p className="p02-notice" role="status">{notice}</p>}
    {ticket&&<Alert tone="warning" title="上次处理的结果尚待确认" action={<Button disabled={!!busy} data-testid="p02-receipt" onClick={()=>void queryReceipt()}>查询原请求回执</Button>}>仅查询已提交的请求，不会再次生成版本。</Alert>}
    {archived&&<Alert tone="warning" title="项目已归档">当前仅能查看表格资料，不启动新检查或生成版本。</Alert>}
    {stale&&<Alert tone="warning" title="链接指向历史版本">旧批次不能作为新版本的检查结果。<Link to={path+'/check'}>打开当前版本</Link></Alert>}
    {!asset&&!err&&<Skeleton lines={3}/>}
    {asset&&<><div className="p02-context"><Badge tone="info">已正式保存</Badge><span>{projectName} / {asset.sourceName} / <b>{asset.name}</b></span><span>{versionName(selectedVersion)}</span></div>
      <section className="p02-form"><p className="p02-kicker">01 / 确认规则</p><h2>这张表的一行代表什么？</h2>
      <p className="p02-note">报名名单通常一人一行；签到流水可能同一人参加多次。只有确定一人一行，才适合检查同号冲突、去掉完全相同的副本。</p>
      <fieldset disabled={blocked}><div className="p02-fields"><label>每行的含义<select data-testid="p02-row-meaning" value={row} onChange={e=>{clearChecks();setRow(e.target.value as typeof row)}}><option value="">请选择</option><option value="person">一人一行，编号应唯一</option><option value="event">一次记录，编号可重复</option></select></label>
        <label>编号列<select data-testid="p02-key" value={keyField} onChange={e=>{clearChecks();setKeyField(e.target.value)}}><option value="">请选择编号列</option>{asset.fields.map(f=><option key={f.stableKey} value={f.stableKey}>{f.name}</option>)}</select></label>
        <label>必填列<select data-testid="p02-required" value={requiredField} onChange={e=>{clearChecks();setRequiredField(e.target.value)}}><option value="">请选择必填列</option>{asset.fields.map(f=><option key={f.stableKey} value={f.stableKey}>{f.name}</option>)}</select></label></div>
      <p className="p02-note">编号列与必填列要选不同的列。例如金额空白要核实，0 则是有效值；编号按原文比较，001 不等于 1。</p>{asset.fields.length<2&&<p role="status">这张表不足两列，无法同时指定编号和业务必填列。可返回表格详情查看原表。</p>}{keyField&&keyField===requiredField&&<p role="status">当前两项选中了同一列，请为必填项另选一列。</p>}
      <Button variant="primary" data-testid="p02-scan" disabled={blocked||!row||!keyField||!requiredField||keyField===requiredField||!!visibleRecheck&&!!report} onClick={checkAction}>{busy||((resultVersion&&!report)?'检查新版本':'开始检查')}</Button></fieldset></section>
      {report&&<QuickCheckResults key={report.stamp} report={report} fields={asset.fields} locked={blocked} historical={historical} onPreview={()=>void doPreview()} onExport={k=>setDownload(k)} onRecheck={visibleRecheck||(report.canExportCopy?()=>void runCheck(true):null)}/>}
      {resultVersion&&!report&&<p className="p02-note">请确认规则后检查新版本。旧版本不会被删除。</p>}
    </>}
    {preview&&report&&<Modal open title="预览：只移除完全重复的后续副本" description="这里尚未执行。取消不会生成新版本。" onClose={cancelPreview} busy={!!busy}
      footer={<><Button data-initial-focus onClick={cancelPreview} disabled={!!busy}>取消并保留原表</Button><Button variant="primary" data-testid="p02-apply" disabled={blocked||!consent} onClick={()=>void apply()}>确认生成新版本</Button></>}>
      <p>从 {preview.rowsBefore} 行中移除 {preview.removeRows} 行，预计得到 {preview.rowsAfter} 行。只保留第一份完全相同的记录，原版本仍然可读。</p>
      <p>同号异值保留两侧原行，必填空值不填 0；这些仍需人工判断。</p>
      <details><summary>对照原值与处理后变化</summary><p>没有改写字段值：下列整行在旧表中保留，在新副本中不再计入。每组第一条仍保留。</p><ul>{report.details.filter(d=>d.status==='candidate'&&d.rule==='exact').map((d,i)=><li key={i}>{d.file} · {d.sheet||'CSV'} · 原始第 {d.sourceRow} 行：编号「{d.raw[report.settings.keyField]||'空值'}」，{field(report.settings.requiredField)}「{d.raw[report.settings.requiredField]||'空值'}」。</li>)}</ul>{report.detailsTruncated&&<p>这里只列出可展示部分，完整数量见上方。</p>}</details>
      <label className="p02-consent"><input type="checkbox" checked={consent} onChange={e=>setConsent(e.target.checked)}/>我已核对影响范围并同意生成新版本</label></Modal>}
    {download&&report&&<Modal open title={exportLabel[download]} onClose={cancelExport} busy={!!busy} description={asset?.name+' · '+versionName(report.versionId)}
      footer={<><Button data-initial-focus disabled={!!busy} onClick={cancelExport}>取消</Button><Button variant="primary" data-testid="p02-download-confirm" disabled={blocked} onClick={()=>void doDownload()}>确认下载</Button></>}>
      <p>{exportScope(download,report)}</p>{download!=='summary'&&<p>CSV 是文本副本。可能被表格软件当作公式的内容会加保护字符；打开时把「{field(report.settings.keyField)}」按文本导入，避免前导零被去掉。</p>}</Modal>}
  </div>;
}