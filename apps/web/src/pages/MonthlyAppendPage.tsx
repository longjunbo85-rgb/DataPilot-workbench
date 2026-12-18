import {useState,useEffect,useRef,type ReactNode} from 'react';
import {Link,useParams} from 'react-router-dom';
import type {AssetSummary} from '@datapilot/contracts';
import {useWorkspace} from '../context/workspace';
import {apiGet,apiPost,toApiClientError} from '../lib/api';
import {Button} from '../components/ui/Button';
import {Modal} from '../components/ui/Modal';
import {Skeleton} from '../components/ui/Skeleton';
import {AppendEvidence} from './MonthlyAppendEvidence';
import {MappingCards} from './MonthlyAppendMapping';
import {draftsOf,specOf,templateOf,readTemplate,verifySuggestion,verifyPreview,yuan,type Draft,type Frozen,type Preview,type Receipt,type Suggestion,type Template} from './monthlyAppendModel';
import './MonthlyAppendPage.css';

const enc=encodeURIComponent;
function focus(id:string){requestAnimationFrame(()=>document.getElementById(id)?.focus())}
function Box({step,title,id,children}:{step:string;title:string;id:string;children:ReactNode}){return <section className="append-box"><p className="append-kicker">{step}</p><h2 id={id} tabIndex={-1}>{title}</h2>{children}</section>}
export function MonthlyAppendPage(){
 const {projectId}=useParams(),{currentProject,currentLoading,currentError}=useWorkspace();
 if(currentLoading&&!currentProject)return <div className="page"><Skeleton lines={3}/></div>;
 if(!projectId||currentError||currentProject?.id!==projectId)return <div className="page"><h1>无法确认项目</h1><p>请回到项目重新选择。未读取其他项目的数据。</p><Link to="/">返回首页</Link></div>;
 if(currentProject.status!=='active')return <div className="page"><h1>项目已归档</h1><p>此项目只读，不能合并生成新表。</p><Link to={'/projects/'+enc(projectId)+'/assets'}>返回项目资产</Link></div>;
 return <AppendWorkspace key={projectId} project={projectId} name={currentProject.name}/>;
}
function AppendWorkspace({project,name}:{project:string;name:string}){
 const root='/projects/'+enc(project),base=root+'/monthly-append',storageKey='datapilot.p04.mapping.v1.'+project;
 const [assets,setAssets]=useState<AssetSummary[]>([]),[total,setTotal]=useState(0),[loading,setLoading]=useState(true),[loadError,setLoadError]=useState(''),[offset,setOffset]=useState(0),[epoch,refresh]=useState(0);
 const [ids,setIds]=useState<string[]>([]),[suggest,setSuggest]=useState<Suggestion|null>(null),[drafts,setDrafts]=useState<Draft[]>([]);
 const [outputName,setName]=useState('月报合并结果'),[review,setReview]=useState(false),[units,setUnits]=useState(false),[driftReviewed,setDriftReview]=useState(false);
 const [stored,setStored]=useState<Template|null>(()=>{try{return readTemplate(localStorage.getItem(storageKey))}catch{return null}}),[applied,setApplied]=useState<Template|null>(null);
 const [preview,setPreview]=useState<{result:Preview;cfg:Frozen;requestId:string}|null>(null);
 const [confirm,setConfirm]=useState(false),[receipt,setReceipt]=useState<Receipt|null>(null);
 const [older,setOlder]=useState('');
 const [last,setLast]=useState<Receipt|null>(null),[history,setHistory]=useState<{receipt:Receipt;preview:Preview}|null>(null),[historyError,setHistoryError]=useState('');
 const [busy,setBusy]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const live=useRef(false),lock=useRef(false),recentVersion=useRef(0);
 useEffect(()=>{live.current=true;return()=>{live.current=false}},[]);
 useEffect(()=>{const c=new AbortController();setLoading(true);setLoadError('');
 apiGet<{items:AssetSummary[];total:number}>(root+'/assets?limit=100&offset='+offset,{signal:c.signal}).then(({data})=>{if(c.signal.aborted)return;
 if(!Array.isArray(data.items)||!Number.isSafeInteger(data.total)||data.items.some(a=>a.projectId!==project))throw Error('资产列表与当前项目不符。');
 setAssets(old=>offset===0?data.items:[...new Map([...old,...data.items].map(a=>[a.id,a])).values()]);setTotal(data.total);
 }).catch(e=>{if(!c.signal.aborted)setLoadError(toApiClientError(e).message)}).finally(()=>{if(!c.signal.aborted)setLoading(false)});return()=>c.abort()
 },[root,project,offset,epoch]);
 useEffect(()=>{const c=new AbortController(),v=recentVersion.current;setHistoryError('');
 apiGet<{result:Receipt|null}>(base+'/latest',{signal:c.signal}).then(({data})=>{if(!c.signal.aborted&&v===recentVersion.current)setLast(data.result)}).catch(e=>{if(!c.signal.aborted)setHistoryError(toApiClientError(e).message)});return()=>c.abort()
 },[base,epoch]);
 const inputs=ids.map(id=>({assetId:id,versionId:assets.find(a=>a.id===id)?.activeVersionId??''}));
 const selectedReady=inputs.length>=2&&inputs.length<=8&&inputs.every(i=>i.versionId)&&!loadError&&!loading;
 const drift=!!(suggest&&applied&&drafts.some((m,i)=>suggest.schemas[m.assetId]!==applied.slots[i]?.schema));
 const convert=drafts.some(d=>!d.excluded&&d.amountUnit==='万元');
 const mapped=!!suggest&&drafts.length===inputs.length&&drafts.some(d=>!d.excluded)&&drafts.every(m=>m.excluded?!!m.excludeReason?.trim():
 !!m.amountUnit&&suggest.fields.every((f,j)=>!f.required||m.columns[j]!=null));
 function invalid(){setPreview(null);setConfirm(false);setReceipt(null);setError('');setNotice('')}
 function resetMapping(){setSuggest(null);setDrafts([]);setReview(false);setUnits(false);setDriftReview(false);setApplied(null);invalid()}
 function update(idx:number,next:Draft){setDrafts(ds=>ds.map((m,i)=>idx===i?next:m));setReview(false);setUnits(false);setDriftReview(false);invalid()}
 async function work(label:string,fn:()=>Promise<void>){if(lock.current)return;lock.current=true;setBusy(label);setError('');setNotice('');
 try{await fn()}catch(e){if(live.current)setError(toApiClientError(e).message)}finally{lock.current=false;if(live.current)setBusy('')}}
 function map(t:Template|null){if(!selectedReady||t&&t.slots.length!==inputs.length)return;
 void work('正在读取表头',async()=>{resetMapping();const {data}=await apiPost<Suggestion>(base+'/suggest',{inputs,...(t?{fields:t.fields}:{})},{timeoutMs:60000});if(!live.current)return;
 verifySuggestion(data,inputs);setSuggest(data);setDrafts(draftsOf(data,inputs,t));setApplied(t);focus('p04-mapping')})}
 function inspect(){if(!selectedReady||!suggest||!mapped||!review||convert&&!units||drift&&!driftReviewed||!outputName.trim())return;
 const cfg:Frozen={inputs,outputName:outputName.trim(),spec:specOf(suggest,drafts,units,applied,driftReviewed)};
 void work('正在核对全部记录',async()=>{setPreview(null);setConfirm(false);const {data}=await apiPost<Preview>(base+'/preview',cfg,{timeoutMs:90000});if(!live.current)return;
 verifyPreview(data,inputs);setPreview({cfg,result:data,requestId:crypto.randomUUID()});focus('p04-impact')})}
 function commit(){if(!preview||!confirm||receipt)return;const {cfg,result,requestId}=preview;
 void work('正在创建新表',async()=>{const {data}=await apiPost<Receipt>(base+'/confirm',{...cfg,stamp:result.stamp,confirm:true,requestId},{timeoutMs:90000});if(!live.current)return;
 if(!data.assetId||!data.versionId||!data.receiptId||data.stamp!==result.stamp||data.outputName!==cfg.outputName)throw Error('未能核实写入回执。请重试同一请求或重新打开最近回执，不要另行生成。');
 ++recentVersion.current;setReceipt(data);setLast(data);setHistory(null);setConfirm(false);setHistoryError('');focus('p04-done')})}
 function openHistory(r:Receipt){void work('正在读取合并回执',async()=>{const {data}=await apiGet<{receipt:Receipt;preview:Preview}>(base+'/results/'+enc(r.receiptId),{timeoutMs:60000});if(!live.current)return;
 if(data.receipt?.receiptId!==r.receiptId||data.receipt?.assetId!==r.assetId||!data.preview?.summary||!Array.isArray(data.preview.rows)||!Array.isArray(data.preview.bySource))throw Error('未能核实回执。');
 setHistory(data);focus('p04-history-heading')})}
 function readOlder(){const a=assets.find(x=>x.id===older);if(!a?.activeVersionId)return;const v=a.activeVersionId;void work('正在读取所选版本的回执',async()=>{setHistory(null);const {data}=await apiGet<{receipt:Receipt;preview:Preview}>(base+'/by-version/'+enc(v),{timeoutMs:60000});if(!live.current)return;if(data.receipt?.assetId!==a.id||data.receipt.versionId!==v||!data.preview?.summary||!Array.isArray(data.preview.bySource))throw Error('未能核实该输出版本的回执。');setHistory(data);focus('p04-history-heading')})}
 function saveTemplate(){if(!suggest||!preview||drafts.some(d=>d.excluded))return;try{const t=templateOf(suggest,drafts);localStorage.setItem(storageKey,JSON.stringify(t));setStored(t);setNotice('已在此浏览器保存本项目的映射模板。没有保存原始数据行。')}catch{setError('浏览器未允许保存模板。预览和合并仍可使用。')}}
 return <div className="page append-page"><header><Link to={root+'/assets'}>‹ 返回项目资产</Link><p className="append-kicker">整理与合并 / {name}</p><h1>合并多份同类表</h1><p>把各月记录按列对齐，纵向追加为一张新表。相同金额也分别保留。源表不改写。</p>
 <details><summary>只想找差异，或按编号补信息？</summary><p><Link to={root+'/assets/compare'}>对比两张表</Link>只列差异；<Link to={root+'/sql'}>双表关联试算</Link>按键补列。同一资产的分片请走单独的导入流程。</p></details></header>
 <p role="status" className="append-status" aria-atomic="true">{busy||notice}</p>{error&&<p role="alert" className="append-warning">{error}</p>}
 <Box step="01 / 来源" title="哪些表要放在一起？" id="p04-select"><p>从本项目选择 2 至 8 张已导入的独立表格。点选顺序对应模板中的来源位置。</p>
 {loadError&&<p role="alert">{loadError} <Button onClick={()=>refresh(n=>n+1)}>重试</Button></p>}
 <fieldset disabled={!!busy||loading} className="append-picks"><legend className="sr-only">选择要追加的来源表</legend>{assets.map(a=><label key={a.id}><input type="checkbox" data-testid={'p04-asset-'+a.id} checked={ids.includes(a.id)} disabled={!a.activeVersionId||(!ids.includes(a.id)&&ids.length>=8)} onChange={e=>{setIds(e.target.checked?[...ids,a.id]:ids.filter(id=>id!==a.id));resetMapping()}}/><span><strong>{a.name}</strong><small>{a.recordCount} 条已导入记录 · {a.fieldCount} 列{a.activeVersionId?'':' · 无可用版本'}{ids.includes(a.id)?' · 来源 '+(ids.indexOf(a.id)+1):''}</small></span></label>)}</fieldset>
 {assets.length<total&&<Button disabled={loading||!!busy} onClick={()=>setOffset(assets.length)}>加载更多表格</Button>}{loading&&<p role="status">正在读取项目资产…</p>}
 {!loading&&!loadError&&total<2&&<p>项目中不足两张表。请到<Link to={root+'/assets'}>项目资产</Link>分别导入，再回来合并。</p>}
 <div className="append-actions"><Button variant="primary" data-testid="p04-suggest" disabled={!selectedReady||!!busy} onClick={()=>map(null)}>查看字段建议</Button><span>已选 {ids.length} / 8</span></div>
 {stored&&<div className="append-template"><strong>上次保存的映射模板</strong><p>{stored.slots.length} 个来源位置，{stored.fields.length} 个输出列；只复用约定，不自动确认。</p><div className="append-actions"><Button data-testid="p04-apply-template" disabled={!!busy||!selectedReady||ids.length!==stored.slots.length} onClick={()=>map(stored)}>按所选顺序套用模板</Button><Button variant="ghost" disabled={!!busy} onClick={()=>{try{localStorage.removeItem(storageKey);setStored(null);if(applied)resetMapping();setNotice('已删除此项目的浏览器模板。')}catch{setError('浏览器未允许删除模板。')}}}>删除模板</Button></div></div>}
 <details><summary>本阶段适用范围与上限</summary><p>仅支持有原始物理行坐标的完整封存导入表。缺片、导入时已有拒收或数据未读完，不做部分合并。合并及 ETL 产物可用于后续统计，但不能再次充当原始月报。每份最多 5,000 行、64 列；合计最多 10,000 行、32 个输出字段。每份原文件与规范化数据分别不超过 4 MiB，合计表头与原行载荷不超过 4 MiB。任何一项超限即拒绝，不以抽样代替全量。金额须在表头明确标注元或万元。XLSX 编号等文本列须为原始文本；金额列支持可精确读取的十进制值，不猜测公式、日期或显示格式。</p></details>
 </Box>
 {suggest&&<Box step="02 / 映射" title="确认每列的含义与金额单位" id="p04-mapping"><p>以下是候选映射，不是确认结果。新表只含以下 {suggest.fields.length} 个输出列：{suggest.fields.map(f=>f.name).join('、')}。其他输入列不会进入新表。逐份展开检查表头、类型和单位；不适用的来源可以整份排除并说明原因。</p>
 <fieldset disabled={!!busy}><legend className="sr-only">字段、单位与整份排除</legend><MappingCards s={suggest} assets={assets} drafts={drafts} template={applied} onChange={update}/>
 {convert&&<label className="append-check"><input type="checkbox" data-testid="p04-convert" checked={units} onChange={e=>{setUnits(e.target.checked);setReview(false);invalid()}}/>确认万元来源按 1 万元 = 10,000 元换算，输出统一为元</label>}
 {drift&&<label className="append-check"><input type="checkbox" data-testid="p04-drift" checked={driftReviewed} onChange={e=>{setDriftReview(e.target.checked);setReview(false);invalid()}}/>模板与当前来源不一致，我已逐份复核变化并修正映射</label>}
 <label className="append-field">新表名称<input maxLength={120} data-testid="p04-output-name" value={outputName} onChange={e=>{setName(e.target.value);invalid()}}/></label>
 <label className="append-check"><input type="checkbox" data-testid="p04-reviewed" checked={review} onChange={e=>{setReview(e.target.checked);invalid()}}/>我已核对各表的输入列、输出列、金额单位及排除范围</label>
 <Button variant="primary" data-testid="p04-preview" disabled={!selectedReady||!mapped||!review||convert&&!units||drift&&!driftReviewed||!outputName.trim()} onClick={inspect}>查看全量影响预览</Button>
 {!mapped&&<p>请核对每份来源的必填列和金额单位，或填写整份排除的原因。至少保留一份来源。</p>}</fieldset></Box>}
 {preview&&<Box step="03 / 影响" title="全量核对结果" id="p04-impact"><p>拟生成「{preview.cfg.outputName}」。{receipt?'已收到正式回执。':'此预览未写入项目。'}</p>
 <AppendEvidence projectRoot={root} assets={assets} key={preview.requestId} p={preview.result} fields={preview.cfg.spec.fields}/>
 <div className="append-actions"><Button variant="primary" disabled={!!busy||!!receipt||preview.result.summary.included===0} data-testid="p04-write-open" onClick={()=>{setConfirm(true);setError('')}}>准备生成新表</Button>
 <Button data-testid="p04-save-template" disabled={!!busy||drafts.some(m=>m.excluded)} onClick={saveTemplate}>保存映射为模板</Button></div><p>模板只记列名、单位与结构摘要，不保存原始行、排除原因或凭据。</p></Box>}
 {receipt&&<div data-testid="p04-receipt"><Box step="04 / 回执" title="已生成新的项目表格" id="p04-done"><p>「{receipt.outputName}」：{receipt.summary.included} 行，{yuan(receipt.summary.amountCents)} 元。原表未变。</p><Link to={root+'/assets/'+enc(receipt.assetId)}>打开新表</Link> · <Link data-testid="p05-from-merge" to={root+'/assets/statistics?asset='+enc(receipt.assetId)}>用这张表做统计</Link></Box></div>}
 {(last||historyError||history)&&<section className="append-box"><p className="append-kicker">项目记录</p><h2>最近一次合并</h2>{historyError&&<p>回执记录未能读取：{historyError} <Button onClick={()=>refresh(n=>n+1)}>重新读取</Button></p>}
 {last&&<p>{last.outputName}　<Button disabled={!!busy} data-testid="p04-open-receipt" onClick={()=>openHistory(last)}>查看完整回执</Button></p>}
 {last&&<details><summary>按结果表查找其他合并回执</summary><label className="append-field">选择先前生成的结果表<select disabled={!!busy} value={older} onChange={e=>{setOlder(e.target.value);setHistory(null)}}><option value="">请选择</option>{assets.filter(x=>x.activeVersionId).map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></label><Button disabled={!!busy||!older} onClick={readOlder}>读取所选版本回执</Button><p>只有本阶段合并产生的版本有回执；选择原始输入表不会显示其他表的记录。</p></details>}
 {history&&<div><h3 tabIndex={-1} id="p04-history-heading">已写入的结果与来源</h3><Link to={root+'/assets/'+enc(history.receipt.assetId)}>查看结果资产</Link><AppendEvidence projectRoot={root} receipt assets={assets} key={history.receipt.receiptId} p={history.preview}/></div>}</section>}
 {confirm&&preview&&<Modal open title="确认生成新表？" description="这一步会写入本机项目。不会改写来源表。" onClose={()=>setConfirm(false)} busy={!!busy} footer={<><Button data-initial-focus disabled={!!busy} onClick={()=>setConfirm(false)}>返回检查</Button><Button variant="primary" disabled={!!busy} data-testid="p04-write-confirm" onClick={commit}>确认写入新表</Button></>}>
 <p>在「{name}」创建「{preview.cfg.outputName}」，纳入 {preview.result.summary.included} 行，共 {yuan(preview.result.summary.amountCents)} 元。</p><p>拒收 {preview.result.summary.rejected} 行，人工排除 {preview.result.summary.excluded} 行，纳入记录中缺金额 {preview.result.summary.missingAmounts} 行。</p>{error&&<p role="alert">{error}</p>}
 </Modal>}
 </div>;
}
