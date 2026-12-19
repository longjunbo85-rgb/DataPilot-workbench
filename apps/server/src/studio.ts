import type {FastifyInstance} from 'fastify'
import type {DatabaseSync} from 'node:sqlite'
import type {ProjectRepository} from './modules/projects/repository.js'
import type {AssetService} from './modules/assets/service.js'
import {LOCAL_ACTOR_ID} from './constants.js'
import {success} from './http/envelope.js'
export function studioRoutes(app:FastifyInstance,db:DatabaseSync,projects:ProjectRepository,assets:AssetService){
 const path='/api/v1/projects/:pid/studio'
 const active=(pid:string)=>projects.findById(pid)?.status==='active'
 const bad=(message:string)=>({error:{code:'STUDIO_ERROR',message}})
 app.get(path,async(req,res)=>{
 const {pid}=req.params as {pid:string}
 if(!active(pid))return res.code(404).send(bad('请打开进行中的项目'))
 const row=db.prepare('SELECT revision,document FROM studio_documents WHERE project_id=?').get(pid)
 const catalog=assets.listAssets(pid,{limit:100,offset:0})
 return success({revision:row?.revision??0,doc:row?JSON.parse(String(row.document)):null,...catalog},req.id)
 })
 app.post(path,{bodyLimit:4*1024*1024},async(req,res)=>{
 const {pid}=req.params as {pid:string}
 const {revision,doc}=req.body as {revision:number,doc:{notes:unknown[],boxes:unknown[]}}
 if(!active(pid)||!Number.isSafeInteger(revision)||!Array.isArray(doc?.notes)||!Array.isArray(doc?.boxes))return res.code(400).send(bad('项目已归档或内容不完整'))
 const common=(v:unknown)=>{
 if(!v||typeof v!=='object')return false
 const o=v as Record<string,unknown>
 return typeof o.id==='string'&&/^[a-z0-9-]{1,64}$/i.test(o.id)&&typeof o.title==='string'&&Array.isArray(o.links)&&o.links.every(k=>typeof k==='string')
 }
 if(!doc.notes.every(v=>{const n=v as Record<string,unknown>;return common(n)&&typeof n.source==='string'&&typeof n.body==='string'})||
 !doc.boxes.every(v=>{const b=v as Record<string,unknown>;return common(b)&&Number.isFinite(b.x)&&Number.isFinite(b.y)}))return res.code(400).send(bad('笔记或流程格式错误'))
 const json=JSON.stringify(doc)
 const change=revision===0?db.prepare('INSERT OR IGNORE INTO studio_documents VALUES(?,1,?)').run(pid,json):db.prepare('UPDATE studio_documents SET revision=revision+1,document=? WHERE project_id=? AND revision=?').run(json,pid,revision)
 if(!change.changes)return res.code(409).send(bad('另一窗口已更新，请先下载当前笔记再刷新'))
 return success({revision:revision+1},req.id)
 })
 app.get(path+'/:aid',async(req,res)=>{
 const {pid,aid}=req.params as {pid:string,aid:string}
 if(!active(pid))return res.code(404).send(bad('找不到活动项目'))
 const a=assets.getAsset(pid,aid)
 if(!a.activeVersionId||!a.recordCount||a.recordCount>5000||a.fieldCount>60||a.rejectedCount||a.completeness==='incomplete')
 return res.code(400).send(bad('表过大、为空或有未接收的记录，请在专业版查看完整资产'))
 const data=assets.preview(pid,aid,a.activeVersionId,0,5000)
 if(data.items.length!==a.recordCount||data.hasMore)return res.code(400).send(bad('无法加载全表，请在专业版查看'))
 return success({name:a.name,id:a.id,version:a.activeVersionId,heads:a.fields.map(f=>f.name),rows:data.items.map(r=>a.fields.map(f=>r.values[f.stableKey]??''))},req.id)
 })
 app.post(path+'/import',{bodyLimit:12*1024*1024},async(req,res)=>{
 const {pid}=req.params as {pid:string}
 const {name,heads,rows}=req.body as {name:string,heads:string[],rows:string[][]}
 if(!active(pid)||typeof name!=='string'||!Array.isArray(heads)||!heads.length||heads.length>60||!Array.isArray(rows)||!rows.length||rows.length>5000||new Set(heads).size!==heads.length||!heads.every(h=>typeof h==='string'&&h.trim())||!rows.every(r=>Array.isArray(r)&&r.length===heads.length&&r.every(x=>typeof x==='string')))return res.code(400).send(bad('表格格式或项目状态无效'))
 const buffer=Buffer.from([heads,...rows].map(r=>r.map(x=>'"'+x.replaceAll('"','""')+'"').join(',')).join('\r\n'))
 if(buffer.length>10485760)return res.code(413).send(bad('合并文件过大'))
 const label='学习空间 · 表格导入'
 const src=assets.listDataSources(pid).find(s=>s.name===label)??assets.createDataSource(pid,{name:label},LOCAL_ACTOR_ID)
 const b=assets.startBatch(pid,src.id)
 try{
 const upload=assets.uploadFile(pid,b.id,{name:'studio.csv',buffer})
 const group=upload.groups[0]
 if(!group||upload.groups.length!==1)throw Error('无法识别字段')
 const title=name.replace(/\.(csv|xlsx)$/i,'').replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').trim().slice(0,65)||'学习表格'
 const result=assets.commitBatch(pid,b.id,[{groupId:group.id,tableName:title+' · '+b.id.slice(0,6),targetAssetId:null}],LOCAL_ACTOR_ID)
 return success(result.assets[0],req.id)
 }catch(e){try{assets.cancelBatch(pid,b.id,LOCAL_ACTOR_ID)}catch{}throw e}
 })
}

