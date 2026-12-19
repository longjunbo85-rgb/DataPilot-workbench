import type {FastifyInstance} from 'fastify';
import type {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import type {ProjectRepository} from '../modules/projects/repository.js';
import type {AssetRepository} from '../modules/assets/repository.js';
import type {AssetService} from '../modules/assets/service.js';
import type {AssetStorage} from '../modules/assets/storage.js';
import {AuditRepository} from '../modules/audit/repository.js';
import {LOCAL_ACTOR_ID} from '../constants.js';
import {withTransaction} from '../db/transaction.js';
import {StudioRepo} from '../r3-store/repository.js';
import {served} from '../r3-store/routes.js';
import {calculate,type Rule,type Row} from './engine.js';
import {importer,fail,type Confirmation} from './import.js';
import {planTransform,type TransformInput} from './transform.js';

export function registerR3DataRoutes(app:FastifyInstance,db:DatabaseSync,projects:ProjectRepository,assets:AssetService,repo:AssetRepository,storage:AssetStorage){
 const path='/api/v1/projects/:pid/r3/data',imp=importer(assets,repo,storage),objects=new StudioRepo(db),audit=new AuditRepository(db);
 const active=(pid:string)=>{if(projects.findById(pid)?.status!=='active')fail('仅可在本项目处于活动状态时打开工作台。',409);};
 const table=(pid:string,aid:string,vid?:string,withErrors=false)=>{active(pid);const a=assets.getAsset(pid,aid),v=a.versions.find(v=>v.id===(vid||a.activeVersionId));
 if(!v||v.status!=='sealed')return fail('未找到此表的指定封存版本。',404);const source=repo.findDataSource(pid,a.sourceId);if(source?.status!=='enabled')fail('数据来源已停用。',403);
 if(v.coverage.rejectedRows||v.coverage.missingParts||v.coverage.unreadRanges.length)fail('该版本有未接收记录或缺少分片，请在专业版核对。');
 if(v.coverage.scannedRows>5000)fail('完整版本超过 5000 行；请转专业版，不会截断统计。',413);
 const fields=repo.listMappings(v.id).map(m=>{let ver:string|null=v.id;const seen=new Set<string>();while(ver&&!seen.has(ver)){seen.add(ver);const row=db.prepare('SELECT type_profile,source_column FROM field_mappings WHERE project_id=? AND asset_version_id=? AND field_id=?').get(pid,ver,m.fieldId);if(!row)break;const prof=JSON.parse(String(row.type_profile));if(prof.sealedType||prof.inferredType)return {key:m.stableKey,name:String(prof.r3Title??row.source_column),type:String(prof.sealedType??prof.inferredType)};ver=a.versions.find(x=>x.id===ver)?.parentId??null;}return {key:m.stableKey,name:m.sourceColumn,type:'unknown'};});
 if(fields.length>60)fail('完整版本超过 60 列；请转专业版。',413);
 const parts=assets.listVersionParts(v.id).map(p=>({id:p.id,ordinal:p.ordinal,name:p.sourceName,sheet:p.sheetName,hash:p.sha256})),p=assets.preview(pid,aid,v.id,0,5000);
 if(p.hasMore||p.total!==p.items.length||p.items.length!==v.coverage.scannedRows)fail('版本行数、索引和读取数量不一致。',409);
 const rows:Row[]=p.items.map(r=>({n:r.recordNumber,p:r.partOrdinal,s:r.sourceRow,r:r.values,...(withErrors?{e:r.parseErrors}:{})}));
 return {assetId:aid,versionId:v.id,title:a.name,currentVersionId:a.activeVersionId,versionNumber:v.versionNumber,versions:a.versions.map(x=>({id:x.id,number:x.versionNumber,parent:x.parentId,rows:x.coverage.scannedRows})),fields,parts,rows};};
 type Params={pid:string;aid:string};type Q={version?:string,offset?:string};type Pin={assetId:string,versionId:string,rule:Rule,title?:string,definitionId?:string,expectedRevision?:number,operationId?:string,runId?:string};
 app.get<{Params:Params,Querystring:Q}>(path+'/catalog',(r,s)=>served(r,s,()=>{active(r.params.pid);const offset=Number(r.query.offset??0);if(!Number.isSafeInteger(offset)||offset<0)fail('页码无效');return assets.listAssets(r.params.pid,{offset,limit:100});}));
 app.get<{Params:Params,Querystring:Q}>(path+'/tables/:aid',(r,s)=>served(r,s,()=>table(r.params.pid,r.params.aid,r.query.version)));
 app.post<{Params:Params,Body:{files:{name:string,data:string}[]}}>(path+'/preview',{bodyLimit:33*1024*1024},(r,s)=>served(r,s,()=>{active(r.params.pid);return imp.preview(r.params.pid,r.body?.files);}));
 app.post<{Params:Params,Body:{id:string}}>(path+'/cancel',(r,s)=>served(r,s,()=>{active(r.params.pid);return imp.cancel(r.params.pid,r.body.id);}));
 app.post<{Params:Params,Body:Confirmation}>(path+'/confirm',(r,s)=>served(r,s,()=>{active(r.params.pid);const x=imp.confirm(r.params.pid,r.body);return {batchId:x.batch.id,assets:x.assets,replayed:x.replayed};}));
 // A preview is read-only: bounded process memory only (no asset, database, or audit writes).
 const previews=new Map<string,{pid:string;pin:string;until:number}>();
 const prune=()=>{for(const [id,d] of previews)if(d.until<=Date.now())previews.delete(id);};
 function prepare(p:string,b:TransformInput){
  if(!b||typeof b.assetId!=='string'||!b.assetId||typeof b.versionId!=='string'||!b.versionId||!['trim','dedupe','restore'].includes(b.action))return fail('请选择清洗操作并指定版本。');
  if((b.action==='trim')!==(typeof b.field==='string'&&!!b.field)||(b.action!=='trim'&&b.field!==undefined)||(b.action==='restore')!==(typeof b.targetVersion==='string'&&!!b.targetVersion)||(b.action!=='restore'&&b.targetVersion!==undefined))return fail('操作、字段和目标版本不对应，请重新选择。');
  const t=table(p,b.assetId,b.versionId,true),v=assets.getVersion(p,b.versionId)!;
  if(t.currentVersionId!==v.id)fail('当前版本已更改，请刷新后重新预览。',409);
  if(b.action==='trim'&&!t.fields.some(f=>f.key===b.field))fail('未找到要清洗的字段。');
  if(b.action==='restore'&&(!v.parentId||v.parentId!==b.targetVersion))return fail('只可恢复当前版本的直接上版。',409);
  const prev=b.action==='restore'?table(p,b.assetId,b.targetVersion,true):undefined, prior=prev?assets.getVersion(p,prev.versionId):null;
  const pin=JSON.stringify([b.assetId,v.id,b.action,b.field??null,b.targetVersion??null,v.schemaHash,v.contentHash,prior?.schemaHash,prior?.contentHash,repo.findAsset(p,b.assetId)?.updated_at,t.versions.map(x=>x.id)]);
  return {v,prev,pin,plan:planTransform(t,b,prev)};
 }
 app.post<{Params:Params,Body:TransformInput}>(path+'/transform/preview',(r,s)=>served(r,s,()=>{
  prune();if(previews.size>=64)return fail('清洗预览已满，请取消不需要的预览或稍后重试。',429);
  const p=r.params.pid,{plan,pin}=prepare(p,r.body),id=randomUUID(),until=Date.now()+10*60*1000;
  previews.set(id,{pid:p,pin,until});return {id,expiresAt:new Date(until).toISOString(),...plan.summary};
 }));
 app.post<{Params:Params,Body:{id:string}}>(path+'/transform/cancel',(r,s)=>served(r,s,()=>{
  prune();const id=r.body?.id;if(typeof id==='string'&&previews.get(id)?.pid===r.params.pid)previews.delete(id);
  return {cancelled:true};
 }));
 app.post<{Params:Params,Body:TransformInput&{previewId:string}}>(path+'/transform',(r,s)=>served(r,s,()=>{
  prune();const p=r.params.pid,b=r.body,preview=previews.get(b?.previewId);
  if(!preview||preview.pid!==p)return fail('请先预览；取消、过期或已确认的预览不能提交。',409);
  const {v,prev,pin,plan}=prepare(p,b);
  if(preview.pin!==pin)return fail('预览条件或版本已变化，请重新预览。',409);
  const rec=(versionId:string)=>{audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:'r3:'+b.assetId,action:'r3.table.'+b.action,outcome:'success',safeMetadata:{from:b.versionId,to:versionId,...plan.summary.counts}});};
  const result=prev?withTransaction(db,()=>{
   if(assets.getAsset(p,b.assetId).activeVersionId!==v.id)fail('当前版本已更改，请重新预览。',409);
   repo.setActiveVersion(p,b.assetId,prev.versionId);rec(prev.versionId);
   return {assetId:b.assetId,versionId:prev.versionId,retainedVersion:v.id};
  }):{...assets.createDerivedVersion({projectId:p,assetId:b.assetId,baseVersion:v,note:b.action==='trim'?'移除字段首尾空白':'保留首条 · 完全相同行保留第一条',batchId:null,sourceBatchPrefix:'r3-'+randomUUID(),transform:plan.apply},{check(){return undefined;},record(result){rec(result.versionId);return undefined;}}),assetId:b.assetId};
  previews.delete(b.previewId);return {...result,impact:plan.summary.counts};
 }));
 function compute(p:string,b:Pin){const t=table(p,b.assetId,b.versionId);const sel=b.rule?.selection;if(sel){if(sel.versionId!==t.versionId||typeof sel.label!=='string'||sel.label.length>250||!Array.isArray(sel.rowIds)||sel.rowIds.length>5000)fail('下钻范围已失效，请在同一原始版本重新选择。');const origin=objects.get(p,sel.sourceRunId);if(origin.kind!=='run'||origin.body.assetId!==t.assetId||origin.body.versionId!==t.versionId)fail('来源运行与当前表或版本不一致。');const result=origin.body.result as ReturnType<typeof calculate>;const rows=new Set(result.groups.flatMap(g=>g.rowIds));if(sel.rowIds.some(i=>!rows.has(i)))fail('范围包含不在来源运行中的记录。');}try{return {t,result:calculate(t.fields,t.rows,b.rule)};}catch(e){return fail(e instanceof Error?e.message:'分析条件无效');}}
 app.post<{Params:Params,Body:Pin}>(path+'/calculate',(r,s)=>served(r,s,()=>compute(r.params.pid,r.body).result));
 app.post<{Params:Params,Body:Pin}>(path+'/run',(r,s)=>served(r,s,()=>withTransaction(db,()=>{const p=r.params.pid,b=r.body;if(!b.title||!b.definitionId||!b.operationId||!b.runId||!Number.isInteger(b.expectedRevision))return fail('正式运行需要定义、名称及操作号。');
 const {t,result}=compute(p,b),pin={assetId:t.assetId,versionId:t.versionId};const refs=[{relation:'input',...pin},...Array.from(new Set([b.rule.value,b.rule.denominator,b.rule.group,b.rule.cross,...(b.rule.filters??[]).map(f=>f.key)].filter(Boolean))).map(fieldId=>({relation:'field',...pin,fieldId}))];
 const definition=objects.save(p,b.definitionId,{kind:'analysis',title:b.title,operationId:b.operationId+'_def',expectedRevision:b.expectedRevision,body:{...pin,title:b.title,rule:b.rule},refs:[...refs,...(b.rule.selection?[{relation:'sourceRun',toId:b.rule.selection.sourceRunId,toRevision:1}]:[])]});
 const run=objects.save(p,b.runId,{kind:'run',title:b.title,expectedRevision:0,operationId:b.operationId+'_run',body:{...pin,title:b.title,rule:b.rule,result,definitionId:b.definitionId,definitionRevision:definition.revision},refs:[{relation:'definition',toId:b.definitionId,toRevision:definition.revision},{relation:'input',...pin},...(b.rule.selection?[{relation:'sourceRun',toId:b.rule.selection.sourceRunId,toRevision:1}]:[])]});return {run,definition};})));
}
