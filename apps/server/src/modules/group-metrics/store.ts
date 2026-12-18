import type { DatabaseSync } from 'node:sqlite';
import { validRatioRow, isIsoUtcDateTime, type GroupMetricDefinition, type GroupMetricReceipt,
  type GroupMetricReceiptSummary, type GroupMetricReport, type GroupMetricRegistryHistory,
  type GroupMetricRegistryList, type GroupMetricRow } from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { identifier, invalid, sha, stale } from '../etl/engine.js';
import { compareGroups, parseGroupMetricQuery } from '../metrics/group.js';

export const REVISION_MAX=50;
export const DEFINITIONS_MAX=250;
export const REQUESTS_MAX=15000;
export const REPORT_BYTES=64*1024*1024;
export const isHash=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x);
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const broken=():never=>stale('分组指标定义或复算回执不一致，停止读取');
const missing=():never=>{throw new AppError(404,'ROUTE_NOT_FOUND','当前项目未找到该分组指标或回执');};

function decode<T>(fn:()=>T):T {try {return fn();} catch {return broken();}}
type DefRow=Omit<GroupMetricDefinition,'query'|'source'>&{queryJson:string;sourceJson:string};
const select='SELECT definition_id AS id,project_id AS projectId,revision,name,meaning,'+
  'query_json AS queryJson,scope_json AS sourceJson,expected_fingerprint AS expectedFingerprint,created_at AS createdAt,definition_hash AS definitionHash '+
  'FROM group_metric_definitions d WHERE project_id=? ';
function definitionFromRow(x:DefRow):GroupMetricDefinition {
  return decode(()=>{
    const query=parseGroupMetricQuery(JSON.parse(x.queryJson));
    const source=JSON.parse(x.sourceJson) as GroupMetricReport['source'];
    const data={id:identifier(x.id),projectId:identifier(x.projectId),revision:x.revision,name:x.name,meaning:x.meaning,query,
      source,expectedFingerprint:x.expectedFingerprint,createdAt:x.createdAt};
    const pins=query.amount?[query.group,query.amount]:[query.group];
    if(query.ratio) pins.push(query.ratio.denominator);
    if(!isHash(x.expectedFingerprint)||!isHash(source.contentHash)||!isHash(source.schemaHash)||
        !Number.isInteger(source.inputRows)||source.inputRows<1||source.inputRows>5000||
        !Number.isInteger(source.parts)||source.parts<1||
        (source.declaredParts!==null&&source.declaredParts!==source.parts)||
        !Array.isArray(source.bindings)||source.bindings.length!==pins.length||
        source.bindings.some((v,i)=>!v.knowledgeId||identifier(v.knowledgeId)!==v.knowledgeId||
          v.key!==pins[i]!.key||v.revision!==pins[i]!.revision||v.revision<1||
          typeof v.name!=='string'||!v.name.length||(i>0&&v.unit!=='元'))||
        !isIsoUtcDateTime(x.createdAt)||sha(JSON.stringify(data))!==x.definitionHash) broken();
    return {...data,definitionHash:x.definitionHash};
  });
}
export function findDefinition(db:DatabaseSync,p:string,id:string,rev?:number):GroupMetricDefinition {
  const row=rev===undefined?db.prepare(select+'AND definition_id=? ORDER BY revision DESC LIMIT 1').get(p,id):
    db.prepare(select+'AND definition_id=? AND revision=?').get(p,id,rev);
  return row?definitionFromRow(row as unknown as DefRow):missing();
}
export function validateArchivedGroupDefinition(d:GroupMetricDefinition):GroupMetricDefinition {
  const {query,source,...meta}=d;
  return definitionFromRow({...meta,queryJson:JSON.stringify(query),sourceJson:JSON.stringify(source)});
}
export function addDefinition(db:DatabaseSync,data:Omit<GroupMetricDefinition,'definitionHash'>) {
  db.prepare('INSERT INTO group_metric_definitions '+
    '(project_id,definition_id,revision,name,meaning,query_json,scope_json,expected_fingerprint,definition_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(data.projectId,data.id,data.revision,data.name,data.meaning,JSON.stringify(data.query),JSON.stringify(data.source),
      data.expectedFingerprint,sha(JSON.stringify(data)),data.createdAt);
  return findDefinition(db,data.projectId,data.id,data.revision);
}

const pageSize=20;
export function listGroups(db:DatabaseSync,p:string,raw:unknown):GroupMetricRegistryList {
  if(typeof raw!=='string'||!/^[0-9]{1,3}$/.test(raw)||Number(raw)>DEFINITIONS_MAX) invalid('分组指标分页参数无效');
  const offset=Number(raw);
  const rows=db.prepare(select+'AND revision=(SELECT max(revision) FROM group_metric_definitions x '+
    'WHERE x.project_id=d.project_id AND x.definition_id=d.definition_id) '+
    'ORDER BY created_at DESC,definition_id LIMIT ? OFFSET ?').all(p,pageSize+1,offset);
  return {items:rows.slice(0,pageSize).map(x=>definitionFromRow(x as unknown as DefRow)),
    nextOffset:rows.length>pageSize?offset+pageSize:null,snapshotOnly:true};
}
const receiptSelect='SELECT id,definition_id AS definitionId,revision,created_at AS createdAt,fingerprint ';
export function groupHistory(db:DatabaseSync,p:string,id:string):GroupMetricRegistryHistory {
  const rows=db.prepare(select+'AND definition_id=? ORDER BY revision DESC LIMIT ?').all(p,id,REVISION_MAX);
  const versions=rows.map(x=>definitionFromRow(x as unknown as DefRow));
  if(!versions.length) missing();
  const receipts=db.prepare(receiptSelect+'FROM group_metric_receipts WHERE project_id=? AND definition_id=? ORDER BY revision DESC LIMIT ?')
    .all(p,id,REVISION_MAX) as unknown as GroupMetricReceiptSummary[];
  return {definition:versions[0]!,versions,receipts,snapshotOnly:true};
}
function validRow(r:GroupMetricRow,withAmount:boolean) {
  return typeof r.key==='string'&&Buffer.byteLength(r.key)<=512&&Number.isSafeInteger(r.count)&&r.count>0&&
    (!withAmount ? r.measured===null&&r.sumYuan===null :
      r.measured!==null&&Number.isSafeInteger(r.measured)&&r.measured>=0&&r.measured<=r.count&&
      (r.measured===0 ? r.sumYuan===null : typeof r.sumYuan==='string'&&/^-?\d+\.\d{2}$/.test(r.sumYuan)));
}
export function validProof(def:GroupMetricDefinition,r:GroupMetricReport) {
  const {fingerprint,...report}=r;
  if(report.projectId!==def.projectId||report.version!=='group-check-v1'||report.scope!=='sealed-version'||
      report.method!=='sqlite-and-ledger'||report.verified!==true||report.published!==false||report.differences!==0||
      !same(def.query,report.query)||!same(def.source,report.source)||fingerprint!==def.expectedFingerprint||
      sha(JSON.stringify(report))!==fingerprint||![report.rows,report.reference].every(a=>Array.isArray(a)&&a.length>0&&
        a.length<=def.source.inputRows&&a.every(row=>validRow(row,def.query.amount!==null)&&validRatioRow(row,!!def.query.ratio)))||
      compareGroups(report.rows,report.reference,def.source.inputRows)!==0) broken();
}
export function openGroupReceipt(db:DatabaseSync,p:string,id:string,rid:string):GroupMetricReceipt {
  const row=db.prepare(receiptSelect+',definition_hash AS definitionHash,report_json AS reportJson '+
    'FROM group_metric_receipts WHERE project_id=? AND definition_id=? AND id=?').get(p,id,rid);
  if(!row) return missing();
  return decode(()=>{
    const {reportJson,definitionHash,...meta}=row as unknown as GroupMetricReceiptSummary&{reportJson:string;definitionHash:string};
    const definition=findDefinition(db,p,id,meta.revision), report=JSON.parse(reportJson) as GroupMetricReport;
    if(definition.definitionHash!==definitionHash||report.fingerprint!==meta.fingerprint||
        !isIsoUtcDateTime(meta.createdAt)||meta.createdAt<definition.createdAt) broken();
    validProof(definition,report);
    return {...meta,definition,report,published:false};
  });
}
export function saveGroupReceipt(db:DatabaseSync,def:GroupMetricDefinition,id:string,report:GroupMetricReport) {
  validProof(def,report);
  const json=JSON.stringify(report),size=Buffer.byteLength(json);
  const used=Number(db.prepare('SELECT sum(report_bytes) AS n FROM group_metric_receipts WHERE project_id=?').get(def.projectId)?.n??0);
  if(used+size>REPORT_BYTES) throw new AppError(422,'VALIDATION_FAILED','已存分组回执超过 64 MiB，未写入或截断');
  db.prepare('INSERT INTO group_metric_receipts (project_id,definition_id,revision,id,definition_hash,fingerprint,report_json,report_bytes,created_at) '+
    'VALUES(?,?,?,?,?,?,?,?,?)').run(def.projectId,def.id,def.revision,id,def.definitionHash,report.fingerprint,json,size,
    new Date(Math.max(Date.now(),Date.parse(def.createdAt))).toISOString());
}
