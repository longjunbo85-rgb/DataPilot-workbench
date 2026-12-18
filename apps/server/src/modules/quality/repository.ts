import type { DatabaseSync } from 'node:sqlite';
import type {
  CleaningAction,
  CleaningPlan,
  CleaningPlanOptions,
  CleaningPlanPreview,
  QualityBatch,
  QualityBatchStatus,
  QualityIssue,
  QualityIssueStatus,
  QualityRecheck,
  QualityRuleArgs,
  QualityRuleKind,
  QualityRuleMapping,
  QualityRuleSummary,
  QualityScore,
  RuleSeverity,
  RuleScope
} from '@datapilot/contracts';

interface RuleRow {
  id: string;
  project_id: string;
  name: string;
  description: string | null;
  kind: QualityRuleKind;
  scope: RuleScope;
  severity: RuleSeverity;
  args: string;
  current_version: number;
  created_at: string;
  updated_at: string;
  mapping_count?: number;
  version_id?: string;
}

interface MappingRow {
  id: string;
  rule_id: string;
  rule_version_id: string;
  rule_version: number;
  asset_id: string;
  asset_version_id: string;
  field_keys: string;
  enabled: number;
  created_at: string;
  asset_name: string;
  version_number: number;
}

interface BatchRow {
  id: string;
  project_id: string;
  asset_id: string;
  asset_version_id: string;
  status: QualityBatchStatus;
  rule_snapshot: string;
  counts: string;
  score: string | null;
  progress_scanned: number;
  progress_total: number;
  error_message: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  cancel_requested_at: string | null;
  asset_name?: string;
  version_number?: number;
}

interface IssueRow {
  id: string;
  batch_id: string;
  project_id: string;
  rule_id: string;
  rule_version_id: string;
  rule_name: string;
  rule_kind: QualityRuleKind;
  severity: RuleSeverity;
  issue_code: string;
  asset_version_id: string;
  field_key: string | null;
  part_id: string | null;
  part_ordinal: number | null;
  source_row: number;
  record_number: number;
  business_key: string | null;
  raw_value: string | null;
  message: string;
  fingerprint: string;
  status: QualityIssueStatus;
  created_at: string;
  rule_version?: number;
}

interface PlanRow {
  id: string;
  project_id: string;
  asset_id: string;
  asset_version_id: string;
  batch_id: string | null;
  status: 'previewed' | 'executed' | 'stale';
  options: string;
  preview: string;
  result_version_id: string | null;
  recheck: string | null;
  stale_reason: string | null;
  created_at: string;
  executed_at: string | null;
  asset_name?: string;
  version_number?: number;
  result_version_number?: number | null;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface IssueFilter {
  severity?: RuleSeverity;
  ruleId?: string;
  fieldKey?: string;
  status?: QualityIssueStatus;
  q?: string;
}

export class QualityRepository {
  constructor(private readonly db: DatabaseSync) {}

  /* ------------------------------- 规则 ------------------------------- */

  insertRule(input: {
    id: string;
    projectId: string;
    name: string;
    description: string | null;
    kind: QualityRuleKind;
    scope: string;
    severity: RuleSeverity;
    args: QualityRuleArgs;
    versionId: string;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO quality_rules
         (id, project_id, name, description, kind, scope, severity, args, current_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(
        input.id,
        input.projectId,
        input.name,
        input.description,
        input.kind,
        input.scope,
        input.severity,
        JSON.stringify(input.args),
        now,
        now
      );
    this.insertRuleVersion({
      id: input.versionId,
      ruleId: input.id,
      projectId: input.projectId,
      version: 1,
      kind: input.kind,
      scope: input.scope,
      severity: input.severity,
      args: input.args
    });
  }

  insertRuleVersion(input: {
    id: string;
    ruleId: string;
    projectId: string;
    version: number;
    kind: QualityRuleKind;
    scope: string;
    severity: RuleSeverity;
    args: QualityRuleArgs;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO quality_rule_versions
         (id, rule_id, project_id, version, kind, scope, severity, args, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'signed', ?)`
      )
      .run(
        input.id,
        input.ruleId,
        input.projectId,
        input.version,
        input.kind,
        input.scope,
        input.severity,
        JSON.stringify(input.args),
        now
      );
  }

  supersedeVersions(ruleId: string, exceptVersionId: string): void {
    this.db
      .prepare(
        "UPDATE quality_rule_versions SET status = 'superseded' WHERE rule_id = ? AND id != ?"
      )
      .run(ruleId, exceptVersionId);
  }

  updateRule(input: {
    projectId: string;
    ruleId: string;
    name: string;
    description: string | null;
    severity: RuleSeverity;
    args: QualityRuleArgs;
    versionId: string;
    newVersion: number;
  }): void {
    this.db
      .prepare(
        `UPDATE quality_rules
         SET name = ?, description = ?, severity = ?, args = ?, current_version = ?, updated_at = ?
         WHERE project_id = ? AND id = ?`
      )
      .run(
        input.name,
        input.description,
        input.severity,
        JSON.stringify(input.args),
        input.newVersion,
        new Date().toISOString(),
        input.projectId,
        input.ruleId
      );
    this.supersedeVersions(input.ruleId, input.versionId);
  }

  findRule(projectId: string, ruleId: string): RuleRow | null {
    const row = this.db
      .prepare('SELECT * FROM quality_rules WHERE project_id = ? AND id = ?')
      .get(projectId, ruleId) as RuleRow | undefined;
    return row ?? null;
  }

  findRuleByName(projectId: string, name: string): RuleRow | null {
    const row = this.db
      .prepare('SELECT * FROM quality_rules WHERE project_id = ? AND name = ?')
      .get(projectId, name) as RuleRow | undefined;
    return row ?? null;
  }

  currentRuleVersionId(ruleId: string, currentVersion: number): string | null {
    const row = this.db
      .prepare('SELECT id FROM quality_rule_versions WHERE rule_id = ? AND version = ?')
      .get(ruleId, currentVersion) as { id: string } | undefined;
    return row?.id ?? null;
  }

  listRules(projectId: string): RuleRow[] {
    return this.db
      .prepare(
        `SELECT r.*,
                (SELECT COUNT(*) FROM quality_rule_mappings m WHERE m.rule_id = r.id) AS mapping_count,
                (SELECT v.id FROM quality_rule_versions v WHERE v.rule_id = r.id AND v.version = r.current_version) AS version_id
         FROM quality_rules r
         WHERE r.project_id = ?
         ORDER BY r.updated_at DESC`
      )
      .all(projectId) as unknown as RuleRow[];
  }

  listRuleVersions(ruleId: string): Array<{
    id: string;
    version: number;
    kind: QualityRuleKind;
    scope: string;
    severity: RuleSeverity;
    args: string;
    status: string;
    created_at: string;
  }> {
    return this.db
      .prepare(
        'SELECT id, version, kind, scope, severity, args, status, created_at FROM quality_rule_versions WHERE rule_id = ? ORDER BY version DESC'
      )
      .all(ruleId) as unknown as Array<{
      id: string;
      version: number;
      kind: QualityRuleKind;
      scope: string;
      severity: RuleSeverity;
      args: string;
      status: string;
      created_at: string;
    }>;
  }

  findRuleVersion(versionId: string): {
    id: string;
    rule_id: string;
    project_id: string;
    version: number;
    kind: QualityRuleKind;
    scope: string;
    severity: RuleSeverity;
    args: string;
    status: string;
    name: string;
  } | null {
    const row = this.db
      .prepare(
        `SELECT v.*, r.name AS name FROM quality_rule_versions v
         JOIN quality_rules r ON r.id = v.rule_id
         WHERE v.id = ?`
      )
      .get(versionId) as
      | {
          id: string;
          rule_id: string;
          project_id: string;
          version: number;
          kind: QualityRuleKind;
          scope: string;
          severity: RuleSeverity;
          args: string;
          status: string;
          name: string;
        }
      | undefined;
    return row ?? null;
  }

  updateMappingsRuleVersion(ruleId: string, ruleVersionId: string): void {
    this.db
      .prepare('UPDATE quality_rule_mappings SET rule_version_id = ? WHERE rule_id = ?')
      .run(ruleVersionId, ruleId);
  }

  insertMapping(input: {
    id: string;
    projectId: string;
    ruleId: string;
    ruleVersionId: string;
    assetId: string;
    assetVersionId: string;
    fieldKeys: string[];
  }): void {
    this.db
      .prepare(
        `INSERT INTO quality_rule_mappings
         (id, project_id, rule_id, rule_version_id, asset_id, asset_version_id, field_keys, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`
      )
      .run(
        input.id,
        input.projectId,
        input.ruleId,
        input.ruleVersionId,
        input.assetId,
        input.assetVersionId,
        JSON.stringify(input.fieldKeys),
        new Date().toISOString()
      );
  }

  findMapping(projectId: string, mappingId: string): MappingRow | null {
    const row = this.db
      .prepare(
        `SELECT m.*, a.name AS asset_name, v.version_number AS version_number, rv.version AS rule_version
         FROM quality_rule_mappings m
         JOIN assets a ON a.id = m.asset_id
         JOIN asset_versions v ON v.id = m.asset_version_id
         JOIN quality_rule_versions rv ON rv.id = m.rule_version_id
         WHERE m.project_id = ? AND m.id = ?`
      )
      .get(projectId, mappingId) as MappingRow | undefined;
    return row ?? null;
  }

  listMappings(projectId: string, filter: { assetId?: string; assetVersionId?: string }): MappingRow[] {
    const conditions = ['m.project_id = ?'];
    const params: string[] = [projectId];
    if (filter.assetId) {
      conditions.push('m.asset_id = ?');
      params.push(filter.assetId);
    }
    if (filter.assetVersionId) {
      conditions.push('m.asset_version_id = ?');
      params.push(filter.assetVersionId);
    }
    return this.db
      .prepare(
        `SELECT m.*, a.name AS asset_name, v.version_number AS version_number, rv.version AS rule_version
         FROM quality_rule_mappings m
         JOIN assets a ON a.id = m.asset_id
         JOIN asset_versions v ON v.id = m.asset_version_id
         JOIN quality_rule_versions rv ON rv.id = m.rule_version_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY m.created_at ASC`
      )
      .all(...params) as unknown as MappingRow[];
  }

  deleteMapping(projectId: string, mappingId: string): boolean {
    const result = this.db
      .prepare('DELETE FROM quality_rule_mappings WHERE project_id = ? AND id = ?')
      .run(projectId, mappingId);
    return result.changes > 0;
  }

  /* ------------------------------- 批次 ------------------------------- */

  insertBatch(input: {
    id: string;
    projectId: string;
    assetId: string;
    assetVersionId: string;
    ruleSnapshot: unknown;
    totalRows: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO quality_batches
         (id, project_id, asset_id, asset_version_id, status, rule_snapshot, counts, progress_scanned, progress_total, created_at)
         VALUES (?, ?, ?, ?, 'queued', ?, '{}', 0, ?, ?)`
      )
      .run(
        input.id,
        input.projectId,
        input.assetId,
        input.assetVersionId,
        JSON.stringify(input.ruleSnapshot),
        input.totalRows,
        new Date().toISOString()
      );
  }

  findBatch(projectId: string, batchId: string): BatchRow | null {
    const row = this.db
      .prepare(
        `SELECT b.*, a.name AS asset_name, v.version_number AS version_number
         FROM quality_batches b
         JOIN assets a ON a.id = b.asset_id
         JOIN asset_versions v ON v.id = b.asset_version_id
         WHERE b.project_id = ? AND b.id = ?`
      )
      .get(projectId, batchId) as BatchRow | undefined;
    return row ?? null;
  }

  listBatches(projectId: string, filter: { assetId?: string; limit: number }): BatchRow[] {
    const conditions = ['b.project_id = ?'];
    const params: Array<string | number> = [projectId];
    if (filter.assetId) {
      conditions.push('b.asset_id = ?');
      params.push(filter.assetId);
    }
    return this.db
      .prepare(
        `SELECT b.*, a.name AS asset_name, v.version_number AS version_number
         FROM quality_batches b
         JOIN assets a ON a.id = b.asset_id
         JOIN asset_versions v ON v.id = b.asset_version_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY b.created_at DESC
         LIMIT ?`
      )
      .all(...params, filter.limit) as unknown as BatchRow[];
  }

  markBatchRunning(batchId: string): void {
    this.db
      .prepare(
        "UPDATE quality_batches SET status = 'running', started_at = ?, error_message = NULL WHERE id = ?"
      )
      .run(new Date().toISOString(), batchId);
  }

  updateBatchProgress(batchId: string, scanned: number): void {
    this.db
      .prepare('UPDATE quality_batches SET progress_scanned = ? WHERE id = ?')
      .run(scanned, batchId);
  }

  completeBatch(batchId: string, counts: unknown, score: QualityScore): void {
    this.db
      .prepare(
        "UPDATE quality_batches SET status = 'completed', counts = ?, score = ?, finished_at = ?, progress_scanned = progress_total WHERE id = ?"
      )
      .run(JSON.stringify(counts), JSON.stringify(score), new Date().toISOString(), batchId);
  }

  failBatch(batchId: string, message: string): void {
    this.db
      .prepare(
        "UPDATE quality_batches SET status = 'failed', error_message = ?, finished_at = ? WHERE id = ?"
      )
      .run(message.slice(0, 500), new Date().toISOString(), batchId);
  }

  cancelBatch(batchId: string): void {
    this.db
      .prepare(
        "UPDATE quality_batches SET status = 'cancelled', finished_at = ? WHERE id = ?"
      )
      .run(new Date().toISOString(), batchId);
  }

  requestCancel(batchId: string): void {
    this.db
      .prepare('UPDATE quality_batches SET cancel_requested_at = ? WHERE id = ?')
      .run(new Date().toISOString(), batchId);
  }

  cancelRequested(batchId: string): boolean {
    const row = this.db
      .prepare('SELECT cancel_requested_at FROM quality_batches WHERE id = ?')
      .get(batchId) as { cancel_requested_at: string | null } | undefined;
    return Boolean(row?.cancel_requested_at);
  }

  /* ------------------------------- 异常 ------------------------------- */

  insertIssues(rows: Array<Omit<IssueRow, 'created_at'>>): void {
    const statement = this.db.prepare(
      `INSERT INTO quality_issues
       (id, batch_id, project_id, rule_id, rule_version_id, rule_name, rule_kind, severity, issue_code,
        asset_version_id, field_key, part_id, part_ordinal, source_row, record_number, business_key,
        raw_value, message, fingerprint, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const now = new Date().toISOString();
    for (const row of rows) {
      statement.run(
        row.id,
        row.batch_id,
        row.project_id,
        row.rule_id,
        row.rule_version_id,
        row.rule_name,
        row.rule_kind,
        row.severity,
        row.issue_code,
        row.asset_version_id,
        row.field_key,
        row.part_id,
        row.part_ordinal,
        row.source_row,
        row.record_number,
        row.business_key,
        row.raw_value,
        row.message,
        row.fingerprint,
        row.status,
        now
      );
    }
  }

  private issueWhere(batchId: string, filter: IssueFilter): { clause: string; params: Array<string | number> } {
    const conditions = ['i.batch_id = ?'];
    const params: Array<string | number> = [batchId];
    if (filter.severity) {
      conditions.push('i.severity = ?');
      params.push(filter.severity);
    }
    if (filter.ruleId) {
      conditions.push('i.rule_id = ?');
      params.push(filter.ruleId);
    }
    if (filter.fieldKey) {
      conditions.push('i.field_key = ?');
      params.push(filter.fieldKey);
    }
    if (filter.status) {
      conditions.push('i.status = ?');
      params.push(filter.status);
    }
    if (filter.q && filter.q.trim().length > 0) {
      conditions.push('(i.message LIKE ? OR i.business_key LIKE ? OR i.raw_value LIKE ?)');
      const like = `%${filter.q.trim()}%`;
      params.push(like, like, like);
    }
    return { clause: conditions.join(' AND '), params };
  }

  countIssues(batchId: string, filter: IssueFilter): number {
    const where = this.issueWhere(batchId, filter);
    const row = this.db
      .prepare(`SELECT COUNT(*) AS total FROM quality_issues i WHERE ${where.clause}`)
      .get(...where.params) as { total: number };
    return row.total;
  }

  listIssues(batchId: string, filter: IssueFilter, offset: number, limit: number): IssueRow[] {
    const where = this.issueWhere(batchId, filter);
    return this.db
      .prepare(
        `SELECT i.*, COALESCE(rv.version, 0) AS rule_version FROM quality_issues i
         LEFT JOIN quality_rule_versions rv ON rv.id = i.rule_version_id
         WHERE ${where.clause}
         ORDER BY CASE i.severity WHEN 'blocking' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END,
                  i.record_number ASC, i.rule_name ASC
         LIMIT ? OFFSET ?`
      )
      .all(...where.params, limit, offset) as unknown as IssueRow[];
  }

  issuesByRule(batchId: string): Array<{
    rule_id: string;
    rule_name: string;
    rule_kind: QualityRuleKind;
    severity: RuleSeverity;
    count: number;
    affected_rows: number;
  }> {
    return this.db
      .prepare(
        `SELECT rule_id, rule_name, rule_kind, severity, COUNT(*) AS count,
                COUNT(DISTINCT record_number) AS affected_rows
         FROM quality_issues WHERE batch_id = ?
         GROUP BY rule_id, rule_name, rule_kind, severity
         ORDER BY count DESC`
      )
      .all(batchId) as unknown as Array<{
      rule_id: string;
      rule_name: string;
      rule_kind: QualityRuleKind;
      severity: RuleSeverity;
      count: number;
      affected_rows: number;
    }>;
  }

  severityCounts(batchId: string): Record<RuleSeverity, number> {
    const rows = this.db
      .prepare('SELECT severity, COUNT(*) AS count FROM quality_issues WHERE batch_id = ? GROUP BY severity')
      .all(batchId) as unknown as Array<{ severity: RuleSeverity; count: number }>;
    const result: Record<RuleSeverity, number> = { blocking: 0, warning: 0, info: 0 };
    for (const row of rows) {
      result[row.severity] = row.count;
    }
    return result;
  }

  issueFingerprints(batchId: string): Array<{
    fingerprint: string;
    rule_id: string;
    severity: RuleSeverity;
    record_number: number;
    business_key: string | null;
    field_key: string | null;
    issue_code: string;
  }> {
    return this.db
      .prepare(
        `SELECT fingerprint, rule_id, severity, record_number, business_key, field_key, issue_code
         FROM quality_issues WHERE batch_id = ?`
      )
      .all(batchId) as unknown as Array<{
      fingerprint: string;
      rule_id: string;
      severity: RuleSeverity;
      record_number: number;
      business_key: string | null;
      field_key: string | null;
      issue_code: string;
    }>;
  }

  setIssueStatus(projectId: string, batchId: string, issueId: string, status: QualityIssueStatus): boolean {
    const result = this.db
      .prepare(
        'UPDATE quality_issues SET status = ? WHERE project_id = ? AND batch_id = ? AND id = ?'
      )
      .run(status, projectId, batchId, issueId);
    return result.changes > 0;
  }

  /* ------------------------------ 变更台账 ------------------------------ */

  insertChanges(
    rows: Array<{
      id: string;
      projectId: string;
      batchId: string | null;
      issueId: string | null;
      fromVersionId: string;
      toVersionId: string;
      partId: string | null;
      sourceRow: number;
      fieldKey: string | null;
      beforeValue: string | null;
      afterValue: string | null;
      reason: string;
      action: CleaningAction;
    }>
  ): void {
    const statement = this.db.prepare(
      `INSERT INTO quality_data_changes
       (id, project_id, batch_id, issue_id, from_version_id, to_version_id, part_id, source_row,
        field_key, before_value, after_value, reason, action, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const now = new Date().toISOString();
    for (const row of rows) {
      statement.run(
        row.id,
        row.projectId,
        row.batchId,
        row.issueId,
        row.fromVersionId,
        row.toVersionId,
        row.partId,
        row.sourceRow,
        row.fieldKey,
        row.beforeValue,
        row.afterValue,
        row.reason,
        row.action,
        now
      );
    }
  }

  listChanges(projectId: string, toVersionId: string, limit: number): Array<{
    id: string;
    part_id: string | null;
    source_row: number;
    field_key: string | null;
    before_value: string | null;
    after_value: string | null;
    reason: string;
    action: string;
    created_at: string;
  }> {
    return this.db
      .prepare(
        `SELECT id, part_id, source_row, field_key, before_value, after_value, reason, action, created_at
         FROM quality_data_changes WHERE project_id = ? AND to_version_id = ?
         ORDER BY source_row ASC, field_key ASC LIMIT ?`
      )
      .all(projectId, toVersionId, limit) as unknown as Array<{
      id: string;
      part_id: string | null;
      source_row: number;
      field_key: string | null;
      before_value: string | null;
      after_value: string | null;
      reason: string;
      action: string;
      created_at: string;
    }>;
  }

  /* ------------------------------ 清洗计划 ------------------------------ */

  insertPlan(input: {
    id: string;
    projectId: string;
    assetId: string;
    assetVersionId: string;
    batchId: string | null;
    options: CleaningPlanOptions;
    preview: CleaningPlanPreview;
  }): void {
    this.db
      .prepare(
        `INSERT INTO cleaning_plans
         (id, project_id, asset_id, asset_version_id, batch_id, status, options, preview, created_at)
         VALUES (?, ?, ?, ?, ?, 'previewed', ?, ?, ?)`
      )
      .run(
        input.id,
        input.projectId,
        input.assetId,
        input.assetVersionId,
        input.batchId,
        JSON.stringify(input.options),
        JSON.stringify(input.preview),
        new Date().toISOString()
      );
  }

  findPlan(projectId: string, planId: string): PlanRow | null {
    const row = this.db
      .prepare(
        `SELECT p.*, a.name AS asset_name, v.version_number AS version_number,
                rv.version_number AS result_version_number
         FROM cleaning_plans p
         JOIN assets a ON a.id = p.asset_id
         JOIN asset_versions v ON v.id = p.asset_version_id
         LEFT JOIN asset_versions rv ON rv.id = p.result_version_id
         WHERE p.project_id = ? AND p.id = ?`
      )
      .get(projectId, planId) as PlanRow | undefined;
    return row ?? null;
  }

  listPlans(projectId: string, assetId: string | undefined, limit: number): PlanRow[] {
    const conditions = ['p.project_id = ?'];
    const params: Array<string | number> = [projectId];
    if (assetId) {
      conditions.push('p.asset_id = ?');
      params.push(assetId);
    }
    return this.db
      .prepare(
        `SELECT p.*, a.name AS asset_name, v.version_number AS version_number,
                rv.version_number AS result_version_number
         FROM cleaning_plans p
         JOIN assets a ON a.id = p.asset_id
         JOIN asset_versions v ON v.id = p.asset_version_id
         LEFT JOIN asset_versions rv ON rv.id = p.result_version_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY p.created_at DESC LIMIT ?`
      )
      .all(...params, limit) as unknown as PlanRow[];
  }

  markPlanExecuted(planId: string, resultVersionId: string, recheck: QualityRecheck): void {    this.db
      .prepare(
        `UPDATE cleaning_plans SET status = 'executed', result_version_id = ?, recheck = ?, executed_at = ?
         WHERE id = ?`
      )
      .run(resultVersionId, JSON.stringify(recheck), new Date().toISOString(), planId);
  }

  findExecutedPlanForVersion(projectId: string, resultVersionId: string): PlanRow | null {
    const row = this.db
      .prepare(
        `SELECT p.*, a.name AS asset_name, v.version_number AS version_number,
                rv.version_number AS result_version_number
         FROM cleaning_plans p
         JOIN assets a ON a.id = p.asset_id
         JOIN asset_versions v ON v.id = p.asset_version_id
         LEFT JOIN asset_versions rv ON rv.id = p.result_version_id
         WHERE p.project_id = ? AND p.result_version_id = ? AND p.status = 'executed'
         ORDER BY p.executed_at DESC LIMIT 1`
      )
      .get(projectId, resultVersionId) as PlanRow | undefined;
    return row ?? null;
  }

  markPlanStale(planId: string, reason: string): void {
    this.db
      .prepare("UPDATE cleaning_plans SET status = 'stale', stale_reason = ? WHERE id = ?")
      .run(reason.slice(0, 300), planId);
  }

  mapRule(row: RuleRow): QualityRuleSummary {
    return {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      description: row.description,
      kind: row.kind,
      scope: row.scope,
      severity: row.severity,
      args: parseJson<QualityRuleArgs>(row.args, { fieldKeys: [] }),
      currentVersion: row.current_version,
      versionId: row.version_id ?? '',
      mappingCount: row.mapping_count ?? 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  mapMapping(row: MappingRow): QualityRuleMapping {
    return {
      id: row.id,
      ruleId: row.rule_id,
      ruleVersionId: row.rule_version_id,
      ruleVersion: row.rule_version,
      assetId: row.asset_id,
      assetVersionId: row.asset_version_id,
      assetName: row.asset_name,
      versionNumber: row.version_number,
      fieldKeys: parseJson<string[]>(row.field_keys, []),
      enabled: row.enabled === 1,
      createdAt: row.created_at
    };
  }

  mapIssue(row: IssueRow): QualityIssue {
    return {
      id: row.id,
      batchId: row.batch_id,
      projectId: row.project_id,
      ruleId: row.rule_id,
      ruleVersionId: row.rule_version_id,
      ruleVersion: row.rule_version ?? 0,
      ruleName: row.rule_name,
      ruleKind: row.rule_kind,
      severity: row.severity,
      issueCode: row.issue_code,
      fieldKey: row.field_key,
      partId: row.part_id,
      partOrdinal: row.part_ordinal,
      sourceRow: row.source_row,
      recordNumber: row.record_number,
      businessKey: row.business_key,
      rawValue: row.raw_value,
      message: row.message,
      status: row.status,
      createdAt: row.created_at
    };
  }

  mapBatch(row: BatchRow): QualityBatch {
    const counts = parseJson<QualityBatch['counts']>(row.counts, {
      scannedRows: 0,
      rejectedRows: 0,
      issueRows: 0,
      issueCount: 0,
      blockingCount: 0,
      warningCount: 0,
      infoCount: 0
    });
    if (counts.truncated === true && !counts.detail) {
      counts.legacyTruncatedStats = true;
    }
    return {
      id: row.id,
      projectId: row.project_id,
      assetId: row.asset_id,
      assetVersionId: row.asset_version_id,
      assetName: row.asset_name ?? '',
      versionNumber: row.version_number ?? 1,
      status: row.status,
      ruleCount: parseJson<unknown[]>(row.rule_snapshot, []).length,
      counts,
      score: parseJson<QualityScore | null>(row.score, null),
      progress: {
        scannedRows: row.progress_scanned,
        totalRows: row.progress_total,
        percent:
          row.progress_total === 0
            ? row.status === 'completed'
              ? 100
              : 0
            : Math.min(100, Math.round((row.progress_scanned / row.progress_total) * 100))
      },
      errorMessage: row.error_message,
      createdAt: row.created_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      cancelRequestedAt: row.cancel_requested_at
    };
  }

  mapPlan(row: PlanRow): CleaningPlan {
    let recheck = row.recheck ? parseJson<QualityRecheck | null>(row.recheck, null) : null;
    if (recheck && !recheck.coverage) {
      // 历史计划未记录复检覆盖：保守标记为不可完整对账，不沿用旧的解决结论。
      const afterBatch = this.findBatch(row.project_id, recheck.batchId);
      const counts = afterBatch
        ? parseJson<QualityBatch['counts']>(afterBatch.counts, {
            scannedRows: recheck.after.rowCount,
            rejectedRows: recheck.after.rejectedRows,
            issueRows: recheck.after.issueRows,
            issueCount: recheck.after.issueCount,
            blockingCount: recheck.after.blockingCount,
            warningCount: 0,
            infoCount: 0
          })
        : null;
      const stored = this.countIssues(recheck.batchId, {});
      const total = counts?.issueCount ?? stored;
      const coverage =
        counts?.detail ??
        {
          stored,
          total,
          limit: 20000,
          complete: stored >= total,
          note: `历史清洗计划未记录复检覆盖信息；当前明细保存 ${stored}/${total}`
        };
      recheck = {
        ...recheck,
        diff: {
          resolved: null,
          remaining: null,
          introduced: null,
          removedRows: recheck.diff.removedRows
        },
        coverage: {
          before: null,
          after: coverage,
          fingerprintsComparable: false,
          canConclude: false,
          note: '历史清洗计划未记录复检覆盖信息，不展示已解决/剩余/新出现，避免误报全部解决'
        },
        ledger: recheck.ledger ?? {
          stored: 0,
          total: 0,
          complete: false,
          note: '历史清洗计划未记录变更台账覆盖，无法逐条对账'
        }
      };
    }
    return {
      id: row.id,
      projectId: row.project_id,
      assetId: row.asset_id,
      assetVersionId: row.asset_version_id,
      versionNumber: row.version_number ?? 1,
      batchId: row.batch_id,
      status: row.status,
      options: parseJson<CleaningPlanOptions>(row.options, {
        actions: [],
        removeExactDuplicates: false,
        placeholders: [],
        dateOutputFormat: 'iso_date',
        unitConversion: null
      }),
      preview: parseJson<CleaningPlanPreview>(row.preview, {
        rowCount: 0,
        duplicateRows: 0,
        suspectedDuplicateRows: 0,
        trimmedValues: 0,
        placeholderValues: 0,
        normalizedDates: 0,
        unitConvertedValues: 0,
        totalChanges: 0,
        affectedFields: [],
        sampleChanges: [],
        conflicts: []
      }),
      resultVersionId: row.result_version_id,
      resultVersionNumber: row.result_version_number ?? null,
      staleReason: row.stale_reason,
      createdAt: row.created_at,
      executedAt: row.executed_at,
      recheck,
      ledgerCoverage: recheck?.ledger
    };
  }
}

export type { BatchRow, IssueRow, MappingRow, PlanRow, RuleRow };
