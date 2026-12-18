import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LOCAL_ACTOR_ID, LOCAL_WORKSPACE_ID } from '../../constants.js';
import { openDatabase } from '../../db/connection.js';
import { migrate } from '../../db/migrate.js';
import { withTransaction } from '../../db/transaction.js';
import { AuditRepository } from '../audit/repository.js';
import { AssetBackupPort } from '../assets/backup-port.js';
import { AssetRepository } from '../assets/repository.js';
import { AssetService } from '../assets/service.js';
import { AssetStorage } from '../assets/storage.js';
import { TaskEventRepository } from '../tasks/events.js';
import { ProjectBackupRepository } from './backup-repository.js';
import { ProjectBackupService } from './backup-service.js';
import { ProjectRepository } from './repository.js';
import { artifactCounts } from './metric-artifact-format.js';
import { ProjectStorage } from './storage.js';

const COLD_APPLICATION_ID=0x44504342;
const maxProjects=50;
function backupServices(db:DatabaseSync,root:string) {
  const events=new TaskEventRepository(db), audit=new AuditRepository(db);
  const project=new ProjectRepository(db,events,audit), backups=new ProjectBackupRepository(db);
  const storage=new ProjectStorage(root), assetStorage=new AssetStorage(storage.projectsRoot);
  const repo=new AssetRepository(db), assets=new AssetService({db,repo,projects:project,storage:assetStorage,events,audit});
  const port=new AssetBackupPort(repo,assets,assetStorage,project);
  return new ProjectBackupService(project,backups,storage,events,audit,db,LOCAL_WORKSPACE_ID,port);
}

function realDirectory(input:string) {
  const p=path.resolve(input),s=lstatSync(p);
  if(!s.isDirectory()||s.isSymbolicLink()||path.relative(p,realpathSync.native(p)))throw Error('恢复目录必须在本机，且不能是链接');
  return p;
}

/** Internal offline service: caller supplies an already verified private staging copy, never the user's live DB.
 * Restore through ordinary project ZIP validation and import. The cold database must remain read-only.
 * Does not register routes or emit any marker that would allow starting a partially restored workspace. */
export function recoverColdData(source:string, emptyTarget:string, migrationsDir:string, expectedSchema:number) {
  const src=realDirectory(source), dest=realDirectory(emptyTarget);
  const relative=path.relative(src,dest), reverse=path.relative(dest,src);
  const inside=(r:string)=>!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep);
  if(inside(relative)||inside(reverse)||readdirSync(dest).length)throw Error('恢复目录必须是独立的空目录');
  const original=path.join(src,'metadata.sqlite'),stat=lstatSync(original);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||path.relative(original,realpathSync.native(original)))
    throw Error('冷备份 SQLite 无效');
  const cold=new DatabaseSync(original,{readOnly:true});
  try {
    cold.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;');
    if(cold.prepare('PRAGMA application_id').get()?.application_id!==COLD_APPLICATION_ID||
        cold.prepare('PRAGMA user_version').get()?.user_version!==expectedSchema)
      throw Error('需要同版已验证的只读冷备份');
    const pids=cold.prepare('SELECT id FROM projects ORDER BY id LIMIT ?').all(maxProjects+1);
    if(!pids.length||pids.length>maxProjects)throw Error('受限恢复支持 1 至 50 个项目');
    const read=backupServices(cold,src);
    mkdirSync(path.join(dest,'db'));
    const fresh=openDatabase(path.join(dest,'db','datapilot.db'));
    try {
      const migration=migrate(fresh.db,migrationsDir,{allowUpgrade:false});
      if(migration.schemaVersion!==expectedSchema)throw Error('当前程序与冷备份结构不一致');
      const write=backupServices(fresh.db,dest);
      const results=withTransaction(fresh.db,()=>{
        return pids.map(({id})=>{
          if(typeof id!=='string')throw Error('冷备份的项目标识无效');
          const zip=read.exportColdData(id);
          const key='cold-'+createHash('sha256').update(zip).digest('hex');
          const result=write.restoreUpload(zip,{idempotencyKey:key,actorId:LOCAL_ACTOR_ID});
          if(result.project.id===id)throw Error('新旧项目标识不可相同');
          return {sourceProjectId:id,targetProjectId:result.project.id,assets:result.restoredAssets??0};
        });
      });
      for(const table of ['permission_grants','tasks','t4_knowledge_events','t4_relationships',
          'metric_registry_definitions','metric_registry_receipts','metric_registry_reviews','metric_registry_requests',
          'group_metric_definitions','group_metric_receipts','group_metric_requests','pair_metric_definitions','pair_metric_receipts',
          ...(expectedSchema>=20?['engineering_a08_runs','engineering_a08_groups','engineering_a08_tasks','engineering_a08_commands']:[]),
          ...(expectedSchema>=19?['trusted_tool_runs','trusted_tool_steps','trusted_metric_repair_receipts']:[]),
          ...(expectedSchema>=18?['project_wiki_revisions','project_wiki_portable_history']:[]),
          ...(expectedSchema>=17?['metric_document_links']:[]),
          ...(expectedSchema>=16?['pair_ratio_definitions','pair_ratio_receipts']:[]),
          'etl_execution_plans','etl_previews','etl_attempts','metric_local_publications','quality_batches','cleaning_plans','quality_rule_mappings','quality_rules','quality_rule_versions','agent_control_runs','agent_handoff_leases','local_workflow_runs','local_training_sessions']) {
        // Static list of trusted schema names, never interpolated from the capsule.
        if(fresh.db.prepare('SELECT 1 FROM '+table+' LIMIT 1').get())
          throw Error('旧权限、签认或运行态进入了目标库；拒绝启动');
      }
      if(fresh.db.prepare('PRAGMA foreign_key_check').get()||
          fresh.db.prepare('PRAGMA quick_check').get()?.quick_check!=='ok')
        throw Error('新数据库的完整性检查不通过');
      const initial={metricPublications:0,metricVerifications:0,groupMetricDefinitions:0,groupMetricReceipts:0,pairMetricDefinitions:0,pairMetricReceipts:0,etlLineage:0,qualityAndCleaning:0,qualityRuleTemplates:0,etlDraftDesigns:0,trainingCompletions:0,workflowCompletions:0};
      type Evidence=typeof initial & {ratioMetricDefinitions?:number;ratioMetricReceipts?:number};
      const coverage={
        projects:results.length,assets:results.reduce((sum,r)=>sum+r.assets,0),
        localDataSources:Number(fresh.db.prepare('SELECT count(*) AS n FROM data_sources').get()?.n??0),
        assetVersions:Number(fresh.db.prepare('SELECT count(*) AS n FROM asset_versions').get()?.n??0),
        evidence:results.reduce<Evidence>((sum,r)=>{
          const p=r.targetProjectId,metric=artifactCounts(write.listMetricArtifacts(p));
          return {
            metricPublications:sum.metricPublications+write.listHistory(p).length,
            metricVerifications:sum.metricVerifications+write.listMetricHistory(p).length,
            groupMetricDefinitions:sum.groupMetricDefinitions+metric.groupDefinitions,
            groupMetricReceipts:sum.groupMetricReceipts+metric.groupReceipts,
            pairMetricDefinitions:sum.pairMetricDefinitions+metric.pairDefinitions,
            pairMetricReceipts:sum.pairMetricReceipts+metric.pairReceipts,
            ...(sum.ratioMetricDefinitions||metric.ratioDefinitions?{
              ratioMetricDefinitions:(sum.ratioMetricDefinitions??0)+(metric.ratioDefinitions??0),
              ratioMetricReceipts:(sum.ratioMetricReceipts??0)+(metric.ratioReceipts??0)
            }:{}),
            etlLineage:sum.etlLineage+write.listEtlHistory(p).length,
            qualityAndCleaning:sum.qualityAndCleaning+write.listQualityHistory(p).length,
            qualityRuleTemplates:sum.qualityRuleTemplates+write.listRuleArchive(p).length,
            etlDraftDesigns:sum.etlDraftDesigns+write.listDraftArchive(p).length,
            trainingCompletions:sum.trainingCompletions+write.listTrainingHistory(p).length,
            workflowCompletions:sum.workflowCompletions+write.listWorkflowHistory(p).length
          };
        },initial)
      };
      return {
        mode:'fresh-data-only' as const, schema:expectedSchema, results, coverage,
        excluded:[
          '项目原配置、非资产附件和历史备份包',
          '数据源机器路径、外部连接、凭据和模型设置',
          '旧授权、字段字典与签认、表关系及指标签认',
          '未归档指标、活动质检规则、任务草稿和运行态',
          '单/双表活动定义仅以原始、只读历史恢复，不进入运行态',
          ...(coverage.evidence.ratioMetricDefinitions?['双表回款率只恢复原定义与复算凭据，不恢复执行资格，也不派生新口径']:[]),
          '工作流定义、未完成流程和未完成实训',
          '本地文档库、原文字节与文档版本历史'
        ],
        authorizationsRestored:false, tasksRestored:false, activeApprovalsRestored:false
      };
    } finally {fresh.close();}
  } finally {cold.close();}
}
