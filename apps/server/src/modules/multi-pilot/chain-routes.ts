import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { withReadTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import type { AssetService } from '../assets/service.js';
import type { Side, Report } from '../relationships/diagnostics.js';
import { getConfirmedRelationship } from '../relationships/service.js';
import { canceled, isolatedChain, timeout } from './chain-executor.js';
import { JOIN_LIMITS as limits } from './request.js';
import { planChain, readChainRequest, type ChainRequest } from './chain-request.js';

export interface JoinDeps {
  db: DatabaseSync;
  assets: Pick<AssetService,'getAsset'|'iterateVersionRows'|'listDataSources'>;
}
type Coordinates = {part:number; row:number; recordNumber:number};
type Evidence = Report['lineage'][Side];
function inconsistent(): never {
  throw new AppError(409, 'CONFLICT', '关联签认、版本内容或源坐标已变化，请先重新核对');
}
function checkTime(started:number, signal:AbortSignal) {
  if (signal.aborted) throw canceled();
  if (performance.now() - started >= limits.timeoutMs) throw timeout();
}

// Call only inside a read transaction. Do not hold a DB transaction across an await.
function resolve(deps:JoinDeps, projectId:string, request:ChainRequest) {
  const {db, assets} = deps;
  const project = db.prepare('SELECT status FROM projects WHERE id=?').get(projectId);
  if (!project) throw new AppError(404, 'PROJECT_NOT_FOUND', '项目不存在');
  if (project.status !== 'active') throw new AppError(409, 'PROJECT_ARCHIVED', '归档项目无法试算');
  const read = (id:string) => {
    const relation = getConfirmedRelationship(db, projectId, id);
    if (!relation) throw new AppError(409,'CONFLICT','三表试算需要两条同一项目下仍有效的已签认关系');
    const {left,right} = relation.report.lineage;
    if (relation.leftAssetId !== left.assetId || relation.leftVersionId !== left.versionId ||
        relation.rightAssetId !== right.assetId || relation.rightVersionId !== right.versionId) inconsistent();
    if (relation.report.matchedPairs > limits.joinRows) {
      throw new AppError(422,'VALIDATION_FAILED','单跳匹配超过 50,000 行，请先按业务粒度汇总');
    }
    return relation;
  };
  const first=read(request.relationshipIds[0]), second=read(request.relationshipIds[1]);
  const left=first.report.lineage.left, middle=first.report.lineage.right, right=second.report.lineage.right;
  if (new Set([left.assetId,middle.assetId,right.assetId]).size!==3 ||
      JSON.stringify(middle)!==JSON.stringify(second.report.lineage.left)) {
    throw new AppError(409,'CONFLICT','两条关系必须共享相同版本和来源的中表，且左、中、右三表各不相同');
  }
  const sources = new Set(assets.listDataSources(projectId).filter(s => s.status === 'enabled').map(s => s.id));
  const current = (pin:Evidence) => {
    const detail = assets.getAsset(projectId, pin.assetId);
    const active = detail.activeVersion;
    const version = active?.version;
    if (!sources.has(detail.sourceId)) throw new AppError(409, 'CONFLICT', '关联数据源已停用');
    if (!active || !version || detail.id !== pin.assetId || detail.projectId !== projectId ||
        detail.activeVersionId !== pin.versionId || version.id !== pin.versionId ||
        version.assetId !== pin.assetId || version.status !== 'sealed' ||
        version.contentHash !== pin.contentHash || version.schemaHash !== pin.schemaHash ||
        !active.profileCoverage.fullScan || active.profileCoverage.scannedRows !== pin.scannedRows ||
        active.profileCoverage.rejectedRows || version.coverage.scannedRows !== pin.scannedRows ||
        version.coverage.missingParts || version.coverage.rejectedRows || version.coverage.unreadRanges.length ||
        (pin.declaredParts !== null && pin.declaredParts !== pin.acceptedParts)) inconsistent();
    if (pin.scannedRows > limits.sourceRows) {
      throw new AppError(422, 'VALIDATION_FAILED', '三表试算每张表最多 5,000 行，不以抽样代替全量');
    }
    return {fields:detail.fields.map(f => f.stableKey), sourceId:detail.sourceId, completeness:detail.completeness};
  };
  const l=current(left),m=current(middle),r=current(right);
  const {plan,fields,columns}=planChain(request,first,second,{left:l.fields,middle:m.fields,right:r.fields});
  const source={
    projectId,
    relationships:[first,second].map(rel => ({
      id:rel.id, confirmedAt:rel.confirmedAt, cardinality:rel.cardinality, knowledge:rel.knowledge,
      leftKeys:rel.leftKeys, rightKeys:rel.rightKeys
    })),
    left:{...left,...l,fields:fields.left},middle:{...middle,...m,fields:fields.middle},
    right:{...right,...r,fields:fields.right}
  };
  const firstJoinRows=first.report.matchedPairs+(request.joinType==='LEFT'?first.report.leftUnmatched:0);
  return {source,plan,columns,firstJoinRows};
}

// Hash both canonical business records and physical locations with T4's exact conventions.
// Only selected cells go into the child; physical coordinates stay in the parent.
function scan(assets:JoinDeps['assets'], projectId:string, pin:Evidence & {fields:string[]},
              started:number, signal:AbortSignal) {
  const records:Array<Array<string|null>> = [];
  const coords:Coordinates[] = [];
  const content = createHash('sha256'), locations = createHash('sha256');
  let bytes = 0;
  const result = assets.iterateVersionRows(projectId, pin.versionId, row => {
    checkTime(started, signal);
    if (records.length >= pin.scannedRows || row.n !== records.length + 1 ||
        !Number.isSafeInteger(row.p) || row.p < 0 || !Number.isSafeInteger(row.s) || row.s < 1) inconsistent();
    const line = JSON.stringify({r:row.r, e:row.e ?? null}) + '\n';
    bytes += Buffer.byteLength(line, 'utf8');
    if (bytes > limits.sourceBytes) {
      throw new AppError(422, 'VALIDATION_FAILED', '三表试算每张表限 4 MiB 规范化内容');
    }
    content.update(line);
    locations.update(JSON.stringify([row.n, row.p, row.s]) + '\n');
    coords.push({part:row.p+1, row:row.s, recordNumber:row.n});
    records.push(pin.fields.map(key => {
      const raw = row.r[key] ?? null;
      if (raw !== null && (typeof raw !== 'string' || raw.includes('\0') || Buffer.from(raw).toString() !== raw)) {
        throw new AppError(422,'VALIDATION_FAILED','字段含无法无损试算的字符');
      }
      return raw;
    }));
  });
  if (records.length !== pin.scannedRows || records.length !== result.rowCount ||
      coords.some(c => !result.partsByOrdinal.has(c.part - 1)) ||
      content.digest('hex') !== pin.contentHash || locations.digest('hex') !== pin.coordinateHash) inconsistent();
  return {records, coords};
}

export async function runChainPilot(deps:JoinDeps, projectId:string, body:unknown, signal:AbortSignal) {
  const started=performance.now();
  const request=readChainRequest(body);
  checkTime(started,signal);
  const {source,plan,columns,firstJoinRows,left,middle,right}=withReadTransaction(deps.db,()=>{
    const resolved=resolve(deps,projectId,request);
    return {
      ...resolved,
      left:scan(deps.assets,projectId,resolved.source.left,started,signal),
      middle:scan(deps.assets,projectId,resolved.source.middle,started,signal),
      right:scan(deps.assets,projectId,resolved.source.right,started,signal)
    };
  });
  const output=await isolatedChain({
    plan,left:left.records,middle:middle.records,right:right.records,
    maxJoinRows:limits.joinRows,maxResultBytes:limits.resultBytes
  },signal,limits.timeoutMs-(performance.now()-started));
  checkTime(started,signal);
  const latest=withReadTransaction(deps.db,()=>resolve(deps,projectId,request));
  const {indexes,rows,sql,params,diagnostics,totalRows}=output;
  if (JSON.stringify(source)!==JSON.stringify(latest.source) || firstJoinRows!==latest.firstJoinRows ||
      firstJoinRows!==diagnostics.firstJoinRows || totalRows!==diagnostics.joinRows ||
      rows.length!==indexes.length || rows.length!==Math.min(totalRows,request.limit)) inconsistent();
  const lineage=indexes.map(([a,b,c])=>({
    left:left.coords[a]!,middle:b===null?null:middle.coords[b]!,right:c===null?null:right.coords[c]!
  }));
  const result={
    relationshipIds:request.relationshipIds,joinType:request.joinType,limit:request.limit,
    query:request,source,columns,rows,totalRows,truncated:totalRows>rows.length,
    sql,params,diagnostics,lineage
  };
  const fingerprint=createHash('sha256').update(JSON.stringify(result)).digest('hex');
  const response={...result,fingerprint,executionId:randomUUID(),elapsedMs:Math.ceil(performance.now()-started),limits};
  if (Buffer.byteLength(JSON.stringify(response),'utf8')>limits.resultBytes) {
    throw new AppError(422,'VALIDATION_FAILED','带来源预览超过 1 MiB，请减少列或行数');
  }
  checkTime(started,signal);
  return response;
}

export function registerChainPilotRoutes(app:FastifyInstance, deps:JoinDeps) {
  let running = 0;
  app.post<{Params:{projectId:string}}>(
    '/api/v1/projects/:projectId/sql/chain-pilots',
    {schema:{params:projectScopedParamSchema}, bodyLimit:40*1024},
    async (request, reply) => {
      if (running >= limits.concurrent) {
        throw new AppError(429, 'VALIDATION_FAILED', '三表试算并发已满，请稍后重试', {retryable:true});
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      reply.raw.once('close', abort);
      running++;
      try {
        const result = await runChainPilot(deps, request.params.projectId, request.body, controller.signal);
        reply.header('Cache-Control', 'no-store');
        return success(result, request.id);
      } finally {
        running--;
        reply.raw.removeListener('close', abort);
      }
    }
  );
}
