import {useEffect,useRef,useState} from 'react';
import {Link,useParams} from 'react-router-dom';
import type {AssetDetail,AssetSummary,CompareFields,ComparePreflight,CompareResult,CompareSettings} from '@datapilot/contracts';
import {useWorkspace} from '../context/workspace';
import {Alert} from '../components/ui/Alert';
import {Badge} from '../components/ui/Badge';
import {Button} from '../components/ui/Button';
import {Modal} from '../components/ui/Modal';
import {Skeleton} from '../components/ui/Skeleton';
import {ApiClientError,apiGet,apiPost,apiUrl,toApiClientError} from '../lib/api';
import {PreflightEvidence,ResultsEvidence} from './TableCompareEvidence';
import './TableComparePage.css';

const en=encodeURIComponent,sides=['left','right'] as const;
type Side=typeof sides[number];
type Roles=Record<Side,string>;
type Snapshot<T>={data:T;settings:CompareSettings;roles:Roles;id:number};
function useDetail(project:string,id:string,epoch:number){
  const [loaded,setLoaded]=useState<{epoch:number;id:string;asset?:AssetDetail;error?:string}|null>(null);
  useEffect(()=>{if(!id)return;const c=new AbortController();
    void apiGet<AssetDetail>('/projects/'+en(project)+'/assets/'+en(id),{signal:c.signal}).then(({data})=>{
      if(c.signal.aborted)return;if(data.id!==id||data.projectId!==project||!data.activeVersionId||data.activeVersion?.version.id!==data.activeVersionId)throw Error('未能核实当前项目和资产版本，请重新选择或刷新。');
      setLoaded({id,epoch,asset:data});
    }).catch(e=>{if(!c.signal.aborted)setLoaded({id,epoch,error:toApiClientError(e).message})});return()=>c.abort()
  },[project,id,epoch]);return loaded?.id===id&&loaded.epoch===epoch?loaded:null;
}
function validPre(p:ComparePreflight,s:CompareSettings){
  return !!p&&typeof p.stamp==='string'&&p.stamp.length>0&&sides.every(k=>p[k]?.assetId===s[k].assetId&&p[k]?.versionId===s[k].versionId&&p[k]?.fieldNames?.length===s.fields.length&&Array.isArray(p.samples?.[k]));
}
function same(a:CompareSettings,b:CompareSettings|null){return b!==null&&JSON.stringify(a)===JSON.stringify(b)}
function focusTitle(id:string){requestAnimationFrame(()=>document.getElementById(id)?.focus({preventScroll:false}))}
export function TableComparePage(){
  const {projectId}=useParams(),{currentProject,currentLoading,currentError}=useWorkspace();
  if(currentLoading&&!currentProject)return <div className="page"><Skeleton lines={3}/></div>;
  if(!projectId||currentError||currentProject?.id!==projectId)return <div className="page"><Alert tone="warning" title="无法确认当前项目">请返回项目重新进入；不会读取其他项目的行。</Alert></div>;
  if(currentProject.status!=='active')return <div className="page"><Alert tone="warning" title="此项目只读">已归档项目不开启新比较或导出。</Alert><Link to={'/projects/'+en(projectId)+'/assets'}>返回项目资产</Link></div>;
  return <CompareWorkspace key={projectId} project={projectId} name={currentProject.name}/>;
}
function CompareWorkspace({project,name}:{project:string;name:string}){
  const base='/projects/'+en(project)+'/table-compare';
  const [assets,setAssets]=useState<AssetSummary[]>([]),[total,setTotal]=useState(0),[offset,setOffset]=useState(0),[epoch,setEpoch]=useState(0),[loading,setLoading]=useState(true),[listError,setListError]=useState('');
  const [ids,setIds]=useState({left:'',right:''}),[keys,setKeys]=useState({left:'',right:''}),[roles,setRoles]=useState<Roles>({left:'报名表',right:'签到表'}),[fields,setFields]=useState<CompareFields[]>([]),[trim,setTrim]=useState(false);
  const left=useDetail(project,ids.left,epoch),right=useDetail(project,ids.right,epoch);
  const detail={left:left?.asset,right:right?.asset};
  const [pre,setPre]=useState<Snapshot<ComparePreflight>|null>(null),[result,setResult]=useState<Snapshot<CompareResult>|null>(null);
  const [busy,setBusy]=useState(''),[notice,setNotice]=useState(''),[err,setErr]=useState(''),[exportOpen,setExportOpen]=useState(false),[consent,setConsent]=useState(false);
  const [health,setHealth]=useState<{id:number;status:'current'|'checking'|'unknown'|'old'}|null>(null);
  const live=useRef(false),gate=useRef(false),seq=useRef(0),healthSeq=useRef(0);
  useEffect(()=>{live.current=true;return()=>{live.current=false}},[]);
  useEffect(()=>{const c=new AbortController();setLoading(true);setListError('');
    void apiGet<{items:AssetSummary[];total:number}>('/projects/'+en(project)+'/assets?limit=100&offset='+offset,{signal:c.signal}).then(({data})=>{
      if(c.signal.aborted)return;
      if(!Array.isArray(data.items)||!Number.isSafeInteger(data.total)||data.items.some(a=>a.projectId!==project))throw Error('项目资产列表无法核实。');
      setAssets(old=>offset===0?data.items:[...new Map([...old,...data.items].map(a=>[a.id,a])).values()]);setTotal(data.total);
    }).catch(e=>{if(!c.signal.aborted)setListError(toApiClientError(e).message)}).finally(()=>{if(!c.signal.aborted)setLoading(false)});return()=>c.abort()
  },[project,offset,epoch]);
  const col=(s:Side)=>detail[s]?.activeVersion?.mappings??[];
  const known=(s:Side,x:string)=>col(s).some(f=>f.stableKey===x);
  const options=(s:Side,excludeKey=false)=>col(s).filter(f=>!excludeKey||f.stableKey!==keys[s]).map(f=><option key={f.stableKey} value={f.stableKey}>{f.sourceColumn}</option>);
  const ready=!!(detail.left?.activeVersionId&&detail.right?.activeVersionId&&ids.left!==ids.right&&!listError&&sides.every(s=>roles[s].trim()&&known(s,keys[s]))&&fields.every(f=>sides.every(s=>known(s,f[s==='left'?'leftField':'rightField'])&&keys[s]!==f[s==='left'?'leftField':'rightField']))&&sides.every(s=>new Set(fields.map(f=>f[s==='left'?'leftField':'rightField'])).size===fields.length));
  const settings:CompareSettings|null=ready?{left:{assetId:ids.left,versionId:detail.left!.activeVersionId!,keyField:keys.left},right:{assetId:ids.right,versionId:detail.right!.activeVersionId!,keyField:keys.right},fields,trim}:null;
  const subject=pre??result;
  useEffect(()=>{if(!subject)return;const c=new AbortController();let checking=false;
    const check=async()=>{if(checking||document.hidden||gate.current)return;checking=true;const op=++healthSeq.current;
      const valid=()=>live.current&&!c.signal.aborted&&op===healthSeq.current;
      if(valid())setHealth(h=>h?.id===subject.id&&h.status==='old'?h:{id:subject.id,status:'checking'});
      try{const {data}=await apiPost<{current:boolean}>(base+'/status',subject.settings,{signal:c.signal});
        if(valid()){setHealth(h=>h?.id===subject.id&&h.status==='old'?h:{id:subject.id,status:data.current===true?'current':'old'});
          if(data.current!==true){setConsent(false);setExportOpen(false);}}
      }catch(error){if(valid()){
        const code=toApiClientError(error).httpStatus;
        const status: 'old'|'unknown'=code&&[403,404,409,410].includes(code)?'old':'unknown';
        setHealth(h=>h?.id===subject.id&&h.status==='old'?h:{id:subject.id,status});setConsent(false);setExportOpen(false)}}
      finally{checking=false}
    };void check();const timer=window.setInterval(check,20000);window.addEventListener('focus',check);document.addEventListener('visibilitychange',check);
    return()=>{c.abort();clearInterval(timer);window.removeEventListener('focus',check);document.removeEventListener('visibilitychange',check)}
  },[subject,base]);
  const stateOf=(x:Snapshot<ComparePreflight>|null)=>!x?'none':!same(x.settings,settings)||sides.some(k=>x.roles[k]!==roles[k])||subject?.id!==x.id?'changed':health?.id===x.id?health.status:'unknown';
  const currentPre=stateOf(pre)==='current',currentResult=stateOf(result)==='current';
  const changed=()=>{setPre(null);setErr('');setNotice('');setConsent(false);setExportOpen(false)};
  const refresh=()=>{if(gate.current)return;changed();setOffset(0);setAssets([]);setEpoch(n=>n+1)};
  const begin=(x:string)=>{if(gate.current)return false;gate.current=true;healthSeq.current++;setBusy(x);setErr('');setNotice('');return true};
  const end=()=>{gate.current=false;if(live.current)setBusy('')};
  const fail=(e:unknown,x?:Snapshot<ComparePreflight>|null)=>{if(!live.current)return;const failure=toApiClientError(e);
    if(x&&(failure.httpStatus===409||failure.httpStatus===410)){setHealth({id:x.id,status:'old'});setConsent(false);setExportOpen(false)}
    setErr(failure.message);};
  async function perform(which:'preflight'|'run'){
    if(!settings||!ready||(which==='run'&&(!currentPre||!pre))||!begin(which==='run'?'正在逐行对比':'正在核对范围'))return;
    const cfg=settings,pinned=pre;
    if(which==='preflight'){setPre(null);setConsent(false);setExportOpen(false)}
    try{
      if(which==='preflight'){const {data}=await apiPost<ComparePreflight>(base+'/preflight',cfg,{timeoutMs:60000});if(!live.current)return;
        if(!validPre(data,cfg))throw Error('预览与所选版本或字段不符。未开始对比。');
        const id=++seq.current;setPre({settings:cfg,roles:{...roles},data,id});setHealth({id,status:'current'});focusTitle('p03-preview-heading');
      }else{const {data}=await apiPost<CompareResult>(base+'/run',{...cfg,stamp:pinned!.data.stamp},{timeoutMs:60000});if(!live.current)return;
        if(!validPre(data,cfg)||data.stamp!==pinned!.data.stamp||!Array.isArray(data.details)||!Number.isSafeInteger(data.totalGroups))throw Error('结果与预览或版本不符，未采纳。');
        const id=++seq.current;setPre(null);setResult({data,settings:cfg,roles:{...roles},id});setHealth({id,status:'current'});focusTitle('p03-result-heading')}
    }catch(e){fail(e,which==='run'?pinned:null)}finally{end()}
  }
  async function download(){
    if(!consent||!currentResult||!result||!begin('正在生成完整 CSV'))return;
    try{const response=await fetch(apiUrl(base+'/export'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...result.settings,stamp:result.data.stamp,confirm:true}),signal:AbortSignal.timeout(60000)});
      if(!response.ok){const why=await response.json().catch(()=>null);throw new ApiClientError('COMPARE_EXPORT',why?.error?.message??'导出失败，请重新核实版本。',{httpStatus:response.status})}
      if(!response.headers.get('content-type')?.toLowerCase().includes('text/csv'))throw Error('返回内容不是 CSV，未下载。');
      const blob=await response.blob();if(!blob.size||blob.size>8*1024*1024)throw Error('结果为空或超过 CSV 上限，未下载。');if(!live.current)return;
      const link=document.createElement('a'),url=URL.createObjectURL(blob);link.download='两表核对-完整分类.csv';link.href=url;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
      setConsent(false);setExportOpen(false);setNotice('完整分类 CSV 已交给浏览器下载。原表未改写。');
    }catch(e){if(live.current){setConsent(false);setExportOpen(false);fail(e,result)}}finally{end()}
  }
  return <div className="page p03-page"><header className="p03-heading"><Link to={'/projects/'+en(project)+'/assets'}>‹ 返回项目资产</Link>
    <div className="p03-section-head"><div><p className="p03-kicker">名单核对 / {name}</p><h1>对比两张表</h1></div><Badge tone="neutral">只读比较</Badge></div>
    <p>报名和签到差在哪？用同一个编号找出只在一边的记录，再回到原行确认。不会推断谁是同一个人，也不会修改文件。</p></header>
    {err&&<Alert tone="danger" title="本次操作未完成">{err}</Alert>}{notice&&<p role="status" className="p03-note">{notice}</p>}
    <section className="p03-card"><p className="p03-kicker">01 / 明确范围</p><h2>选择两张表和匹配键</h2>
      <p>只选本项目内已获授权、已导入的两张不同资产。左右名称可以改；它们只是本次比较中的角色。</p>
      {listError&&<Alert tone="danger" title="资产读取失败">{listError}</Alert>}{loading&&<p role="status">正在读取项目资产…</p>}
      {!loading&&!listError&&total<2&&<p className="p03-note">本项目目前不足两张表。请先返回项目资产，导入另一张已获授权的表。</p>}
      <fieldset disabled={!!busy}><legend className="p03-sr">比较范围和规则</legend><div className="p03-columns">{sides.map(s=><div key={s} className="p03-well">
        <p className="p03-kicker">{s==='left'?'左表 / 基准':'右表 / 对照'}</p>
        <label>角色名称<input value={roles[s]} maxLength={32} data-testid={'p03-'+s+'-role'} onChange={e=>{setRoles({...roles,[s]:e.target.value});changed()}}/></label>
        <label>{s==='left'?'左表':'右表'}资产<select data-testid={'p03-'+s+'-asset'} value={ids[s]} onChange={e=>{setIds({...ids,[s]:e.target.value});setKeys({...keys,[s]:''});setFields([]);changed()}}>
          <option value="">请选择一张表</option>{assets.map(a=><option key={a.id} value={a.id} disabled={!a.activeVersionId||a.id===ids[s==='left'?'right':'left']}>{a.name}{a.activeVersionId?'':'（无当前版本）'}</option>)}</select></label>
        <label>{s==='left'?'左表':'右表'}匹配键<select value={keys[s]} disabled={!detail[s]} data-testid={'p03-'+s+'-key'} onChange={e=>{setKeys({...keys,[s]:e.target.value});setFields([]);changed()}}>
          <option value="">请选择唯一编号列</option>{options(s)}</select></label>
        {ids[s]&&(s==='left'?left?.error:right?.error)&&<p role="alert">{s==='left'?left?.error:right?.error}</p>}
        {detail[s]&&<p>当前版本 v{detail[s]?.activeVersion?.version.versionNumber} · {detail[s]?.recordCount} 条资产记录</p>}
      </div>)}</div>
      {assets.length<total&&<Button size="sm" disabled={loading||!!listError} onClick={()=>setOffset(offset+100)}>加载更多项目资产</Button>}
      <h3>需要核对哪些字段？<small>可选</small></h3><p>只想知道两张名单差了谁，可以不加字段。字段按原值、原类型比较；不换算金额精度或单位，不统一日期格式。</p>
      {fields.map((pair,i)=><div className="p03-pair" key={i}>{sides.map(s=>{const f=s==='left'?'leftField':'rightField';return <label key={s}>{s==='left'?'左':'右'}侧字段 {i+1}<select data-testid={'p03-'+s+'-field-'+i} value={pair[f]} onChange={e=>{setFields(fields.map((p,j)=>i===j?{...p,[f]:e.target.value}:p));changed()}}><option value="">请选择字段</option>{options(s,true)}</select></label>})}
        <Button size="sm" onClick={()=>{setFields(fields.filter((_,j)=>i!==j));changed()}} aria-label={'移除第 '+(i+1)+' 对字段'}>移除</Button></div>)}
      <Button size="sm" data-testid="p03-add-field" disabled={!keys.left||!keys.right||fields.length>=8} onClick={()=>{setFields([...fields,{leftField:'',rightField:''}]);changed()}}>添加一对字段</Button>
      <p>默认逐字匹配，区分大小写和前导零：「001」与「1」不是同一编号。任一侧重复、空键或规则产生碰撞，都不自动配对。</p>
      <label className="p03-check"><input data-testid="p03-trim" type="checkbox" checked={trim} onChange={e=>{setTrim(e.target.checked);changed()}}/>仅匹配时去掉键的首尾空格（需重新预览）</label>
      <details><summary>支持的范围与上限</summary><p>每侧最多 5,000 条、4 MiB 输入，最多 8 对字段；页面最多预览 200 组、每组每侧 12 行，完整分类 CSV 最多 8 MiB。超限会明确拒绝，不把抽样当全量。CSV 保留文本；XLSX 所选列仅支持原始文本或空值，公式、数值、日期或布尔单元格不会猜测转换。不会调用模型或写回签认关系。</p></details>
      </fieldset>
      <div className="p03-actions"><Button variant="primary" data-testid="p03-preflight" disabled={!settings||!!busy} onClick={()=>void perform('preflight')}>预览匹配范围</Button>
      <Button variant="ghost" data-testid="p03-refresh" disabled={!!busy} onClick={refresh}>刷新项目资产</Button></div></section>
    {pre&&<section className="p03-card" data-testid="p03-preview"><p className="p03-kicker">02 / 核实再对比</p><h2 id="p03-preview-heading" tabIndex={-1}>核对范围预览</h2>
      <p>普通样例不是完整清单。请确认两侧角色、共同键和字段含义一致；空键和冲突只列为待核实。</p>
      <PreflightEvidence key={pre.id} p={pre.data} roles={pre.roles}/><p role="status">{currentPre?'预览对应当前版本。':stateOf(pre)==='checking'?'正在核对版本…':'当前版本未核实或已变更。请刷新资产，再预览。'}</p>
      <Button variant="primary" data-testid="p03-run" disabled={!currentPre||!!busy} onClick={()=>void perform('run')}>按此范围对比</Button></section>}
    {result&&<section className="p03-card" data-testid="p03-result"><p className="p03-kicker">03 / 阅读结果</p><h2 id="p03-result-heading" tabIndex={-1}>两表核对结果</h2>
      <p role="status" data-testid="p03-status" className="p03-note">{currentResult?'当前结果 · 已按所选版本逐行比较。':stateOf(result)==='checking'?'正在核实来源版本，暂不能导出。':stateOf(result)==='unknown'?'当前版本未核实，暂不能导出。':'历史结果 · 来源版本或本次选择已改变，不能作为当前结果导出。请刷新资产、预览并重算。'}</p>
      <p>{result.roles.left}：{result.data.left.assetName}；{result.roles.right}：{result.data.right.assetName}</p>
      <details><summary>查看来源版本</summary><ul>{sides.map(s=><li key={s}>{result.roles[s]}：<code>{result.data[s].versionId}</code></li>)}</ul></details>
      <ResultsEvidence key={result.id+'-'+(stateOf(result)==='old'||stateOf(result)==='changed'?'history':'live')} r={result.data} roles={result.roles} projectRoot={'/projects/'+en(project)} current={currentResult}/><div className="p03-actions"><Button variant="secondary" data-testid="p03-export" disabled={!currentResult||!!busy} onClick={()=>{setConsent(false);setExportOpen(true)}}>导出完整分类 CSV</Button></div></section>}
    {busy&&<p role="status" className="p03-note">{busy}…</p>}
    {result&&<Modal open={exportOpen} title="确认下载哪些信息" onClose={()=>{setConsent(false);setExportOpen(false)}} busy={!!busy}
      description="下载的是全量分类，不是屏幕样例；包括两侧一致、不同、单边、冲突和空键等原行。文件将离开本工作台。"
      footer={<><Button disabled={!!busy} onClick={()=>{setConsent(false);setExportOpen(false)}}>取消</Button><Button data-testid="p03-download" variant="primary" disabled={!consent||!currentResult||!!busy} onClick={()=>void download()}>下载 CSV</Button></>}>
      <p>包含原文件名、表页、来源行号、键和下列所选字段的原始值；其中可能含姓名、学号、电话或其他个人信息。请仅交给有权查看的人。</p>
      <p>Excel 可能把编号自动转成数字。请用「从文本/CSV」导入，将编号列设为文本，以保留 001 的前导零。</p>
      <ul>{sides.map(s=><li key={s}>{result.roles[s]}：{[result.data[s].keyName,...result.data[s].fieldNames].join('、')}</li>)}</ul>
      <label className="p03-check"><input type="checkbox" data-initial-focus data-testid="p03-consent" checked={consent} onChange={e=>setConsent(e.target.checked)}/>我已核对字段，并有权下载本次完整分类。</label>
    </Modal>}
  </div>
}
