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
import { canceled, isolatedJoin, timeout } from './executor.js';
import { JOIN_LIMITS as limits, planJoin, readJoinRequest, type JoinRequest } from './request.js';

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
function resolve(deps:JoinDeps, projectId:string, request:JoinRequest) {
  const {db, assets} = deps;
  const project = db.prepare('SELECT status FROM projects WHERE id=?').get(projectId);
  if (!project) throw new AppError(404, 'PROJECT_NOT_FOUND', '项目不存在');
  if (project.status !== 'active') throw new AppError(409, 'PROJECT_ARCHIVED', '归档项目无法试算');
  const relation = getConfirmedRelationship(db, projectId, request.relationshipId);
  if (!relation) throw new AppError(409, 'CONFLICT', '请选择当前项目已签认且依赖仍有效的关系');
  const {report, leftAssetId, rightAssetId, leftVersionId, rightVersionId} = relation;
  const {left, right} = report.lineage;
  const expectedRows = report.matchedPairs + (request.joinType === 'LEFT' ? report.leftUnmatched : 0);
  if (leftAssetId === rightAssetId || leftAssetId !== left.assetId || rightAssetId !== right.assetId ||
      leftVersionId !== left.versionId || rightVersionId !== right.versionId ||
      !Number.isSafeInteger(expectedRows) || expectedRows < 1) inconsistent();
  if (expectedRows > limits.joinRows) {
    throw new AppError(422, 'VALIDATION_FAILED', '签认关系在筛选前将超过 50,000 行，请先按业务粒度汇总');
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
      throw new AppError(422, 'VALIDATION_FAILED', '双表试算每张表最多 5,000 行，不以抽样代替全量');
    }
    return {fields:detail.fields.map(f => f.stableKey), sourceId:detail.sourceId, completeness:detail.completeness};
  };
  const l = current(left), r = current(right);
  const {fields, columns, plan} = planJoin(request, relation, {left:l.fields, right:r.fields});
  const source = {
    projectId, cardinality:relation.cardinality, confirmedAt:relation.confirmedAt,
    knowledge:relation.knowledge, window:relation.window ?? null,
    leftKeys:relation.leftKeys, rightKeys:relation.rightKeys,
    left:{...left, ...l, fields:fields.left}, right:{...right, ...r, fields:fields.right}
  };
  return {source, columns, plan, report, expectedRows};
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
      throw new AppError(422, 'VALIDATION_FAILED', '双表试算每张表限 4 MiB 规范化内容');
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

export async function runMultiPilot(deps:JoinDeps, projectId:string, body:unknown, signal:AbortSignal) {
  const started = performance.now();
  const request = readJoinRequest(body);
  checkTime(started, signal);
  const {source, columns, plan, report, expectedRows, left, right} = withReadTransaction(deps.db, () => {
    const resolved = resolve(deps, projectId, request);
    return {
      ...resolved,
      left:scan(deps.assets, projectId, resolved.source.left, started, signal),
      right:scan(deps.assets, projectId, resolved.source.right, started, signal)
    };
  });
  const output = await isolatedJoin({
    plan, left:left.records, right:right.records, maxJoinRows:limits.joinRows, maxResultBytes:limits.resultBytes
  }, signal, limits.timeoutMs - (performance.now() - started));
  checkTime(started, signal);
  const latest = withReadTransaction(deps.db, () => resolve(deps, projectId, request));
  const {diagnostics, totalRows, rows, sql, params, indexes} = output;
  if (JSON.stringify(latest.source) !== JSON.stringify(source) ||
      JSON.stringify(latest.report) !== JSON.stringify(report) ||
      diagnostics.matchedPairs !== report.matchedPairs || diagnostics.joinRows !== expectedRows ||
      diagnostics.leftUnmatched !== report.leftUnmatched || diagnostics.rightUnmatched !== report.rightUnmatched ||
      indexes.length !== rows.length || rows.length !== Math.min(request.limit, totalRows)) inconsistent();

  const lineage = indexes.map(([li, ri]) => ({
    left:left.coords[li]!, right:ri === null ? null : right.coords[ri]!
  }));
  const result = {
    relationshipId:request.relationshipId, joinType:request.joinType, limit:request.limit,
    query:request, source, columns, rows, totalRows, truncated:totalRows > rows.length,
    sql, params, diagnostics, lineage
  };
  const serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized, 'utf8') > limits.resultBytes) {
    throw new AppError(422, 'VALIDATION_FAILED', '带来源的预览超过 1 MiB，请减少列或行数');
  }
  const fingerprint = createHash('sha256').update(serialized).digest('hex');
  checkTime(started, signal);
  return {...result, fingerprint, executionId:randomUUID(), elapsedMs:Math.ceil(performance.now()-started), limits};
}

export function registerMultiPilotRoutes(app:FastifyInstance, deps:JoinDeps) {
  let running = 0;
  app.post<{Params:{projectId:string}}>(
    '/api/v1/projects/:projectId/sql/multi-pilots',
    {schema:{params:projectScopedParamSchema}, bodyLimit:40*1024},
    async (request, reply) => {
      if (running >= limits.concurrent) {
        throw new AppError(429, 'VALIDATION_FAILED', '双表试算并发已满，请稍后重试', {retryable:true});
      }
      const controller = new AbortController();
      const abort = () => controller.abort();
      reply.raw.once('close', abort);
      running++;
      try {
        const result = await runMultiPilot(deps, request.params.projectId, request.body, controller.signal);
        reply.header('Cache-Control', 'no-store');
        return success(result, request.id);
      } finally {
        running--;
        reply.raw.removeListener('close', abort);
      }
    }
  );
}
