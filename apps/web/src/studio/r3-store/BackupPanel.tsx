import './panels.css';
import {useState} from 'react';
import {apiUrl} from '../../lib/api';
import {localJson} from './client';
type Preview={projectName:string;suggestedName:string;warnings:string[];assetCount:number;totalBytes:number};
type Legacy={sha256:string;counts:{notes:number;boxes:number;unboundViews:number};warning:string};
export function BackupPanel({projectId}:{projectId:string}){return <Backup key={projectId} pid={projectId}/>}
function Backup({pid}:{pid:string}){
 const [file,F]=useState<File>(),[preview,P]=useState<Preview>(),[legacy,L]=useState<Legacy>(),[doc,D]=useState<unknown>(),[op,O]=useState(''),[msg,S]=useState(''),[busy,B]=useState(false),[dl,U]=useState(''),[newId,N]=useState('');
 const base='/projects/'+encodeURIComponent(pid);
 async function run(fn:()=>Promise<void>){B(true);try{await fn()}catch(e){S(e instanceof Error?e.message:String(e))}finally{B(false)}}
 async function backup(){S('正在校验并生成本项目包…');const r=await localJson<{id:string}>(base+'/backups?scope=project',{method:'POST'});U(apiUrl(base+'/backups/'+r.id+'/download'));S('项目包已完成，可下载至自己的备份目录。')}
 function select(f:File|undefined){F(f);P(undefined);L(undefined);D(undefined);N('');O(crypto.randomUUID());S('')}
 async function inspect(){if(!file)return;
 if(file.size>64*1024*1024)throw Error('文件超过 64 MiB 容量限制。');
 if(file.name.toLowerCase().endsWith('.json')){if(file.size>4*1024*1024)throw Error('旧 JSON 最大 4 MiB。');const j:unknown=JSON.parse(await file.text());const r=await localJson<Legacy>(base+'/r3/legacy/preview',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(j)});L(r);D(j);S('旧文件仅预览，还未写入项目。')}
 else{const r=await localJson<Preview>('/projects/restores/preview',{method:'POST',headers:{'content-type':'application/zip'},body:file});P(r);S('文件已校验。确认后将恢复到独立新项目，不覆盖当前项目。')}}
 async function restore(){if(!file)return;if(legacy){const r=await localJson<{counts:{notes:number}}>(base+'/r3/legacy/import',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({operationId:op,digest:legacy.sha256,document:doc})});S('已导入 '+r.counts.notes+' 篇未签认的历史笔记。');return}
 if(preview){const r=await localJson<{project:{id:string;name:string}}>('/projects/restores',{method:'POST',headers:{'content-type':'application/zip','idempotency-key':op},body:file});N(r.project.id);S('已恢复为新项目「'+r.project.name+'」。')}}
 return <section className="r3-store-panel" aria-label="项目备份与恢复"><small>数据安全 / 离线迁移</small><h2>带走项目副本</h2><p>项目包带走数据版本、工作记录和引用关系；不含浏览器草稿、凭据或外部连接。完整工作区离线副本还需停服后保留整个数据目录。</p>
 <div className="r3-controls"><button disabled={busy} onClick={()=>void run(backup)}>生成完整项目包</button>{dl&&<a href={dl} download>下载已校验的 ZIP</a>}</div>
 <h3>先预览，再恢复</h3><label>选择项目 ZIP 或旧版 JSON<input type="file" accept=".zip,.json" disabled={busy} onChange={e=>select(e.target.files?.[0])}/></label>
 <button disabled={busy||!file} onClick={()=>void run(inspect)}>预览与校验</button>
 {preview&&<div className="r3-preview"><b>{preview.projectName}</b><p>{preview.assetCount} 个资产 · 展开约 {Math.ceil(preview.totalBytes/1024)} KiB</p><ul>{preview.warnings.map((w,i)=><li key={i}>{w}</li>)}</ul><button disabled={busy||!!newId} onClick={()=>void run(restore)}>确认恢复到新项目</button></div>}
 {legacy&&<div className="r3-preview"><p>{legacy.counts.notes} 篇笔记 · {legacy.counts.boxes} 个节点 · {legacy.counts.unboundViews} 个未绑定视图</p><p>{legacy.warning}</p><button disabled={busy} onClick={()=>void run(restore)}>确认导入本项目</button></div>}
 <p role="status">{msg}</p>{newId&&<a href={'/studio?project='+encodeURIComponent(newId)}>打开恢复后的项目</a>}</section>
}
