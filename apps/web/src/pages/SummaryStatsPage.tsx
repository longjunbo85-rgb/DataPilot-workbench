import {useEffect,useRef,useState} from 'react';
import {Link,useLocation,useParams,useSearchParams} from 'react-router-dom';
import type {AssetDetail,AssetSummary} from '@datapilot/contracts';
import {useWorkspace} from '../context/workspace';
import {Button} from '../components/ui/Button';
import {Modal} from '../components/ui/Modal';
import {Skeleton} from '../components/ui/Skeleton';
import {apiGet,apiPost,apiUrl,toApiClientError} from '../lib/api';
import {SummaryStatsResult} from './SummaryStatsResult';
import {defaultUnit,formatName,modeNames,ruleLabel,statusText,verified,validBookmark,type ExportFormat,type Hist,type Mode,type Rule,type Snap} from './summaryStatsModel';
import './SummaryStatsPage.css';
const enc=encodeURIComponent;
const errText=(e:unknown)=>e instanceof Error?e.message:toApiClientError(e).message;
// Only the actions which open a result move focus. Layout/render first, then reveal
// the result below the app bar rather than leaving it at the bottom of a phone.
const focus=(id:string,block:ScrollLogicalPosition='start')=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
 const el=document.getElementById(id);if(!el)return;
 el.focus({preventScroll:true});el.scrollIntoView({behavior:'instant',block});
}));
export function SummaryStatsPage(){
 const {projectId}=useParams(),[params]=useSearchParams(),{currentProject,currentLoading,currentError}=useWorkspace();
 if(currentLoading&&!currentProject)return <div className="page"><Skeleton lines={3}/></div>;
 if(!projectId||currentProject?.id!==projectId||currentError)return <div className="page"><h1>无法确认项目</h1><p>未读取其他项目的统计。<Link to="/">返回首页</Link></p></div>;
 if(currentProject.status!=='active')return <div className="page"><h1>项目已归档</h1><p>统计报告需要有效的项目与来源授权。此处不读取报告、不运行计算；请在项目恢复后再查看。</p><Link to={'/projects/'+enc(projectId)}>返回项目</Link></div>;
 const asset=params.get('asset')??'',report=params.get('report')??'';
 return <Workspace key={[projectId,asset,report].join(':')} project={projectId} name={currentProject.name} archived={false} initialAsset={asset} initialReport={report}/>;
}
function Workspace({project,name,archived,initialAsset,initialReport}:{project:string;name:string;archived:boolean;initialAsset:string;initialReport:string}){
 const root='/projects/'+enc(project),base=root+'/summary-stats',live=useRef(false),lock=useRef(false);
 const bookmark:unknown=useLocation().state?.reportBookmark;
 const [assets,setAssets]=useState<AssetSummary[]>([]),[offset,setOffset]=useState(0),[total,setTotal]=useState(0),[loading,setLoading]=useState(true);
 const [asset,setAsset]=useState(initialAsset),[detail,setDetail]=useState<AssetDetail|null>(null),[assetErr,setAssetErr]=useState(''),[fieldErr,setFieldErr]=useState('');
 const [epoch,reload]=useState(0),[historyRev,bumpHistory]=useState(0),[history,setHistory]=useState<Hist[]>([]),[restricted,setRestricted]=useState(0),[hErr,setHErr]=useState('');
 const [mode,setMode]=useState<Mode>('count_rows'),[group,setGroup]=useState(''),[value,setValue]=useState(''),[den,setDen]=useState(''),[unit,setUnit]=useState('人次');
 const [period,setPeriod]=useState('all'),[date,setDate]=useState(''),[from,setFrom]=useState(''),[to,setTo]=useState(''),[missing,setMissing]=useState<'exclude'|'reject'>('exclude'),[confirmed,confirm]=useState(false);
 const [snap,setSnap]=useState<Snap|null>(null),[format,setFormat]=useState<ExportFormat>('summary'),[modal,setModal]=useState(false),[busy,setBusy]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const nonce=useRef('');
 useEffect(()=>{live.current=true;return()=>{live.current=false}},[]);
 useEffect(()=>{const c=new AbortController();setLoading(true);setAssetErr('');
 apiGet<{items:AssetSummary[];total:number}>(root+'/assets?limit=100&offset='+offset,{signal:c.signal}).then(({data})=>{
 if(c.signal.aborted)return;if(!Array.isArray(data.items)||data.items.some(a=>a.projectId!==project)||!Number.isSafeInteger(data.total))throw Error('无法核实项目资产。');
 setAssets(old=>offset?[...new Map([...old,...data.items].map(a=>[a.id,a])).values()]:data.items);setTotal(data.total);
 }).catch(e=>{if(!c.signal.aborted)setAssetErr(errText(e))}).finally(()=>{if(!c.signal.aborted)setLoading(false)});return()=>c.abort()
 },[root,project,offset,epoch]);
 useEffect(()=>{const c=new AbortController();setDetail(null);setFieldErr('');if(asset){
 apiGet<AssetDetail>(root+'/assets/'+enc(asset),{signal:c.signal}).then(({data:a})=>{if(c.signal.aborted)return;if(a.id!==asset||a.projectId!==project||!a.activeVersionId||a.activeVersion?.version.id!==a.activeVersionId)throw Error('没有可使用的当前版本。');setDetail(a)}).catch(e=>{if(!c.signal.aborted)setFieldErr(errText(e))})}return()=>c.abort()
 },[root,project,asset,epoch]);
 useEffect(()=>{const c=new AbortController();setHErr('');apiGet<{projectId:string;items:Hist[];restricted?:number}>(base+'/history',{signal:c.signal}).then(({data})=>{
 if(c.signal.aborted)return;if(data.projectId!==project||!Array.isArray(data.items))throw Error('历史清单与当前项目不符。');setHistory(data.items);setRestricted(data.restricted??0)
 }).catch(e=>{if(!c.signal.aborted)setHErr(errText(e))});return()=>c.abort()
 },[base,project,historyRev,epoch]);
 useEffect(()=>{if(!initialReport)return;const c=new AbortController();apiGet<Snap>(base+'/results/'+enc(initialReport),{signal:c.signal}).then(({data})=>{if(!c.signal.aborted){const checked=verified(data,{project,id:initialReport});setSnap(checked);const dest=validBookmark(bookmark,checked);focus(dest?'p08-return-record-'+dest.n:'p05-out',dest?'center':'start')}}).catch(e=>{if(!c.signal.aborted)setError(errText(e))});return()=>c.abort()},[initialReport,base,project,bookmark]);
 const fieldList=detail?.fields.map(f=>({key:f.stableKey,name:f.name}))??[],opts=fieldList.map(f=><option key={f.key} value={f.key}>{f.name}</option>);
 const rule:Rule={mode,groupKey:group||null,...(mode==='count_rows'?{}:{valueKey:value}),...(mode==='ratio'?{denominatorKey:den}:{}),period:period==='all'?null:{dateKey:date,from,to},unit:unit.trim(),missing};
 const ready=!!detail?.activeVersionId&&detail.id===asset&&!archived&&!fieldErr&&!!rule.unit&&(mode==='count_rows'||!!value)&&(mode!=='ratio'||!!den&&den!==value)&&(period==='all'||!!date&&!!from&&!!to&&from<=to);
 function clean(){setSnap(null);setModal(false);confirm(false);setError('');setNotice('');nonce.current=''}
 async function act(label:string,fn:()=>Promise<void>){if(lock.current)return;lock.current=true;setBusy(label);setNotice('');setError('');try{await fn()}catch(e){if(live.current)setError(errText(e))}finally{lock.current=false;if(live.current)setBusy('')}}
 const payload=()=>({assetId:asset,versionId:detail!.activeVersionId!,rule,confirm:true});
 function preview(){if(!ready||!confirmed)return;void act('正在计算，原表不动…',async()=>{setSnap(null);const b=payload();const {data}=await apiPost<Snap>(base+'/preview',b,{timeoutMs:90000});if(!live.current)return;const s=verified(data,{project,asset:b.assetId,version:b.versionId});if(s.id||s.status!=='draft')throw Error('试算结果没有正确标记为未保存草稿。');nonce.current=crypto.randomUUID();setSnap(s);focus('p05-out')})}
 function save(){if(!snap||snap.id||!snap.current||!ready||!confirmed||!nonce.current)return;void act('正在保存报告草稿…',async()=>{const b=payload(),{data}=await apiPost<Snap>(base+'/save',{...b,stamp:snap.stamp,requestId:nonce.current},{timeoutMs:90000});if(!live.current)return;const s=verified(data,{project,asset:b.assetId,version:b.versionId,stamp:snap.stamp});if(!s.id)throw Error('未收到保存回执；请查看历史，不要新建重复记录。');setSnap(s);bumpHistory(v=>v+1);setNotice('草稿已保存在此项目。未签认，未发布。')})}
 function verify(){if(!snap?.id||!snap.current||archived||snap.status==='verified')return;const old=snap;void act('正在独立复算各组与全局…',async()=>{const {data}=await apiPost<Snap>(base+'/'+enc(old.id!)+'/verify',{confirm:true},{timeoutMs:90000});if(!live.current)return;const s=verified(data,{project,id:old.id!,asset:old.source.assetId,version:old.source.versionId,stamp:old.stamp});if(s.status!=='verified')throw Error('未取得独立复算通过的回执，不能标为已复算。');setSnap(s);bumpHistory(v=>v+1);setNotice('本次各组和全局已独立复算。不等于业务签认或发布。')})}
 function read(id:string){void act('正在读取历史快照…',async()=>{setSnap(null);const {data}=await apiGet<Snap>(base+'/results/'+enc(id));if(!live.current)return;setSnap(verified(data,{project,id}));setFormat('summary');focus('p05-out')})}
 async function download(){if(!modal||!snap?.id||!snap.current)return;const old=snap;await act('正在从已保存快照下载…',async()=>{const res=await fetch(apiUrl(base+'/results/'+enc(old.id!)+'/export'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({format,confirm:true})});if(!res.ok){const e=await res.json().catch(()=>({}));throw Error(e.error?.message??'下载未获允许。请重新打开历史快照。')}
 const type=(res.headers.get('content-type')??'').toLowerCase();if(!type.startsWith(format==='summary'?'text/html':'text/csv'))throw Error('返回的文件类型不符，未下载。');const blob=await res.blob();if(!live.current)return;const url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='DataPilot-'+({summary:'统计摘要',csv:'统计汇总',details:'逐行依据'}[format])+'-'+old.id!.slice(0,8)+(format==='summary'?'.html':'.csv');a.click();setTimeout(()=>URL.revokeObjectURL(url),60000);setModal(false);setNotice('已交给浏览器下载。打开或下载不会复算、签认或发布。')})}
 return <div className="page p05-page"><header><Link to={root+'/assets'}>‹ 返回项目资产</Link><p className="p05-overline">统计与报告 / {name}</p><h1>统计一张表</h1><p>同一份名单可以回答两种问题：一共来了几人次？实际有几个不同的人？先选你要回答的那个，再看每个数字从哪来。</p></header>
 <div role="status" aria-live="polite" className="p05-status">{busy||notice}</div>{error&&<p role="alert" className="p05-warn">{error}</p>}
 {archived?<aside className="p05-box">项目已归档。可查阅保存的报告，不运行试算、保存或复算。</aside>:<section className="p05-box"><p className="p05-overline">01 / 定口径</p><h2>你想统计什么？</h2>
 <fieldset disabled={!!busy}><legend className="sr-only">选择表格、统计指标和范围</legend>
 <label className="p05-field">项目里的哪张表？<select data-testid="p05-asset" value={asset} onChange={e=>{clean();setAsset(e.target.value);setDetail(null);setGroup('');setValue('');setDen('');setDate('')}}><option value="">选择已导入的表格</option>{initialAsset&&!assets.some(a=>a.id===initialAsset)&&<option value={initialAsset}>{detail?.name??'所选表'}</option>}{assets.map(a=><option value={a.id} disabled={!a.activeVersionId} key={a.id}>{a.name}</option>)}</select></label>
 {detail?.activeVersion?.version.coverage.declaredParts===null&&<p className="p05-box" role="note">分片总数尚未声明。专业复算必须证明来源完整；如能确认原表只有一个文件，请在导入时声明总数 1，再选择新资产。这里不会把未知范围当成全量。</p>}{loading&&<p>正在读取资产…</p>}{assets.length<total&&<Button disabled={loading} onClick={()=>setOffset(assets.length)}>加载更多表格</Button>}{(assetErr||fieldErr)&&<p role="alert">{assetErr||fieldErr} <Button onClick={()=>{clean();reload(x=>x+1)}}>重新读取</Button></p>}
 {!loading&&!assetErr&&!assets.length&&!initialAsset&&<p>还没有项目表。先<Link to={root+'/assets'}>导入一张表</Link>；也可以用同类表合并后的新资产。</p>}
 {detail&&<><div className="p05-grid"><label className="p05-field">统计方式<select data-testid="p05-mode" value={mode} onChange={e=>{clean();const m=e.target.value as Mode;setMode(m);setUnit(defaultUnit(m));setValue('');setDen('')}}>{Object.entries(modeNames).map(([k,n])=><option key={k} value={k}>{n}</option>)}</select></label>
 <label className="p05-field">按哪一列分组？<select data-testid="p05-group" value={group} onChange={e=>{clean();setGroup(e.target.value)}}><option value="">不分组，只看全局</option>{opts}</select></label>
 {mode!=='count_rows'&&<label className="p05-field">{mode==='count_distinct'?'用哪一列识别不同的人或事物？':mode==='ratio'?'分子：哪一列求和？':'合计哪一列？'}<select data-testid="p05-value" value={value} onChange={e=>{clean();setValue(e.target.value)}}><option value="">请选择字段</option>{opts}</select></label>}
 {mode==='ratio'&&<label className="p05-field">分母：哪一列求和？<select data-testid="p05-denominator" value={den} onChange={e=>{clean();setDen(e.target.value)}}><option value="">请选择字段</option>{opts}</select></label>}
 <label className="p05-field">{mode==='ratio'?'分子与分母共同的输入单位':'计量单位'}<input data-testid="p05-unit" maxLength={24} value={unit} onChange={e=>{clean();setUnit(e.target.value)}}/></label>
 <label className="p05-field">需要的字段值缺失时<select data-testid="p05-missing" value={missing} onChange={e=>{clean();setMissing(e.target.value as 'exclude'|'reject')}}><option value="exclude">排除该行并说明原因</option><option value="reject">停止，让我先核实</option></select></label>
 <label className="p05-field">统计哪个期间？<select data-testid="p05-period" value={period} onChange={e=>{clean();setPeriod(e.target.value)}}><option value="all">包含整张表（不限制日期）</option><option value="range">指定起止日期（含首尾）</option></select></label>
 {period==='range'&&<><label className="p05-field">用哪一列判断日期？<select data-testid="p05-date" value={date} onChange={e=>{clean();setDate(e.target.value)}}><option value="">请选择日期列</option>{opts}</select></label><label className="p05-field">开始日期<input type="date" value={from} data-testid="p05-from" onChange={e=>{clean();setFrom(e.target.value)}}/></label><label className="p05-field">结束日期<input type="date" value={to} data-testid="p05-to" onChange={e=>{clean();setTo(e.target.value)}}/></label></>}</div>
 <div className="p05-rule"><b>本次会这样算</b><p>{ruleLabel(rule,fieldList)}</p></div>
 <label className="p05-check"><input type="checkbox" data-testid="p05-confirm-rule" disabled={!ready} checked={confirmed} onChange={e=>{clean();confirm(e.target.checked)}}/>我已核对字段、期间、单位和缺失处理</label><Button variant="primary" data-testid="p05-preview" disabled={!ready||!confirmed} onClick={preview}>试算并查看结果</Button> <small>不改原表，不保存报告。</small></>}</fieldset></section>}
 {snap&&<><SummaryStatsResult key={snap.stamp+':'+snap.id+':'+snap.status} s={snap} root={root} bookmark={validBookmark(bookmark,snap)}/><section className="p05-box"><p className="p05-overline">03 / 留存与交付</p><h2>这份结果要怎么用？</h2><p>先保存为本项目的草稿，之后仍能查看当时的版本。独立复算会逐组核对；本页不会签认或发布指标。</p>
 <div className="p05-actions">{!snap.id&&<Button data-testid="p05-save" variant="primary" disabled={!!busy||archived||!snap.current} onClick={save}>保存报告草稿</Button>}{snap.id&&snap.status!=='verified'&&<Button data-testid="p05-verify" disabled={!!busy||archived||!snap.current} onClick={verify}>独立复算这份报告</Button>}</div>
 {snap.id&&<fieldset className="p05-export" data-testid="p05-export" disabled={!!busy||!snap.current}><legend>从已保存快照下载</legend><label className="p05-field">选择给对方的内容<select data-testid="p05-format" value={format} onChange={e=>setFormat(e.target.value as ExportFormat)}>{Object.entries(formatName).map(([k,n])=><option value={k} key={k}>{n}</option>)}</select></label><Button data-testid="p05-download-review" onClick={()=>setModal(true)}>查看导出范围</Button></fieldset>}</section></>}
 <details className="p05-box" data-testid="p05-history"><summary>本项目保存的统计报告</summary><p>打开历史不会重算。来源版本变化后，原报告仍保留当时的值。</p>{hErr?<p role="alert">{hErr} <Button onClick={()=>bumpHistory(x=>x+1)}>重试</Button></p>:history.length?history.map(h=><article key={h.id} className="p05-history-row"><span><b>{h.assetName}</b> · {modeNames[h.mode]}<small>{h.createdAt} · {statusText(h)}</small></span><Button data-testid="p05-history-item" disabled={!!busy} onClick={()=>read(h.id)}>查看此报告</Button></article>):<p>{restricted?'没有可显示的报告。':'还没有保存的报告。'}</p>}{restricted>0&&<p>{restricted} 份记录的来源不可访问，已从清单中隐藏。</p>}</details>
 <details><summary>需要正式指标或跨表核验？</summary><p>此处的复算不是签认。<Link to={root+'/metrics?view=group'}>单表分组核验</Link>保留专业口径登记、签认与适用的发布检查；<Link to={root+'/metrics'}>回款核验</Link>按合同和流水分别计量，不用单表求和代替跨表业务规则。</p></details>
 {modal&&snap?.id&&<Modal open title="确认下载范围" onClose={()=>setModal(false)} busy={!!busy} footer={<><Button data-initial-focus disabled={!!busy} onClick={()=>setModal(false)}>返回</Button><Button variant="primary" disabled={!!busy} data-testid="p05-download" onClick={()=>void download()}>确认下载</Button></>}><p>来源：「{snap.source.assetName}」。{statusText(snap)}，未签认、未发布。</p><p>{format==='details'?'逐行依据含组别、纳入或排除原因，以及可查的来源文件、表页、版本和行号。请只发给获准查看这些信息的人。':'仅下载分组与全局汇总和计算范围，不附原始数据行。组名和表名仍可能识别个人或部门，分享前请核对。'}</p>{error&&<p role="alert">{error}</p>}</Modal>}
 </div>
}
