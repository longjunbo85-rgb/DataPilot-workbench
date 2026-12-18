import { randomUUID } from 'node:crypto';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { identifier, invalid, object, requireProject, sha, stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { assertArtifactDraft, logArtifactDerivation } from '../projects/metric-artifacts.js';
import { artifactId } from '../projects/metric-artifact-format.js';
import { parseGroupMetricQuery, verifyGroupMetric } from '../metrics/group.js';
import {
  addDefinition, DEFINITIONS_MAX, findDefinition, groupHistory, isHash, listGroups, openGroupReceipt,
  REQUESTS_MAX, REVISION_MAX, saveGroupReceipt, validProof
} from './store.js';

type Action='save'|'execute';
type Intent={requestId:string;action:Action;hash:string};
type Prior={id:string;revision:number;receiptId:string|null;action:Action;hash:string};
type Deps=EtlDeps;
function nameText(x:unknown,max:number,label:string):string {
  if(typeof x!=='string'||!x.trim()||x.length>max||/[\u0000-\u001f\u007f]/.test(x)||Buffer.from(x).toString()!==x)
    invalid(label+'必填，最多 '+max+' 个字符');
  return x.trim();
}
function hash(x:unknown) {if(!isHash(x)) invalid('缺少有效的指标指纹，请重新核验'); return x;}
function rev(x:unknown,min=1) {
  if(typeof x!=='number'||!Number.isInteger(x)||x<min||x>REVISION_MAX) invalid('指标修订号不正确');
  return x;
}
function revisionChanged():never {
  throw new AppError(409,'REVISION_CONFLICT','指标定义已修订，请从已存指标重新打开最新版本');
}
function readable(d:Deps,p:string) {
  if(!d.projects.findById(identifier(p))) throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在');
}
function intent(action:Action,x:unknown,payload:object):Intent {
  return {requestId:identifier(x),action,hash:sha(JSON.stringify({action,payload}))};
}
function prior(d:Deps,p:string,r:Intent) {
  const row=d.db.prepare('SELECT definition_id AS id,revision,receipt_id AS receiptId,action,request_hash AS hash '+
    'FROM group_metric_requests WHERE project_id=? AND request_id=?').get(p,r.requestId) as unknown as Prior|undefined;
  if(row&&(row.action!==r.action||row.hash!==r.hash)) stale('请求标识已用于其他操作');
  return row;
}
function commitIntent(d:Deps,p:string,id:string,revision:number,receipt:string|null,r:Intent) {
  if(Number(d.db.prepare('SELECT count(*) AS n FROM group_metric_requests WHERE project_id=?').get(p)?.n??0)>=REQUESTS_MAX)
    throw new AppError(422,'VALIDATION_FAILED','分组指标操作已达本项目限额');
  d.db.prepare('INSERT INTO group_metric_requests (project_id,request_id,action,request_hash,definition_id,revision,receipt_id) VALUES(?,?,?,?,?,?,?)')
    .run(p,r.requestId,r.action,r.hash,id,revision,receipt);
  const action='metric.group.'+r.action,meta={definitionId:id,revision,receiptId:receipt};
  d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:'group-metric:'+id,action,outcome:'success',safeMetadata:meta});
  d.events.append({projectId:p,taskId:null,type:action,safePayload:meta});
}
export function save(d:Deps,p:string,body:unknown) {
  const b=object(body,['name','meaning','requestId','definitionId','expectedRevision','expectedDefinitionHash','query','expectedFingerprint','historyId']);
  const name=nameText(b.name,80,'指标名称'),meaning=nameText(b.meaning,240,'业务含义'),query=parseGroupMetricQuery(b.query);
  const expectedFingerprint=hash(b.expectedFingerprint),expectedRevision=rev(b.expectedRevision,0);
  const id=b.definitionId===null?null:identifier(b.definitionId);
  const expectedDefinitionHash=b.expectedDefinitionHash===null?null:hash(b.expectedDefinitionHash);
  if((id===null)!==(expectedRevision===0)||(id===null)!==(expectedDefinitionHash===null)||expectedRevision>=REVISION_MAX)
    invalid('请用最新定义开始修订；每个分组指标上限 50 版');
  const historyId=b.historyId===undefined?null:artifactId(b.historyId);
  if(historyId&&id)invalid('从历史只能创建新的分组定义，不能覆写既有定义');
  const r=intent('save',b.requestId,{id,name,meaning,expectedDefinitionHash,expectedRevision,query,expectedFingerprint,...(historyId?{historyId}:{})});
  return withTransaction(d.db,()=>{
    requireProject(d,p);
    const previous=prior(d,p,r);
    if(previous) return {definition:findDefinition(d.db,p,previous.id,previous.revision),created:false,replayed:true};
    if(id){
      const current=findDefinition(d.db,p,id);
      if(current.revision!==expectedRevision||current.definitionHash!==expectedDefinitionHash) revisionChanged();
      if(current.name===name&&current.meaning===meaning&&current.expectedFingerprint===expectedFingerprint)
        stale('当前定义未变，无需生成新版。可直接复算已存指标');
    } else if(Number(d.db.prepare('SELECT count(*) AS n FROM group_metric_definitions WHERE project_id=? AND revision=1')
      .get(p)?.n??0)>=DEFINITIONS_MAX) throw new AppError(422,'VALIDATION_FAILED','本项目最多保存 250 个分组指标');
    if(historyId)assertArtifactDraft(d,p,historyId,'group',query);
    const proof=verifyGroupMetric(d,p,query);
    if(proof.fingerprint!==expectedFingerprint||!proof.verified) stale('试算或其依据已经变化，请重新核验再保存');
    if(proof.source.bindings.some(v=>!v.knowledgeId)) stale('保存定义前，必须签认分组列及其他使用的字段');
    const definition=addDefinition(d.db,{id:id??randomUUID(),projectId:p,revision:expectedRevision+1,
      name,meaning,query,source:proof.source,expectedFingerprint,createdAt:new Date().toISOString()});
    if(historyId)logArtifactDerivation(d,p,historyId,definition);
    commitIntent(d,p,definition.id,definition.revision,null,r);
    return {definition,created:true,replayed:false};
  });
}
export function execute(d:Deps,p:string,id:string,body:unknown) {
  const b=object(body,['requestId','revision','definitionHash']);
  const revision=rev(b.revision),definitionHash=hash(b.definitionHash);
  const r=intent('execute',b.requestId,{id:identifier(id),revision,definitionHash});
  return withTransaction(d.db,()=>{
    requireProject(d,p);
    const previous=prior(d,p,r),def=findDefinition(d.db,p,id);
    if(def.revision!==revision||def.definitionHash!==definitionHash) revisionChanged();
    const proof=verifyGroupMetric(d,p,def.query);
    if(proof.fingerprint!==def.expectedFingerprint||!proof.verified) stale('原输入或签认口径已变化。按新口径试算并修订后再执行');
    validProof(def,proof);
    if(previous){
      if(previous.id!==id||previous.revision!==revision||!previous.receiptId) stale('重放请求与原回执不一致');
      return {receipt:openGroupReceipt(d.db,p,id,previous.receiptId),created:false,replayed:true};
    }
    const recorded=d.db.prepare('SELECT id FROM group_metric_receipts WHERE project_id=? AND definition_id=? AND revision=?').get(p,id,revision);
    const receiptId=recorded?String(recorded.id):randomUUID();
    if(!recorded) saveGroupReceipt(d.db,def,receiptId,proof);
    const receipt=openGroupReceipt(d.db,p,id,receiptId);
    commitIntent(d,p,id,revision,receiptId,r);
    return {receipt,created:!recorded,replayed:false};
  });
}
export function listOrOpen(d:Deps,p:string,query:unknown,id?:string) {
  return withReadTransaction(d.db,()=>{
    readable(d,p);
    if(id){object(query,[]);return groupHistory(d.db,p,identifier(id));}
    const {offset='0'}=object(query,['offset']);
    return listGroups(d.db,p,offset);
  });
}
export function receipt(d:Deps,p:string,id:string,rid:string) {
  return withReadTransaction(d.db,()=>{
    readable(d,p);
    return {receipt:openGroupReceipt(d.db,p,identifier(id),identifier(rid)),snapshotOnly:true as const};
  });
}
