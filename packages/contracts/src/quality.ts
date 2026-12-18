import type { IsoUtcDateTime, UUID } from './ids.js';
import type { RuleScope, RuleSeverity } from './domain.js';
import type { FieldLogicalType } from './assets.js';

/**
 * T3 质量治理契约。
 * 规则版本冻结、检测结果只读、清洗写入派生版本并保留变更台账。
 */

export const RULE_NAME_MAX_LENGTH = 120;
export const RULE_DESCRIPTION_MAX_LENGTH = 500;
export const MAX_RULES_PER_BATCH = 60;
export const MAX_ISSUE_PAGE_SIZE = 200;

export type QualityRuleKind =
  | 'not_null'
  | 'exact_duplicate'
  | 'primary_key_missing'
  | 'primary_key_unique'
  | 'conflicting_key'
  | 'type_check'
  | 'numeric_range'
  | 'date_check'
  | 'text_pattern'
  | 'regex'
  | 'enum_values'
  | 'placeholder_value'
  | 'cross_field'
  | 'cross_part_duplicate';

export const QUALITY_RULE_KINDS: readonly QualityRuleKind[] = [
  'not_null',
  'exact_duplicate',
  'primary_key_missing',
  'primary_key_unique',
  'conflicting_key',
  'type_check',
  'numeric_range',
  'date_check',
  'text_pattern',
  'regex',
  'enum_values',
  'placeholder_value',
  'cross_field',
  'cross_part_duplicate'
];

export const RULE_KIND_LABELS: Record<QualityRuleKind, string> = {
  not_null: '非空检测',
  exact_duplicate: '完全重复记录',
  primary_key_missing: '主键缺失',
  primary_key_unique: '主键唯一性',
  conflicting_key: '同键不同内容',
  type_check: '字段类型检测',
  numeric_range: '数值范围',
  date_check: '日期合法性',
  text_pattern: '文本格式',
  regex: '正则表达式',
  enum_values: '枚举值',
  placeholder_value: '异常占位符',
  cross_field: '跨字段规则',
  cross_part_duplicate: '跨分片重复'
};

export type TextPatternPreset = 'email' | 'phone_cn' | 'code' | 'uuid';

export interface QualityRuleArgs {
  fieldKeys: string[];
  keyFields?: string[];
  targetType?: FieldLogicalType;
  pattern?: string;
  patternPreset?: TextPatternPreset;
  allowedValues?: string[];
  min?: string;
  max?: string;
  allowNegative?: boolean;
  scale?: number;
  compare?: {
    left: string;
    op: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte';
    rightField?: string;
    rightValue?: string;
  };
  treatEmptyAsNull?: boolean;
}

export interface QualityRuleSummary {
  id: UUID;
  projectId: UUID;
  name: string;
  description: string | null;
  kind: QualityRuleKind;
  scope: RuleScope;
  severity: RuleSeverity;
  args: QualityRuleArgs;
  currentVersion: number;
  versionId: UUID;
  mappingCount: number;
  createdAt: IsoUtcDateTime;
  updatedAt: IsoUtcDateTime;
}

export interface QualityRuleMapping {
  id: UUID;
  ruleId: UUID;
  ruleVersionId: UUID;
  ruleVersion: number;
  assetId: UUID;
  assetVersionId: UUID;
  assetName: string;
  versionNumber: number;
  fieldKeys: string[];
  enabled: boolean;
  createdAt: IsoUtcDateTime;
}

export type QualityBatchStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface QualityDimensionScore {
  key: 'completeness' | 'uniqueness' | 'validity' | 'consistency';
  label: string;
  applicable: boolean;
  /** 未评估维度必须为 null，不能按满分处理。 */
  score: number | null;
  evaluatedRecords: number;
  failedRecords: number;
  weight: number;
  evidence: string;
}

export interface QualityScore {
  overall: number | null;
  dimensions: QualityDimensionScore[];
  blockingIssues: number;
  evaluatedRows: number;
  formula: string;
}

/** 明细分页与导出共用的覆盖说明；计数为全量，明细可能被上限截断。 */
export interface QualityDetailCoverage {
  stored: number;
  total: number;
  limit: number;
  complete: boolean;
  note: string;
}

export interface QualityBatch {
  id: UUID;
  projectId: UUID;
  assetId: UUID;
  assetVersionId: UUID;
  assetName: string;
  versionNumber: number;
  status: QualityBatchStatus;
  ruleCount: number;
  counts: {
    keyEncoding?: 'tuple-v2';
    scannedRows: number;
    rejectedRows: number;
    issueRows: number;
    issueCount: number;
    blockingCount: number;
    warningCount: number;
    infoCount: number;
    /** 异常明细超过存储上限时为 true，计数仍完整。 */
    truncated?: boolean;
    /** 明细覆盖；旧批次或未截断时可能省略。 */
    detail?: QualityDetailCoverage;
    /** 历史批次在旧版本中截断且未记录全量聚合，计数/评分不可作为完整结论。 */
    legacyTruncatedStats?: boolean;
  };
  score: QualityScore | null;
  progress: { scannedRows: number; totalRows: number; percent: number };
  errorMessage: string | null;
  createdAt: IsoUtcDateTime;
  startedAt: IsoUtcDateTime | null;
  finishedAt: IsoUtcDateTime | null;
  cancelRequestedAt: IsoUtcDateTime | null;
}

export type QualityIssueStatus = 'open' | 'accepted' | 'ignored' | 'resolved';

export interface QualityIssue {
  id: UUID;
  batchId: UUID;
  projectId: UUID;
  ruleId: UUID;
  ruleVersionId: UUID;
  ruleVersion: number;
  ruleName: string;
  ruleKind: QualityRuleKind;
  severity: RuleSeverity;
  issueCode: string;
  fieldKey: string | null;
  partId: UUID | null;
  partOrdinal: number | null;
  sourceRow: number;
  recordNumber: number;
  businessKey: string | null;
  rawValue: string | null;
  message: string;
  status: QualityIssueStatus;
  createdAt: IsoUtcDateTime;
}

export interface QualityIssuePage {
  items: QualityIssue[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  /** 当前批次明细覆盖；列表只展示已保存明细。 */
  coverage?: QualityDetailCoverage;
}

export interface QualityBatchDetail extends QualityBatch {
  rules: Array<{
    ruleId: UUID;
    ruleVersionId: UUID;
    ruleVersion: number;
    name: string;
    kind: QualityRuleKind;
    severity: RuleSeverity;
    mappedFields: string[];
  }>;
  issuesByRule: Array<{
    ruleId: UUID;
    ruleName: string;
    kind: QualityRuleKind;
    severity: RuleSeverity;
    count: number;
    affectedRows: number;
  }>;
  issuesBySeverity: Record<RuleSeverity, number>;
  /** 全量严重度来自批次聚合；issuesByRule 来自已保存明细。 */
  coverage?: QualityDetailCoverage;
  issuesByRuleComplete?: boolean;
  /** 历史截断批次的严重度计数可能来自不完整明细，不能据此判断零阻断。 */
  issuesBySeverityReliable?: boolean;
}

/* ----------------------------- 清洗与复检 ----------------------------- */

export type CleaningAction =
  | 'trim_whitespace'
  | 'normalize_placeholder'
  | 'normalize_date'
  | 'unit_conversion'
  | 'remove_exact_duplicates';

export interface CleaningPlanOptions {
  /** P02 server-created binding, never accepted as a professional cleaning API input. */
  quickCheck?: { stamp: string; keyField: string; requiredField: string; rowMeaning: 'person'; eligibleRecords: number[] };
  actions: CleaningAction[];
  /** 仅移除完全相同的重复记录，保留首条。 */
  removeExactDuplicates: boolean;
  /** 已确认的占位符集合，按 null 处理。 */
  placeholders: string[];
  /** 字段级确认：只有列出的字段才允许占位符标准化。 */
  confirmedPlaceholderFields?: string[];
  dateOutputFormat: 'iso_date';
  unitConversion: { fieldKey: string; from: string; to: string; factor: string } | null;
  /** 业务主键字段：同键不同内容必须保留待复核。 */
  keyFields?: string[];
}

export interface CleaningPlanPreview {
  rowCount: number;
  duplicateRows: number;
  /** 标准化后相同但原始元组不同：只作疑似标记，不参与删除。 */
  suspectedDuplicateRows: number;
  trimmedValues: number;
  placeholderValues: number;
  normalizedDates: number;
  unitConvertedValues: number;
  totalChanges: number;
  affectedFields: Array<{ fieldKey: string; action: CleaningAction; count: number }>;
  sampleChanges: Array<{
    sourceRow: number;
    partOrdinal: number;
    fieldKey: string | null;
    beforeValue: string;
    afterValue: string;
    action: CleaningAction;
  }>;
  conflicts: Array<{ key: string; rows: number; message: string }>;
}

export type CleaningPlanStatus = 'previewed' | 'executed' | 'stale';

export interface CleaningPlan {
  id: UUID;
  projectId: UUID;
  assetId: UUID;
  assetVersionId: UUID;
  versionNumber: number;
  batchId: UUID | null;
  status: CleaningPlanStatus;
  options: CleaningPlanOptions;
  preview: CleaningPlanPreview;
  resultVersionId: UUID | null;
  resultVersionNumber: number | null;
  staleReason: string | null;
  createdAt: IsoUtcDateTime;
  executedAt: IsoUtcDateTime | null;
  /** 执行后的复检摘要。 */
  recheck?: QualityRecheck | null;
  /** 数据变更台账覆盖；超过存储上限时为不完整。 */
  ledgerCoverage?: {
    stored: number;
    total: number;
    complete: boolean;
    note: string;
  };
}

export interface QualityRecheck {
  batchId: UUID;
  assetVersionId: UUID;
  before: {
    rowCount: number;
    rejectedRows: number;
    issueRows: number;
    issueCount: number;
    blockingCount: number;
  };
  after: {
    batchId: UUID;
    rowCount: number;
    rejectedRows: number;
    issueRows: number;
    issueCount: number;
    blockingCount: number;
  };
  diff: {
    resolved: number | null;
    remaining: number | null;
    introduced: number | null;
    removedRows: number;
  };
  /** 复检覆盖：任一侧明细截断或台账不完整时不得给出完整结论。 */
  coverage?: {
    before: QualityDetailCoverage | null;
    after: QualityDetailCoverage;
    fingerprintsComparable: boolean;
    canConclude: boolean;
    note: string;
  };
  ledger?: {
    stored: number;
    total: number;
    complete: boolean;
    note: string;
  };
  reconciliation: {
    inputRecords: number;
    acceptedRows: number;
    rejectedRows: number;
    outputRows: number;
    removedRows: number;
    reviewRows: number;
    balanced: boolean;
    statement: string;
  };
  qualityBefore: QualityScore | null;
  qualityAfter: QualityScore | null;
}

export type QualityExportKind =
  | 'cleaned_csv'
  | 'issues_csv'
  | 'rejects_csv'
  | 'review_csv'
  | 'changes_csv'
  | 'report_html'
  | 'report_json';

export const QUALITY_EXPORT_LABELS: Record<QualityExportKind, string> = {
  cleaned_csv: '治理后 CSV',
  issues_csv: '质量检测结果 CSV',
  rejects_csv: '解析拒绝清单 CSV',
  review_csv: '待复核清单 CSV',
  changes_csv: '数据变更台账 CSV',
  report_html: '治理报告 HTML',
  report_json: '治理报告 JSON'
};

export interface CreateQualityRuleRequest {
  name: string;
  description?: string | null;
  kind: QualityRuleKind;
  severity: RuleSeverity;
  args: QualityRuleArgs;
}

export interface UpdateQualityRuleRequest {
  name?: string;
  description?: string | null;
  severity?: RuleSeverity;
  args?: QualityRuleArgs;
  expectedVersion: number;
}

export interface CreateRuleMappingRequest {
  ruleId: UUID;
  assetVersionId: UUID;
  fieldKeys?: string[];
}

export interface StartQualityBatchRequest {
  assetVersionId: UUID;
  ruleIds?: UUID[];
}

export interface CreateCleaningPlanRequest {
  assetVersionId: UUID;
  batchId?: UUID;
  /** 业务主键字段，用于识别同键不同内容并保留待复核。 */
  keyFields?: string[];
  options: Partial<CleaningPlanOptions>;
}

export interface ExecuteCleaningPlanRequest {
  /** 资产版本在预览后发生变化时阻断，避免旧计划作用于新版本。 */
  expectedVersionId: UUID;
  expectedAssetRevision?: number;
}
