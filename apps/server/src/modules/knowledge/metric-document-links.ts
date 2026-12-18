import { randomUUID } from 'node:crypto';
import type {
  DocumentRangePointer, LocalDocumentRange, MetricDocumentLink, MetricDocumentLinkResult, MetricDocumentTarget
} from '@datapilot/contracts';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { identifier, invalid, object, requireProject, stale } from '../etl/engine.js';
import type { EtlDeps } from '../etl/service.js';
import { findDefinition, isHash } from '../group-metrics/store.js';
import { inspectMetadata, type Binding } from '../metric-catalog/metadata.js';
import { ratioSource } from '../metric-catalog/service.js';
import { definition } from '../metric-registry/store.js';
import { findPairDefinition } from '../metrics/pair-archive.js';
import { findRatioDefinition } from '../pair-ratio/store.js';
import type { DocumentLibrary } from './documents-store.js';
import { parseDocumentRange } from './documents-text.js';

const MAX_LINKS=96;
const select=`SELECT id,kind,definition_id AS definitionId,definition_hash AS definitionHash,
  definition_revision AS revision,document_id AS documentId,document_revision AS documentRevision,
  document_sha256 AS sha256,from_line AS fromLine,to_line AS toLine,reason,created_at AS createdAt
  FROM metric_document_links WHERE project_id=? `;
const byMetric='AND kind=? AND definition_id=? AND definition_hash=? AND ifnull(definition_revision,0)=? ';
type Row=MetricDocumentTarget & {
  id:string;documentId:string;documentRevision:number;sha256:string;
  fromLine:number;toLine:number;reason:string;createdAt:string;
};
const key=(m:MetricDocumentTarget)=>[m.kind,m.definitionId,m.definitionHash,m.revision??0];
const pointer=(x:Row):DocumentRangePointer=>({
  id:x.documentId,revision:x.documentRevision,sha256:x.sha256,fromLine:x.fromLine,toLine:x.toLine
});

function target(raw:unknown):MetricDocumentTarget {
  const x=object(raw,['kind','definitionId','definitionHash','revision']);
  const {kind,definitionHash,revision}=x;
  if(kind!=='group'&&kind!=='pair'&&kind!=='ratio'&&kind!=='triple')invalid('仅可引用本项目原生的已存指标定义。');
  if(!isHash(definitionHash))invalid('需要完整的指标定义指纹。');
  if(kind==='group'||kind==='triple') {
    if(typeof revision!=='number'||!Number.isSafeInteger(revision)||revision<1||revision>1_000_000)
      invalid('指标版本号无效。');
    return {kind,definitionId:identifier(x.definitionId),definitionHash,revision};
  }
  if(revision!==null)invalid('固定双表定义没有可变版本号。');
  return {kind,definitionId:identifier(x.definitionId),definitionHash,revision};
}

/** Never replay a model, verify calculation or write an execution receipt on a
 * citation read. Native definition decoders recheck the immutable hash, and
 * the catalog metadata checks whether that exact version is still current. */
function metricReview(d:EtlDeps,p:string,m:MetricDocumentTarget):string|null {
  const id=m.definitionId;
  const verify=(hash:string)=>{if(m.definitionHash!==hash)stale('指标定义指纹不符，请重新选择指标。');};
  if(m.kind==='ratio') {
    const def=findRatioDefinition(d,p,id);
    verify(def.definitionHash);
    return ratioSource(d,p,def).reason;
  }
  const x:Binding=m.kind==='group'?{kind:m.kind,def:findDefinition(d.db,p,id,m.revision!)}:
    m.kind==='triple'?{kind:m.kind,def:definition(d.db,p,id,m.revision!)}:
    {kind:'pair',def:findPairDefinition(d,p,id)};
  verify(x.def.definitionHash);
  if(x.kind!=='pair') {
    const latest=x.kind==='group'?findDefinition(d.db,p,id):definition(d.db,p,id);
    if(latest.revision!==m.revision)return '该指标已有新版，引用仅指向原定义。';
  }
  const read=inspectMetadata(d,p,x);
  return read.source==='valid'?null:read.reason??'指标签认与输入状态需要复核。';
}

function documentReview(ref:LocalDocumentRange) {
  if(ref.document.state!=='active')return '文档已归档，引用保留在原版本。';
  if(ref.document.latest.revision!==ref.revision.revision)return '文档已有新版，引用仍指向原版本。';
  return null;
}

function present(lib:DocumentLibrary,p:string,metric:MetricDocumentTarget,review:string|null,row:Row,
    checked?:LocalDocumentRange):MetricDocumentLink {
  const document=pointer(row);
  const base={id:row.id,projectId:p,metric,document,reason:row.reason,createdAt:row.createdAt,usedForExecution:false as const};
  let ref:LocalDocumentRange;
  try {ref=checked??lib.range(p,document);}
  catch(e) {
    if(!(e instanceof AppError))throw e;
    return {...base,status:'missing',statusReason:'原文缺失或完整性校验未通过，未替换为同名文件或新版。'};
  }
  const why=[documentReview(ref),review].filter(Boolean).join(' ');
  return why?{...base,status:'review-needed',statusReason:why}:
    {...base,status:'current',statusReason:'引用版本与原文一致，仅供核对，不参与计算。'};
}

export function listMetricDocumentLinks(d:EtlDeps,lib:DocumentLibrary,p:string,raw:unknown):MetricDocumentLink[] {
  const m=target(raw);
  const read=()=>{
    const project=d.projects.findById(identifier(p));
    if(!project)throw new AppError(404,'PROJECT_NOT_FOUND','项目不存在。');
    if(project.id!==p||project.directoryName!=='project-'+p)stale('项目目录与标识不一致。');
    const issue=metricReview(d,p,m);
    const review=project.status==='active'?issue:'项目已归档，只读保留原引用。';
    const rows=d.db.prepare(select+byMetric+'ORDER BY created_at DESC,id LIMIT ?')
      .all(p,...key(m),MAX_LINKS+1) as unknown as Row[];
    if(rows.length>MAX_LINKS)stale('当前指标的引用数量异常，已停止读取。');
    return rows.map(row=>present(lib,p,m,review,row));
  };
  return d.db.isTransaction?read():withReadTransaction(d.db,read);
}

export function createMetricDocumentLink(d:EtlDeps,lib:DocumentLibrary,p:string,raw:unknown):MetricDocumentLinkResult {
  const b=object(raw,['metric','document','reason','confirm','requestId']);
  if(b.confirm!==true)invalid('请先核对指标与原文行号，再明确确认关联。');
  const m=target(b.metric),doc=parseDocumentRange(b.document),request=identifier(b.requestId);
  if(typeof b.reason!=='string'||!b.reason.trim()||b.reason.length>240||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(b.reason)||Buffer.from(b.reason).toString()!==b.reason)
    invalid('请填写 1 至 240 字的单行关联原因。');
  const reason=b.reason.trim();
  return withTransaction(d.db,()=>{
    requireProject(d,p);
    const review=metricReview(d,p,m);
    const previous=d.db.prepare(select+'AND request_id=?').get(p,request) as unknown as Row|undefined;
    if(previous) {
      if(key(previous).some((v,i)=>v!==key(m)[i])||previous.reason!==reason||
        JSON.stringify(pointer(previous))!==JSON.stringify(doc))stale('该请求已使用，不能更换指标、原文或原因。');
      return {link:present(lib,p,m,review,previous),created:false,replayed:true};
    }
    // The annex is immutable per version; a later upload or archive changes
    // review status only. No annex write or current-version retargeting here.
    const ref=lib.range(p,doc),outdated=documentReview(ref);
    if(outdated)stale('文档状态已变化，请选择当前未归档版本，重新核对原文。');
    if(!ref.lines.some(line=>line.text.trim()))invalid('不能把空白行作为指标依据。');
    const existing=d.db.prepare(select+byMetric+'LIMIT ?').all(p,...key(m),MAX_LINKS) as unknown as Row[];
    if(existing.some(row=>row.documentId===doc.id&&row.documentRevision===doc.revision&&
      row.fromLine===doc.fromLine&&row.toLine===doc.toLine))stale('此指标版本已关联这一原文范围，请查看原引用。');
    if(existing.length>=MAX_LINKS)stale('每个指标版本最多保留 96 条关联。');
    const id=randomUUID(),createdAt=new Date().toISOString(),action='knowledge.metric-document.link';
    const meta={linkId:id,definitionId:m.definitionId,kind:m.kind,documentId:doc.id,documentRevision:doc.revision};
    const audit=d.audit.append({projectId:p,actorId:LOCAL_ACTOR_ID,subject:'metric-document:'+id,
      action,outcome:'success',safeMetadata:meta});
    d.events.append({projectId:p,type:action,taskId:null,safePayload:meta});
    d.db.prepare(`INSERT INTO metric_document_links(project_id,id,request_id,audit_id,kind,definition_id,
      definition_hash,definition_revision,document_id,document_revision,document_sha256,from_line,to_line,reason,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(p,id,request,audit.id,m.kind,m.definitionId,m.definitionHash,m.revision,
        doc.id,doc.revision,doc.sha256,doc.fromLine,doc.toLine,reason,createdAt);
    const row={id,...m,documentId:doc.id,documentRevision:doc.revision,sha256:doc.sha256,
      fromLine:doc.fromLine,toLine:doc.toLine,reason,createdAt};
    return {link:present(lib,p,m,review,row,ref),created:true,replayed:false};
  });
}
