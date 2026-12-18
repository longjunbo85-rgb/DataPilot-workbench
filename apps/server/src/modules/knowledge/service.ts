import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { AppError } from '../../errors.js';
import type { AuditRepository } from '../audit/repository.js';
import type { TaskEventRepository } from '../tasks/events.js';

export interface KnowledgeDeps {
  db: DatabaseSync;
  events: TaskEventRepository;
  audit: AuditRepository;
}

export type Identity = { assetId: string; assetVersionId: string; fieldKey: string };
type Candidate = {
  id: string; definition: string; unit: string; sourceRef: string; revision: number;
  actorId: string; createdAt: string;
};
type Decision = {
  id: string; candidateId: string; reason: string; revision: number;
  actorId: string; createdAt: string;
};
type Status = 'candidate' | 'confirmed' | 'conflict' | 'missing';
type Suggestion = {
  assetId: string; assetName: string; fieldKey: string; candidateId: string;
  definition: string; unit: string; sourceRef: string; score: number; basis: string[];
};
type Metadata = Identity & {
  assetName: string; fieldName: string; logicalType: string; active: number;
};
type Field = Omit<Metadata, 'active'> & {
  active: boolean; status: Status; revision: number; candidates: Candidate[];
  decisions: Decision[]; confirmed: Candidate | null; canPublish: boolean;
  impact: Array<{id: string; name: string; stale: boolean}>;
  suggestions: Suggestion[];
};
type EventRow = Identity & {
  id: string; revision: number; kind: 'candidate' | 'decision'; definition: string;
  unit: string; sourceRef: string; candidateId: string; reason: string;
  actorId: string; createdAt: string;
};
export type KnowledgeQuery = { assetId?: string; assetVersionId?: string; q?: string; status?: Status };
export type Change = Identity & {expectedRevision: number} & (
  | {kind: 'candidate'; definition: string; unit: string; sourceRef: string}
  | {kind: 'decision'; candidateId: string; reason: string}
);

function ensureProject(db: DatabaseSync, projectId: string, writing = false): boolean {
  const p = db.prepare('SELECT status FROM projects WHERE id=?').get(projectId);
  if (!p) throw new AppError(404, 'PROJECT_NOT_FOUND', '项目不存在');
  if (writing && p.status !== 'active') {
    throw new AppError(409, 'PROJECT_ARCHIVED', '项目已归档，恢复后才可修改口径');
  }
  return p.status === 'active';
}

/**
 * Resolve a signed opinion against the *latest event of exactly this version and field*.
 * A newer candidate blocks even an earlier signature; dependencies pin the decision revision.
 */
export function getKnowledgeById(db: DatabaseSync, projectId: string, id: string):
  (Identity & {id: string; version: number}) | null {
  const row = db.prepare(`
    SELECT c.id, c.asset_id AS assetId, c.asset_version_id AS assetVersionId,
           c.field_key AS fieldKey, d.revision AS version
      FROM t4_knowledge_events c
      JOIN t4_knowledge_events d ON d.project_id=c.project_id AND d.asset_id=c.asset_id
        AND d.asset_version_id=c.asset_version_id AND d.field_key=c.field_key AND d.candidate_id=c.id
      JOIN assets a ON a.id=c.asset_id AND a.project_id=c.project_id AND a.active_version_id=c.asset_version_id
      JOIN projects p ON p.id=a.project_id AND p.status='active'
      JOIN asset_versions v ON v.id=a.active_version_id AND v.asset_id=a.id
        AND v.project_id=a.project_id AND v.status='sealed'
     WHERE c.project_id=? AND c.id=? AND c.kind='candidate' AND d.kind='decision'
       AND NOT EXISTS (
         SELECT 1 FROM t4_knowledge_events n WHERE n.project_id=c.project_id
          AND n.asset_id=c.asset_id AND n.asset_version_id=c.asset_version_id AND n.field_key=c.field_key
          AND n.revision>d.revision)
  `).get(projectId, id);
  return row ? { id, assetId: String(row.assetId), assetVersionId: String(row.assetVersionId),
    fieldKey: String(row.fieldKey), version: Number(row.version) } : null;
}

function keyOf(row: Identity): string {
  return JSON.stringify([row.assetId, row.assetVersionId, row.fieldKey]);
}

function fold(metadata: Metadata, rows: EventRow[], writable: boolean): Field {
  const candidates: Candidate[] = [];
  const decisions: Decision[] = [];
  const byId = new Map<string, Candidate>();
  let confirmed: Candidate | null = null;
  // Prior rejections are not reopened by an unrelated supporting source.
  const meanings = new Set<string>();
  const meaning = (c: Candidate) => JSON.stringify([c.definition.trim(), c.unit.trim()]);
  for (const row of rows) {
    const common = {id: row.id, revision: row.revision, actorId: row.actorId, createdAt: row.createdAt};
    if (row.kind === 'candidate') {
      const entry = {...common, definition: row.definition, unit: row.unit, sourceRef: row.sourceRef};
      candidates.push(entry);
      byId.set(entry.id, entry);
      meanings.add(meaning(entry));
      confirmed = null;
    } else {
      const selection = byId.get(row.candidateId);
      if (!selection) throw new AppError(409, 'CONFLICT', '口径签认依据不完整，不可使用');
      decisions.push({...common, candidateId: row.candidateId, reason: row.reason});
      confirmed = selection;
      meanings.clear();
      meanings.add(meaning(selection));
    }
  }
  const status = confirmed ? 'confirmed' : meanings.size > 1 ? 'conflict' : candidates.length ? 'candidate' : 'missing';
  return {...metadata, active: !!metadata.active, status, revision: rows.at(-1)?.revision ?? 0,
    candidates, decisions, confirmed, canPublish: writable && !!metadata.active && !!confirmed,
    impact: [], suggestions: []};
}

function readFields(db: DatabaseSync, projectId: string, writable: boolean,
  filter: {assetId?: string; assetVersionId?: string; fieldKey?: string}): Field[] {
  const assetId = filter.assetId ?? null;
  const assetVersionId = filter.assetVersionId ?? null;
  const fieldKey = filter.fieldKey ?? null;
  const metadata = db.prepare(`
    SELECT a.id AS assetId, a.name AS assetName, v.id AS assetVersionId,
           f.stable_key AS fieldKey, f.name AS fieldName,
           COALESCE(f.confirmed_type, f.logical_type) AS logicalType,
           (v.id = a.active_version_id AND v.status='sealed') AS active
      FROM assets a
      JOIN asset_versions v ON v.asset_id=a.id AND v.project_id=a.project_id
        AND v.id=COALESCE(?, a.active_version_id) AND v.status IN ('sealed','archived')
      JOIN field_mappings m ON m.asset_version_id=v.id AND m.project_id=a.project_id
      JOIN asset_fields f ON f.id=m.field_id AND f.project_id=a.project_id AND f.asset_id=a.id
     WHERE a.project_id=? AND (? IS NULL OR a.id=?) AND (? IS NULL OR f.stable_key=?)
     ORDER BY a.name COLLATE NOCASE, a.id, m.source_ordinal, f.stable_key
  `).all(assetVersionId, projectId, assetId, assetId, fieldKey, fieldKey) as unknown as Metadata[];
  if (!metadata.length && assetId) {
    if (!db.prepare('SELECT 1 FROM assets WHERE id=? AND project_id=?').get(assetId, projectId)) {
      throw new AppError(404, 'ASSET_NOT_FOUND', '当前项目中找不到该资产');
    }
    if (fieldKey || assetVersionId) {
      throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '当前项目中找不到该字段或资产版本');
    }
  }
  const records = db.prepare(`
    SELECT e.asset_id AS assetId, e.asset_version_id AS assetVersionId, e.field_key AS fieldKey,
           e.id, e.revision, e.kind, e.definition, e.unit, e.source_ref AS sourceRef,
           e.candidate_id AS candidateId, e.reason, e.actor_id AS actorId, e.created_at AS createdAt
      FROM t4_knowledge_events e JOIN assets a ON e.asset_id=a.id AND e.project_id=a.project_id
     WHERE e.project_id=? AND e.asset_version_id=COALESCE(?,a.active_version_id)
       AND (? IS NULL OR e.asset_id=?) AND (? IS NULL OR e.field_key=?)
     ORDER BY e.asset_id, e.asset_version_id, e.field_key, e.revision
  `).all(projectId, assetVersionId, assetId, assetId, fieldKey, fieldKey) as unknown as EventRow[];
  const grouped = new Map<string, EventRow[]>();
  for (const e of records) {
    const key = keyOf(e);
    const group = grouped.get(key) ?? [];
    group.push(e);
    grouped.set(key, group);
  }
  return metadata.map(m => fold(m, grouped.get(keyOf(m)) ?? [], writable));
}

/** Read only explicit pins; neither name matches nor similar fields are dependencies. */
function attachImpact(db: DatabaseSync, projectId: string, fields: Field[]): void {
  const pins = new Map<string, Field>();
  for (const f of fields) for (const c of f.candidates) pins.set(c.id, f);
  if (!pins.size) return;
  const rows = db.prepare(`
    SELECT r.id, json_extract(r.spec_json, '$.label') AS label,
           json_extract(pin.value,'$.id') AS entry, json_extract(pin.value,'$.version') AS version
      FROM t4_relationships r, json_each(r.knowledge_json) pin
     WHERE r.project_id=? ORDER BY r.created_at DESC, r.id
  `).all(projectId);
  for (const r of rows) {
    const field = pins.get(String(r.entry));
    if (!field) continue;
    const stale = !field.canPublish || field.confirmed?.id !== r.entry || field.revision !== r.version;
    const included = field.impact.find(ref => ref.id === r.id);
    if (included) included.stale ||= stale;
    else field.impact.push({id: String(r.id), name: String(r.label || '未命名关联'), stale});
  }
}

/** Same-name suggestions are evidence for review, never a signed term or a dependency. */
function attachSuggestions(fields: Field[]): void {
  const names = new Map<string, Field[]>();
  const normalized = (v: string) => v.trim().toLocaleLowerCase('zh-CN');
  for (const f of fields) {
    if (!f.canPublish || !f.confirmed) continue;
    const key = normalized(f.fieldName);
    const group = names.get(key) ?? [];
    group.push(f);
    names.set(key, group);
  }
  for (const field of fields) {
    if (field.status !== 'missing') continue;
    for (const match of names.get(normalized(field.fieldName)) ?? []) {
      if (!match.confirmed || match.assetId === field.assetId) continue;
      const sameType = field.logicalType === match.logicalType;
      field.suggestions.push({assetId:match.assetId, assetName: match.assetName, fieldKey: match.fieldKey,
        candidateId: match.confirmed.id, definition: match.confirmed.definition, unit: match.confirmed.unit,
        sourceRef: match.confirmed.sourceRef, score: sameType ? 75 : 55,
        basis: sameType ? ['本项目同名字段 +55','逻辑类型一致 +20'] : ['本项目同名字段 +55']});
      if (field.suggestions.length === 5) break;
    }
    field.suggestions.sort((a,b) => b.score - a.score);
  }
}

export function getKnowledgeSnapshot(db: DatabaseSync, projectId: string, assetId: string,
  assetVersionId: string, fieldKey: string) {
  const active = ensureProject(db, projectId);
  const field = readFields(db, projectId, active, {assetId,assetVersionId,fieldKey})[0]!;
  return {revision: field.revision, status: field.status, confirmed: field.canPublish ? field.confirmed : null};
}

export function listKnowledge(db: DatabaseSync, projectId: string, filter: KnowledgeQuery) {
  return withReadTransaction(db, () => {
    const active = ensureProject(db, projectId);
    if (filter.assetVersionId && !filter.assetId) {
      throw new AppError(400, 'VALIDATION_FAILED', '查询历史字典须同时指定资产和版本');
    }
    const fields = readFields(db, projectId, active, filter);
    attachImpact(db, projectId, fields);
    attachSuggestions(fields);
    const coverage: Record<Status | 'total', number> =
      {total: fields.length, missing: 0, candidate: 0, conflict: 0, confirmed: 0};
    for (const field of fields) coverage[field.status]++;
    const q = filter.q?.trim().toLocaleLowerCase('zh-CN');
    const items = fields.filter(f => (!filter.status || f.status === filter.status) &&
      (!q || [f.fieldName, f.fieldKey, f.assetName, ...f.candidates.flatMap(
        c => [c.definition, c.unit, c.sourceRef])].some(text => text.toLocaleLowerCase('zh-CN').includes(q))));
    return {items, coverage};
  });
}

export function changeKnowledge(deps: KnowledgeDeps, projectId: string, change: Change): Field {
  const {db, events, audit} = deps;
  return withTransaction(db, () => {
    ensureProject(db, projectId, true);
    const current = readFields(db, projectId, true, change)[0]!;
    if (!current.active || change.expectedRevision !== current.revision) {
      throw new AppError(409, 'REVISION_CONFLICT', '字段口径或资产版本已变更，请刷新后复核');
    }
    if (change.kind === 'candidate') {
      if (current.candidates.some(c => c.definition === change.definition && c.unit === change.unit &&
        c.sourceRef === change.sourceRef)) {
        throw new AppError(409, 'CONFLICT', '该来源与释义已存在，无须重复添加');
      }
    } else {
      if (!current.candidates.some(c => c.id === change.candidateId)) {
        throw new AppError(400, 'VALIDATION_FAILED', '候选口径不属于该项目、版本和字段');
      }
      if (current.confirmed?.id === change.candidateId) {
        throw new AppError(409, 'CONFLICT', '此口径已经签认');
      }
    }
    const revision = current.revision + 1;
    const id = randomUUID();
    const decision = change.kind === 'decision';
    db.prepare(`
      INSERT INTO t4_knowledge_events
      (id,project_id,asset_id,asset_version_id,field_key,revision,kind,
       definition,unit,source_ref,candidate_id,reason,actor_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(id, projectId, change.assetId, change.assetVersionId, change.fieldKey, revision, change.kind,
      decision ? null : change.definition, decision ? null : change.unit,
      decision ? null : change.sourceRef, decision ? change.candidateId : null,
      decision ? change.reason : null, LOCAL_ACTOR_ID, new Date().toISOString());
    const safe = {eventId:id, assetId:change.assetId, assetVersionId:change.assetVersionId, revision};
    const action = decision ? 'knowledge.confirmed' : 'knowledge.proposed';
    events.append({projectId, taskId:null, type:action, safePayload:safe});
    audit.append({projectId, actorId:LOCAL_ACTOR_ID, subject:id, action, outcome:'success', safeMetadata:safe});
    const updated = readFields(db, projectId, true, change)[0]!;
    attachImpact(db, projectId, [updated]);
    return updated;
  });
}
