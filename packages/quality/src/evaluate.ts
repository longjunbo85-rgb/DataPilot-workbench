import type { RuleSeverity } from '@datapilot/contracts';
import {
  classifyRaw,
  compareDecimal,
  convertValue,
  normalizeDate,
  parseDecimal
} from '@datapilot/ingest';
import {
  DIMENSION_BY_KIND,
  businessKeyOf,
  fingerprintOf,
  recordTupleKey,
  type EvaluateStats,
  type FieldInput,
  type IssueDraft,
  type QualityDimension,
  type RowInput,
  type RuleInput
} from './model.js';
import { PATTERN_PRESETS } from './validate.js';

export interface EvaluateResult {
  issues: IssueDraft[];
  issueCount: number;
  truncated: boolean;
  scannedRows: number;
  stats: EvaluateStats;
}

interface KeyAccumulator {
  rule: RuleInput;
  rows: Array<{
    recordNumber: number;
    partOrdinal: number;
    partId: string | null;
    sourceRow: number;
    signature: string;
    values: Record<string, string>;
  }>;
}

interface SignatureAccumulator {
  rule: RuleInput;
  first: {
    recordNumber: number;
    partOrdinal: number;
    partId: string | null;
    sourceRow: number;
  };
  duplicates: Array<{
    recordNumber: number;
    partOrdinal: number;
    partId: string | null;
    sourceRow: number;
  }>;
}

const DEFAULT_MAX_ISSUES = 20000;

/**
 * 质量规则执行器：行级规则逐行判断，全表规则（重复、主键唯一性、同键争议）
 * 在整个逻辑表范围内累积后再给出结论，不按物理文件分别判断。
 */
export class QualityEvaluator {
  private readonly issues: IssueDraft[] = [];
  private readonly fingerprints = new Set<string>();
  private issueCount = 0;
  private truncated = false;
  private rows = 0;
  private readonly issueRows = new Set<number>();
  private readonly severity: Record<RuleSeverity, number> = {
    blocking: 0,
    warning: 0,
    info: 0
  };
  private readonly failedRowsByDimension: Record<QualityDimension, Set<number>> = {
    completeness: new Set<number>(),
    uniqueness: new Set<number>(),
    validity: new Set<number>(),
    consistency: new Set<number>()
  };
  private readonly keyState = new Map<string, KeyAccumulator>();
  private readonly signatureState = new Map<string, SignatureAccumulator>();
  private readonly maxIssues: number;

  constructor(
    private readonly rules: RuleInput[],
    private readonly fields: FieldInput[],
    options: { maxIssues?: number } = {}
  ) {
    this.maxIssues = options.maxIssues ?? DEFAULT_MAX_ISSUES;
  }

  get scannedRows(): number {
    return this.rows;
  }

  addRow(row: RowInput): void {
    this.rows += 1;
    for (const rule of this.rules) {
      this.applyRule(rule, row);
    }
  }

  finish(): EvaluateResult {
    for (const accumulator of this.signatureState.values()) {
      for (const duplicate of accumulator.duplicates) {
        this.pushIssue({
          rule: accumulator.rule,
          issueCode:
            accumulator.rule.kind === 'cross_part_duplicate'
              ? 'CROSS_PART_DUPLICATE'
              : 'EXACT_DUPLICATE',
          fieldKey: null,
          partId: duplicate.partId,
          partOrdinal: duplicate.partOrdinal,
          sourceRow: duplicate.sourceRow,
          recordNumber: duplicate.recordNumber,
          businessKey: null,
          rawValue: null,
          message:
            accumulator.rule.kind === 'cross_part_duplicate'
              ? `跨分片与记录 ${accumulator.first.recordNumber} 完全重复`
              : `与记录 ${accumulator.first.recordNumber} 完全重复（第 ${duplicate.partOrdinal + 1} 片第 ${duplicate.sourceRow} 行）`
        });
      }
    }

    for (const accumulator of this.keyState.values()) {
      const rows = accumulator.rows;
      const key = this.keyOf(accumulator.rule, rows[0]?.values ?? {});
      if (!key) {
        continue;
      }
      const signatures = new Set(rows.map((row) => row.signature));
      if (accumulator.rule.kind === 'primary_key_unique') {
        for (const duplicate of rows.slice(1)) {
          this.pushIssue({
            rule: accumulator.rule,
            issueCode: 'KEY_NOT_UNIQUE',
            fieldKey: accumulator.rule.keyFields[0] ?? null,
            partId: duplicate.partId,
            partOrdinal: duplicate.partOrdinal,
            sourceRow: duplicate.sourceRow,
            recordNumber: duplicate.recordNumber,
            businessKey: key,
            rawValue: key,
            message: `业务主键 ${key} 出现 ${rows.length} 次，主键必须唯一`
          });
        }
      } else if (accumulator.rule.kind === 'conflicting_key' && signatures.size > 1) {
        for (const row of rows) {
          this.pushIssue({
            rule: accumulator.rule,
            issueCode: 'KEY_CONFLICT',
            fieldKey: accumulator.rule.keyFields[0] ?? null,
            partId: row.partId,
            partOrdinal: row.partOrdinal,
            sourceRow: row.sourceRow,
            recordNumber: row.recordNumber,
            businessKey: key,
            rawValue: key,
            message: `业务主键 ${key} 存在 ${signatures.size} 种不同内容，保留原始数据并标记待复核`
          });
        }
      }
    }

    return {
      issues: this.issues,
      issueCount: this.issueCount,
      truncated: this.truncated,
      scannedRows: this.rows,
      stats: {
        issueCount: this.issueCount,
        issueRows: this.issueRows.size,
        severity: { ...this.severity },
        failedRowsByDimension: {
          completeness: this.failedRowsByDimension.completeness.size,
          uniqueness: this.failedRowsByDimension.uniqueness.size,
          validity: this.failedRowsByDimension.validity.size,
          consistency: this.failedRowsByDimension.consistency.size
        },
        detailStored: this.issues.length,
        detailLimit: this.maxIssues,
        complete: !this.truncated
      }
    };
  }

  private keyOf(rule: RuleInput, values: Record<string, string>): string | null {
    return businessKeyOf({ values } as RowInput, rule.keyFields);
  }

  private fieldValue(row: RowInput, fieldKey: string): string {
    return row.values[fieldKey] ?? '';
  }

  private isMissing(raw: string): boolean {
    const kind = classifyRaw(raw);
    return kind === 'null' || kind === 'placeholder' || kind === 'empty';
  }

  private applyRule(rule: RuleInput, row: RowInput): void {
    const fieldKeys =
      rule.fieldKeys.length > 0 ? rule.fieldKeys : (rule.args.fieldKeys ?? []);
    switch (rule.kind) {
      case 'not_null': {
        for (const fieldKey of fieldKeys) {
          const raw = this.fieldValue(row, fieldKey);
          if (this.isMissing(raw)) {
            this.pushIssue({
              rule,
              issueCode: 'MISSING_VALUE',
              fieldKey,
              partId: row.partId,
              partOrdinal: row.partOrdinal,
              sourceRow: row.sourceRow,
              recordNumber: row.recordNumber,
              businessKey: businessKeyOf(row, rule.keyFields),
              rawValue: raw,
              message: `字段 ${this.fieldName(fieldKey)} 为空或缺失（原值：${raw === '' ? '空字符串' : raw}）`
            });
          }
        }
        break;
      }
      case 'primary_key_missing': {
        for (const fieldKey of rule.keyFields) {
          const raw = this.fieldValue(row, fieldKey);
          if (this.isMissing(raw)) {
            this.pushIssue({
              rule,
              issueCode: 'KEY_MISSING',
              fieldKey,
              partId: row.partId,
              partOrdinal: row.partOrdinal,
              sourceRow: row.sourceRow,
              recordNumber: row.recordNumber,
              businessKey: null,
              rawValue: raw,
              message: `业务主键字段 ${this.fieldName(fieldKey)} 缺失`
            });
          }
        }
        break;
      }
      case 'type_check': {
        const target = rule.args.targetType ?? 'string';
        for (const fieldKey of fieldKeys) {
          const raw = this.fieldValue(row, fieldKey);
          if (this.isMissing(raw)) {
            continue;
          }
          const converted = convertValue(raw, target);
          if (!converted.ok) {
            this.pushIssue({
              rule,
              issueCode: 'TYPE_MISMATCH',
              fieldKey,
              partId: row.partId,
              partOrdinal: row.partOrdinal,
              sourceRow: row.sourceRow,
              recordNumber: row.recordNumber,
              businessKey: businessKeyOf(row, rule.keyFields),
              rawValue: raw,
              message: `字段 ${this.fieldName(fieldKey)} 不满足类型 ${target}：${converted.message}`
            });
          }
        }
        break;
      }
      case 'numeric_range': {
        for (const fieldKey of fieldKeys) {
          const raw = this.fieldValue(row, fieldKey);
          if (this.isMissing(raw)) {
            this.pushIssue({
              rule,
              issueCode: 'UNPARSEABLE_VALUE',
              fieldKey,
              partId: row.partId,
              partOrdinal: row.partOrdinal,
              sourceRow: row.sourceRow,
              recordNumber: row.recordNumber,
              businessKey: businessKeyOf(row, rule.keyFields),
              rawValue: raw,
              message: `字段 ${this.fieldName(fieldKey)} 为空或占位符，无法参与数值范围检测`
            });
            continue;
          }
          if (parseDecimal(raw) === null) {
            this.pushIssue({
              rule,
              issueCode: 'UNPARSEABLE_VALUE',
              fieldKey,
              partId: row.partId,
              partOrdinal: row.partOrdinal,
              sourceRow: row.sourceRow,
              recordNumber: row.recordNumber,
              businessKey: businessKeyOf(row, rule.keyFields),
              rawValue: raw,
              message: `字段 ${this.fieldName(fieldKey)} 不是可解析的定点数（原值：${raw}）`
            });
            continue;
          }
          if (rule.args.allowNegative === false && compareDecimal(raw, '0') === -1) {
            this.pushIssue({
              rule,
              issueCode: 'NEGATIVE_VALUE',
              fieldKey,
              partId: row.partId,
              partOrdinal: row.partOrdinal,
              sourceRow: row.sourceRow,
              recordNumber: row.recordNumber,
              businessKey: businessKeyOf(row, rule.keyFields),
              rawValue: raw,
              message: `字段 ${this.fieldName(fieldKey)} 不允许负数（原值：${raw}）`
            });
            continue;
          }
          const belowMin =
            rule.args.min !== undefined && compareDecimal(raw, rule.args.min) === -1;
          const aboveMax =
            rule.args.max !== undefined && compareDecimal(raw, rule.args.max) === 1;
          if (belowMin || aboveMax) {
            this.pushIssue({
              rule,
              issueCode: 'OUT_OF_RANGE',
              fieldKey,
              partId: row.partId,
              partOrdinal: row.partOrdinal,
              sourceRow: row.sourceRow,
              recordNumber: row.recordNumber,
              businessKey: businessKeyOf(row, rule.keyFields),
              rawValue: raw,
              message: `字段 ${this.fieldName(fieldKey)} 超出范围 ${rule.args.min ?? '-∞'} ~ ${rule.args.max ?? '+∞'}（原值：${raw}）`
            });
          }
        }
        break;
      }
      case 'date_check': {
        for (const fieldKey of fieldKeys) {
          const raw = this.fieldValue(row, fieldKey);
          if (this.isMissing(raw)) {
            continue;
          }
          if (normalizeDate(raw) === null) {
            this.pushIssue({
              rule,
              issueCode: 'INVALID_DATE',
              fieldKey,
              partId: row.partId,
              partOrdinal: row.partOrdinal,
              sourceRow: row.sourceRow,
              recordNumber: row.recordNumber,
              businessKey: businessKeyOf(row, rule.keyFields),
              rawValue: raw,
              message: `字段 ${this.fieldName(fieldKey)} 不是真实存在的日期（原值：${raw}）`
            });
          }
        }
        break;
      }
      case 'text_pattern':
      case 'regex': {
        const pattern =
          rule.kind === 'text_pattern'
            ? rule.args.pattern ??
              (rule.args.patternPreset ? PATTERN_PRESETS[rule.args.patternPreset] : undefined)
            : rule.args.pattern;
        if (!pattern) {
          break;
        }
        let regex: RegExp;
        try {
          regex = new RegExp(pattern);
        } catch {
          break;
        }
        for (const fieldKey of fieldKeys) {
          const raw = this.fieldValue(row, fieldKey);
          if (this.isMissing(raw)) {
            continue;
          }
          if (!regex.test(raw.trim())) {
            this.pushIssue({
              rule,
              issueCode: rule.kind === 'regex' ? 'PATTERN_MISMATCH' : 'INVALID_FORMAT',
              fieldKey,
              partId: row.partId,
              partOrdinal: row.partOrdinal,
              sourceRow: row.sourceRow,
              recordNumber: row.recordNumber,
              businessKey: businessKeyOf(row, rule.keyFields),
              rawValue: raw,
              message: `字段 ${this.fieldName(fieldKey)} 格式不符合要求（原值：${raw}）`
            });
          }
        }
        break;
      }
      case 'enum_values': {
        const allowed = new Set((rule.args.allowedValues ?? []).map((value) => value.trim()));
        for (const fieldKey of fieldKeys) {
          const raw = this.fieldValue(row, fieldKey);
          if (this.isMissing(raw)) {
            continue;
          }
          if (!allowed.has(raw.trim())) {
            this.pushIssue({
              rule,
              issueCode: 'NOT_IN_ENUM',
              fieldKey,
              partId: row.partId,
              partOrdinal: row.partOrdinal,
              sourceRow: row.sourceRow,
              recordNumber: row.recordNumber,
              businessKey: businessKeyOf(row, rule.keyFields),
              rawValue: raw,
              message: `字段 ${this.fieldName(fieldKey)} 不在允许取值内（原值：${raw}）`
            });
          }
        }
        break;
      }
      case 'placeholder_value': {
        for (const fieldKey of fieldKeys) {
          const raw = this.fieldValue(row, fieldKey);
          if (classifyRaw(raw) === 'placeholder') {
            this.pushIssue({
              rule,
              issueCode: 'PLACEHOLDER_VALUE',
              fieldKey,
              partId: row.partId,
              partOrdinal: row.partOrdinal,
              sourceRow: row.sourceRow,
              recordNumber: row.recordNumber,
              businessKey: businessKeyOf(row, rule.keyFields),
              rawValue: raw,
              message: `字段 ${this.fieldName(fieldKey)} 含业务占位符（原值：${raw}）`
            });
          }
        }
        break;
      }
      case 'cross_field': {
        const compare = rule.args.compare;
        if (!compare) {
          break;
        }
        const leftRaw = this.fieldValue(row, compare.left);
        const rightRaw = compare.rightField
          ? this.fieldValue(row, compare.rightField)
          : (compare.rightValue ?? '');
        if (this.isMissing(leftRaw) || this.isMissing(rightRaw)) {
          break;
        }
        const leftNumber = parseDecimal(leftRaw);
        const rightNumber = parseDecimal(rightRaw);
        let ordering: number;
        if (leftNumber && rightNumber) {
          ordering = compareDecimal(leftRaw, rightRaw) ?? 0;
        } else {
          ordering = leftRaw.localeCompare(rightRaw);
        }
        const satisfied =
          compare.op === 'eq'
            ? ordering === 0
            : compare.op === 'ne'
              ? ordering !== 0
              : compare.op === 'lt'
                ? ordering < 0
                : compare.op === 'lte'
                  ? ordering <= 0
                  : compare.op === 'gt'
                    ? ordering > 0
                    : ordering >= 0;
        if (!satisfied) {
          this.pushIssue({
            rule,
            issueCode: 'CROSS_FIELD_VIOLATION',
            fieldKey: compare.left,
            partId: row.partId,
            partOrdinal: row.partOrdinal,
            sourceRow: row.sourceRow,
            recordNumber: row.recordNumber,
            businessKey: businessKeyOf(row, rule.keyFields),
            rawValue: leftRaw,
            message: `跨字段时间 ${this.fieldName(compare.left)} ${compare.op} ${
              compare.rightField ? this.fieldName(compare.rightField) : rightRaw
            } 不满足（${leftRaw} / ${rightRaw}）`
          });
        }
        break;
      }
      case 'primary_key_unique':
      case 'conflicting_key': {
        const key = this.keyOf(rule, row.values);
        if (!key) {
          return;
        }
        const stateKey = `${rule.id}\u0002${key}`;
        const accumulator = this.keyState.get(stateKey) ?? { rule, rows: [] };
        accumulator.rows.push({
          recordNumber: row.recordNumber,
          partOrdinal: row.partOrdinal,
          partId: row.partId,
          sourceRow: row.sourceRow,
          signature: this.signatureOf(row),
          values: row.values
        });
        this.keyState.set(stateKey, accumulator);
        break;
      }
      case 'exact_duplicate':
      case 'cross_part_duplicate': {
        const signature = this.signatureOf(row);
        const stateKey = `${rule.id}\u0002${signature}`;
        const accumulator = this.signatureState.get(stateKey);
        if (!accumulator) {
          this.signatureState.set(stateKey, {
            rule,
            first: {
              recordNumber: row.recordNumber,
              partOrdinal: row.partOrdinal,
              partId: row.partId,
              sourceRow: row.sourceRow
            },
            duplicates: []
          });
        } else if (
          rule.kind === 'cross_part_duplicate'
            ? accumulator.first.partOrdinal !== row.partOrdinal
            : true
        ) {
          accumulator.duplicates.push({
            recordNumber: row.recordNumber,
            partOrdinal: row.partOrdinal,
            partId: row.partId,
            sourceRow: row.sourceRow
          });
        }
        break;
      }
      default:
        break;
    }
  }

  private signatureOf(row: RowInput): string {
    return recordTupleKey(row.values, this.fields);
  }

  private fieldName(fieldKey: string): string {
    return this.fields.find((field) => field.stableKey === fieldKey)?.name ?? fieldKey;
  }

  private pushIssue(input: {
    rule: RuleInput;
    issueCode: string;
    fieldKey: string | null;
    partId: string | null;
    partOrdinal: number;
    sourceRow: number;
    recordNumber: number;
    businessKey: string | null;
    rawValue: string | null;
    message: string;
    severity?: RuleSeverity;
  }): void {
    const fingerprint = fingerprintOf({
      ruleId: input.rule.id,
      businessKey: input.businessKey,
      partOrdinal: input.partOrdinal,
      sourceRow: input.sourceRow,
      fieldKey: input.fieldKey,
      issueCode: input.issueCode
    });
    if (this.fingerprints.has(fingerprint)) {
      return;
    }
    this.fingerprints.add(fingerprint);
    this.issueCount += 1;
    this.issueRows.add(input.recordNumber);
    const severity = input.severity ?? input.rule.severity;
    this.severity[severity] += 1;
    this.failedRowsByDimension[DIMENSION_BY_KIND[input.rule.kind]].add(input.recordNumber);
    if (this.issues.length >= this.maxIssues) {
      this.truncated = true;
      return;
    }
    this.issues.push({
      ruleId: input.rule.id,
      ruleVersionId: input.rule.versionId,
      ruleName: input.rule.name,
      ruleKind: input.rule.kind,
      severity,
      issueCode: input.issueCode,
      fieldKey: input.fieldKey,
      partId: input.partId,
      partOrdinal: input.partOrdinal,
      sourceRow: input.sourceRow,
      recordNumber: input.recordNumber,
      businessKey: input.businessKey,
      rawValue: input.rawValue,
      message: input.message
    });
  }
}
