import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {realpathSync} from 'node:fs';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {
  CONNECTOR_REHEARSAL_CASES,CONNECTOR_REHEARSAL_SOURCE,type Project,type ConnectorFixture,type ConnectorProbe,
  type ConnectorRehearsalCase,type ConnectorSnapshot,type ConnectorSnapshotResult,type ConnectorSnapshotReceipt,type IngestBatch
} from '@datapilot/contracts';
import {LOCAL_ACTOR_ID as actor,LOCAL_WORKSPACE_ID as workspaceId} from '../../constants.js';
import {withTransaction} from '../../db/transaction.js';
import {AppError} from '../../errors.js';
import {identifier,invalid,object,stale} from '../etl/engine.js';
import type {AuditRepository} from '../audit/repository.js';
import type {AssetRepository} from '../assets/repository.js';
import type {AssetService} from '../assets/service.js';
import type {AssetStorage} from '../assets/storage.js';
import type {ProjectRepository} from '../projects/repository.js';
import type {ProjectService} from '../projects/service.js';
import {catalogue,confirmationMs,digest,fen,fixtureName,localProbe,maxRows,parseSample,sha,smallRead,syncReady} from './fixture.js';

const ns='connector-rehearsal-v1:',format='datapilot.connector-rehearsal.receipt.v1',metaFormat='datapilot.connector-rehearsal.batch.v1';
const logicalTable='合成回款快照',sourceName='只读预演 · MySQL 合成样例';
const hex=/^[a-f0-9]{64}$/;
const maxPreviews=24,maxRunningProbes=8;
const equals=(a:unknown,b:unknown)=>digest(a)===digest(b);
interface Deps {
  db:DatabaseSync;projects:ProjectRepository;projectService:ProjectService;assets:AssetService;
  repo:AssetRepository;storage:AssetStorage;audit:AuditRepository;bundleRoot:string;
}
type Draft={proofHash:string;expires:number;sourceHash:string};
type SourcePin={fixture:ConnectorFixture;rows:number;totalFen:string};
type Meta={format:typeof metaFormat;confirmationHash:string;projectId:string;batchId:string;localSourceId:string;source:SourcePin};
type Saved={project:Project;batch:IngestBatch;meta:Meta};
const notFound=()=>new AppError(404,'CONNECTOR_SNAPSHOT_NOT_FOUND','未找到本机预演快照。未使用其他项目替代。');

function pin(p:Extract<ConnectorProbe,{status:'ready'}>|Omit<Extract<ConnectorProbe,{status:'ready'}>,'confirmation'>):SourcePin {
  return {fixture:p.fixture,rows:p.readRows,totalFen:p.totalFen};
}
function sure(condition:unknown): asserts condition {if(!condition)throw Error('invalid synthetic snapshot evidence');}

export class ConnectorLab {
  private readonly pending=new Map<string,Draft>();
  private inFlight=0;
  constructor(private readonly d:Deps){}
  catalogue(){return catalogue();}

  async probe(input:unknown):Promise<ConnectorProbe>{
    const b=object(input,['sourceId','case']);
    if(b.sourceId!==CONNECTOR_REHEARSAL_SOURCE||!CONNECTOR_REHEARSAL_CASES.includes(b.case as ConnectorRehearsalCase))
      return invalid('只支持内置合成源和固定预演情景。');
    if(this.inFlight>=maxRunningProbes)throw new AppError(409,'CONFLICT','合成预演正忙，请等本轮结束。');
    this.inFlight++;
    try{
      const read=await localProbe(this.d.bundleRoot,b.case as ConnectorRehearsalCase);
      if(read.probe.status!=='ready')return read.probe;
      const now=Date.now();
      for(const [id,p] of this.pending)if(p.expires<=now)this.pending.delete(id);
      if(this.pending.size>=maxPreviews)this.pending.delete(this.pending.keys().next().value!);
      const id=randomUUID(),fingerprint=randomBytes(32).toString('hex'),expires=now+confirmationMs;
      this.pending.set(id,{proofHash:sha(fingerprint),expires,sourceHash:digest(pin(read.probe))});
      return {...read.probe,confirmation:{id,fingerprint,expiresAt:new Date(expires).toISOString()}};
    }finally{this.inFlight--;}
  }

  private reserved(project:Project,id:string):Saved {
    const {d}=this,batch=d.assets.getBatch(project.id,id),m=batch.request.connectorRehearsal as Meta|undefined;
    const s=d.repo.findDataSource(project.id,batch.sourceId);
    if(!m||m.format!==metaFormat||m.projectId!==project.id||m.batchId!==id||
      m.localSourceId!==batch.sourceId||!hex.test(m.confirmationHash)||
      !equals(m.source?.fixture,catalogue().fixture)||m.source.rows!==m.source.fixture.expectedRows||
      !/^[0-9]{1,20}$/.test(m.source.totalFen)||!s||s.kind!=='local_file'||
      project.directoryName!=='project-'+project.id||project.restoredFromBackupId!==null)
      return stale('快照保存点与固定合成范围不符，未重复导入。');
    return {project,batch,meta:m};
  }

  /** The T2 version can commit just before an outer step is interrupted. Read it back, not the
   * batch's status bit alone; verify frozen original bytes AND the canonical rows and their coordinates. */
  private actual({project,batch,meta}:Saved):ConnectorSnapshot{
    const {d}=this,p=project.id,id=batch.id,base={id,projectId:p};
    const versions=d.db.prepare('SELECT id FROM asset_versions WHERE project_id=? AND source_batch_id=? LIMIT 2')
      .all(p,id);
    if(!versions.length)return {...base,status:batch.status==='completed'?'inconsistent':
      batch.status==='cancelled'||batch.status==='failed'?'failed':'interrupted',receipt:null};
    if(versions.length!==1)return {...base,status:'inconsistent',receipt:null};
    try {
      const v=d.repo.findVersion(p,identifier(versions[0]!.id));
      sure(v&&v.status==='sealed'&&v.sourceBatchId===id&&v.versionNumber===1&&v.parentId===null&&v.sealedAt&&
        v.coverage.scannedRows===meta.source.rows&&!v.coverage.rejectedRows&&!v.coverage.missingParts&&
        v.coverage.declaredParts===1&&v.coverage.acceptedParts===1&&!v.coverage.unreadRanges.length);
      const asset=d.repo.findAsset(p,v.assetId);
      sure(asset?.source_id===batch.sourceId);
      const parts=d.repo.listParts(v.id),part=parts[0],fixture=meta.source.fixture;
      sure(parts.length===1&&part&&part.ordinal===0&&part.partitionKey==='1'&&part.format==='csv'&&part.status==='accepted'&&
        part.sourceName===fixtureName&&part.sha256===fixture.bytesSha256&&part.sizeBytes===fixture.byteLength&&
        part.acceptedRows===meta.source.rows&&!part.rejectedRows&&part.rowCount===meta.source.rows&&
        part.sourceRef==='original/'+fixture.bytesSha256+'.csv');
      // Windows TEMP can use an 8.3 alias. Normalize the workspace parent, not any project subpath.
      const parent=realpathSync.native(path.dirname(d.storage.projectRoot(project.directoryName)));
      const bytes=smallRead(path.join(parent,project.directoryName,part.sourceRef));
      sure(sha(bytes)===fixture.bytesSha256&&bytes.length===fixture.byteLength);
      const source=parseSample(bytes),maps=d.repo.listMappings(v.id);
      sure(source.totalFen===meta.source.totalFen&&maps.length===fixture.columns.length&&
        maps.every((m,i)=>m.sourceOrdinal===i&&m.sourceColumn===fixture.columns[i]?.key)&&
        source.rows.length===meta.source.rows);
      const expectedKeys=maps.map(m=>m.stableKey);
      sure(new Set(expectedKeys).size===expectedKeys.length);
      // The normal local importer may normalize decimal spelling, not fractional value.
      const a=d.assets.preview(p,v.assetId,v.id,0,maxRows);
      sure(a.total===meta.source.rows&&a.items.length===a.total&&!a.hasMore);
      const serialized:string[]=[];
      for(const [i,row] of a.items.entries()){
        const native=source.rows[i]!;
        sure(row.recordNumber===i+1&&row.partOrdinal===0&&row.sourceRow===native.line&&
          Object.keys(row.parseErrors).length===0&&Object.keys(row.values).length===expectedKeys.length&&
          Object.keys(row.values).every((k,j)=>k===expectedKeys[j]));
        sure(expectedKeys.every((k,j)=>j===1?fen(row.values[k]!)===fen(native.cells[j]!):row.values[k]===native.cells[j]));
        serialized.push(JSON.stringify({r:row.values,e:null})+'\n');
      }
      sure(sha(serialized.join(''))===v.contentHash);
      const body:Omit<ConnectorSnapshotReceipt,'receiptSha256'>={format,id,mode:'synthetic-read-only',
        fixture,totalFen:source.totalFen,projectId:p,localSourceId:batch.sourceId,batchId:id,assetId:v.assetId,
        versionId:v.id,assetSchemaHash:v.schemaHash,contentHash:v.contentHash,rows:a.total,
        parts:[{ordinal:0,rows:part.acceptedRows,sha256:part.sha256,bytes:part.sizeBytes}],snapshotAt:v.sealedAt};
      return {...base,status:'saved',receipt:{...body,receiptSha256:digest(body)}};
    }catch{return {...base,status:'inconsistent',receipt:null};}
  }

  snapshot(value:unknown):ConnectorSnapshot{
    const id=identifier(value),project=this.d.projects.findByIdempotencyKey(ns+id);
    if(!project||!this.d.repo.findBatch(project.id,id))throw notFound();
    return this.actual(this.reserved(project,id));
  }
  recent():ConnectorSnapshot[]{
    // Name changes, local asset revisions and archived projects do not select a different source.
    const ids=this.d.db.prepare("SELECT b.id FROM ingest_batches b JOIN projects p ON p.id=b.project_id AND p.idempotency_key=?||b.id WHERE json_extract(b.request,'$.connectorRehearsal.format')=? ORDER BY b.created_at DESC,b.id DESC LIMIT 6").all(ns,metaFormat);
    return ids.map(({id})=>this.snapshot(id));
  }

  save(input:unknown):ConnectorSnapshotResult{
    const {d}=this,b=object(input,['id','fingerprint','confirm']),id=identifier(b.id);
    if(b.confirm!==true||typeof b.fingerprint!=='string'||!hex.test(b.fingerprint))return invalid('先完成只读预演，再明确确认只封存到新合成项目。');
    const proof=sha(b.fingerprint),matches=(expected:string)=>timingSafeEqual(Buffer.from(proof,'hex'),Buffer.from(expected,'hex'));
    const existing=d.projects.findByIdempotencyKey(ns+id);
    if(existing){
      if(!d.repo.findBatch(existing.id,id))return stale('存在未完成的保存点，未重复创建或覆盖项目。请重新预演。');
      const saved=this.reserved(existing,id);
      if(!matches(saved.meta.confirmationHash))throw new AppError(409,'IDEMPOTENCY_KEY_REUSED','该快照编号不属于这次确认。');
      return {snapshot:this.actual(saved),replayed:true};
    }
    const draft=this.pending.get(id);
    if(!draft||draft.expires<=Date.now()||!matches(draft.proofHash))return stale('预演已过期或未确认，请重新只读预演。');
    const out=syncReady(d.bundleRoot);
    if(!out||draft.sourceHash!==digest(pin(out.probe)))return stale('合成源未完整通过复核或版本已变化；未新建项目。');
    // Reserve once, synchronously, before local import. No general client can supply these options.
    // Native file promotion is outside this transaction; replay reconciles against source_batch_id.
    const saved=withTransaction(d.db,()=>{
      const created=d.projectService.create({name:'连接预演 · '+id.slice(0,12),
        description:'本机合成的只读连接快照。未连接外部服务或恢复任何权限。',
        workspaceId,actorId:actor,idempotencyKey:ns+id});
      const project=created.project;
      if(created.replayed)return stale('该编号已被保留，未创建第二个项目。');
      const source=d.assets.createDataSource(project.id,{kind:'local_file',name:sourceName},actor);
      const meta:Meta={format:metaFormat,confirmationHash:proof,projectId:project.id,batchId:id,
        localSourceId:source.id,source:pin(out.probe)};
      const batch=d.assets.startBatch(project.id,source.id,{id,request:{connectorRehearsal:meta}});
      d.audit.append({projectId:project.id,actorId:actor,subject:'connector-rehearsal:'+id,action:'connector.rehearsal.confirm',
        outcome:'success',safeMetadata:{external:false,synthetic:true,fixture:meta.source.fixture.revision,sourceHash:draft.sourceHash}});
      return {project,batch,meta};
    });
    this.pending.delete(id);
    try{
      const staged=d.assets.uploadFile(saved.project.id,id,{name:fixtureName,relativePath:fixtureName,buffer:out.bytes});
      const g=staged.groups[0];
      sure(staged.groups.length===1&&g&&equals(g.header,saved.meta.source.fixture.columns.map(c=>c.key)));
      d.assets.commitBatch(saved.project.id,id,[{groupId:g.id,tableName:logicalTable,declaredParts:1,mode:'row_parts'}],actor,[g.id]);
    }catch {
      // Record only safe stage data. A committed or blocked boundary is inspected by actual(), not retried.
      d.audit.append({projectId:saved.project.id,actorId:actor,subject:'connector-rehearsal:'+id,
        action:'connector.rehearsal.import',outcome:'failure',safeMetadata:{synthetic:true}});
    }
    return {snapshot:this.snapshot(id),replayed:false};
  }
}
