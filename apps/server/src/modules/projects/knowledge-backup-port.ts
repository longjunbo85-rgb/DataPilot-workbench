import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { Ajv } from 'ajv';
import { isIsoUtcDateTime, type AssetDetail } from '@datapilot/contracts';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import { AppError } from '../../errors.js';
import type { AssetService } from '../assets/service.js';
import { diagnose, type RelationInput, type Report } from '../relationships/diagnostics.js';
import type { BackupVersion } from './backup-manifest.js';

type Event = {
  id: string; projectId: string; assetId: string; assetVersionId: string; fieldKey: string;
  actorId: string; createdAt: string; revision: number;
} & (
  | {kind: 'candidate'; definition: string; unit: string; sourceRef: string; candidateId: null; reason: null}
  | {kind: 'decision'; definition: null; unit: null; sourceRef: null; candidateId: string; reason: string}
);
type Assertion = {
  id: string; projectId: string; spec: RelationInput & {label: string};
  knowledge: Array<{id: string; version: number}>; report: Report;
  createdAt: string; confirmedAt: string | null; reason: string | null;
};

/** Store the facts, never a computed "confirmed", "stale" or "canPublish" flag. */
export type KnowledgeSnapshot = {events: Event[]; relationships: Assertion[]};
type AssetFields = ReadonlyMap<string, ReadonlySet<string>>;
type Remap = {
  assetIds: ReadonlyMap<string, string>;
  versionIds: ReadonlyMap<string, string>;
  assets: AssetService;
};

function invalid(message: string): never {
  throw new AppError(400, 'BACKUP_INVALID', '字典与关联备份无效：' + message);
}

// No coercion, ignored properties, or arbitrary JSON columns from an uploaded ZIP.
const ajv = new Ajv({ownProperties: true, strict: true, inlineRefs: false});
ajv.addFormat('utc', isIsoUtcDateTime);
const object = (properties: Record<string, unknown>, optional: string[] = []) => ({
  type: 'object', additionalProperties: false, properties,
  required: Object.keys(properties).filter(k => !optional.includes(k))
});
const array = (items: object, maxItems: number) => ({type: 'array', items, maxItems});
const text = (maxLength: number, empty = false) => ({
  type: 'string', maxLength, pattern: '^[^\\u0000]*$', ...(empty ? {} : {minLength: 1, allOf: [{pattern: '\\S'}]})
});
const nil = {type: 'null'};
const nullable = (schema: object) => ({anyOf: [nil, schema]});
const id = {type: 'string', pattern: '^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$'};
const date = {type: 'string', format: 'utc'};
const hash = {type: 'string', pattern: '^[a-f0-9]{64}$'};
const bool = {type: 'boolean'};
const count = {type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER};
const positive = {...count, minimum: 1};
const rows = {...positive, maximum: 20_000};
const days = {type: 'integer', minimum: -36525, maximum: 36525};
const keys = {...array(text(512), 8), minItems: 1, uniqueItems: true};
const fraction = {type: 'number', minimum: 0, maximum: 1};
const expansion = {type: 'number', minimum: 0, maximum: 20_000};
const base = {id, projectId: id, assetId: id, assetVersionId: id, fieldKey: text(1024),
  revision: positive, actorId: {const: LOCAL_ACTOR_ID}, createdAt: date};
const spec = object({
  label: text(512), leftAssetId: id, leftVersionId: id, leftKeys: keys,
  rightAssetId: id, rightVersionId: id, rightKeys: keys,
  cardinality: {enum: ['1:1','1:N','N:1','N:N']},
  window: object({leftKey: text(512), rightKey: text(512), minDays: days, maxDays: days}),
  knowledgeIds: {...array(id, 32), uniqueItems: true}
}, ['window','knowledgeIds']);
const side = object({assetId: id, versionId: id, contentHash: hash, schemaHash: hash, coordinateHash: hash,
  scannedRows: rows, acceptedParts: positive, declaredParts: nullable(positive), versionNumber: positive});
const issue = object({side: {enum: ['left','right']}, kind: {enum: [
  'missing_key','invalid_date','duplicate_key','unmatched','outside_window'
]}, blocking: bool, part: positive, row: positive, key: text(120)});
const report = object({
  leftRows: rows, rightRows: rows, leftDuplicates: count, rightDuplicates: count,
  leftMissing: count, rightMissing: count, leftInvalidDate: count, rightInvalidDate: count,
  leftUnmatched: count, rightUnmatched: count, leftCoverage: fraction, rightCoverage: fraction,
  leftExpansion: expansion, rightExpansion: expansion, matchedPairs: count, blockingCount: count,
  issueCount: count, issues: array(issue, 100), issuesTruncated: bool, blocked: bool,
  warnings: array(text(512), 10), lineage: object({left: side, right: side})
});
const isSnapshot = ajv.compile<KnowledgeSnapshot>(object({
  events: array({oneOf: [
    object({...base, kind: {const: 'candidate'}, definition: text(2000), unit: text(60, true),
      sourceRef: text(500), candidateId: nil, reason: nil}),
    object({...base, kind: {const: 'decision'}, definition: nil, unit: nil, sourceRef: nil,
      candidateId: id, reason: text(1000)})
  ]}, 50_000),
  relationships: array(object({id, projectId: id, spec, knowledge: array(object({id, version: positive}), 32),
    report, createdAt: date, confirmedAt: nullable(date), reason: nullable(text(500))}), 10_000)
}));

function scope(e: Event): string {
  return JSON.stringify([e.assetId, e.assetVersionId, e.fieldKey]);
}

function checkReport(r: Assertion, evidence?: ReadonlyMap<string, BackupVersion>): void {
  const {spec: s, report: p, confirmedAt, reason} = r;
  if (s.leftAssetId === s.rightAssetId || s.leftKeys.length !== s.rightKeys.length ||
      (s.window && s.window.minDays > s.window.maxDays)) invalid('关联键或日期窗口不成立');
  if ((confirmedAt === null) !== (reason === null) ||
      (confirmedAt && (confirmedAt < r.createdAt || p.blocked || reason !== reason?.trim()))) {
    invalid('关联签认依据或时间不成立');
  }
  if (p.blocked !== (p.blockingCount > 0 || !p.matchedPairs) ||
      p.blockingCount > p.issueCount || p.matchedPairs > p.leftRows * p.rightRows ||
      p.issues.length !== Math.min(100, p.issueCount) || p.issuesTruncated !== (p.issueCount > 100) ||
      p.issues.filter(i => i.blocking).length !== Math.min(100, p.blockingCount)) invalid('诊断统计不一致');
  for (const [part, assetId, versionId, scanned, factor] of [
    [p.lineage.left, s.leftAssetId, s.leftVersionId, p.leftRows, p.leftExpansion],
    [p.lineage.right, s.rightAssetId, s.rightVersionId, p.rightRows, p.rightExpansion]
  ] as const) {
    if (part.assetId !== assetId || part.versionId !== versionId || part.scannedRows !== scanned ||
        (part.declaredParts !== null && part.declaredParts !== part.acceptedParts) ||
        factor !== p.matchedPairs / scanned) {
      invalid('诊断血缘与输入不一致');
    }
    if (evidence) {
      const v = evidence.get(versionId);
      if (!v || v.id !== versionId || v.versionNumber !== part.versionNumber ||
          v.contentHash !== part.contentHash || v.schemaHash !== part.schemaHash ||
          v.recordCount !== scanned || v.rejectedCount !== 0 || v.parts.length !== part.acceptedParts ||
          v.declaredParts !== part.declaredParts || (v.sealedAt ?? v.createdAt) > r.createdAt) {
        invalid('诊断证据与所引用的资产版本清单不符');
      }
    }
  }
}

/** Validate all references against the archive's own project, never the live workspace.
 * The pinned revision is the decision's revision, NOT the candidate's revision or the latest one. */
export function validateKnowledge(raw: unknown, sourceProjectId: string,
  assetVersions: ReadonlyMap<string,string>, assetFields?: AssetFields,
  evidence?: ReadonlyMap<string, BackupVersion>): KnowledgeSnapshot {
  if (!isSnapshot(raw)) invalid('记录结构、类型或长度有误');
  const seen = new Set<string>();
  const known = (projectId: string, key: string) => {
    if (projectId !== sourceProjectId || seen.has(key) || key === sourceProjectId ||
        assetVersions.has(key) || assetFields?.has(key)) invalid('项目范围或记录标识有误');
    seen.add(key);
  };
  const fields = (asset: string, version: string, columns: string[]) => {
    if (assetVersions.get(version) !== asset ||
        (assetFields && columns.some(col => !assetFields.get(asset)?.has(col)))) {
      invalid('引用了未随备份提供的资产、版本或字段');
    }
  };
  const candidates = new Map<string, Event>();
  const histories = new Map<string, Event[]>();
  const duplicates = new Set<string>();
  for (const e of raw.events) {
    known(e.projectId, e.id);
    fields(e.assetId, e.assetVersionId, [e.fieldKey]);
    if (evidence) {
      const v = evidence.get(e.assetVersionId);
      if (!v || (v.sealedAt ?? v.createdAt) > e.createdAt) invalid('口径早于对应的资产版本');
    }
    const key = scope(e);
    const chain = histories.get(key) ?? [];
    const prev = chain.at(-1);
    if (e.revision !== chain.length + 1 || (prev && prev.createdAt > e.createdAt)) {
      invalid('字段历史存在断档、重复或倒序');
    }
    if (e.kind === 'candidate') {
      const fingerprint = JSON.stringify([key,e.definition,e.unit,e.sourceRef]);
      if (duplicates.has(fingerprint)) invalid('候选依据重复');
      duplicates.add(fingerprint);
      candidates.set(e.id, e);
    } else {
      const candidate = candidates.get(e.candidateId);
      if (!candidate || scope(candidate) !== key || prev?.candidateId === e.candidateId) {
        invalid('签认没有对应的本字段候选或重复签认');
      }
    }
    chain.push(e);
    histories.set(key, chain);
  }
  for (const r of raw.relationships) {
    known(r.projectId, r.id);
    checkReport(r, evidence);
    const s = r.spec;
    fields(s.leftAssetId, s.leftVersionId, s.window ? [...s.leftKeys, s.window.leftKey] : s.leftKeys);
    fields(s.rightAssetId, s.rightVersionId, s.window ? [...s.rightKeys, s.window.rightKey] : s.rightKeys);
    if (r.knowledge.length !== (s.knowledgeIds?.length ?? 0)) invalid('关联口径数量不符');
    for (const [index, pin] of r.knowledge.entries()) {
      const c = candidates.get(pin.id);
      if (!c || pin.id !== s.knowledgeIds?.[index] ||
          (c.assetVersionId !== s.leftVersionId && c.assetVersionId !== s.rightVersionId)) {
        invalid('关联口径不属于该次诊断的输入版本');
      }
      const history = histories.get(scope(c))!;
      const decision = history[pin.version - 1];
      const next = history[pin.version];
      if (!decision || decision.candidateId !== c.id || decision.createdAt > r.createdAt ||
          (next && next.createdAt < (r.confirmedAt ?? r.createdAt))) invalid('引用的口径在关联时未有效签认');
    }
  }
  return raw;
}

/** A field can exist on the asset without being mapped on this particular version. */
function mappedField(db: DatabaseSync, projectId: string) {
  const lookup = db.prepare(`
    SELECT 1 FROM assets a
    JOIN asset_versions v ON v.asset_id=a.id AND v.project_id=a.project_id
    JOIN field_mappings m ON m.asset_version_id=v.id AND m.project_id=a.project_id
    JOIN asset_fields f ON f.id=m.field_id AND f.asset_id=a.id AND f.project_id=a.project_id
    WHERE a.project_id=? AND a.id=? AND v.id=? AND f.stable_key=? AND v.status IN ('sealed','archived')
  `);
  return (assetId: string, versionId: string, fieldKey: string) => {
    if (!lookup.get(projectId, assetId, versionId, fieldKey)) invalid('找不到该资产版本的字段映射');
  };
}

export function collectKnowledge(db: DatabaseSync, projectId: string): KnowledgeSnapshot {
  const events = db.prepare(`
    SELECT id, project_id AS projectId, asset_id AS assetId, asset_version_id AS assetVersionId,
           field_key AS fieldKey, revision, kind, definition, unit, source_ref AS sourceRef,
           candidate_id AS candidateId, reason, actor_id AS actorId, created_at AS createdAt
      FROM t4_knowledge_events WHERE project_id=? ORDER BY rowid
  `).all(projectId);
  const relationships = db.prepare(`
    SELECT id, project_id AS projectId, spec_json, knowledge_json, report_json,
           created_at AS createdAt, confirmed_at AS confirmedAt, reason
      FROM t4_relationships WHERE project_id=? ORDER BY rowid
  `).all(projectId).map(({spec_json, knowledge_json, report_json, ...r}) => ({
    ...r, spec: JSON.parse(String(spec_json)), knowledge: JSON.parse(String(knowledge_json)),
    report: JSON.parse(String(report_json))
  }));
  const versions = new Map<string,string>();
  for (const v of db.prepare(`
    SELECT v.id, v.asset_id FROM asset_versions v JOIN assets a ON v.asset_id=a.id AND v.project_id=a.project_id
     WHERE a.project_id=? AND v.status IN ('sealed','archived')
  `).all(projectId)) versions.set(String(v.id), String(v.asset_id));
  const snapshot = validateKnowledge({events,relationships}, projectId, versions);
  const field = mappedField(db, projectId);
  for (const e of snapshot.events) field(e.assetId, e.assetVersionId, e.fieldKey);
  for (const {spec: s} of snapshot.relationships) {
    for (const k of s.leftKeys) field(s.leftAssetId, s.leftVersionId, k);
    for (const k of s.rightKeys) field(s.rightAssetId, s.rightVersionId, k);
    if (s.window) {
      field(s.leftAssetId, s.leftVersionId, s.window.leftKey);
      field(s.rightAssetId, s.rightVersionId, s.window.rightKey);
    }
  }
  return snapshot;
}

function mapped(ids: ReadonlyMap<string,string>, old: string): string {
  const value = ids.get(old);
  if (!value || value === old) invalid('标识未重新分配');
  return value;
}

/** Replay immutable row evidence; metadata and a user-provided ZIP checksum alone are not proof.
 * An archived version is viewed as it was at diagnosis, without switching it in the database. */
function evidenceReplay(db: DatabaseSync, projectId: string, assets: AssetService) {
  const field = mappedField(db, projectId);
  const views = new Map<string, AssetDetail>();
  const replayed = new Map<string, Report>();
  function view(assetId: string, versionId: string, keys: string[], timeKey?: string): AssetDetail {
    for (const k of keys) field(assetId, versionId, k);
    if (timeKey) field(assetId, versionId, timeKey);
    const cached = views.get(versionId);
    if (cached && cached.id === assetId) return cached;
    const asset = assets.getAsset(projectId, assetId);
    const version = assets.getVersion(projectId, versionId);
    if (!asset.activeVersion || !version || version.assetId !== assetId ||
        (version.status !== 'sealed' && version.status !== 'archived')) invalid('找不到诊断版本');
    // diagnose reads fields and activeVersion.version, then scans this exact version's own row store.
    const result: AssetDetail = {...asset, activeVersionId: versionId,
      activeVersion: {...asset.activeVersion, version: {...version, status: 'sealed'}}};
    views.set(versionId, result);
    return result;
  }
  return (s: RelationInput, report: Report): Report => {
    const key = JSON.stringify([s.leftAssetId, s.leftVersionId, s.leftKeys, s.rightAssetId,
      s.rightVersionId, s.rightKeys, s.cardinality, s.window]);
    let proof = replayed.get(key);
    if (!proof) {
      const left = view(s.leftAssetId, s.leftVersionId, s.leftKeys, s.window?.leftKey);
      const right = view(s.rightAssetId, s.rightVersionId, s.rightKeys, s.window?.rightKey);
      try {
        proof = diagnose(assets, left, right, s);
      } catch (error) {
        if (error instanceof AppError) invalid('源行、字段或诊断输入无法复核');
        throw error;
      }
      replayed.set(key, proof);
    }
    const expected = {...report, lineage: {
      left: {...report.lineage.left, assetId:s.leftAssetId, versionId:s.leftVersionId},
      right: {...report.lineage.right, assetId:s.rightAssetId, versionId:s.rightVersionId}
    }};
    if (!isDeepStrictEqual(proof, expected)) invalid('复算结果与归档诊断不一致');
    return proof;
  };
}

/** Called only by the project restore transaction, after the source files and versions are rebuilt.
 * Remap structural identifiers only. An ID appearing in a user's definition/reason is literal text. */
export function restoreKnowledge(db: DatabaseSync, projectId: string, snapshot: KnowledgeSnapshot, remap: Remap) {
  if (!db.isTransaction) throw new Error('字典与关联必须在项目恢复事务内写入');
  const {assetIds, versionIds, assets} = remap;
  if (new Set(assetIds.values()).size !== assetIds.size || new Set(versionIds.values()).size !== versionIds.size) {
    invalid('不同的资产或版本被合并');
  }
  const field = mappedField(db, projectId);
  const eventIds = new Map<string,string>();
  const relationIds = new Map<string,string>();
  const writeEvent = db.prepare(`
    INSERT INTO t4_knowledge_events
      (id,project_id,asset_id,asset_version_id,field_key,revision,kind,definition,unit,source_ref,
       candidate_id,reason,actor_id,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  for (const e of snapshot.events) {
    const assetId = mapped(assetIds, e.assetId);
    const versionId = mapped(versionIds, e.assetVersionId);
    field(assetId, versionId, e.fieldKey);
    const newId = randomUUID();
    writeEvent.run(newId, projectId, assetId, versionId, e.fieldKey, e.revision, e.kind,
      e.definition, e.unit, e.sourceRef, e.candidateId ? mapped(eventIds, e.candidateId) : null,
      e.reason, e.actorId, e.createdAt);
    eventIds.set(e.id, newId);
  }
  const replay = evidenceReplay(db, projectId, assets);
  const writeRelation = db.prepare(`
    INSERT INTO t4_relationships (id,project_id,spec_json,knowledge_json,report_json,created_at,confirmed_at,reason)
    VALUES (?,?,?,?,?,?,?,?)
  `);
  for (const r of snapshot.relationships) {
    const s = r.spec;
    const input = {...s, leftAssetId: mapped(assetIds, s.leftAssetId), leftVersionId: mapped(versionIds, s.leftVersionId),
      rightAssetId: mapped(assetIds, s.rightAssetId), rightVersionId: mapped(versionIds, s.rightVersionId),
      knowledgeIds: s.knowledgeIds?.map(k => mapped(eventIds, k))};
    const pins = r.knowledge.map(k => ({id: mapped(eventIds, k.id), version: k.version}));
    const proof = replay(input, r.report);
    const newId = randomUUID();
    writeRelation.run(newId, projectId, JSON.stringify(input), JSON.stringify(pins),
      JSON.stringify(proof), r.createdAt, r.confirmedAt, r.reason);
    relationIds.set(r.id, newId);
  }
  return {eventIds, relationIds};
}
