import {lazy,Suspense} from 'react';import {type Context} from './routes';
const Data=lazy(()=>import('../r3-data/R3DataWorkbench').then(x=>({default:x.R3DataWorkbench})));
const Material=lazy(()=>import('../knowledgeReports/Workbench').then(x=>({default:x.R3ObjectsWorkbench})));
const Records=lazy(()=>import('../r3-store/SavePanel').then(x=>({default:x.SavePanel})));
const Backup=lazy(()=>import('../r3-store/BackupPanel').then(x=>({default:x.BackupPanel})));
export function Extensions({c,onNavigate}:{c:Context,onNavigate:(tab:string,id?:string)=>void}){const shared={projectId:c.project,assetId:c.asset||undefined,versionId:c.version||undefined,row:c.row?Number(c.row):undefined,objectId:c.object||undefined,onNavigate};return <Suspense fallback={<p role="status">正在打开项目工具…</p>}>{c.tab==='records'?<Records {...shared}/>:c.tab==='backup'?<Backup {...shared}/>:c.tab==='data'||c.tab==='analysis'?<Data {...shared} section={c.tab}/>:c.tab==='knowledge'||c.tab==='canvas'||c.tab==='report'?<Material {...shared} section={c.tab}/>:null}</Suspense>}
