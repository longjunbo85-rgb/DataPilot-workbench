import { createHash } from 'node:crypto';
import type { AssetField, PhysicalPartSummary, QuickCheckDetail, QuickCheckReport, QuickCheckSettings } from '@datapilot/contracts';
import { recordTupleKey } from '@datapilot/quality';
import type { NormalizedRowRecord } from '../assets/ndjson.js';
import { AppError } from '../../errors.js';

export const QC_MAX_ROWS = 5000, QC_BYTES = 4 * 1024 * 1024, QC_FIELDS = 128, QC_DETAIL = 200;
export const tooLarge = () => new AppError(422, 'VALIDATION_FAILED', '单表快速检查限一个文件的一张表、5000 个接收行、128 列、4 MiB 文件及行数据；未将预览当作全表。');
const conflict = () => new AppError(409,'STORAGE_UNAVAILABLE','版本的原始行与分片清单不一致，不能据此出结论。');
export type QuickInput = {
  projectId:string; assetId:string; assetName:string; sourceName:string; contentHash:string;
  fields:AssetField[]; parts:PhysicalPartSummary[]; settings:QuickCheckSettings; rows:NormalizedRowRecord[];
  partialReasons:string[]; cleanPermission:boolean; isDerived:boolean; expectedRows:number;
};
const ruleName = {exact:'整行完全相同',conflict:'同一编号内容不同',missing:'必填列为空','missing-key':'编号为空'} as const;
const statusName = {keep:'保留首行',candidate:'待确认去掉后续副本',review:'待人工核实'} as const;
export function analyzeQuick(input:QuickInput) {
  const {rows,fields,parts,settings}=input;
  if(fields.length>QC_FIELDS || rows.length>QC_MAX_ROWS || parts.length>1 || parts.some(p=>p.sizeBytes>QC_BYTES)) throw tooLarge();
  const active = fields.filter(f=>f.stableKey === settings.keyField || f.stableKey===settings.requiredField);
  if(!['person','event'].includes(settings.rowMeaning) || settings.keyField===settings.requiredField || active.length!==2)
    throw new AppError(422,'VALIDATION_FAILED','请分别确认已有的编号列、必填列以及一行代表什么。');
  const byPart=new Map(parts.map(p=>[p.ordinal,p])), seenCoordinates=new Set<string>();
  const same=new Map<string,number[]>(), keys=new Map<string, {indices:number[];variants:Set<string>}>(), digest=createHash('sha256');
  const content=createHash('sha256');
  let size=0;
  digest.update(JSON.stringify(['P02/1',input.projectId,input.assetId,input.contentHash,settings.versionId,settings.rowMeaning,settings.keyField,settings.requiredField,fields.map(f=>[f.stableKey,f.name]),parts.map(p=>[p.ordinal,p.sourceName,p.sheetName,p.sha256]),input.partialReasons]));
  rows.forEach((r,i)=>{
    const coord=String(r.p)+':'+String(r.s);
    if(!byPart.has(r.p)||r.n!==i+1||!Number.isSafeInteger(r.s)||r.s<1||seenCoordinates.has(coord))throw conflict();
    seenCoordinates.add(coord);
    if(!r.r||Object.keys(r.r).length!==fields.length||fields.some(f=>!Object.hasOwn(r.r,f.stableKey)||typeof r.r[f.stableKey]!=='string'))throw conflict();
    const tuple=recordTupleKey(r.r,fields);
    const raw=JSON.stringify([r.p,r.s,r.r]);size+=Buffer.byteLength(raw);if(size>QC_BYTES)throw tooLarge();
    content.update(JSON.stringify({r:r.r,e:r.e??null})+'\n','utf8');
    digest.update(JSON.stringify([r.n,r.p,r.s,tuple])); 
    const v=same.get(tuple)??[];v.push(i);same.set(tuple,v);
    const key=r.r[settings.keyField]??'';
    if(key.trim()){const ks=keys.get(key)??{indices:[],variants:new Set<string>()};ks.indices.push(i);ks.variants.add(tuple);keys.set(key,ks);}
  });
  if(rows.length!==input.expectedRows||content.digest('hex')!==input.contentHash)throw conflict();
  const details:QuickCheckDetail[]=[], touched=new Set<number>(),eligible:number[]=[];
  function add(i:number,rule:QuickCheckDetail['rule'],status:QuickCheckDetail['status'],message:string){
    const r=rows[i]!,part=byPart.get(r.p)!,fieldKey=rule==='missing'?settings.requiredField:settings.keyField;
    details.push({rule,file:part.sourceName,sheet:part.sheetName??'',sourceRow:r.s,recordNumber:r.n,fieldKey,
      rawValue:r.r[fieldKey]??'', raw:r.r,message,status});touched.add(i);
  }
  let exactGroups=0,conflictGroups=0,missingValues=0,missingKeys=0;
  const eligibleContext=input.partialReasons.length===0 && settings.rowMeaning==='person';
  for(const group of same.values()){
    if(group.length<2)continue;
    exactGroups++;
    const first=group[0]!, key=rows[first]!.r[settings.keyField]??'';
    const removable=eligibleContext && key.trim()!=='' && keys.get(key)?.variants.size===1;
    group.forEach((idx,n)=>{
      add(idx,'exact',removable?(n?'candidate':'keep'):'review',removable?
        (n?'和原始第 '+rows[first]!.s+' 行各列相同；确认后只移除此副本。':'这组有 '+group.length+' 行，各列相同，保留首行。'):
        '各列相同；当前行含义、键质量或检查范围不足以自动删除。');
      if(removable && n>0)eligible.push(rows[idx]!.n);
    });
  }
  if(settings.rowMeaning==='person')for(const k of keys.values()){
    if(k.variants.size<2)continue;conflictGroups++;
    for(const i of k.indices)add(i,'conflict','review','同一编号有 '+k.variants.size+' 种内容；整组保留待核。');
  }
  rows.forEach((r,i)=>{
    if(!(r.r[settings.keyField]??'').trim()){missingKeys++;add(i,'missing-key','review','编号空白，不能据此认定为同一人。');}
    if(!(r.r[settings.requiredField]??'').trim()){missingValues++;add(i,'missing','review','必填列空白；未用 0 代填。');}
  });
  details.sort((a,b)=>a.recordNumber-b.recordNumber||a.rule.localeCompare(b.rule,'en'));
  const scope=input.partialReasons.length?'partial':'complete';
  const blockedReason=!input.cleanPermission?'归档项目、停用来源或非活动版本不能生成处理后副本。':
    scope==='partial'?'源范围不完整，不能执行去重。':!rows.length?'没有数据行。':settings.rowMeaning==='event'?'一行一次活动，重复记录不自动删除。':
    !eligible.length?'没有符合条件的完全重复副本。':null;
  const report:QuickCheckReport={projectId:input.projectId,assetId:input.assetId,versionId:settings.versionId,assetName:input.assetName,sourceName:input.sourceName,
    settings:{...settings},files:parts.map(p=>({file:p.sourceName,sheet:p.sheetName??''})),stamp:digest.digest('hex'),scope,
    scopeNote:scope==='partial'?input.partialReasons.join('；')+'。下列计数仅限已接收行。':'已检查所选文件/表页在此版本的全部 '+rows.length+' 行，仅覆盖所选规则。',
    rows:rows.length,issueHits:details.length,affectedRows:touched.size,exactGroups,conflictGroups,missingValues,missingKeys,
    removableRows:eligible.length,detailTotal:details.length,detailsTruncated:details.length>QC_DETAIL,detailLimit:QC_DETAIL,
    rowsBefore:rows.length,rowsAfter:rows.length-eligible.length,canClean:blockedReason===null,canExportCopy:input.isDerived&&scope==='complete'&&input.cleanPermission,blockedReason,
    details:details.slice(0,QC_DETAIL)};
  return {report,details,eligible,rows,fields};
}

export function quickCsvCell(value:string|number) {
  // Quote CR/LF, tabs and delimiters, and neutralize spreadsheet formula triggers even after whitespace.
  const raw=String(value);
  const safe=/^[\s\uFEFF]*[=+@\-＝＋＠－]/u.test(raw)||/^[\t\r\n]/.test(raw)?"'"+raw:raw;
  return '"'+safe.replaceAll('"','""')+'"';
}
export function quickExport(result:ReturnType<typeof analyzeQuick>,kind:'issues'|'copy'|'summary') {
  const {report,details,fields,rows}=result;
  if(kind==='summary'){
    const {details:_,...summary}=report;
    return {file:'DataPilot-检查摘要.json',mime:'application/json; charset=utf-8',body:Buffer.from(JSON.stringify({...summary,
      rules:{rowMeaning:report.settings.rowMeaning,key:fields.find(f=>f.stableKey===report.settings.keyField)?.name,required:fields.find(f=>f.stableKey===report.settings.requiredField)?.name},
      status:'检查结果不是业务签认；待人工核实项不作自动决定。',includesSourceRows:false},null,2),'utf8')};
  }
  if(kind==='copy'&&!report.canExportCopy)throw new AppError(409,'EXPORT_NOT_READY','只能下载已明确执行并重新检查的派生版本；预览不产生副本。');
  const lines:string[]=[];let bytes=3;
  const emit=(values:(string|number)[])=>{const line=values.map(quickCsvCell).join(',')+'\r\n';bytes+=Buffer.byteLength(line);if(bytes>8*1024*1024)throw new AppError(422,'VALIDATION_FAILED','导出超过 8 MiB，未导出部分内容。');lines.push(line);};
  if(kind==='copy'){
    emit(fields.map(f=>f.name)); for(const r of rows)emit(fields.map(f=>r.r[f.stableKey]??''));
  }else{
    emit(['文件','工作表','原始行','规则','字段','原值','问题','处理状态','范围','版本']);
    for(const d of details)emit([d.file,d.sheet,d.sourceRow,ruleName[d.rule],fields.find(f=>f.stableKey===d.fieldKey)!.name,d.rawValue,d.message,statusName[d.status],report.scopeNote,report.versionId]);
    if(report.scope==='partial' && !details.length)emit(['','','','范围说明','','','已检查部分未发现问题；未读范围未知。','部分检查',report.scopeNote,report.versionId]);
  }
  return {file:kind==='issues'?'DataPilot-问题清单.csv':'DataPilot-处理后副本.csv',mime:'text/csv; charset=utf-8',body:Buffer.from('\uFEFF'+lines.join(''),'utf8')};
}