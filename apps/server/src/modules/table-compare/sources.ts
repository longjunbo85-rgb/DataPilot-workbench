import {createHash} from 'node:crypto';
import {readFileSync, realpathSync, statSync} from 'node:fs';
import path from 'node:path';
import {COMPARE_MAX_ROWS, COMPARE_MAX_INPUT_BYTES, type CompareRow, type CompareSource, type CompareSide, type AssetDetail, type PhysicalPartSummary} from '@datapilot/contracts';
import {decodeText, parseCsv, readXlsxSheet} from '@datapilot/ingest';
import {AppError} from '../../errors.js';
import type {AssetService} from '../assets/service.js';
import type {AssetStorage} from '../assets/storage.js';
import type {QualityService} from '../quality/service.js';
import type {QualityRepository} from '../quality/repository.js';

export type AssetRead = Pick<AssetService,'getAsset'|'iterateVersionRows'|'listDataSources'>;
export type StorageRead = Pick<AssetStorage,'resolve'|'originalRelativePath'|'projectRoot'|'rowStorePaths'>;
export type ReceiptRead = Pick<QualityService,'assertQuickReceipt'|'getPlan'>;
export type PlanRead = Pick<QualityRepository,'findExecutedPlanForVersion'>;
export const changed = () => new AppError(409,'CONFLICT','源表、版本或核对选项已经变化。旧结果只能作为历史，请重新预览。');
const incomplete = () => new AppError(409,'CONFLICT','该表的文件、表头、原始行或已封存版本无法完整对应，未进行部分核对。请检查导入范围和版本。');
const tooLarge = () => new AppError(422,'VALIDATION_FAILED','本次核对每侧最多 5000 个数据行，原文件合计和版本行数据分别不超过 4 MiB。请另存小表再核对；未将抽样当作全表。');
const invalid = (m:string) => new AppError(422,'VALIDATION_FAILED',m);
const sumHash = (b:Buffer) => createHash('sha256').update(b).digest('hex');
type Physical = {header:string[]; rows:Map<number,string[]>; file:string; sheet:string|null};
export function checkedSize(file:string, projectRoot:string) {
  try {
    const relative=path.relative(realpathSync(projectRoot),realpathSync(file));
    if (!relative || relative==='..' || relative.startsWith('..'+path.sep) || path.isAbsolute(relative)) throw incomplete();
    const st=statSync(file);if(!st.isFile())throw incomplete();return st.size;
  } catch {throw incomplete();}
}
export function original(storage:StorageRead,dir:string,p:PhysicalPartSummary,selected:Set<number>,decimalColumns?:ReadonlySet<number>):Physical {
  const suffix=p.format==='xlsx' && p.sheetName ? ' · '+p.sheetName : '';
  const file=path.win32.basename(suffix && p.sourceName.endsWith(suffix) ? p.sourceName.slice(0,-suffix.length) : p.sourceName);
  if(!file || file==='.' || file==='..') throw incomplete();
  const rel=storage.originalRelativePath(p.sha256,p.format);
  if(p.sourceRef!==rel)throw incomplete();
  const disk=storage.resolve(dir,rel),size=checkedSize(disk,storage.projectRoot(dir));
  if(size>COMPARE_MAX_INPUT_BYTES)throw tooLarge();
  if(size!==p.sizeBytes)throw incomplete();
  const bytes=readFileSync(disk);
  if(bytes.length!==size||sumHash(bytes)!==p.sha256)throw incomplete();
  let header:string[];
  const rows=new Map<number,string[]>();
  const add=(n:number,cells:string[],isXlsx=false)=>{
    if(cells.every(v=>v.trim()===''))return;
    if(rows.size>=COMPARE_MAX_ROWS)throw tooLarge();
    if(!Number.isSafeInteger(n)||n<1||rows.has(n)||cells.length>header.length||(!isXlsx&&cells.length!==header.length))throw incomplete();
    rows.set(n,cells);
  };
  try{
    if(p.format==='csv'&&p.sheetName===null){
      const decoded=decodeText(bytes);
      if(decoded.encoding!==p.encoding || !p.delimiter)throw incomplete();
      const csv=parseCsv(decoded.text,{delimiter:p.delimiter,maxRecords:COMPARE_MAX_ROWS+1,skipBlankDataRecords:true});
      if(csv.truncated)throw tooLarge();
      if(csv.structuralError||!csv.records[0])throw incomplete();
      header=csv.records[0].cells.map(x=>x.trim());
      for(const r of csv.records.slice(1))add(r.line,r.cells);
    }else if(p.format==='xlsx'&&p.sheetName){
      const inspected=decimalColumns===undefined ? selected : new Set([...selected,...Array.from({length:64},(_,i)=>i)]);
      const sheet=readXlsxSheet(bytes,p.sheetName,inspected,COMPARE_MAX_ROWS);
      if(sheet.truncated||sheet.rows.length>COMPARE_MAX_ROWS+1)throw tooLarge();
      if(!sheet.rows[0])throw incomplete();
      header=sheet.rows[0].cells.map(x=>x.trim());
      if(decimalColumns!==undefined && header.some((_,i)=>sheet.rows[0]?.literalText?.[i]!==true))throw invalid('月报表头必须为明确文本，不能使用公式、数值或日期。');
      for(const r of sheet.rows.slice(1)){
        if(!r.literalText)throw incomplete();
        for(const i of selected)if(r.literalText[i]===false && !(decimalColumns?.has(i) && r.literalDecimal?.[i]===true))throw invalid(
          decimalColumns!==undefined ? '第 '+r.rowNumber+' 行的「'+(header[i]??'所选列')+'」无法证明为原始文本或可安全读取的十进制金额。请核实编号格式、公式、日期或金额格式后重新导入。' : '第 '+r.rowNumber+' 行的「'+(header[i]??'所选列')+'」是数值、日期、布尔值或公式，不是原始文本。请选择文本列，或核实后在副本中把编号和对比值保存为明确文本再导入。'
        );
        add(r.rowNumber,r.cells,true);
      }
    }else throw incomplete();
  }catch(e){if(e instanceof AppError)throw e;throw incomplete();}
  return {header,rows,file,sheet:p.sheetName};
}
export function materialize(assets:AssetRead,storage:StorageRead,receipts:ReceiptRead,plans:PlanRead,projectId:string,dir:string,a:AssetDetail,side:CompareSide,selected:string[],stats?:{selectedKeys:Set<string>;decimalKeys:Set<string>}) {
  const v=a.activeVersion;
  if(!v||v.version.id!==side.versionId||v.version.assetId!==a.id||a.activeVersionId!==side.versionId)throw changed();
  const c=v.version.coverage,parts=[...v.parts].sort((x,y)=>x.ordinal-y.ordinal);
  if(!Number.isSafeInteger(c.scannedRows)||c.scannedRows<0||!Number.isSafeInteger(c.declaredParts)||!parts.length||
    c.declaredParts!==parts.length||c.acceptedParts!==parts.length||c.missingParts!==0||c.rejectedRows!==0||c.unreadRanges.length||
    !v.profileCoverage.fullScan||v.profileCoverage.scannedRows!==c.scannedRows||v.profileCoverage.rejectedRows!==0||v.version.status!=='sealed'||
    parts.some((p,i)=>p.status!=='accepted'||p.ordinal!==i||p.rejectedRows!==0||p.rowCount!==p.acceptedRows||!Number.isSafeInteger(p.rowCount)||p.rowCount<0||!Number.isSafeInteger(p.sizeBytes)||p.sizeBytes<0))throw incomplete();
  if(c.scannedRows>COMPARE_MAX_ROWS||parts.reduce((n,p)=>n+p.sizeBytes,0)>COMPARE_MAX_INPUT_BYTES||parts.reduce((n,p)=>n+p.rowCount,0)>COMPARE_MAX_ROWS)throw tooLarge();
  const storeSize=checkedSize(storage.rowStorePaths(dir,side.versionId).rows,storage.projectRoot(dir));
  if(storeSize>COMPARE_MAX_INPUT_BYTES)throw tooLarge();
  const maps=[...v.mappings].sort((l,r)=>l.sourceOrdinal-r.sourceOrdinal);
  const fields=new Map(a.fields.map(f=>[f.stableKey,f])),cols=new Map(maps.map(m=>[m.stableKey,m]));
  if(!maps.length||maps.length!==a.fields.length||maps.length!==fields.size||maps.length!==cols.size||
     maps.some((m,i)=>m.sourceOrdinal!==i||fields.get(m.stableKey)?.id!==m.fieldId||!m.sourceColumn.trim())||
     new Set(maps.map(m=>m.sourceColumn.trim().toLowerCase())).size!==maps.length)throw incomplete();
  const projection=[side.keyField,...selected].map(k=>{const m=cols.get(k);if(!m)throw invalid('所选匹配列或对比列不属于当前表的这个版本。');return m;});
  const indices=new Set(projection.filter(m=>!stats||stats.selectedKeys.has(m.stableKey)).map(m=>m.sourceOrdinal));
  const decimal=stats?new Set(projection.filter(m=>stats.decimalKeys.has(m.stableKey)).map(m=>m.sourceOrdinal)):undefined;
  const physical=new Map<number,Physical>();
  const fileNames=new Set<string>();
  for(const p of parts){
    const src=original(storage,dir,p,indices,decimal);const name=JSON.stringify([src.file,src.sheet]);
    if(fileNames.has(name)||src.rows.size!==p.acceptedRows||src.header.length!==maps.length||maps.some((m,i)=>m.sourceColumn!==src.header[i]))throw incomplete();
    physical.set(p.ordinal,src);fileNames.add(name);
  }
  const dataDigest=createHash('sha256'),coordinates=createHash('sha256');
  const rows:CompareRow[]=[],visited=new Set<string>();let rawSize=0;
  try{
    assets.iterateVersionRows(projectId,side.versionId,r=>{
      if(rows.length>=COMPARE_MAX_ROWS)throw tooLarge();
      const src=physical.get(r.p),raw=src?.rows.get(r.s),coord=String(r.p)+':'+String(r.s);
      if(!src||!raw||visited.has(coord)||r.n!==rows.length+1||!r.r||typeof r.r!=='object'||Array.isArray(r.r)||Object.keys(r.r).length!==maps.length)throw incomplete();
      for(const m of maps)if(!Object.hasOwn(r.r,m.stableKey)||typeof r.r[m.stableKey]!=='string'||r.r[m.stableKey]!== (raw[m.sourceOrdinal]??''))throw incomplete();
      visited.add(coord);
      rawSize+=Buffer.byteLength(JSON.stringify(r))+1;if(rawSize>COMPARE_MAX_INPUT_BYTES)throw tooLarge();
      dataDigest.update(JSON.stringify({r:r.r,e:r.e??null})+'\n','utf8');
      coordinates.update(JSON.stringify([r.n,r.p,r.s])+'\n','utf8');
      rows.push({file:src.file,sheet:src.sheet,row:r.s,record:r.n,key:r.r[side.keyField]!,values:selected.map(k=>r.r[k]!)});
    });
  }catch(e){if(e instanceof AppError)throw e;throw incomplete();}
  if(rows.length!==c.scannedRows||dataDigest.digest('hex')!==v.version.contentHash)throw incomplete();
  const removed:number[]=[];let record=0;
  for(const [p,src] of physical)for(const n of src.rows.keys()){record++;if(!visited.has(String(p)+':'+String(n)))removed.push(record);}
  if(removed.length){
    const bound=plans.findExecutedPlanForVersion(projectId,side.versionId);if(!bound)throw incomplete();
    receipts.assertQuickReceipt(projectId,bound.id);
    const plan=receipts.getPlan(projectId,bound.id),q=plan.options.quickCheck;
    if(!q||plan.resultVersionId!==side.versionId||plan.assetVersionId!==v.version.parentId||plan.assetId!==a.id||plan.projectId!==projectId||
       plan.preview.rowCount!==record||q.eligibleRecords.length!==removed.length||plan.preview.duplicateRows!==removed.length||
       JSON.stringify([...q.eligibleRecords].sort((x,y)=>x-y))!==JSON.stringify(removed))throw incomplete();
  }
  const source:CompareSource={assetId:a.id,versionId:side.versionId,assetName:a.name,keyName:projection[0]!.sourceColumn,fieldNames:projection.slice(1).map(m=>m.sourceColumn),files:[...physical.values()].map(x=>({file:x.file,sheet:x.sheet}))};
  return {source,rows,binding:[a.sourceId,source,v.version.contentHash,v.version.schemaHash,c,maps.map(m=>[m.stableKey,m.sourceColumn,m.sourceOrdinal]),parts.map(p=>[p.id,p.ordinal,p.sha256,p.sizeBytes]),coordinates.digest('hex')]};
}
