import type { FastifyInstance } from 'fastify';
import type { QuickCheckApply, QuickCheckPreview, QuickCheckSettings } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { success } from '../../http/envelope.js';
import type { AssetService } from '../assets/service.js';
import type { NormalizedRowRecord } from '../assets/ndjson.js';
import type { QualityService } from './service.js';
import type { QualityRepository } from './repository.js';
import type { ProjectRepository } from '../projects/repository.js';
import { analyzeQuick, quickExport, QC_BYTES, QC_FIELDS, QC_MAX_ROWS, tooLarge } from './quick-check.js';

type Assets=Pick<AssetService,'getAsset'|'iterateVersionRows'|'listDataSources'|'quickCheckHeader'>;
type Plans=Pick<QualityService,'createPlan'|'getPlan'|'executePlan'|'assertQuickReceipt'>;
type Repos=Pick<QualityRepository,'findExecutedPlanForVersion'>;
type Projects=Pick<ProjectRepository,'findById'>;
type Body=QuickCheckSettings & {stamp:string;planId:string;confirm:boolean;kind:'copy'|'summary'|'issues'};
type Params={projectId:string;assetId:string};
const stale=()=>new AppError(409,'CLEANING_PLAN_STALE','数据版本、核对规则或预览已变化，请重新检查当前版本。');
const string={type:'string',minLength:1,maxLength:256};
const fields={versionId:string,keyField:string,requiredField:string,rowMeaning:{type:'string',enum:['person','event']}};
const stamp={type:'string',pattern:'^[0-9a-f]{64}$'};
function schema(extra:Record<string,object>){ const properties={...fields,...extra};return {body:{type:'object',additionalProperties:false,properties,required:Object.keys(properties)}}; }

export function registerQuickCheckRoutes(app:FastifyInstance,assets:Assets,quality:Plans,repo:Repos,projects:Projects):void{
  const prefix='/api/v1/projects/:projectId/assets/:assetId/quick-check/';
  function inspect({projectId,assetId}:Params,b:Body){
    const a=assets.getAsset(projectId,assetId);
    const v=a.activeVersion,settings:QuickCheckSettings={versionId:b.versionId,keyField:b.keyField,requiredField:b.requiredField,rowMeaning:b.rowMeaning};
    if(!v||a.projectId!==projectId||a.activeVersionId!==b.versionId||v.version.id!==b.versionId||v.version.assetId!==assetId)throw stale();
    const c=v.version.coverage;
    const parts=v.parts.map(p=>{const suffix=p.sheetName?' · '+p.sheetName:'';return suffix&&p.format==='xlsx'&&p.sourceName.endsWith(suffix)?{...p,sourceName:p.sourceName.slice(0,-suffix.length)}:p;});
    if(parts.length>1||c.scannedRows>QC_MAX_ROWS||a.fields.length>QC_FIELDS||parts.some(p=>p.sizeBytes>QC_BYTES))throw tooLarge();
    const partialReasons:string[]=[];
    if(c.declaredParts===null)partialReasons.push('应有文件/分片数未确认');
    else if(c.declaredParts!==1||c.missingParts>0||c.acceptedParts!==1)partialReasons.push('声明的文件/分片不完整（缺 '+c.missingParts+'）');
    if(parts.length!==1||parts.some(p=>p.status!=='accepted'))partialReasons.push('没有一份完整接收的单表');
    if(c.rejectedRows)partialReasons.push('有 '+c.rejectedRows+' 个拒绝行未纳入');
    if(c.unreadRanges.length)partialReasons.push('存在未读取范围');
    if(!v.profileCoverage.fullScan||v.profileCoverage.scannedRows!==c.scannedRows)partialReasons.push('版本扫描范围不完整');
    if(v.version.status!=='sealed')partialReasons.push('版本不是已封存状态');
    const sorted=[...v.mappings].sort((l,r)=>l.sourceOrdinal-r.sourceOrdinal), map=new Map(a.fields.map(f=>[f.stableKey,f]));
    if(sorted.length!==a.fields.length || sorted.some((m,i)=>!map.has(m.stableKey)||m.sourceOrdinal!==i)||new Set(sorted.map(m=>m.stableKey)).size!==map.size)throw new AppError(409,'CONFLICT','该版本缺少可核实的原列映射，无法逐行检查或导出。');
    if(parts.length===1){
      const p=parts[0]!,header=assets.quickCheckHeader(projectId,p.sha256,p.format,p.sheetName);
      if(!header)partialReasons.push('未找到原始表头凭据');
      else if(header.length!==sorted.length || header.some((h,i)=>!h.trim()||h!==sorted[i]?.sourceColumn) || new Set(header.map(h=>h.trim().toLowerCase())).size!==header.length) {
        throw new AppError(409,'CONFLICT','原表头缺失、重名或映射不完整，不能比较整行。请在副本中使用不同列名后重新导入。');
      }
    }
    // Column names/order must be those of this sheet, not mutable display labels.
    const sourceFields=sorted.map(m=>({...map.get(m.stableKey)!,name:m.sourceColumn}));
    const cleanPermission=projects.findById(projectId)?.status==='active'&&assets.listDataSources(projectId).some(s=>s.id===a.sourceId&&s.projectId===projectId&&s.status==='enabled');
    const parent=repo.findExecutedPlanForVersion(projectId,b.versionId),plan=parent?quality.getPlan(projectId,parent.id):null;
    const bound=plan?.options.quickCheck;
    if(bound && plan) quality.assertQuickReceipt(projectId,plan.id);
    const isDerived=!!plan&&plan.assetId===assetId&&plan.resultVersionId===b.versionId&&plan.assetVersionId===v.version.parentId&&plan.status==='executed'&&plan.recheck?.assetVersionId===b.versionId&&!!bound&&
      bound.rowMeaning===b.rowMeaning&&bound.keyField===b.keyField&&bound.requiredField===b.requiredField;
    const rows:NormalizedRowRecord[]=[];let bytes=0;
    assets.iterateVersionRows(projectId,b.versionId,(r)=>{bytes+=Buffer.byteLength(JSON.stringify(r));if(rows.length>=QC_MAX_ROWS||bytes>QC_BYTES)throw tooLarge();rows.push(r);});
    return analyzeQuick({projectId,assetId,assetName:a.name,sourceName:a.sourceName,contentHash:v.version.contentHash,fields:sourceFields,parts,settings,rows,partialReasons,cleanPermission,isDerived,expectedRows:c.scannedRows});
  }
  const checked=(p:Params,b:Body)=>{const r=inspect(p,b);if(r.report.stamp!==b.stamp)throw stale();return r;};
  app.post<{Params:Params;Body:Body}>(prefix+'scan',{schema:schema({})},async req=>success(inspect(req.params,req.body).report,req.id));
  app.post<{Params:Params;Body:Body}>(prefix+'preview',{schema:schema({stamp})},async req=>{
    const {projectId}=req.params,b=req.body,r=checked(req.params,b);
    if(!r.report.canClean||b.rowMeaning!=='person')throw new AppError(409,'CONFLICT',r.report.blockedReason??'不能生成预览。');
    const quickCheck={stamp:b.stamp,keyField:b.keyField,requiredField:b.requiredField,rowMeaning:'person' as const,eligibleRecords:r.eligible};
    const plan=quality.createPlan(projectId,{assetVersionId:b.versionId,keyFields:[b.keyField],options:{actions:[],removeExactDuplicates:true}},quickCheck);
    if(plan.preview.duplicateRows!==r.eligible.length)throw stale();
    const response:QuickCheckPreview={planId:plan.id,versionId:b.versionId,removeRows:r.eligible.length,rowsBefore:r.report.rows,rowsAfter:r.report.rowsAfter,stamp:b.stamp};
    return success(response,req.id);
  });
  app.post<{Params:Params;Body:Body}>(prefix+'apply',{schema:schema({stamp,planId:string,confirm:{const:true}})},async req=>{
    const {projectId,assetId}=req.params,b=req.body,plan=quality.getPlan(projectId,b.planId),q=plan.options.quickCheck;
    if(b.confirm!==true||!q||q.stamp!==b.stamp||q.keyField!==b.keyField||q.requiredField!==b.requiredField||q.rowMeaning!==b.rowMeaning||
       plan.assetId!==assetId||plan.projectId!==projectId||plan.assetVersionId!==b.versionId||plan.options.actions.length!==0||!plan.options.removeExactDuplicates)throw stale();
    if(plan.status!=='executed'){
      const r=checked(req.params,b);
      if(!r.report.canClean||JSON.stringify(q.eligibleRecords)!==JSON.stringify(r.eligible))throw stale();
    }
    const result=quality.executePlan(projectId,b.planId,{expectedVersionId:b.versionId},LOCAL_ACTOR_ID,b.stamp);
    if(!result.resultVersionId||result.status!=='executed')throw new AppError(409,'CONFLICT','尚未确认发布结果，请查看原计划回执。');
    const response:QuickCheckApply={planId:b.planId,baseVersionId:b.versionId,resultVersionId:result.resultVersionId};
    return success(response,req.id);
  });
  app.post<{Params:Params;Body:Body}>(prefix+'export',{schema:schema({stamp,kind:{type:'string',enum:['issues','copy','summary']}})},async(req,reply)=>{
    const r=quickExport(checked(req.params,req.body),req.body.kind);
    return reply.header('Content-Type',r.mime).header('Cache-Control','no-store').header('Content-Disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(r.file)).send(r.body);
  });
}
