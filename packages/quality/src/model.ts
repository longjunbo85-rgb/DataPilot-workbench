import type {
  FieldLogicalType,
  QualityRuleArgs,
  QualityRuleKind,
  RuleSeverity
} from '@datapilot/contracts';
import { createHash } from 'node:crypto';

export interface RuleInput {
  id: string;
  versionId: string;
  name: string;
  kind: QualityRuleKind;
  severity: RuleSeverity;
  args: QualityRuleArgs;
  /** 映射到当前资产版本的字段；为空时回退到 rule.args.fieldKeys。 */
  fieldKeys: string[];
  keyFields: string[];
}

export interface FieldInput {
  stableKey: string;
  name: string;
  logicalType: FieldLogicalType;
}

export interface RowInput {
  recordNumber: number;
  partOrdinal: number;
  partId: string | null;
  sourceRow: number;
  values: Record<string, string>;
  parseErrors: Record<string, string>;
}

export interface IssueDraft {
  ruleId: string;
  ruleVersionId: string;
  ruleName: string;
  ruleKind: QualityRuleKind;
  severity: RuleSeverity;
  issueCode: string;
  fieldKey: string | null;
  partId: string | null;
  partOrdinal: number;
  sourceRow: number;
  recordNumber: number;
  businessKey: string | null;
  rawValue: string | null;
  message: string;
}

export type QualityDimension = 'completeness' | 'uniqueness' | 'validity' | 'consistency';

export const DIMENSION_BY_KIND: Record<QualityRuleKind, QualityDimension> = {
  not_null: 'completeness',
  primary_key_missing: 'completeness',
  exact_duplicate: 'uniqueness',
  cross_part_duplicate: 'uniqueness',
  primary_key_unique: 'uniqueness',
  conflicting_key: 'consistency',
  type_check: 'validity',
  numeric_range: 'validity',
  date_check: 'validity',
  text_pattern: 'validity',
  regex: 'validity',
  enum_values: 'validity',
  placeholder_value: 'validity',
  cross_field: 'consistency'
};

export const DIMENSION_LABELS: Record<QualityDimension, string> = {
  completeness: '完整性',
  uniqueness: '唯一性',
  validity: '有效性',
  consistency: '一致性'
};

/** 明细截断前的全量聚合；评分、维度与阻断判断都以此为准。 */
export interface EvaluateStats {
  issueCount: number;
  issueRows: number;
  severity: Record<RuleSeverity, number>;
  failedRowsByDimension: Record<QualityDimension, number>;
  detailStored: number;
  detailLimit: number;
  complete: boolean;
}

/**
 * 原始字段元组键：按字段稳定键 + 原始值做结构化哈希。
 * 不使用分隔符拼接，避免值内包含分隔符时发生碰撞；不同缺失状态（空串/NULL/占位符）保持不同。
 */
export function recordTupleKey(values: Record<string, string>, fields: FieldInput[]): string {
  const pairs = fields.map((field) => [field.stableKey, Object.hasOwn(values, field.stableKey) ? values[field.stableKey] : null]);
  return createHash('sha256').update(JSON.stringify(pairs), 'utf8').digest('hex');
}

/** 用于“标准化后相同”的疑似标记；只做无歧义的空格与日期规范化。 */
export function normalizedTupleKey(
  values: Record<string, string>,
  fields: FieldInput[],
  normalize: (field: FieldInput, raw: string) => string
): string {
  const pairs = fields.map((field) => [
    field.stableKey,
    normalize(field, values[field.stableKey] ?? '')
  ]);
  return createHash('sha256').update(JSON.stringify(pairs), 'utf8').digest('hex');
}

export const SEVERITY_WEIGHT: Record<RuleSeverity, number> = {
  blocking: 3,
  warning: 2,
  info: 1
};

export const ISSUE_CODE_LABELS: Record<string, string> = {
  MISSING_VALUE: '缺失值',
  EXACT_DUPLICATE: '完全重复记录',
  CROSS_PART_DUPLICATE: '跨分片重复记录',
  KEY_MISSING: '主键缺失',
  KEY_NOT_UNIQUE: '主键不唯一',
  KEY_CONFLICT: '同键不同内容',
  TYPE_MISMATCH: '类型不匹配',
  UNPARSEABLE_VALUE: '数值不可解析',
  OUT_OF_RANGE: '超出数值范围',
  NEGATIVE_VALUE: '不允许负数',
  INVALID_DATE: '日期非法',
  INVALID_FORMAT: '格式异常',
  PATTERN_MISMATCH: '正则不匹配',
  NOT_IN_ENUM: '不在枚举范围',
  PLACEHOLDER_VALUE: '异常占位符',
  CROSS_FIELD_VIOLATION: '跨字段规则不满足'
};

export function stableKeyList(raw: string[] | undefined): string[] {
  if (!raw) {
    return [];
  }
  const result: string[] = [];
  for (const item of raw) {
    const key = item.trim();
    if (key.length > 0 && !result.includes(key)) {
      result.push(key);
    }
  }
  return result;
}

export function businessKeyOf(row: RowInput, keyFields: string[]): string | null {
  if (keyFields.length === 0) {
    return null;
  }
  const parts = keyFields.map((key) => row.values[key] ?? '');
  return parts.some((value) => value.trim().length === 0) ? null : parts.length === 1 ? parts[0]! : JSON.stringify(parts);
}

export function fingerprintOf(input: {
  ruleId: string;
  businessKey: string | null;
  partOrdinal: number;
  sourceRow: number;
  fieldKey: string | null;
  issueCode: string;
}): string {
  const identity =
    input.businessKey !== null
      ? `${input.businessKey}@${input.partOrdinal}:${input.sourceRow}`
      : `${input.partOrdinal}:${input.sourceRow}`;
  return [input.ruleId, identity, input.fieldKey ?? '', input.issueCode].join('|');
}
