import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { withReadTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import type { PairPlan } from '../join-etl/plan.js';
import type { Plan } from './engine.js';

const MAX_HOPS = 40;
const MAX_VERSIONS = 200;
type Side = 'input' | 'left' | 'right';
type Pin = {assetId:string; versionId:string; contentHash:string; schemaHash:string; scannedRows:number};
type Point = Pin & {
  name:string; version:number; status:string; parentVersionId:string|null;
  active:number; hasArtifact:number; priorValid:number;
};
type Receipt = {
  taskId:string; taskType:string; artifactId:string; attemptId:string; completedAt:string;
  anchorAsset:string; anchorVersion:string; planJson:string; planHash:string;
  inputRows:number; outputRows:number; resultHash:string;
};
type Parent = Pin & {side:Side};
type Link = {
  kind:'single'|'join'; inputVersionId:string|null; inputVersionIds:string[];
  taskId:string; attemptId:string; artifactId:string; layer:string; completedAt:string; outputRows:number;
  executionId:string|null;
};
type Edge = {
  inputVersionId:string; outputVersionId:string; taskId:string; artifactId:string;
  attemptId:string; side:Side; granularity:'version';
};
const role = {type:'object',additionalProperties:false,required:['projectId','versionId'],
  properties:{...projectScopedParamSchema.properties,versionId:projectScopedParamSchema.properties.projectId}} as const;

function inconsistent():never {
  throw new AppError(409,'CONFLICT','加工血缘的输入绑定、版本或成功回执不完整，未返回部分结果');
}

/** DFS postorder: a shared ancestor appears once; a path into the active stack is a cycle.
 * Cache heights too, otherwise a shared branch can conceal a path longer than the hop limit. */
export function upstreamOrder(target:string, parents:(id:string)=>string[]) {
  const visiting = new Set<string>();
  const heights = new Map<string,number>();
  function visit(id:string, depth:number):number {
    if (visiting.has(id)) throw new AppError(409,'CONFLICT','加工血缘存在循环，拒绝返回不完整链');
    const cached = heights.get(id);
    if (depth + (cached ?? 0) > MAX_HOPS) {
      throw new AppError(422,'VALIDATION_FAILED','执行血缘超过 40 层，未返回截断结果');
    }
    if (cached !== undefined) return cached;
    if (heights.size + visiting.size >= MAX_VERSIONS) {
      throw new AppError(422,'VALIDATION_FAILED','执行血缘超过 200 个版本，未返回截断结果');
    }
    visiting.add(id);
    let height = 0;
    for (const input of parents(id)) height = Math.max(height, visit(input,depth+1)+1);
    visiting.delete(id);
    heights.set(id,height);
    return height;
  }
  visit(target,0);
  return [...heights.keys()];
}

export function readExecutionPath(db:DatabaseSync, projectId:string, versionId:string) {
  const readPath=() => {
    const asset = db.prepare(`SELECT a.id AS assetId,v.id AS versionId,a.name,v.version_number AS version,v.status,
        v.content_hash AS contentHash,v.schema_hash AS schemaHash,v.parent_id AS parentVersionId,
        json_extract(v.coverage,'$.scannedRows') AS scannedRows,a.active_version_id=v.id AS active,
        EXISTS(SELECT 1 FROM etl_artifacts art WHERE art.version_id=v.id) AS hasArtifact,
        (v.parent_id IS NULL OR EXISTS(SELECT 1 FROM asset_versions prior
           WHERE prior.id=v.parent_id AND prior.project_id=v.project_id)) AS priorValid
      FROM asset_versions v JOIN assets a ON a.id=v.asset_id AND a.project_id=v.project_id
      WHERE v.project_id=? AND v.id=?`);
    // An attempt can be followed by another failed attempt. Only the successful receipt
    // that actually produced this version matters; the task's current state is irrelevant.
    const receipt = db.prepare(`SELECT b.id AS artifactId,b.task_id AS taskId,b.attempt_id AS attemptId,
        at.finished_at AS completedAt,at.input_rows AS inputRows,at.output_rows AS outputRows,
        at.result_hash AS resultHash,t.type AS taskType,
        p.input_asset_id AS anchorAsset,p.input_version_id AS anchorVersion,p.plan_json AS planJson,p.plan_hash AS planHash
      FROM etl_artifacts b
      JOIN asset_versions v ON v.project_id=b.project_id AND v.asset_id=b.asset_id AND v.id=b.version_id
        AND v.content_hash=b.content_hash AND v.schema_hash=b.schema_hash
      JOIN etl_attempts at ON at.project_id=b.project_id AND at.task_id=b.task_id
        AND at.id=b.attempt_id AND at.status='succeeded'
      JOIN etl_execution_plans p ON p.project_id=b.project_id AND p.task_id=b.task_id
      JOIN tasks t ON t.project_id=b.project_id AND t.id=b.task_id
      WHERE b.project_id=? AND b.version_id=? AND b.status='succeeded'`);
    const single = db.prepare(`SELECT task_id AS taskId,artifact_id AS artifactId,input_version_id AS inputVersionId
      FROM etl_lineage_edges WHERE project_id=? AND output_version_id=? AND granularity='version' LIMIT 2`);
    const hasJoin = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='etl_join_lineage_edges'").get();
    const joined = hasJoin ? db.prepare(`SELECT side,task_id AS taskId,artifact_id AS artifactId,
        input_version_id AS inputVersionId,execution_id AS executionId
      FROM etl_join_lineage_edges WHERE project_id=? AND output_version_id=? AND granularity='version'
      ORDER BY side LIMIT 3`) : null;
    // Validate historical pins; a later active-version change must not rewrite prior execution history.
    const binding = hasJoin ? db.prepare(`SELECT j.relationship_id AS relationId,j.left_asset_id AS la,
        j.left_version_id AS lv,j.right_asset_id AS ra,j.right_version_id AS rv,r.execution_id AS executionId,
        r.fingerprint,r.accepted_impact AS acceptedImpact
      FROM etl_join_inputs j
      JOIN etl_join_runs r ON r.project_id=j.project_id AND r.task_id=j.task_id
        AND r.left_version_id=j.left_version_id AND r.right_version_id=j.right_version_id
      JOIN t4_relationships rel ON rel.id=j.relationship_id AND rel.project_id=j.project_id AND rel.confirmed_at IS NOT NULL
        AND json_extract(rel.spec_json,'$.leftAssetId')=j.left_asset_id
        AND json_extract(rel.spec_json,'$.leftVersionId')=j.left_version_id
        AND json_extract(rel.spec_json,'$.rightAssetId')=j.right_asset_id
        AND json_extract(rel.spec_json,'$.rightVersionId')=j.right_version_id
      WHERE j.project_id=? AND j.task_id=? AND r.artifact_id=? AND r.output_version_id=?`) : null;

    function read(id:string) {
      const point=asset.get(projectId,id) as unknown as Point|undefined;
      if (!point && id===versionId) {
        throw new AppError(404,'ASSET_VERSION_NOT_FOUND','当前项目中没有该资产版本');
      }
      if (!point || !point.priorValid) inconsistent();
      const inputs=single.all(projectId,id);
      const pair=joined?.all(projectId,id) ?? [];
      const parents:Parent[]=[];
      if (!point.hasArtifact) {
        if (inputs.length || pair.length) inconsistent();
        return {point,parents,madeBy:null};
      }
      const record=receipt.get(projectId,id) as unknown as Receipt|undefined;
      if (!record || record.outputRows!==point.scannedRows ||
          createHash('sha256').update(record.planJson).digest('hex')!==record.planHash) inconsistent();
      const {taskId,artifactId,attemptId,completedAt,outputRows,anchorAsset,anchorVersion}=record;
      const plan=JSON.parse(record.planJson) as Plan|PairPlan;
      if (plan?.projectId!==projectId || typeof plan.spec?.layer!=='string') inconsistent();
      let executionId:string|null=null;
      if (record.taskType==='etl.signed-pair.v1' && 'source' in plan && plan.engine==='signed-pair-v1') {
        const bound=binding?.get(projectId,taskId,artifactId,id);
        const a=plan.source?.left, b=plan.source?.right;
        if (!bound || !a || !b || plan.source.projectId!==projectId || a.assetId===b.assetId ||
            plan.spec.query?.relationshipId!==bound.relationId || bound.fingerprint!==plan.fingerprint ||
            record.resultHash!==plan.resultHash || plan.outputRows!==outputRows ||
            !Array.isArray(plan.impacts) || (plan.impacts.length && !bound.acceptedImpact) ||
            anchorAsset!==a.assetId || anchorVersion!==a.versionId ||
            bound.la!==a.assetId || bound.lv!==a.versionId || bound.ra!==b.assetId || bound.rv!==b.versionId ||
            typeof bound.executionId!=='string' || !bound.executionId ||
            inputs.length || pair.length!==2 || pair[0]!.side!=='left' || pair[1]!.side!=='right' ||
            pair[0]!.inputVersionId!==a.versionId || pair[1]!.inputVersionId!==b.versionId ||
            pair.some(e=>e.taskId!==taskId || e.artifactId!==artifactId || e.executionId!==bound.executionId)) inconsistent();
        executionId=bound.executionId;
        parents.push({...a,side:'left'},{...b,side:'right'});
      } else if (record.taskType==='etl.projection.v1' && !('source' in plan) &&
                 (plan.engine==='text-projection-v1' || plan.engine==='decimal-group-v1')) {
        const edge=inputs[0];
        if (pair.length || inputs.length!==1 || !edge || edge.artifactId!==artifactId || edge.taskId!==taskId ||
            edge.inputVersionId!==anchorVersion || plan.spec.assetId!==anchorAsset ||
            plan.spec.assetVersionId!==anchorVersion) inconsistent();
        parents.push({side:'input',assetId:anchorAsset,versionId:anchorVersion,scannedRows:plan.inputRows,
          contentHash:plan.contentHash,schemaHash:plan.schemaHash});
      } else inconsistent();
      if (parents.reduce((sum,p)=>sum+p.scannedRows,0)!==record.inputRows) inconsistent();
      const madeBy:Link={
        kind:executionId?'join':'single', taskId, artifactId, attemptId, completedAt, outputRows,
        layer:plan.spec.layer, executionId, inputVersionId:executionId?null:anchorVersion,
        inputVersionIds:parents.map(p=>p.versionId)
      };
      return {point,parents,madeBy};
    }

    const nodes=new Map<string,ReturnType<typeof read>>();
    const order=upstreamOrder(versionId,id=>{
      const node=read(id);
      nodes.set(id,node);
      return node.parents.map(p=>p.versionId);
    });
    const edges:Edge[]=[];
    const rootVersionIds:string[]=[];
    const monthlyAppendBoundaries:{versionId:string;receiptId:string;route:string}[]=[];
    let branched=false, stopsAtPriorNonEtlVersion=false;
    const steps=order.map(id=>{
      const {point,parents,madeBy}=nodes.get(id)!;
      if (!madeBy) {
        rootVersionIds.push(id);
        const month=db.prepare("SELECT e.id FROM asset_versions v JOIN evidence_records e ON e.uri=v.source_batch_id AND e.project_id=v.project_id WHERE v.project_id=? AND v.id=? AND e.stage='P04' AND e.kind='monthly-append.v1'").get(projectId,id);
        if(month){monthlyAppendBoundaries.push({versionId:id,receiptId:String(month.id),route:'/api/v1/projects/'+projectId+'/monthly-append/by-version/'+id});}
        if (point.parentVersionId||month) stopsAtPriorNonEtlVersion=true;
      } else {
        if (madeBy.kind==='join') branched=true;
        for (const parent of parents) {
          const source=nodes.get(parent.versionId)?.point;
          if (!source || source.assetId!==parent.assetId || source.contentHash!==parent.contentHash ||
              source.schemaHash!==parent.schemaHash || source.scannedRows!==parent.scannedRows) inconsistent();
          edges.push({
            inputVersionId:parent.versionId, outputVersionId:id, side:parent.side,
            taskId:madeBy.taskId, attemptId:madeBy.attemptId, artifactId:madeBy.artifactId, granularity:'version'
          });
        }
      }
      const {assetId,versionId,name,version,status,contentHash,parentVersionId,active}=point;
      return {assetId,versionId,name,version,status,contentHash,parentVersionId,isCurrent:!!active,madeBy};
    });
    return {projectId,targetVersionId:versionId,granularity:'version' as const,
      stopsAtPriorNonEtlVersion,branched,rootVersionIds,steps,edges,...(monthlyAppendBoundaries.length?{monthlyAppendBoundaries,scopeNotice:'ETL 路径到月报追加产物为止；上游月份、文件、工作表与物理行请查看追加回执。'}:{})};
  };
  // Project backup already holds a consistent read snapshot.
  return db.isTransaction ? readPath() : withReadTransaction(db,readPath);
}

export function registerEtlLineageRoutes(app:FastifyInstance, db:DatabaseSync) {
  app.get<{Params:{projectId:string;versionId:string}}>('/api/v1/projects/:projectId/etl/lineage/:versionId',
    {schema:{params:role}}, async (request,reply) => {
      reply.header('Cache-Control','no-store');
      return success(readExecutionPath(db,request.params.projectId,request.params.versionId),request.id);
    });
}
