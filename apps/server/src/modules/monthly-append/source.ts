import {createHash} from 'node:crypto';
import {AppError} from '../../errors.js';
import {identifier, requireProject, safeDirs, stale, type EngineDeps} from '../etl/engine.js';
import {original,checkedSize} from '../table-compare/sources.js';
import type {AppendSpec,Source} from './engine.js';

export type Pin={assetId:string;versionId:string};
const cap=4194304;
const incomplete=():never=>{throw new AppError(409,'CONFLICT','月份追加仅支持能按原始文件逐行核实的完整封存导入表；缺片、已有未读/拒收、删除过原始行或来源不一致时不会部分合并。');};
const tooLarge=():never=>{throw new AppError(422,'VALIDATION_FAILED','每张月报限 64 列、5000 行，全部月报合计限 10000 行；每表原文件合计及规范化行存储分别限 4 MiB；本次所有表头与带来源坐标的行数据序列化合计也限 4 MiB。超限不会部分追加。');};
export function inputs(d:EngineDeps,p:string,pins:Pin[],spec?:AppendSpec) {
  const project=requireProject(d,p),dir=project.directoryName;
  safeDirs(d.storage,dir);
  const sources=d.assets.listDataSources(p);
  const enabled=new Map(sources.filter(s=>s.status==='enabled'&&s.projectId===p).map(s=>[s.id,s.updatedAt]));
  let count=0,payload=0;
  // Authorize every asset before opening any file, not one at a time.
  const details=pins.map(pin=>{
    const a=d.assets.getAsset(p,identifier(pin.assetId)),v=a.activeVersion;
    if(a.projectId!==p||a.id!==pin.assetId||!enabled.has(a.sourceId)) stale('数据源不可用，或不属于当前项目。');
    if(a.activeVersionId!==identifier(pin.versionId)||!v||v.version.id!==pin.versionId||v.version.assetId!==a.id||v.version.status!=='sealed')return stale('月份来源版本已经变化，请重新选择。');
    // A cleaning version can carry a non-null QUALITY batch ID. Only a completed native
    // ingest batch proves the physical import; verify both the importing source and asset owner.
    const batch=v.version.sourceBatchId&&d.db.prepare("SELECT source_id FROM ingest_batches WHERE project_id=? AND id=? AND status='completed'").get(p,v.version.sourceBatchId);
    const importing=batch&&String(batch.source_id);
    const derived=d.db.prepare("SELECT 1 FROM etl_artifacts WHERE project_id=? AND version_id=? UNION ALL SELECT 1 FROM evidence_records WHERE project_id=? AND uri=? AND stage='P04' AND kind='monthly-append.v1' LIMIT 1").get(p,pin.versionId,p,v.version.sourceBatchId);
    if(!importing||!enabled.has(importing)||derived||sources.some(s=>(s.id===a.sourceId||s.id===importing)&&s.scope==='datapilot:etl:local:v1'))return stale('请选择有原始导入文件且数据源已启用的独立月报；本次不把已加工或清洗的结果作为最初月份来源。');
    const c=v.version.coverage,parts=[...v.parts].sort((a,b)=>a.ordinal-b.ordinal);
    if(!parts.length||c.declaredParts!==parts.length||c.acceptedParts!==parts.length||c.rejectedRows!==0||c.missingParts||c.unreadRanges.length||
       !v.profileCoverage.fullScan||v.profileCoverage.scannedRows!==c.scannedRows||v.profileCoverage.rejectedRows||!Number.isSafeInteger(c.scannedRows)||c.scannedRows<0||
       parts.some((part,i)=>part.ordinal!==i||part.status!=='accepted'||!Number.isSafeInteger(part.rowCount)||part.rowCount<0||part.acceptedRows!==part.rowCount||part.rejectedRows||!Number.isSafeInteger(part.sizeBytes)||part.sizeBytes<0)||
       parts.reduce((n,part)=>n+part.rowCount,0)!==c.scannedRows) return incomplete();
    count+=c.scannedRows;
    if(c.scannedRows>5000||count>10000||parts.reduce((n,part)=>n+part.sizeBytes,0)>cap||checkedSize(d.storage.rowStorePaths(dir,pin.versionId).rows,d.storage.projectRoot(dir))>cap) return tooLarge();
    return {a,v,parts,pin,importing};
  });
  const bindings:unknown[]=[];
  const data:Source[]=details.map(({a,v,parts,pin,importing})=>{
    const mapping=spec?.mappings.find(m=>m.assetId===a.id);
    const chosen=new Set<number>(),decimal=new Set<number>();
    if(mapping&&!mapping.excludeReason)mapping.columns.forEach((col,i)=>{if(col!==null){chosen.add(col);if(spec?.fields[i]?.kind==='amount')decimal.add(col);}});
    const seenNames=new Set<string>();
    const physical=parts.map(part=>{
      const f=original(d.storage,dir,part,chosen,decimal),name=JSON.stringify([f.file,f.sheet]);
      if(seenNames.has(name)||f.rows.size!==part.rowCount)return incomplete();seenNames.add(name);return f;
    });
    const headers=physical[0]!.header;
    if(!headers.length||headers.length>64) return tooLarge();
    if(physical.some(f=>JSON.stringify(f.header)!==JSON.stringify(headers)))return incomplete();
    const fields=new Map(a.fields.map(f=>[f.stableKey,f])),maps=v.mappings;
    if(!maps.length||maps.length!==fields.size||new Set(maps.map(m=>m.stableKey)).size!==maps.length||
       maps.some(m=>fields.get(m.stableKey)?.id!==m.fieldId||!Number.isInteger(m.sourceOrdinal)||m.sourceOrdinal<0||m.sourceOrdinal>=headers.length||headers[m.sourceOrdinal]!==m.sourceColumn))return incomplete();
    // Raw headers are deliberate. The normal ingest asset may collapse duplicate header names.
    const rows:Source['rows']=[],visited=new Set<string>(),digest=createHash('sha256');
    d.assets.iterateVersionRows(p,pin.versionId,r=>{
      const f=physical[r.p],raw=f?.rows.get(r.s),key=r.p+':'+r.s;
      if(!f||!raw||visited.has(key)||r.n!==rows.length+1||!r.r||Object.keys(r.r).length!==maps.length||
        maps.some(m=>!Object.hasOwn(r.r,m.stableKey)||r.r[m.stableKey]!== (raw[m.sourceOrdinal]??'')))return incomplete();
      visited.add(key);digest.update(JSON.stringify({r:r.r,e:r.e??null})+'\n');
      const cells=headers.map((_,i)=>raw[i]??'');
      const row={file:f.file,sheet:f.sheet,physicalRow:r.s,cells};payload+=Buffer.byteLength(JSON.stringify(row));if(payload>cap)return tooLarge();
      rows.push(row);
    });
    if(rows.length!==v.version.coverage.scannedRows||digest.digest('hex')!==v.version.contentHash)return incomplete();
    bindings.push([pin,a.sourceId,enabled.get(a.sourceId),v.version.sourceBatchId,importing,enabled.get(importing),v.version.contentHash,v.version.schemaHash,v.version.coverage,maps,parts.map(s=>[s.id,s.sha256,s.sizeBytes,s.sourceName,s.sheetName])]);
    return {...pin,headers,rows};
  });
  return {data,bindings:[project.revision,bindings]};
}