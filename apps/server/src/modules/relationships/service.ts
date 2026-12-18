import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import type { AssetService } from '../assets/service.js';
import type { AuditRepository } from '../audit/repository.js';
import { getKnowledgeById } from '../knowledge/service.js';
import type { ProjectRepository } from '../projects/repository.js';
import type { TaskEventRepository } from '../tasks/events.js';
import { diagnose, suggest, type RelationInput, type Report } from './diagnostics.js';

export interface RelationshipDeps {
  db: DatabaseSync;
  projects: ProjectRepository;
  assets: AssetService;
  audit: AuditRepository;
  events: TaskEventRepository;
}

type Pin = { id: string; version: number };
type Spec = RelationInput & { label: string };
type Stored = {
  id: string; spec_json: string; knowledge_json: string; report_json: string;
  created_at: string; confirmed_at: string | null; reason: string | null;
};

export type Relation = Spec & {
  id: string;
  report: Report;
  status: 'candidate' | 'confirmed' | 'stale';
  staleReasons: string[];
  knowledge: Pin[];
  createdAt: string;
  confirmedAt: string | null;
  reason: string | null;
};

export type Edge = {
  from: string;
  to: string;
  type: 'relationship' | 'evidence' | 'knowledge';
  relationId: string;
  status: Relation['status'];
};

function requireProject(deps: RelationshipDeps, projectId: string, write = false): void {
  const project = deps.projects.findById(projectId);
  if (!project) throw new AppError(404, 'PROJECT_NOT_FOUND', '项目不存在');
  if (write && project.status !== 'active') {
    throw new AppError(409, 'PROJECT_ARCHIVED', '已归档项目不能新建或确认关系');
  }
}

function resolvePins(db: DatabaseSync, projectId: string, input: RelationInput): Pin[] {
  return (input.knowledgeIds ?? []).map((id) => {
    const k = getKnowledgeById(db, projectId, id);
    if (!k || !((k.assetId === input.leftAssetId && k.assetVersionId === input.leftVersionId) ||
                (k.assetId === input.rightAssetId && k.assetVersionId === input.rightVersionId))) {
      throw new AppError(409, 'CONFLICT', '关联需引用所选资产当前版本的已签认口径，请刷新核对');
    }
    return { id: k.id, version: k.version };
  });
}

function hydrate(db: DatabaseSync, projectId: string, record: Stored): Relation {
  const spec: Spec = JSON.parse(record.spec_json);
  const report: Report = JSON.parse(record.report_json);
  const knowledge: Pin[] = JSON.parse(record.knowledge_json);
  const reasons: string[] = [];
  const lookup = db.prepare(
    "SELECT 1 FROM assets a JOIN asset_versions v ON v.asset_id=a.id AND v.id=a.active_version_id " +
    "JOIN projects p ON p.id=a.project_id AND p.status='active' " +
    "WHERE a.project_id=? AND a.id=? AND v.project_id=a.project_id AND v.id=? " +
    "AND v.status='sealed' AND v.content_hash=? AND v.schema_hash=? " +
    "AND json_extract(v.coverage,'$.scannedRows')=? AND json_extract(v.coverage,'$.rejectedRows')=0 " +
    "AND json_extract(v.coverage,'$.missingParts')=0 AND json_array_length(v.coverage,'$.unreadRanges')=0 " +
    "AND json_extract(v.coverage,'$.acceptedParts')=? AND json_extract(v.coverage,'$.declaredParts') IS ?"
  );
  for (const side of ['left', 'right'] as const) {
    const src = report.lineage[side];
    if (!lookup.get(projectId, src.assetId, src.versionId, src.contentHash, src.schemaHash,
        src.scannedRows, src.acceptedParts, src.declaredParts)) {
      reasons.push(side === 'left' ? '左表版本已变更或不可用' : '右表版本已变更或不可用');
    }
  }
  for (const pin of knowledge) {
    const current = getKnowledgeById(db, projectId, pin.id);
    if (!current || current.version !== pin.version) {
      reasons.push('引用的口径已修订或失效，需重新核对');
      break;
    }
  }
  return {
    ...spec, id: record.id, report, knowledge, staleReasons: reasons,
    status: reasons.length ? 'stale' : record.confirmed_at ? 'confirmed' : 'candidate',
    createdAt: record.created_at, confirmedAt: record.confirmed_at, reason: record.reason
  };
}

function fetchOne(db: DatabaseSync, projectId: string, id: string): Relation | null {
  const record = db.prepare(
    'SELECT id,spec_json,knowledge_json,report_json,created_at,confirmed_at,reason ' +
    'FROM t4_relationships WHERE project_id=? AND id=?'
  ).get(projectId, id) as Stored | undefined;
  return record ? hydrate(db, projectId, record) : null;
}

/** Resolve a single exact relationship without fetching a page or re-scanning rows. */
export const getRelationshipReference=fetchOne;

/** Only reusable within the caller's read/write transaction. No name-based fallback. */
export function getConfirmedRelationship(db: DatabaseSync, projectId: string, id: string): Relation | null {
  const relation = fetchOne(db, projectId, id);
  return relation?.status === 'confirmed' && !relation.report.blocked ? relation : null;
}

function trace(relation: Relation): Edge[] {
  // Relationships are business assertions. Evidence records actual reads into a diagnostic, not SQL output.
  const { id: relationId, status, leftAssetId, rightAssetId, leftVersionId, rightVersionId } = relation;
  const diagnostic = 'diagnostic:' + relationId;
  return [
    { type: 'relationship', from: leftAssetId, to: rightAssetId, relationId, status },
    { type: 'evidence', from: leftVersionId, to: diagnostic, relationId, status },
    { type: 'evidence', from: rightVersionId, to: diagnostic, relationId, status },
    ...relation.knowledge.map((pin): Edge => ({
      type: 'knowledge', from: pin.id + '@' + pin.version, to: diagnostic, relationId, status
    }))
  ];
}

function recordEvent(deps: RelationshipDeps, projectId: string, id: string, action: string): void {
  deps.audit.append({
    projectId, actorId: LOCAL_ACTOR_ID, subject: 'relationship:' + id,
    action, outcome: 'success', safeMetadata: { relationId: id }
  });
  deps.events.append({ projectId, taskId: null, type: action, safePayload: { relationId: id } });
}

export function listRelationships(deps: RelationshipDeps, projectId: string, offset = 0, limit = 100) {
  return withReadTransaction(deps.db, () => {
    requireProject(deps, projectId);
    const rows = deps.db.prepare(
      'SELECT id,spec_json,knowledge_json,report_json,created_at,confirmed_at,reason ' +
      'FROM t4_relationships WHERE project_id=? ORDER BY created_at DESC,rowid DESC LIMIT ? OFFSET ?'
    ).all(projectId, limit + 1, offset) as unknown as Stored[];
    const items = rows.slice(0, limit).map((record) => hydrate(deps.db, projectId, record));
    return { items, edges: items.flatMap(trace), hasMore: rows.length > limit, offset };
  });
}

export function suggestions(deps: RelationshipDeps, projectId: string, leftId: string, rightId: string) {
  return withReadTransaction(deps.db, () => {
    requireProject(deps, projectId);
    return suggest(deps.assets, deps.assets.getAsset(projectId, leftId), deps.assets.getAsset(projectId, rightId));
  });
}

function evaluate(deps: RelationshipDeps, projectId: string, input: RelationInput) {
  const left = deps.assets.getAsset(projectId, input.leftAssetId);
  const right = deps.assets.getAsset(projectId, input.rightAssetId);
  const pins = resolvePins(deps.db, projectId, input);
  const report = diagnose(deps.assets, left, right, input);
  const label = left.name + ' → ' + right.name;
  return { spec: { ...input, label }, pins, report };
}

export function preview(deps: RelationshipDeps, projectId: string, input: RelationInput) {
  return withReadTransaction(deps.db, () => {
    requireProject(deps, projectId);
    return evaluate(deps, projectId, input).report;
  });
}

export function createCandidate(deps: RelationshipDeps, projectId: string, input: RelationInput) {
  return withTransaction(deps.db, () => {
    requireProject(deps, projectId, true);
    const { spec, pins, report } = evaluate(deps, projectId, input);
    const id = randomUUID();
    deps.db.prepare(
      'INSERT INTO t4_relationships(id,project_id,spec_json,knowledge_json,report_json,created_at) ' +
      'VALUES(?,?,?,?,?,?)'
    ).run(id, projectId, JSON.stringify(spec), JSON.stringify(pins), JSON.stringify(report), new Date().toISOString());
    recordEvent(deps, projectId, id, 'relationship.created');
    return fetchOne(deps.db, projectId, id)!;
  });
}

export function confirmRelationship(deps: RelationshipDeps, projectId: string, id: string, reason: string) {
  const trimmed = reason.trim();
  if (!trimmed) throw new AppError(400, 'VALIDATION_FAILED', '请填写确认依据');
  return withTransaction(deps.db, () => {
    requireProject(deps, projectId, true);
    const current = fetchOne(deps.db, projectId, id);
    if (!current) throw new AppError(404, 'ROUTE_NOT_FOUND', '关系记录不存在');
    if (current.status === 'stale') throw new AppError(409, 'CONFLICT', '关系依赖已失效，请重新检测');
    if (current.report.blocked) throw new AppError(409, 'CONFLICT', '检测存在阻断项，不能签认');
    if (current.status === 'confirmed') {
      if (current.reason === trimmed) return current;
      throw new AppError(409, 'REVISION_CONFLICT', '该关系已签认，不能改写历史依据');
    }
    // Re-read both immutable inputs; comparing the summary alone would miss altered source values.
    const proof = evaluate(deps, projectId, current);
    if (proof.report.blocked || JSON.stringify(proof.report) !== JSON.stringify(current.report)) {
      throw new AppError(409, 'CONFLICT', '诊断证据已变化，请重新检测');
    }
    const updated = deps.db.prepare(
      'UPDATE t4_relationships SET confirmed_at=?,reason=? WHERE project_id=? AND id=? AND confirmed_at IS NULL'
    ).run(new Date().toISOString(), trimmed, projectId, id);
    if (updated.changes !== 1) throw new AppError(409, 'REVISION_CONFLICT', '关系状态已变化');
    recordEvent(deps, projectId, id, 'relationship.confirmed');
    return fetchOne(deps.db, projectId, id)!;
  });
}
