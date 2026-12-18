import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { stableKeyFor } from '@datapilot/ingest';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { AppError } from '../../errors.js';
import { asCsv, identifier, makePlan, requireProject, safeDirs, scan, sha, stale,
  type EngineDeps, type Output, type Plan } from './engine.js';

const outputScope = 'datapilot:etl:local:v1';

function outputSource(d: EngineDeps, projectId: string) {
  const sources = d.assets.listDataSources(projectId);
  const current = sources.find(s=>s.kind==='local_file' && s.scope===outputScope);
  if (current) {
    if (current.status !== 'enabled') stale('加工产物数据源已停用，请先启用');
    return current;
  }
  const base = '本地加工产物';
  const name = sources.some(s=>s.name===base) ? base+'_'+randomUUID().slice(0,8) : base;
  return d.assets.createDataSource(projectId,{kind:'local_file',name,scope:outputScope},LOCAL_ACTOR_ID);
}

/** The asset service owns its normal staging lifecycle. If a later write
 * fails, we also unwind the files created by this specific rolled-back run.
 * Never remove a pre-existing, shared, referenced or changed object. */
export class Publication {
  private batchId?: string;
  private versionId?: string;
  private newObject?: {digest:string;length:number};
  private readonly dir:string;

  constructor(private readonly d:EngineDeps,private readonly projectId:string) {
    this.dir = requireProject(d,projectId).directoryName;
  }

  rollback() {
    const {d,projectId,dir,batchId,versionId,newObject} = this;
    if (!batchId) return;
    safeDirs(d.storage,dir);
    if (d.db.prepare('SELECT 1 FROM ingest_batches WHERE id=?').get(batchId)) return;
    d.storage.removeBatchStaging(dir,identifier(batchId));
    if (versionId && !d.db.prepare('SELECT 1 FROM asset_versions WHERE id=?').get(versionId)) {
      d.storage.removeDerived(dir,identifier(versionId));
    }
    if (!newObject) return;
    const {digest,length} = newObject;
    const referenced = d.db.prepare(
      'SELECT 1 FROM project_objects WHERE project_id=? AND sha256=? '+
      'UNION ALL SELECT 1 FROM physical_parts WHERE project_id=? AND sha256=? LIMIT 1'
    ).get(projectId,digest,projectId,digest);
    if (referenced) return;
    const file = d.storage.resolve(dir,d.storage.originalRelativePath(digest,'csv'));
    const stat = lstatSync(file,{throwIfNoEntry:false});
    if (stat?.isFile() && !stat.isSymbolicLink() && stat.size===length && sha(readFileSync(file))===digest) {
      unlinkSync(file);
    }
  }

  /** Native new-asset publishing primitive; the caller owns the outer transaction and calls rollback on failure. */
  publishCsv(assetName:string,columns:string[],rows:string[][],fileName='etl_output_1.csv') {
    const {d,projectId,dir}=this;
    const mismatch=(stage:string):never=>{throw new AppError(409,'CONFLICT','产物回读与预览不一致（'+stage+'），已撤销本次发布');};
    if(!d.db.isTransaction) return mismatch('工作区');
    const csv=asCsv({columns,rows});
    const digest = sha(csv);
    safeDirs(d.storage,dir);
    const original = d.storage.resolve(dir,d.storage.originalRelativePath(digest,'csv'));
    const prior = lstatSync(original,{throwIfNoEntry:false});
    if (prior && (!prior.isFile() || prior.isSymbolicLink() || prior.size!==csv.length)) mismatch('文件复用');
    if (!prior) this.newObject = {digest,length:csv.length};

    const source = outputSource(d,projectId);
    const batch = d.assets.startBatch(projectId,source.id);
    this.batchId = identifier(batch.id);
    const uploaded = d.assets.uploadFile(projectId,batch.id,{name:fileName,buffer:csv});
    const group = uploaded.groups[0];
    if (uploaded.groups.length!==1 || !group || group.targetAssetId) return mismatch('分组');
    const imported = d.assets.commitBatch(projectId,batch.id,
      [{groupId:group.id,tableName:assetName,declaredParts:1}],LOCAL_ACTOR_ID);
    const entry = imported.assets[0];
    if (!entry) return mismatch('返回资产');
    this.versionId = identifier(entry.versionId);
    if (imported.assets.length!==1 || imported.replayed || imported.batch.status!=='completed' ||
        entry.rowCount!==rows.length || entry.rejectedRows!==0) mismatch('行数');

    const detail = d.assets.getAsset(projectId,entry.assetId);
    const output = detail.activeVersion;
    if (!output || detail.sourceId!==source.id || detail.name!==assetName || detail.versionCount!==1 ||
        output.version.versionNumber!==1 || output.version.parentId!==null ||
        output.version.id!==entry.versionId || output.parts.length!==1 || output.parts[0]?.sha256!==digest ||
        detail.fields.length!==columns.length ||
        detail.fields.some((f,i)=>f.name!==columns[i] || f.stableKey!==stableKeyFor(f.name))) {
      return mismatch('版本与字段');
    }
    return {entry,output,assetName,batchId:batch.id};
  }

  publish(plan:Plan, result:Output, attemptId:string) {
    const {d,projectId}=this;
    const mismatch=(stage:string):never=>{throw new AppError(409,'CONFLICT','产物回读与预览不一致（'+stage+'），已撤销本次发布');};
    if(projectId!==plan.projectId) mismatch('工作区');
    const assetName=plan.spec.layer+'_'+plan.spec.name.replace(/\s+/g,'_')+'_r'+attemptId.slice(0,8);
    const {entry,output}=this.publishCsv(assetName,result.columns,result.rows);
    if(entry.assetId===plan.spec.assetId||entry.versionId===plan.spec.assetVersionId)mismatch('输入输出冲突');
    const verify = makePlan(d,projectId,{...plan.spec,assetId:entry.assetId,assetVersionId:entry.versionId,
      aggregate:undefined,filter:null,columns:result.columns.map(name=>({source:stableKeyFor(name),as:name}))});
    const readBack = scan(d,verify);
    if (readBack.resultHash!==result.resultHash || readBack.outputRows!==result.outputRows) mismatch('内容指纹');
    if (sha(JSON.stringify(makePlan(d,projectId,plan.spec)))!==sha(JSON.stringify(plan))) mismatch('输入版本');
    return {
      id: randomUUID(), assetId:entry.assetId, versionId:entry.versionId, assetName,
      contentHash:output.version.contentHash,schemaHash:output.version.schemaHash
    };
  }
}
