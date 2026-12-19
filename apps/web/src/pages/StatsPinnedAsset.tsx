import {useEffect,useState} from 'react';
import {Link,useLocation,useParams,useSearchParams} from 'react-router-dom';
import type {AssetDetail,AssetPreviewPage,AssetVersionDetail} from '@datapilot/contracts';
import {apiGet} from '../lib/api';
import {useWorkspace} from '../context/workspace';
import {Button} from '../components/ui/Button';
import {Skeleton} from '../components/ui/Skeleton';
import {choosePart,locatePage,type SourceCoord} from './statsSourceLookup';
import './SummaryStatsPage.css';
export function StatsPinnedAsset(){
 const {projectId,assetId}=useParams(),[q]=useSearchParams(),{state}=useLocation(),{currentProject}=useWorkspace();
 const version=q.get('evidenceVersion')??'',coord=state?.summaryEvidence;
 if(!projectId||!assetId||!version||currentProject?.id!==projectId)return <div className="page"><h1>正在核对项目和版本</h1><p>未读取其他项目的行。</p></div>;
 if(currentProject.status!=='active')return <div className="page"><h1>项目已归档</h1><p>无法按本报告的来源授权读取依据。</p></div>;
 return <Pinned key={[projectId,assetId,version,coord?.file,coord?.sheet,coord?.physicalRow].join(':')} project={projectId} asset={assetId} version={version} coord={coord} report={state?.reportId??''} bookmark={state?.reportBookmark}/>;
}
export function DraftEvidenceView({project,asset,version,coord}:{project:string;asset:string;version:string;coord:SourceCoord}){
 const {currentProject}=useWorkspace();
 if(currentProject?.id!==project||currentProject.status!=='active')return <p role="alert">当前不能确认来源授权，未读取这份原始记录。</p>;
 return <Pinned project={project} asset={asset} version={version} coord={coord} report="" bookmark={null} embedded/>;
}
function Pinned({project,asset,version,coord,report,bookmark,embedded=false}:{project:string;asset:string;version:string;coord?:SourceCoord;report:string;bookmark:unknown;embedded?:boolean}){
 const root='/projects/'+encodeURIComponent(project),path=root+'/assets/'+encodeURIComponent(asset);
 const [selected,setSelected]=useState<AssetVersionDetail|null>(null);
 const [data,setData]=useState<AssetDetail|null>(null),[page,setPage]=useState<AssetPreviewPage|null>(null),[error,setError]=useState(''),[offset,move]=useState<number|null>(null),[target,setTarget]=useState<number|null>(null),[note,setNote]=useState('');
 useEffect(()=>{const c=new AbortController();apiGet<AssetDetail>(path,{signal:c.signal}).then(async ({data:a})=>{if(c.signal.aborted)return;
 if(a.id!==asset||a.projectId!==project||!a.versions.some(v=>v.id===version&&v.assetId===asset))throw Error('该版本不存在或不属于此项目。不会改查当前版本。');const sources=(await apiGet<{items:{id:string,status:string}[]}>('/projects/'+encodeURIComponent(project)+'/data-sources',{signal:c.signal})).data;
 if(!sources.items.some(i=>i.id===a.sourceId&&i.status==='enabled'))throw Error('此资产的数据来源已停用或不再可见，未读取原始记录。');
 const fixed=a.activeVersion?.version.id===version?a.activeVersion:(await apiGet<AssetVersionDetail>(path+'/version-metadata?versionId='+encodeURIComponent(version),{signal:c.signal})).data;
 if(fixed.version.id!==version||fixed.version.assetId!==asset)throw Error('固定元数据不属于这个资产。');
 if(!c.signal.aborted){setSelected(fixed);setData(a)}
 }).catch(e=>{if(!c.signal.aborted)setError(e instanceof Error?e.message:'读取版本失败')});return()=>c.abort()},[project,asset,version,path]);
 useEffect(()=>{if(!data||!selected)return;const c=new AbortController();setPage(null);setError('');setTarget(null);setNote('');
 const read=async(o:number)=>(await apiGet<AssetPreviewPage>(path+'/preview?versionId='+encodeURIComponent(version)+'&offset='+o+'&limit=20',{signal:c.signal})).data;
 (async()=>{const choice=coord?choosePart(selected.parts,coord):null;
 const found=offset===null&&choice&&coord?await locatePage(read,choice.ordinal,coord.physicalRow,choice.guess,c.signal):{page:await read(offset??0),note:''};
 if(c.signal.aborted)return;setPage(found.page);setNote(found.note);setTarget(choice?.ordinal??null);
 })().catch(e=>{if(!c.signal.aborted)setError(e instanceof Error?e.message:'读取记录失败')});return()=>c.abort()},[data,selected,path,version,offset,coord]);
 const exact=page&&coord&&target!==null?page.items.find(x=>x.partOrdinal===target&&x.sourceRow===coord.physicalRow):null;
 return <div className="page p05-page"><header>{!embedded&&<Link state={report?{reportBookmark:bookmark}:null} to={root+'/assets/statistics'+(report?'?report='+encodeURIComponent(report):'')}>‹ {report?'返回这份报告':'返回统计与报告'}</Link>}{!embedded&&<h1>核对原始版本</h1>}<p>{data?.name??'所选资产'} · 此页面固定读取版本 {version}，不以活动版本替代。</p></header>
 {coord&&<section className="p05-box"><h2>回执中记录的位置</h2><p>{coord.file} › {coord.sheet??'CSV（无工作表）'} › 原始第 {coord.physicalRow} 行</p></section>}
 {error?<p role="alert">{error}</p>:!page?<Skeleton lines={2}/>:<section className="p05-box"><h2>{exact?'已找到对应的版本记录':'该版本的行预览'}</h2>
 {!exact&&coord&&<p>{note||'未在此页验证文件、表页和行号完全相符。'} 下列行仅是所选版本的预览，不作为该位置的证明。</p>}
 {page.items.map(row=><details key={row.recordNumber} className={exact===row?'p05-source-exact':undefined} open={exact===row||undefined}><summary>{exact===row?'✓ 位置匹配 · ':''}记录 {row.recordNumber}，分片 {row.partOrdinal+1}，原始第 {row.sourceRow} 行</summary><dl>{Object.entries(row.values).map(([k,v])=><div key={k}><dt>{selected?.mappings.find(m=>m.stableKey===k)?.sourceColumn??k}</dt><dd>{v===''?'（空）':v}</dd></div>)}</dl></details>)}
 {!page.items.length&&<p>该页没有记录。</p>}<div className="p05-actions"><Button disabled={!page.offset} onClick={()=>move(Math.max(0,page.offset-20))}>上一页</Button><Button disabled={!page.hasMore} onClick={()=>move(page.offset+20)}>下一页</Button></div></section>}</div>
}
