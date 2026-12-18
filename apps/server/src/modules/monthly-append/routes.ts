import type {FastifyInstance,FastifyRequest,FastifyReply} from 'fastify';
import {stableKeyFor} from '@datapilot/ingest';
import {LOCAL_ACTOR_ID} from '../../constants.js';
import {withReadTransaction,withTransaction} from '../../db/transaction.js';
import {AppError} from '../../errors.js';
import {success} from '../../http/envelope.js';
import {identifier,object,requireProject,sha,stale,type EngineDeps} from '../etl/engine.js';
import {Publication} from '../etl/publish.js';
import {inputs,type Pin} from './source.js';
import {previewAppend,suggestAppend,type AppendSpec,type Field} from './engine.js';

const base='/api/v1/projects/:projectId/monthly-append/';
const kind='monthly-append.v1';
const hashRe=/^[a-f0-9]{64}$/;
const invalid=(msg:string):never=>{throw new AppError(422,'VALIDATION_FAILED',msg);};
const gone=():never=>{throw new AppError(404,'ASSET_VERSION_NOT_FOUND','当前项目中没有这份已确认的追加回执。');};
function pins(value:unknown):Pin[]{
  if(!Array.isArray(value)||value.length<2||value.length>8)return invalid('请选择 2 至 8 张独立月报。');
  const result=value.map(x=>{const a=object(x,['assetId','versionId']);return {assetId:identifier(a.assetId),versionId:identifier(a.versionId)};});
  if(new Set(result.map(a=>a.assetId)).size!==result.length||new Set(result.map(a=>a.versionId)).size!==result.length)return invalid('同一张表或同一版本不能重复选择。');return result;
}
function fields(value:unknown):Field[]{
  if(!Array.isArray(value)||!value.length||value.length>32)return invalid('请明确 1 至 32 个输出字段。');
  const fs=value.map(item=>{const f=object(item,['name','kind','required']);
    if(typeof f.name!=='string'||!f.name.trim()||f.name!==f.name.trim()||f.name.length>200||!['amount','text'].includes(String(f.kind))||typeof f.required!=='boolean')return invalid('字段约定不完整。');
    return {name:f.name,kind:f.kind as Field['kind'],required:f.required};});
  if(new Set(fs.map(f=>stableKeyFor(f.name))).size!==fs.length)return invalid('字段在生成资产时存在同名，请修改字段名。');
  return fs;
}
function spec(value:unknown,ps:Pin[]):AppendSpec{
  const b=object(value,['fields','mappings','reviewedDrift','confirmedMixedUnits','expectedSchemas']);
  const fs=fields(b.fields);
  if(!Array.isArray(b.mappings)||b.mappings.length!==ps.length)return invalid('请逐表确认字段和单位映射。');
  const ms=b.mappings.map(i=>{const m=object(i,['assetId','versionId','columns','amountUnit','excludeReason']);
    if(!Array.isArray(m.columns)||m.columns.length!==fs.length||m.columns.some(c=>c!==null&&(!Number.isInteger(c)||c<0||c>=64))||
       (m.excludeReason!==undefined&&(typeof m.excludeReason!=='string'||!m.excludeReason.trim()||m.excludeReason.length>200))||
       ![null,'元','万元'].includes(m.amountUnit as string))return invalid('请检查映射、金额单位与排除原因。');
    const pin={assetId:identifier(m.assetId),versionId:identifier(m.versionId)};
    if(!ps.some(a=>a.assetId===pin.assetId&&a.versionId===pin.versionId))return invalid('映射不属于本次选择的输入版本。');
    return {...pin,columns:m.columns as (number|null)[],amountUnit:m.amountUnit as '元'|'万元'|null,...(m.excludeReason!==undefined?{excludeReason:m.excludeReason as string}:{})};
  });
  if(new Set(ms.map(m=>m.assetId)).size!==ps.length)return invalid('月份映射不能重复。');
  for(const k of ['confirmedMixedUnits','reviewedDrift'])if(b[k]!==undefined&&typeof b[k]!=='boolean')return invalid('确认项必须为布尔值。');
  const result:AppendSpec={fields:fs,mappings:ms,confirmedMixedUnits:b.confirmedMixedUnits===true,reviewedDrift:b.reviewedDrift===true};
  if(b.expectedSchemas!==undefined){const s=object(b.expectedSchemas,ps.map(p=>p.assetId));result.expectedSchemas=Object.fromEntries(ps.map(p=>{
    const h=s[p.assetId];if(typeof h!=='string'||!hashRe.test(h))return invalid('历史模板必须包含各月份的完整结构指纹。');return [p.assetId,h];}));}
  return result;
}
function readBody(raw:unknown,confirm:boolean){
  const b=object(raw,['inputs','outputName','spec',...(confirm?['requestId','confirm','stamp']:[])]);
  const ps=pins(b.inputs);
  if(typeof b.outputName!=='string'||!b.outputName.trim()||b.outputName.length>120||/[\u0000-\u001f\u007f]/u.test(b.outputName))return invalid('请指定 1 至 120 个字符的输出表名。');
  return {inputs:ps,outputName:b.outputName.trim(),spec:spec(b.spec,ps)};
}
type Body=ReturnType<typeof readBody>;
function inspect(d:EngineDeps,p:string,b:Body){
  const {data,bindings}=inputs(d,p,b.inputs,b.spec),result=previewAppend(data,b.spec);
  if(result.rows.some(r=>r.status==='included' && r.values?.every(value=>!(value??'').trim())))return invalid('映射会生成完全空白的输出行，现有资产会将其跳过。请增加可保留该行的原始字段后重新预览。');
  const stamp=sha(JSON.stringify([kind,p,bindings,b,result.fingerprint]));
  return {...result,stamp,outputName:b.outputName,appliedMapping:b.spec};
}
type Preview=ReturnType<typeof inspect>;
type Receipt={assetId:string;versionId:string;outputName:string;receiptId:string;stamp:string;summary:Preview['summary'];replayed:boolean};
type Stored={requestHash:string;inputs:Pin[];receipt:Receipt;preview:Preview};
function receiptId(p:string,key:string){const h=sha(kind+':'+p+':'+identifier(key));return h.slice(0,8)+'-'+h.slice(8,12)+'-5'+h.slice(13,16)+'-a'+h.slice(17,20)+'-'+h.slice(20,32);}
function readSaved(d:EngineDeps,p:string,id:string):Stored|null{
  requireProject(d,p);
  const record=d.db.prepare('SELECT uri,sha256,size_bytes FROM evidence_records WHERE project_id=? AND id=? AND stage=? AND kind=?').get(p,identifier(id),'P04',kind);
  if(!record)return null;
  const batchId=identifier(record.uri);
  const doc=d.db.prepare("SELECT json_extract(summary,'$.monthlyAppend') AS serialized FROM ingest_batches WHERE id=? AND project_id=? AND status='completed'").get(batchId,p)?.serialized;
  if(typeof doc!=='string'||Buffer.byteLength(doc)!==record.size_bytes||sha(doc)!==record.sha256)return stale('追加回执校验失败，不显示不完整的数据。');
  const saved=JSON.parse(doc) as Stored;
  if(saved.receipt.receiptId!==id||saved.receipt.stamp!==saved.preview.stamp)return stale('追加回执关联不一致。');
  const sources=d.assets.listDataSources(p);const allowed=new Set(sources.filter(s=>s.projectId===p&&s.status==='enabled').map(s=>s.id));
  for(const a of [...saved.inputs,saved.receipt]){
    const v=d.db.prepare('SELECT a.source_id,v.source_batch_id,b.source_id AS import_source FROM asset_versions v JOIN assets a ON a.id=v.asset_id AND a.project_id=v.project_id JOIN ingest_batches b ON b.project_id=v.project_id AND b.id=v.source_batch_id WHERE v.project_id=? AND v.id=? AND a.id=?').get(p,a.versionId,a.assetId);
    if(!v||!allowed.has(String(v.source_id))||!allowed.has(String(v.import_source))||(a===saved.receipt&&v.source_batch_id!==batchId))return stale('来源或产物未获当前项目授权，不能读取历史回执。');
  }
  return saved;
}
/** Open an existing P04 receipt only, never reruns/creates an append. Authorization is shared with its normal viewer. */
export function monthlyTrace(d:EngineDeps,p:string,version:string) {
  const row=d.db.prepare("SELECT e.id FROM asset_versions v JOIN evidence_records e ON e.project_id=v.project_id AND e.uri=v.source_batch_id WHERE v.project_id=? AND v.id=? AND e.stage='P04' AND e.kind=?").get(p,version,kind);
  if(!row)return null;
  const saved=readSaved(d,p,String(row.id)); if(!saved||saved.receipt.versionId!==version)return stale('追加回执与输出版本不符。');
  return {inputs:saved.inputs,sourceStamp:saved.receipt.stamp,rows:saved.preview.rows};
}
async function guard(req:FastifyRequest,reply:FastifyReply){
  reply.header('Cache-Control','no-store').header('Cross-Origin-Resource-Policy','same-origin');
  const origin=req.headers.origin;
  if((req.headers['sec-fetch-site']!==undefined&&req.headers['sec-fetch-site']!=='same-origin')||
     (origin!==undefined&&origin!=='http://'+req.headers.host&&origin!=='https://'+req.headers.host))throw new AppError(403,'FORBIDDEN','仅限同源工作台。');
  object(req.query,[]);
  if(req.method==='POST'&&req.headers['content-type']?.split(';')[0]?.trim()!=='application/json')return invalid('仅接受 JSON 命令。');
}
type Params={projectId:string;receiptId:string;versionId:string};
export function registerMonthlyAppendRoutes(app:FastifyInstance,d:EngineDeps){
  const options={bodyLimit:128*1024,preValidation:guard};
  app.post<{Params:Params}>(base+'suggest',options,async(req)=>{
    const p=req.params.projectId,b=object(req.body,['inputs','fields']),ps=pins(b.inputs),fs=b.fields===undefined?undefined:fields(b.fields);
    return success(withReadTransaction(d.db,()=>suggestAppend(inputs(d,p,ps).data,fs)),req.id);
  });
  app.post<{Params:Params}>(base+'preview',options,async req=>{
    const b=readBody(req.body,false);return success(withReadTransaction(d.db,()=>inspect(d,req.params.projectId,b)),req.id);
  });
  app.post<{Params:Params}>(base+'confirm',options,async req=>{
    const p=req.params.projectId,b=readBody(req.body,true),r=req.body as Record<string,unknown>;
    if(r.confirm!==true||typeof r.stamp!=='string'||!hashRe.test(r.stamp))return invalid('请先预览，然后明确确认生成新的资产版本。');
    const stamp=r.stamp,id=receiptId(p,identifier(r.requestId)),requestHash=sha(JSON.stringify([p,b,stamp]));
    let publisher:Publication|undefined;
    try{
      const result=withTransaction(d.db,()=>{
        const prior=readSaved(d,p,id);
        if(prior){if(prior.requestHash!==requestHash)return stale('同一个请求编号不能用于不同的预览或输出。');return {...prior.receipt,replayed:true};}
        const preview=inspect(d,p,b);if(stamp!==preview.stamp)return stale('表格、来源权限、映射或版本已变更，请重新预览。');
        if(!preview.summary.included)return invalid('没有可纳入的数据行，未创建空结果。');
        if(d.db.prepare('SELECT 1 FROM assets WHERE project_id=? AND name=?').get(p,b.outputName))return stale('该项目已有同名资产；不会覆盖，请更改输出名称并重新预览。');
        const cols=b.spec.fields.map(f=>f.name);
        const rows=preview.rows.filter(r=>r.status==='included').sort((x,y)=>x.outputRow!-y.outputRow!).map((r,i)=>{
          if(r.outputRow!==i+1||!r.values||r.values.length!==cols.length)return stale('输出行号与映射不一致。');return r.values.map(v=>v??'');});
        if(rows.length!==preview.summary.included)return stale('输出行数与全量预览不一致。');
        publisher=new Publication(d,p);const artifact=publisher.publishCsv(b.outputName,cols,rows,'monthly_output_'+id+'_sheet.csv');
        // Native asset, independent full read-back against every mapped value, including repeated values.
        let n=0;const ks=cols.map(stableKeyFor);
        d.assets.iterateVersionRows(p,artifact.entry.versionId,row=>{
          const expected=rows[n++];if(!expected||row.n!==n||Object.keys(row.r).length!==ks.length||ks.some((k,i)=>row.r[k]!==expected[i]))return stale('写入后逐行回读不一致，已撤销此次生成。');
        });
        if(n!==rows.length||inspect(d,p,b).stamp!==stamp)return stale('来源在核验过程中发生变化，未发布。');
        const receipt:Receipt={assetId:artifact.entry.assetId,versionId:artifact.entry.versionId,outputName:b.outputName,receiptId:id,stamp,summary:preview.summary,replayed:false};
        const doc=JSON.stringify({requestHash,inputs:b.inputs,receipt,preview} satisfies Stored);
        // Only the just-created output batch carries the complete versioned snapshot. No schema changes.
        if(d.db.prepare("UPDATE ingest_batches SET summary=json_set(summary,'$.monthlyAppend',?) WHERE project_id=? AND id=? AND status='completed' AND json_type(summary,'$.monthlyAppend') IS NULL").run(doc,p,artifact.batchId).changes!==1) return stale('输出回执无法写入，已撤销。');
        d.db.prepare('INSERT INTO evidence_records(id,project_id,stage,kind,uri,sha256,size_bytes,redaction,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,p,'P04',kind,artifact.batchId,sha(doc),Buffer.byteLength(doc),'none',LOCAL_ACTOR_ID,new Date().toISOString());
        return receipt;
      });
      return success(result,req.id);
    }catch(e){
      // Another writer could have reused the generated content after the outer ROLLBACK.
      // Check DB references and compensate only our operation-owned paths under a fresh write lock.
      if(publisher){const own=publisher;withTransaction(d.db,()=>own.rollback());}throw e;
    }
  });
  app.get<{Params:Params}>(base+'latest',{preValidation:guard},async req=>{
    const p=req.params.projectId;return success(withReadTransaction(d.db,()=>{requireProject(d,p);
      const row=d.db.prepare('SELECT id FROM evidence_records WHERE project_id=? AND stage=? AND kind=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(p,'P04',kind);
      return {result:row?readSaved(d,p,String(row.id))?.receipt??null:null};}),req.id);
  });
  app.get<{Params:Params}>(base+'results/:receiptId',{preValidation:guard},async req=>{
    const saved=withReadTransaction(d.db,()=>readSaved(d,req.params.projectId,req.params.receiptId))??gone();
    return success({receipt:saved.receipt,preview:saved.preview},req.id);
  });
  app.get<{Params:Params}>(base+'by-version/:versionId',{preValidation:guard},async req=>{
    const p=req.params.projectId,v=identifier(req.params.versionId);
    return success(withReadTransaction(d.db,()=>{
      requireProject(d,p);
      const row=d.db.prepare('SELECT e.id FROM asset_versions v JOIN evidence_records e ON e.project_id=v.project_id AND e.uri=v.source_batch_id WHERE v.project_id=? AND v.id=? AND e.stage=? AND e.kind=?').get(p,v,'P04',kind);
      const saved=row&&readSaved(d,p,String(row.id));if(!saved||saved.receipt.versionId!==v)return gone();
      return {receipt:saved.receipt,preview:saved.preview};
    }),req.id);
  });
}
