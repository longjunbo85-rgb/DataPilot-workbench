import {createHash} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {COMPARE_MAX_DETAIL_GROUPS,COMPARE_MAX_EXPORT_BYTES,COMPARE_MAX_FIELDS,type CompareGroup,type ComparePreflight,type CompareResult,type CompareSettings,type CompareSource,type CompareRow} from '@datapilot/contracts';
import {AppError} from '../../errors.js';
import {success} from '../../http/envelope.js';
import type {ProjectRepository} from '../projects/repository.js';
import {quickCsvCell} from '../quality/quick-check.js';
import {materialize,changed,type AssetRead,type StorageRead,type ReceiptRead,type PlanRead} from './sources.js';
import {compareRows} from './engine.js';

type Params={projectId:string};
type Body=CompareSettings&{stamp?:string;confirm?:boolean};
const text={type:'string',minLength:1,maxLength:256};
function object(props:Record<string,object>){return {type:'object',additionalProperties:false,properties:props,required:Object.keys(props)};}
const side=object({assetId:text,versionId:text,keyField:text});
const fields={left:side,right:side,fields:{type:'array',maxItems:COMPARE_MAX_FIELDS,items:object({leftField:text,rightField:text})},trim:{type:'boolean'}};
const stamp={type:'string',pattern:'^[0-9a-f]{64}$'};
function schema(extra:Record<string,object>){return {body:object({...fields,...extra})};}
const bad=(m:string)=>new AppError(422,'VALIDATION_FAILED',m);
function options(extra:Record<string,object>,exporting=false){return {schema:schema(extra),preValidation:async(req:FastifyRequest)=>{
  // JSON parser has run, schema coercion has not: implicit truthy strings are not consent.
  const b=req.body as Partial<Body>|null;
  if(!b||typeof b.trim!=='boolean')throw bad('请明确选择是否去首尾空格；选项必须为布尔值。');
  if(exporting&&b.confirm!==true)throw bad('请先明确确认导出范围与个人字段。');
}};}
const rank:Record<CompareGroup['category'],number>={conflict:0,different:1,only_left:2,only_right:3,missing_key:4,invalid_key:5,equal:6};
function exactSettings(b:Body):CompareSettings{
  if(b.left.assetId===b.right.assetId)throw bad('请选择两个不同的已导入表格，并分别确认左右角色。');
  if(b.fields.length>COMPARE_MAX_FIELDS||['leftField','rightField'].some(k=>new Set(b.fields.map(p=>p[k as 'leftField'|'rightField'])).size!==b.fields.length))
    throw bad('最多选择 8 对互不重复的字段；同一侧的字段不能重复加入。');
  const pick=(s:Body['left'])=>({assetId:s.assetId,versionId:s.versionId,keyField:s.keyField});
  return {left:pick(b.left),right:pick(b.right),fields:b.fields.map(p=>({leftField:p.leftField,rightField:p.rightField})),trim:b.trim};
}
function limitGroup(g:CompareGroup,cap:number):CompareGroup{
  return (g.left.length<=cap&&g.right.length<=cap)?g:
    {...g,left:g.left.slice(0,cap),right:g.right.slice(0,cap),previewOnly:true};
}
function csvComplete(left:CompareSource,right:CompareSource,groups:CompareGroup[]):string{
  const lines:string[]=[];let bytes=3;
  function emit(vals:(string|number)[]){
    const line=vals.map(quickCsvCell).join(',')+'\r\n';
    bytes+=Buffer.byteLength(line);if(bytes>COMPARE_MAX_EXPORT_BYTES)throw bad('完整核对清单超过 8 MiB，未下载任何截断部分。请缩小所选文件或字段后重新核对。');
    lines.push(line);
  }
  emit(['组号','类别','一侧','资产','版本','文件','工作表','原始行','版本记录号','匹配字段','匹配原值','需确认原因','差异字段',
    ...left.fieldNames.map((name,i)=>'对比'+(i+1)+'：'+name+' / '+right.fieldNames[i])]);
  const cell=(v:CompareRow['key'])=>v===null?'':String(v);
  for(let i=0;i<groups.length;i++){
    const g=groups[i]!;
    const changedFields=g.changedFields.map(n=>left.fieldNames[n]+' / '+right.fieldNames[n]).join('；');
    for(const [role,source] of [['left',left],['right',right]] as const){
      for(const r of g[role])emit([i+1,g.category,role,source.assetName,source.versionId,r.file,r.sheet??'',r.row,r.record,source.keyName,cell(r.key),g.reasons.join('；'),changedFields,...r.values.map(cell)]);
    }
  }
  return '\uFEFF'+lines.join('');
}
export function registerTableCompareRoutes(app:FastifyInstance,assets:AssetRead,projects:Pick<ProjectRepository,'findById'>,storage:StorageRead,receipts:ReceiptRead,plans:PlanRead):void{
  const prefix='/api/v1/projects/:projectId/table-compare/';
  function authorize(projectId:string,b:CompareSettings){
    const project=projects.findById(projectId);
    if(!project||project.status!=='active')throw new AppError(409,'CONFLICT','当前项目不可用；不会读取其他项目的表格。');
    const la=assets.getAsset(projectId,b.left.assetId),ra=assets.getAsset(projectId,b.right.assetId);
    const enabled=new Map(assets.listDataSources(projectId).filter(s=>s.projectId===projectId&&s.status==='enabled').map(s=>[s.id,s.updatedAt]));
    if(la.id!==b.left.assetId||ra.id!==b.right.assetId||[la,ra].some(a=>a.projectId!==projectId||!enabled.has(a.sourceId)))throw new AppError(409,'CONFLICT','表格不属于当前项目，或数据源未启用。请检查授权再继续。');
    const current=la.activeVersionId===b.left.versionId&&ra.activeVersionId===b.right.versionId&&la.activeVersion?.version.id===b.left.versionId&&ra.activeVersion?.version.id===b.right.versionId;
    return {project,la,ra,current,authorization:[project.revision,enabled.get(la.sourceId),enabled.get(ra.sourceId)]};
  }
  function inspect(projectId:string,body:Body){
    const b=exactSettings(body),{project,la,ra,current,authorization}=authorize(projectId,b);
    if(!current)throw changed();
    const left=materialize(assets,storage,receipts,plans,projectId,project.directoryName,la,b.left,b.fields.map(f=>f.leftField));
    const right=materialize(assets,storage,receipts,plans,projectId,project.directoryName,ra,b.right,b.fields.map(f=>f.rightField));
    const token=createHash('sha256').update(JSON.stringify(['table-compare/P03-v1',projectId,authorization,b,left.binding,right.binding])).digest('hex');
    if(body.stamp!==undefined&&body.stamp!==token)throw changed();
    const {summary,groups}=compareRows(left.rows,right.rows,b.trim);
    groups.sort((a,d)=>rank[a.category]-rank[d.category]);
    const conflicts=groups.filter(g=>g.category==='conflict'||g.category==='missing_key'||g.category==='invalid_key').sort((a,d)=>Number(d.category==='conflict')-Number(a.category==='conflict')).slice(0,3).map(g=>limitGroup(g,3));
    const preflight:ComparePreflight={stamp:token,left:left.source,right:right.source,summary,samples:{left:left.rows.slice(0,3),right:right.rows.slice(0,3)},conflicts};
    return {groups,preflight};
  }
  app.post<{Params:Params;Body:Body}>(prefix+'status',options({}),async(req,reply)=>{
    reply.header('Cache-Control','no-store');return success({current:authorize(req.params.projectId,exactSettings(req.body)).current},req.id);
  });
  app.post<{Params:Params;Body:Body}>(prefix+'preflight',options({}),async(req,reply)=>{
    reply.header('Cache-Control','no-store');return success(inspect(req.params.projectId,req.body).preflight,req.id);
  });
  app.post<{Params:Params;Body:Body}>(prefix+'run',options({stamp}),async(req,reply)=>{
    const {preflight,groups}=inspect(req.params.projectId,req.body);
    const details=groups.slice(0,COMPARE_MAX_DETAIL_GROUPS).map(g=>limitGroup(g,12));
    const result:CompareResult={...preflight,details,totalGroups:groups.length,truncated:details.length<groups.length||details.some(g=>g.previewOnly===true)};
    reply.header('Cache-Control','no-store');return success(result,req.id);
  });
  app.post<{Params:Params;Body:Body}>(prefix+'export',options({stamp,confirm:{const:true}},true),async(req,reply)=>{
    if(req.body.confirm!==true)throw bad('请先确认导出的文件范围和个人字段。');
    const {preflight,groups}=inspect(req.params.projectId,req.body);
    const body=csvComplete(preflight.left,preflight.right,groups);
    return reply.header('Cache-Control','no-store').header('Content-Type','text/csv; charset=utf-8').header('Content-Disposition','attachment; filename="DataPilot-table-compare.csv"').send(body);
  });
}
