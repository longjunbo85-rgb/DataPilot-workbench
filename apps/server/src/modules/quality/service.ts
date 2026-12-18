import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AssetVersionSummary,
  CleaningPlan,
  CleaningPlanOptions,
  CreateCleaningPlanRequest,
  CreateQualityRuleRequest,
  CreateRuleMappingRequest,
  QualityBatch,
  QualityBatchDetail,
  QualityDetailCoverage,
  QualityIssuePage,
  QualityIssueStatus,
  QualityRecheck,
  QualityRuleArgs,
  QualityRuleKind,
  QualityRuleMapping,
  QualityRuleSummary,
  QualityScore,
  RuleSeverity,
  StartQualityBatchRequest,
  UpdateQualityRuleRequest
} from '@datapilot/contracts';
import {
  CleaningApplier,
  QualityEvaluator,
  buildReconciliation,
  computeScoreFromStats,
  fingerprintOf,
  normalizeCleaningOptions,
  scopeForKind,
  validateRuleArgs,
  type EvaluateStats,
  type FieldInput,
  type IssueDraft,
  type RowInput,
  type RuleInput
} from '@datapilot/quality';
import { AppError } from '../../errors.js';
import { withTransaction } from '../../db/transaction.js';
import type { AuditRepository } from '../audit/repository.js';
import type { TaskEventRepository } from '../tasks/events.js';
import type { ProjectRepository } from '../projects/repository.js';
import type { AssetService } from '../assets/service.js';
import type { NormalizedRowRecord } from '../assets/ndjson.js';
import { QualityRepository, type IssueFilter, type PlanRow } from './repository.js';

interface RuleSnapshotEntry {
  id: string;
  versionId: string;
  name: string;
  kind: QualityRuleKind;
  severity: RuleSeverity;
  args: QualityRuleArgs;
  fieldKeys: string[];
  keyFields: string[];
  versionNumber: number;
}

export interface QualityServiceDeps {
  repo: QualityRepository;
  assets: AssetService;
  projects: ProjectRepository;
  events: TaskEventRepository;
  audit: AuditRepository;
  db: DatabaseSync;
}

const MAX_STORED_ISSUES = 20000;
const MAX_STORED_CHANGES = 20000;

/** 明细上限可通过环境变量调低用于验证；总数、评分与阻断判断不随上限变化。 */
function issueDetailLimit(): number {
  const raw = Number(process.env.DATAPILOT_QUALITY_DETAIL_LIMIT ?? MAX_STORED_ISSUES);
  if (!Number.isFinite(raw) || raw < 1) {
    return MAX_STORED_ISSUES;
  }
  return Math.min(Math.floor(raw), MAX_STORED_ISSUES);
}

function detailCoverage(input: {
  stored: number;
  total: number;
  limit: number;
}): QualityDetailCoverage {
  const complete = input.stored >= input.total;
  return {
    stored: input.stored,
    total: input.total,
    limit: input.limit,
    complete,
    note: complete
      ? `异常明细已保存全部 ${input.total} 条；计数、评分与阻断判断基于全量结果`
      : `异常明细仅保存 ${input.stored}/${input.total} 条（上限 ${input.limit}）；计数、评分与阻断判断基于全量结果，明细列表与导出不含未保存部分`
  };
}

function normalizeRuleName(raw: string): string {
  const name = raw.trim();
  if (name.length === 0 || name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new AppError(400, 'VALIDATION_FAILED', '规则名称长度无效或包含控制字符', {
      details: [{ path: 'name', message: '长度 1–120，不允许控制字符' }]
    });
  }
  return name;
}

function toRowInput(row: NormalizedRowRecord, partId: string | null): RowInput {
  return {
    recordNumber: row.n,
    partOrdinal: row.p,
    partId,
    sourceRow: row.s,
    values: row.r,
    parseErrors: row.e ?? {}
  };
}

export class QualityService {
  private readonly repo: QualityRepository;
  private readonly assets: AssetService;
  private readonly projects: ProjectRepository;
  private readonly events: TaskEventRepository;
  private readonly audit: AuditRepository;
  private readonly db: DatabaseSync;

  constructor(deps: QualityServiceDeps) {
    this.repo = deps.repo;
    this.assets = deps.assets;
    this.projects = deps.projects;
    this.events = deps.events;
    this.audit = deps.audit;
    this.db = deps.db;
  }

  private project(projectId: string): void {
    if (!this.projects.findById(projectId)) {
      throw new AppError(404, 'PROJECT_NOT_FOUND', '项目不存在');
    }
  }

  /* ------------------------------- 规则 ------------------------------- */

  listRules(projectId: string): QualityRuleSummary[] {
    this.project(projectId);
    return this.repo.listRules(projectId).map((row) => this.repo.mapRule(row));
  }

  createRule(projectId: string, input: CreateQualityRuleRequest, actorId: string): QualityRuleSummary {
    this.project(projectId);
    const name = normalizeRuleName(input.name);
    if (this.repo.findRuleByName(projectId, name)) {
      throw new AppError(409, 'QUALITY_RULE_INVALID', '同一项目已存在同名规则', {
        details: [{ path: 'name', message: name }]
      });
    }
    const validation = validateRuleArgs(input.kind, input.args);
    if (!validation.valid) {
      throw new AppError(400, 'QUALITY_RULE_INVALID', '规则参数不合法', {
        details: validation.errors
      });
    }
    const severity = input.severity ?? 'warning';
    const ruleId = randomUUID();
    const versionId = randomUUID();
    withTransaction(this.db, () => {
      this.repo.insertRule({
        id: ruleId,
        projectId,
        name,
        description: input.description ?? null,
        kind: input.kind,
        scope: scopeForKind(input.kind),
        severity,
        args: validation.normalized,
        versionId
      });
    });
    this.audit.append({
      projectId,
      actorId,
      subject: `quality-rule:${ruleId}`,
      action: 'quality.rule.create',
      outcome: 'success',
      safeMetadata: { name, kind: input.kind, severity }
    });
    const row = this.repo.findRule(projectId, ruleId);
    if (!row) {
      throw new AppError(500, 'INTERNAL_ERROR', '规则写入后无法读取');
    }
    return this.repo.mapRule(row);
  }

  updateRule(
    projectId: string,
    ruleId: string,
    input: UpdateQualityRuleRequest,
    actorId: string
  ): QualityRuleSummary {
    this.project(projectId);
    const current = this.repo.findRule(projectId, ruleId);
    if (!current) {
      throw new AppError(404, 'QUALITY_RULE_NOT_FOUND', '质量规则不存在');
    }
    if (current.current_version !== input.expectedVersion) {
      throw new AppError(409, 'REVISION_CONFLICT', `规则已被修改（当前版本 ${current.current_version}）`, {
        details: [{ path: 'expectedVersion', message: `当前版本 ${current.current_version}` }]
      });
    }
    const name = input.name !== undefined ? normalizeRuleName(input.name) : current.name;
    if (name !== current.name && this.repo.findRuleByName(projectId, name)) {
      throw new AppError(409, 'QUALITY_RULE_INVALID', '同一项目已存在同名规则', {
        details: [{ path: 'name', message: name }]
      });
    }
    const args = input.args ?? (JSON.parse(current.args) as QualityRuleArgs);
    const validation = validateRuleArgs(current.kind, args);
    if (!validation.valid) {
      throw new AppError(400, 'QUALITY_RULE_INVALID', '规则参数不合法', {
        details: validation.errors
      });
    }
    const severity = input.severity ?? current.severity;
    const versionId = randomUUID();
    const newVersion = current.current_version + 1;
    withTransaction(this.db, () => {
      this.repo.insertRuleVersion({
        id: versionId,
        ruleId,
        projectId,
        version: newVersion,
        kind: current.kind,
        scope: current.scope,
        severity,
        args: validation.normalized
      });
      this.repo.updateRule({
        projectId,
        ruleId,
        name,
        description: input.description !== undefined ? input.description : current.description,
        severity,
        args: validation.normalized,
        versionId,
        newVersion
      });
      this.repo.updateMappingsRuleVersion(ruleId, versionId);
    });
    this.audit.append({
      projectId,
      actorId,
      subject: `quality-rule:${ruleId}`,
      action: 'quality.rule.update',
      outcome: 'success',
      safeMetadata: { version: newVersion }
    });
    const row = this.repo.findRule(projectId, ruleId);
    return this.repo.mapRule(row as NonNullable<typeof row>);
  }

  listRuleVersions(projectId: string, ruleId: string): ReturnType<QualityRepository['listRuleVersions']> {
    this.project(projectId);
    if (!this.repo.findRule(projectId, ruleId)) {
      throw new AppError(404, 'QUALITY_RULE_NOT_FOUND', '质量规则不存在');
    }
    return this.repo.listRuleVersions(ruleId);
  }

  listMappings(
    projectId: string,
    filter: { assetId?: string; assetVersionId?: string }
  ): QualityRuleMapping[] {
    this.project(projectId);
    return this.repo.listMappings(projectId, filter).map((row) => this.repo.mapMapping(row));
  }

  createMapping(
    projectId: string,
    input: CreateRuleMappingRequest,
    actorId: string
  ): QualityRuleMapping {
    this.project(projectId);
    const rule = this.repo.findRule(projectId, input.ruleId);
    if (!rule) {
      throw new AppError(404, 'QUALITY_RULE_NOT_FOUND', '质量规则不存在');
    }
    const version = this.assets.getVersion(projectId, input.assetVersionId);
    if (!version) {
      throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '资产版本不存在');
    }
    const versionId = rule.version_id ?? this.repo.currentRuleVersionId(rule.id, rule.current_version);
    if (!versionId) {
      throw new AppError(409, 'QUALITY_RULE_INVALID', '规则版本缺失');
    }
    const existing = this.repo
      .listMappings(projectId, { assetVersionId: input.assetVersionId })
      .find((mapping) => mapping.rule_id === rule.id);
    if (existing) {
      throw new AppError(409, 'QUALITY_RULE_INVALID', '该规则已映射到此资产版本', {
        details: [{ path: 'ruleId', message: rule.name }]
      });
    }
    const args = JSON.parse(rule.args) as QualityRuleArgs;
    const fieldKeys = (input.fieldKeys ?? args.fieldKeys ?? []).filter(
      (key) => key.trim().length > 0
    );
    if (fieldKeys.length > 0) {
      const fields = this.assets.listVersionFields(version.assetId);
      const unknown = fieldKeys.filter((key) => !fields.some((field) => field.stableKey === key));
      if (unknown.length > 0) {
        throw new AppError(400, 'VALIDATION_FAILED', '映射字段不存在', {
          details: unknown.map((key) => ({ path: 'fieldKeys', message: key }))
        });
      }
    }
    const id = randomUUID();
    withTransaction(this.db, () => {
      this.repo.insertMapping({
        id,
        projectId,
        ruleId: rule.id,
        ruleVersionId: versionId,
        assetId: version.assetId,
        assetVersionId: input.assetVersionId,
        fieldKeys
      });
    });
    this.audit.append({
      projectId,
      actorId,
      subject: `quality-mapping:${id}`,
      action: 'quality.mapping.create',
      outcome: 'success',
      safeMetadata: { ruleId: rule.id, assetVersionId: input.assetVersionId }
    });
    const created = this.repo.findMapping(projectId, id);
    if (!created) {
      throw new AppError(500, 'INTERNAL_ERROR', '映射写入后无法读取');
    }
    return this.repo.mapMapping(created);
  }

  deleteMapping(projectId: string, mappingId: string, actorId: string): void {
    this.project(projectId);
    const mapping = this.repo.findMapping(projectId, mappingId);
    if (!mapping) {
      throw new AppError(404, 'QUALITY_RULE_NOT_FOUND', '规则映射不存在');
    }
    this.repo.deleteMapping(projectId, mappingId);
    this.audit.append({
      projectId,
      actorId,
      subject: `quality-mapping:${mappingId}`,
      action: 'quality.mapping.delete',
      outcome: 'success',
      safeMetadata: {}
    });
  }

  /* ------------------------------- 检测 ------------------------------- */

  private buildSnapshot(projectId: string, assetVersionId: string, ruleIds?: string[]): RuleSnapshotEntry[] {
    const mappings = this.repo
      .listMappings(projectId, { assetVersionId })
      .filter((mapping) => mapping.enabled === 1)
      .filter((mapping) => !ruleIds || ruleIds.includes(mapping.rule_id));
    const entries: RuleSnapshotEntry[] = [];
    for (const mapping of mappings) {
      const version = this.repo.findRuleVersion(mapping.rule_version_id);
      if (!version) {
        continue;
      }
      const args = JSON.parse(version.args) as QualityRuleArgs;
      entries.push({
        id: version.rule_id,
        versionId: version.id,
        name: version.name,
        kind: version.kind,
        severity: version.severity,
        args,
        fieldKeys: JSON.parse(mapping.field_keys) as string[],
        keyFields: args.keyFields ?? [],
        versionNumber: version.version
      });
    }
    return entries;
  }

  startBatch(
    projectId: string,
    input: StartQualityBatchRequest,
    actorId: string
  ): QualityBatch {
    this.project(projectId);
    const version = this.assets.getVersion(projectId, input.assetVersionId);
    if (!version) {
      throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '资产版本不存在');
    }
    const snapshot = this.buildSnapshot(projectId, input.assetVersionId, input.ruleIds);
    if (snapshot.length === 0) {
      throw new AppError(400, 'VALIDATION_FAILED', '没有启用的规则映射，请先映射规则', {
        details: [{ path: 'assetVersionId', message: '至少映射一条规则' }]
      });
    }
    const batchId = randomUUID();
    this.repo.insertBatch({
      id: batchId,
      projectId,
      assetId: version.assetId,
      assetVersionId: input.assetVersionId,
      ruleSnapshot: snapshot,
      totalRows: version.coverage.scannedRows
    });
    setImmediate(() => {
      void this.runBatch(projectId, batchId, actorId).catch(() => {
        // runBatch 内部已记录失败状态。
      });
    });
    const row = this.repo.findBatch(projectId, batchId);
    return this.repo.mapBatch(row as NonNullable<typeof row>);
  }

  private async runBatch(projectId: string, batchId: string, actorId: string): Promise<void> {
    const batch = this.repo.findBatch(projectId, batchId);
    if (!batch) {
      return;
    }
    try {
      this.repo.markBatchRunning(batchId);
      const snapshot = JSON.parse(batch.rule_snapshot) as RuleSnapshotEntry[];
      const version = this.assets.getVersion(projectId, batch.asset_version_id);
      if (!version) {
        throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '资产版本不存在');
      }
      const fields = this.assets.listVersionFields(batch.asset_id);
      const parts = this.assets.listVersionParts(batch.asset_version_id);
      const partByOrdinal = new Map(parts.map((part) => [part.ordinal, part.id]));
      const evaluator = new QualityEvaluator(
        snapshot as unknown as RuleInput[],
        fields as unknown as FieldInput[],
        { maxIssues: issueDetailLimit() }
      );
      const scan = await this.assets.scanVersionRows(
        projectId,
        batch.asset_version_id,
        (rows) => {
          for (const row of rows) {
            evaluator.addRow(toRowInput(row, partByOrdinal.get(row.p) ?? null));
          }
        },
        {
          shouldCancel: () => this.repo.cancelRequested(batchId),
          chunkBytes: 64 * 1024
        }
      );
      if (scan.cancelled || this.repo.cancelRequested(batchId)) {
        this.repo.cancelBatch(batchId);
        this.events.append({
          projectId,
          taskId: null,
          type: 'quality.batch.cancelled',
          safePayload: { batchId, scannedRows: scan.rowCount }
        });
        return;
      }
      const result = evaluator.finish();
      this.repo.updateBatchProgress(batchId, scan.rowCount);
      this.persistResults({
        projectId,
        batchId,
        assetId: batch.asset_id,
        version,
        snapshot,
        issues: result.issues,
        stats: result.stats,
        scannedRows: scan.rowCount,
        actorId
      });
    } catch (error) {
      this.repo.failBatch(batchId, error instanceof AppError ? error.message : '质量检测失败');
      this.events.append({
        projectId,
        taskId: null,
        type: 'quality.batch.failed',
        safePayload: { batchId }
      });
    }
  }

  private persistResults(input: {
    projectId: string;
    batchId: string;
    assetId: string;
    version: AssetVersionSummary;
    snapshot: RuleSnapshotEntry[];
    issues: IssueDraft[];
    stats: EvaluateStats;
    scannedRows: number;
    actorId: string;
  }): { counts: QualityBatch['counts']; score: QualityScore } {
    const counts: QualityBatch['counts'] = {
      scannedRows: input.scannedRows,
      rejectedRows: input.version.coverage.rejectedRows,
      issueRows: input.stats.issueRows,
      issueCount: input.stats.issueCount,
      keyEncoding: 'tuple-v2',
      blockingCount: input.stats.severity.blocking,
      warningCount: input.stats.severity.warning,
      infoCount: input.stats.severity.info,
      truncated: !input.stats.complete,
      detail: detailCoverage({
        stored: input.issues.length,
        total: input.stats.issueCount,
        limit: input.stats.detailLimit
      })
    };
    const score = computeScoreFromStats(
      input.snapshot as unknown as RuleInput[],
      input.stats,
      Math.max(1, input.scannedRows)
    );
    withTransaction(this.db, () => {
      this.repo.insertIssues(
        input.issues.map((issue) => ({
          id: randomUUID(),
          batch_id: input.batchId,
          project_id: input.projectId,
          rule_id: issue.ruleId,
          rule_version_id: issue.ruleVersionId,
          rule_name: issue.ruleName,
          rule_kind: issue.ruleKind,
          severity: issue.severity,
          issue_code: issue.issueCode,
          asset_version_id: input.version.id,
          field_key: issue.fieldKey,
          part_id: issue.partId,
          part_ordinal: issue.partOrdinal,
          source_row: issue.sourceRow,
          record_number: issue.recordNumber,
          business_key: issue.businessKey,
          raw_value: issue.rawValue,
          message: issue.message,
          fingerprint: fingerprintOf({
            ruleId: issue.ruleId,
            businessKey: issue.businessKey,
            partOrdinal: issue.partOrdinal,
            sourceRow: issue.sourceRow,
            fieldKey: issue.fieldKey,
            issueCode: issue.issueCode
          }),
          status: 'open' as QualityIssueStatus
        }))
      );
      this.repo.completeBatch(input.batchId, counts, score);
    });
    this.events.append({
      projectId: input.projectId,
      taskId: null,
      type: 'quality.batch.completed',
      safePayload: {
        batchId: input.batchId,
        issueCount: counts.issueCount,
        blocking: counts.blockingCount,
        score: score.overall
      }
    });
    this.audit.append({
      projectId: input.projectId,
      actorId: input.actorId,
      subject: `quality-batch:${input.batchId}`,
      action: 'quality.batch.complete',
      outcome: 'success',
      safeMetadata: {
        batchId: input.batchId,
        issueCount: counts.issueCount,
        scannedRows: counts.scannedRows
      }
    });
    return { counts, score };
  }

  getBatch(projectId: string, batchId: string): QualityBatch {
    this.project(projectId);
    const row = this.repo.findBatch(projectId, batchId);
    if (!row) {
      throw new AppError(404, 'QUALITY_BATCH_NOT_FOUND', '检测批次不存在');
    }
    return this.repo.mapBatch(row);
  }

  getBatchDetail(projectId: string, batchId: string): QualityBatchDetail {
    const batch = this.getBatch(projectId, batchId);
    const row = this.repo.findBatch(projectId, batchId);
    if (!row) {
      throw new AppError(404, 'QUALITY_BATCH_NOT_FOUND', '检测批次不存在');
    }
    const snapshot = JSON.parse(row.rule_snapshot) as RuleSnapshotEntry[];
    const stored = this.repo.countIssues(batchId, {});
    const coverage =
      batch.counts.detail ??
      detailCoverage({ stored, total: batch.counts.issueCount, limit: issueDetailLimit() });
    if (batch.counts.legacyTruncatedStats) {
      coverage.note =
        '历史批次在旧版本中截断，且未记录全量聚合；阻断、异常与评分可能偏低，不能作为完整结论，请重新检测';
    }
    return {
      ...batch,
      rules: snapshot.map((rule) => ({
        ruleId: rule.id,
        ruleVersionId: rule.versionId,
        ruleVersion: rule.versionNumber,
        name: rule.name,
        kind: rule.kind,
        severity: rule.severity,
        mappedFields: rule.fieldKeys
      })),
      issuesByRule: this.repo.issuesByRule(batchId).map((item) => ({
        ruleId: item.rule_id,
        ruleName: item.rule_name,
        kind: item.rule_kind,
        severity: item.severity,
        count: item.count,
        affectedRows: item.affected_rows
      })),
      issuesBySeverity: {
        blocking: batch.counts.blockingCount,
        warning: batch.counts.warningCount,
        info: batch.counts.infoCount
      },
      coverage,
      issuesByRuleComplete: coverage.complete,
      issuesBySeverityReliable: !batch.counts.legacyTruncatedStats
    };
  }

  listBatches(projectId: string, assetId: string | undefined, limit: number): QualityBatch[] {
    this.project(projectId);
    return this.repo.listBatches(projectId, { assetId, limit }).map((row) => this.repo.mapBatch(row));
  }

  cancelBatch(projectId: string, batchId: string): QualityBatch {
    this.project(projectId);
    const batch = this.repo.findBatch(projectId, batchId);
    if (!batch) {
      throw new AppError(404, 'QUALITY_BATCH_NOT_FOUND', '检测批次不存在');
    }
    if (batch.status === 'completed') {
      throw new AppError(409, 'QUALITY_BATCH_RUNNING', '检测已完成，不能取消');
    }
    if (batch.status === 'cancelled') {
      return this.repo.mapBatch(batch);
    }
    this.repo.requestCancel(batchId);
    if (batch.status === 'queued') {
      this.repo.cancelBatch(batchId);
    }
    this.events.append({
      projectId,
      taskId: null,
      type: 'quality.batch.cancel_requested',
      safePayload: { batchId }
    });
    const refreshed = this.repo.findBatch(projectId, batchId);
    return this.repo.mapBatch(refreshed as NonNullable<typeof refreshed>);
  }

  listIssues(
    projectId: string,
    batchId: string,
    filter: IssueFilter,
    offset: number,
    limit: number
  ): QualityIssuePage {
    this.project(projectId);
    const batchRow = this.repo.findBatch(projectId, batchId);
    if (!batchRow) {
      throw new AppError(404, 'QUALITY_BATCH_NOT_FOUND', '检测批次不存在');
    }
    const batch = this.repo.mapBatch(batchRow);
    const total = this.repo.countIssues(batchId, filter);
    const items = this.repo.listIssues(batchId, filter, offset, limit).map((row) => this.repo.mapIssue(row));
    const stored = this.repo.countIssues(batchId, {});
    const coverage =
      batch.counts.detail ??
      detailCoverage({ stored, total: batch.counts.issueCount, limit: issueDetailLimit() });
    if (batch.counts.legacyTruncatedStats) {
      coverage.note =
        '历史批次在旧版本中截断，且未记录全量聚合；列表只含已保存明细，阻断与计数可能偏低，请重新检测';
    }
    return { items, total, offset, limit, hasMore: offset + items.length < total, coverage };
  }

  setIssueStatus(
    projectId: string,
    batchId: string,
    issueId: string,
    status: QualityIssueStatus
  ): void {
    this.project(projectId);
    if (!this.repo.findBatch(projectId, batchId)) {
      throw new AppError(404, 'QUALITY_BATCH_NOT_FOUND', '检测批次不存在');
    }
    if (!this.repo.setIssueStatus(projectId, batchId, issueId, status)) {
      throw new AppError(404, 'QUALITY_BATCH_NOT_FOUND', '异常记录不存在');
    }
  }

  /* ------------------------------- 清洗 ------------------------------- */

  createPlan(projectId: string, input: CreateCleaningPlanRequest, quickCheck?: CleaningPlanOptions['quickCheck']): CleaningPlan {
    this.project(projectId);
    const version = this.assets.getVersion(projectId, input.assetVersionId);
    if (!version) {
      throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '资产版本不存在');
    }
    if (input.batchId && !this.repo.findBatch(projectId, input.batchId)) {
      throw new AppError(404, 'QUALITY_BATCH_NOT_FOUND', '检测批次不存在');
    }
    const asset = this.assets.getAsset(projectId, version.assetId);
    const options = normalizeCleaningOptions({
      ...input.options,
      quickCheck, // internal only: do not trust caller-supplied markers
      keyFields: input.keyFields ?? []
    });
    const applier = new CleaningApplier(asset.fields as unknown as FieldInput[], options);
    const parts = this.assets.listVersionParts(version.id);
    const partByOrdinal = new Map(parts.map((part) => [part.ordinal, part.id]));
    this.assets.iterateVersionRows(projectId, version.id, (row) => {
      applier.apply(toRowInput(row, partByOrdinal.get(row.p) ?? null));
    });
    const preview = applier.finish();
    if (quickCheck && preview.duplicateRows !== quickCheck.eligibleRecords.length) {
      throw new AppError(409, 'CLEANING_PLAN_STALE', '检查结果与可处理行清单不一致，不创建预览。');
    }
    const planId = randomUUID();
    this.repo.insertPlan({
      id: planId,
      projectId,
      assetId: version.assetId,
      assetVersionId: version.id,
      batchId: input.batchId ?? null,
      options,
      preview
    });
    const plan = this.repo.findPlan(projectId, planId);
    return this.repo.mapPlan(plan as NonNullable<typeof plan>);
  }

  getPlan(projectId: string, planId: string): CleaningPlan {
    this.project(projectId);
    const plan = this.repo.findPlan(projectId, planId);
    if (!plan) {
      throw new AppError(404, 'CLEANING_PLAN_NOT_FOUND', '清洗计划不存在');
    }
    return this.repo.mapPlan(plan);
  }

  listPlans(projectId: string, assetId: string | undefined, limit: number): CleaningPlan[] {
    this.project(projectId);
    return this.repo.listPlans(projectId, assetId, limit).map((row) => this.repo.mapPlan(row));
  }

  executePlan(
    projectId: string,
    planId: string,
    input: { expectedVersionId: string },
    actorId: string,
    verifiedQuickStamp?: string
  ): CleaningPlan {
    this.project(projectId);
    const planRow = this.repo.findPlan(projectId, planId);
    if (!planRow) {
      throw new AppError(404, 'CLEANING_PLAN_NOT_FOUND', '清洗计划不存在');
    }
    const quickBinding=(JSON.parse(planRow.options) as CleaningPlanOptions).quickCheck;
    if (quickBinding && quickBinding.stamp !== verifiedQuickStamp) {
      throw new AppError(409, 'CLEANING_PLAN_STALE', '请从单表检查的对应预览明确确认后执行。');
    }
    if (planRow.asset_version_id !== input.expectedVersionId) {
      throw new AppError(409, 'CLEANING_PLAN_STALE', '清洗请求与计划绑定的数据版本不一致', {
        details: [{ path: 'expectedVersionId', message: '请核对预览绑定的版本' }]
      });
    }
    if (planRow.status === 'executed') return this.replayExecutedPlan(projectId, planRow);
    if (planRow.status !== 'previewed') {
      throw new AppError(409, 'CLEANING_PLAN_STALE', '清洗计划已过期，请重新预览');
    }
    if (this.projects.findById(projectId)?.status !== 'active') {
      throw new AppError(409, 'PROJECT_ARCHIVED', '归档项目不能执行清洗');
    }
    const asset = this.assets.getAsset(projectId, planRow.asset_id);
    if (asset.activeVersionId !== planRow.asset_version_id) {
      this.repo.markPlanStale(planId, '资产活动版本已变化，旧清洗计划不能作用于新版本');
      throw new AppError(409, 'CLEANING_PLAN_STALE', '资产已产生新版本，旧清洗计划不能直接执行', {
        details: [{ path: 'expectedVersionId', message: '请重新预览清洗计划' }]
      });
    }
    const baseVersion = this.assets.getVersion(projectId, planRow.asset_version_id);
    if (!baseVersion) {
      throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '资产版本不存在');
    }
    const options = JSON.parse(planRow.options) as CleaningPlanOptions;
    const applier = new CleaningApplier(asset.fields as unknown as FieldInput[], {
      ...options,
      keyFields: options.keyFields ?? []
    });
    const parts = this.assets.listVersionParts(baseVersion.id);
    const partByOrdinal = new Map(parts.map((part) => [part.ordinal, part.id]));
    const changes: Array<{
      partId: string | null;
      partOrdinal: number;
      sourceRow: number;
      fieldKey: string | null;
      beforeValue: string | null;
      afterValue: string | null;
      reason: string;
      action: CleanPlanChangeAction;
    }> = [];
    let changesTotal = 0;
    const alreadyDone = Symbol('same cleaning plan already finished');
    try {
      this.assets.createDerivedVersion({
        projectId,
        assetId: planRow.asset_id,
        baseVersion,
        note: `清洗计划 ${planId.slice(0, 8)}`,
        batchId: planRow.batch_id,
        sourceBatchPrefix: 'cleaning',
        transform: (row) => {
          const outcome = applier.apply(toRowInput(row, partByOrdinal.get(row.p) ?? null));
          changesTotal += outcome.changes.length;
          if (changes.length < MAX_STORED_CHANGES) {
            for (const change of outcome.changes) {
              if (changes.length === MAX_STORED_CHANGES) break;
              changes.push({
                partId: change.partId,
                partOrdinal: change.partOrdinal,
                sourceRow: change.sourceRow,
                fieldKey: change.fieldKey,
                beforeValue: change.beforeValue,
                afterValue: change.afterValue,
                reason: change.reason,
                action: change.action
              });
            }
          }
          if (outcome.removed) {
            return { row: null, removed: true };
          }
          return {
            row: { ...row, r: outcome.values, e: outcome.errors },
            removed: false
          };
        }
      }, {
        check: () => {
          const current = this.repo.findPlan(projectId, planId);
          if (current?.status === 'executed' && current.asset_version_id === input.expectedVersionId) throw alreadyDone;
          if (current?.status !== 'previewed' || current.asset_version_id !== planRow.asset_version_id ||
              current.asset_id !== planRow.asset_id || current.options !== planRow.options ||
              current.preview !== planRow.preview || current.batch_id !== planRow.batch_id) {
            throw new AppError(409, 'CLEANING_PLAN_STALE', '清洗方案已变化，请重新预览');
          }
        },
        record: (derived) => {
          const preview = applier.finish();
          this.repo.insertChanges(
            changes.map((change) => ({
              id: randomUUID(),
              projectId,
              batchId: planRow.batch_id,
              issueId: null,
              fromVersionId: planRow.asset_version_id,
              toVersionId: derived.versionId,
              partId: change.partId,
              sourceRow: change.sourceRow,
              fieldKey: change.fieldKey,
              beforeValue: change.beforeValue,
              afterValue: change.afterValue,
              reason: change.reason,
              action: change.action
            }))
          );
          const recheck = this.runRecheck({
            projectId,
            planRow,
            baseVersion,
            derivedVersionId: derived.versionId,
            derivedRowCount: derived.rowCount,
            removedRows: derived.removed,
            reviewRows: preview.conflicts.reduce((sum, conflict) => sum + conflict.rows, 0),
            changesStored: changes.length,
            changesTotal,
            actorId
          });
          this.repo.markPlanExecuted(planId, derived.versionId, recheck);
          this.audit.append({
            projectId,
            actorId,
            subject: `cleaning-plan:${planId}`,
            action: 'quality.cleaning.execute',
            outcome: 'success',
            safeMetadata: {
              resultVersionId: derived.versionId,
              removedRows: derived.removed,
              changes: changesTotal
            }
          });
        }
      });
    } catch (error) {
      if (error !== alreadyDone) throw error;
    }
    const refreshed = this.repo.findPlan(projectId, planId);
    if (!refreshed) throw new AppError(404, 'CLEANING_PLAN_NOT_FOUND', '清洗计划不存在');
    return this.replayExecutedPlan(projectId, refreshed);
  }

  /** Read-only: reject a derived quick-check export without the existing complete receipt. */
  assertQuickReceipt(projectId:string,planId:string):void {
    const row=this.repo.findPlan(projectId,planId);
    if(!row) throw new AppError(409,'CONFLICT','派生版本清洗回执不存在。');
    this.replayExecutedPlan(projectId,row);
  }

  private replayExecutedPlan(projectId: string, row: PlanRow): CleaningPlan {
    const plan = this.repo.mapPlan(row);
    const result = row.result_version_id ? this.assets.getVersion(projectId, row.result_version_id) : null;
    const recheck = plan.recheck && this.repo.findBatch(projectId, plan.recheck.batchId);
    const audit = result && this.db.prepare(`SELECT 1 FROM audit_events
      WHERE project_id=? AND subject=? AND action='quality.cleaning.execute' AND outcome='success'
        AND json_extract(safe_metadata,'$.resultVersionId')=? LIMIT 1`).get(projectId, `cleaning-plan:${row.id}`, result.id);
    if (plan.status !== 'executed' || !result || result.assetId !== row.asset_id ||
        result.parentId !== row.asset_version_id || recheck?.status !== 'completed' ||
        recheck.asset_version_id !== result.id || plan.recheck?.assetVersionId !== result.id || !audit) {
      throw new AppError(409, 'CONFLICT', '清洗结果缺少完整复检或审计。保留已有版本，不重复写入。');
    }
    const sample = this.assets.preview(projectId, row.asset_id, result.id, 0, 1);
    if (sample.total !== result.coverage.scannedRows || (sample.total > 0 && sample.items.length !== 1)) {
      throw new AppError(409, 'STORAGE_UNAVAILABLE', '清洗结果行存储与复检回执不匹配。保留已有版本，不重复写入。');
    }
    return plan;
  }

  private runRecheck(input: {
    projectId: string;
    planRow: PlanRow;
    baseVersion: AssetVersionSummary;
    derivedVersionId: string;
    derivedRowCount: number;
    removedRows: number;
    reviewRows: number;
    changesStored: number;
    changesTotal: number;
    actorId: string;
  }): QualityRecheck {
    const beforeBatch = input.planRow.batch_id
      ? this.repo.findBatch(input.projectId, input.planRow.batch_id)
      : null;
    const snapshot: RuleSnapshotEntry[] = beforeBatch
      ? (JSON.parse(beforeBatch.rule_snapshot) as RuleSnapshotEntry[])
      : this.buildSnapshot(input.projectId, input.baseVersion.id);
    const afterVersion = this.assets.getVersion(input.projectId, input.derivedVersionId);
    if (!afterVersion) {
      throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '派生版本不存在');
    }
    const after = this.evaluateVersionSync(input.projectId, input.planRow.asset_id, afterVersion, snapshot);
    const afterBatchId = randomUUID();
    this.repo.insertBatch({
      id: afterBatchId,
      projectId: input.projectId,
      assetId: input.planRow.asset_id,
      assetVersionId: input.derivedVersionId,
      ruleSnapshot: snapshot,
      totalRows: after.scannedRows
    });
    this.repo.markBatchRunning(afterBatchId);
    const persisted = this.persistResults({
      projectId: input.projectId,
      batchId: afterBatchId,
      assetId: input.planRow.asset_id,
      version: afterVersion,
      snapshot,
      issues: after.issues,
      stats: after.stats,
      scannedRows: after.scannedRows,
      actorId: input.actorId
    });
    const beforeCounts = beforeBatch
      ? (JSON.parse(beforeBatch.counts) as QualityBatch['counts'])
      : {
          scannedRows: input.baseVersion.coverage.scannedRows,
          rejectedRows: input.baseVersion.coverage.rejectedRows,
          issueRows: 0,
          issueCount: 0,
          blockingCount: 0,
          warningCount: 0,
          infoCount: 0
        };
    const beforeStored = beforeBatch ? this.repo.countIssues(beforeBatch.id, {}) : 0;
    const beforeCoverage = beforeBatch
      ? (beforeCounts.detail ??
        detailCoverage({
          stored: beforeStored,
          total: beforeCounts.issueCount,
          limit: issueDetailLimit()
        }))
      : null;
    const afterCoverage =
      persisted.counts.detail ??
      detailCoverage({
        stored: after.issues.length,
        total: persisted.counts.issueCount,
        limit: issueDetailLimit()
      });
    const keyCompatible = beforeCounts.keyEncoding === 'tuple-v2' ||
      snapshot.every(rule => (rule.keyFields?.length ?? 0) <= 1);
    const fingerprintsComparable = keyCompatible && beforeCoverage?.complete === true && afterCoverage.complete;
    let resolved: number | null = null;
    let remaining: number | null = null;
    let introduced: number | null = null;
    if (fingerprintsComparable && beforeBatch) {
      const beforeSet = new Set(this.repo.issueFingerprints(beforeBatch.id).map((row) => row.fingerprint));
      const afterSet = new Set(this.repo.issueFingerprints(afterBatchId).map((row) => row.fingerprint));
      resolved = 0;
      remaining = 0;
      introduced = 0;
      for (const fingerprint of beforeSet) {
        if (afterSet.has(fingerprint)) {
          remaining += 1;
        } else {
          resolved += 1;
        }
      }
      for (const fingerprint of afterSet) {
        if (!beforeSet.has(fingerprint)) {
          introduced += 1;
        }
      }
    }
    const ledger = {
      stored: input.changesStored,
      total: input.changesTotal,
      complete: input.changesStored >= input.changesTotal,
      note:
        input.changesStored >= input.changesTotal
          ? `变更台账已保存全部 ${input.changesTotal} 条`
          : `变更台账仅保存 ${input.changesStored}/${input.changesTotal} 条，无法逐条对账`
    };
    const reasons: string[] = [];
    if (beforeBatch && !keyCompatible) reasons.push('历史复合键编码与当前版本不同，请重新检测');
    if (beforeCoverage && !beforeCoverage.complete) {
      reasons.push(`清洗前检测明细截断（保存 ${beforeCoverage.stored}/${beforeCoverage.total}）`);
    }
    if (!afterCoverage.complete) {
      reasons.push(`复检明细截断（保存 ${afterCoverage.stored}/${afterCoverage.total}）`);
    }
    if (!ledger.complete) {
      reasons.push(ledger.note);
    }
    if (!beforeBatch) {
      reasons.push('未指定清洗前检测批次，缺少可比的异常指纹基线');
    }
    const canConclude = reasons.length === 0;
    if (!canConclude) resolved = remaining = introduced = null;
    const coverage = {
      before: beforeCoverage,
      after: afterCoverage,
      fingerprintsComparable,
      canConclude,
      note: canConclude
        ? '清洗前后明细完整且变更台账完整，可进行完整对账'
        : `不完整原因：${reasons.join('；')}。已解决/剩余/新出现不展示，避免误报全部解决`
    };
    const reconciliation = buildReconciliation({
      beforeAccepted: input.baseVersion.coverage.scannedRows,
      beforeRejected: input.baseVersion.coverage.rejectedRows,
      afterRows: input.derivedRowCount,
      removedRows: input.removedRows,
      reviewRows: input.reviewRows
    });
    return {
      batchId: afterBatchId,
      assetVersionId: input.derivedVersionId,
      before: {
        rowCount: beforeCounts.scannedRows,
        rejectedRows: beforeCounts.rejectedRows,
        issueRows: beforeCounts.issueRows,
        issueCount: beforeCounts.issueCount,
        blockingCount: beforeCounts.blockingCount
      },
      after: {
        batchId: afterBatchId,
        rowCount: persisted.counts.scannedRows,
        rejectedRows: persisted.counts.rejectedRows,
        issueRows: persisted.counts.issueRows,
        issueCount: persisted.counts.issueCount,
        blockingCount: persisted.counts.blockingCount
      },
      diff: {
        resolved,
        remaining,
        introduced,
        removedRows: input.removedRows
      },
      coverage,
      ledger,
      reconciliation,
      qualityBefore: beforeBatch ? (JSON.parse(beforeBatch.score ?? 'null') as QualityScore | null) : null,
      qualityAfter: persisted.score
    };
  }

  private evaluateVersionSync(
    projectId: string,
    assetId: string,
    version: AssetVersionSummary,
    snapshot: RuleSnapshotEntry[]
  ): { issues: IssueDraft[]; stats: EvaluateStats; scannedRows: number } {
    const fields = this.assets.listVersionFields(assetId);
    const parts = this.assets.listVersionParts(version.id);
    const partByOrdinal = new Map(parts.map((part) => [part.ordinal, part.id]));
    const evaluator = new QualityEvaluator(
      snapshot as unknown as RuleInput[],
      fields as unknown as FieldInput[],
      { maxIssues: issueDetailLimit() }
    );
    this.assets.iterateVersionRows(projectId, version.id, (row) => {
      evaluator.addRow(toRowInput(row, partByOrdinal.get(row.p) ?? null));
    });
    const result = evaluator.finish();
    return {
      issues: result.issues,
      stats: result.stats,
      scannedRows: result.scannedRows
    };
  }
}

type CleanPlanChangeAction = CleaningPlanOptions['actions'][number];
