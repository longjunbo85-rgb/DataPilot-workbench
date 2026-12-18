import type {
  CleaningAction,
  CleaningPlanOptions,
  CleaningPlanPreview,
  FieldLogicalType
} from '@datapilot/contracts';
import {
  canonicalDecimal,
  classifyRaw,
  compareDecimal,
  convertValue,
  normalizeDate,
  parseDecimal
} from '@datapilot/ingest';
import {
  businessKeyOf,
  normalizedTupleKey,
  recordTupleKey,
  type FieldInput,
  type RowInput
} from './model.js';

export interface CleaningOptionsInput {
  quickCheck?: CleaningPlanOptions['quickCheck'];
  actions?: CleaningAction[];
  removeExactDuplicates?: boolean;
  placeholders?: string[];
  /** 字段级确认：只有列出的字段才允许占位符标准化。 */
  confirmedPlaceholderFields?: string[];
  dateOutputFormat?: 'iso_date';
  unitConversion?: { fieldKey: string; from: string; to: string; factor: string } | null;
  keyFields?: string[];
}

export interface CleaningChangeDraft {
  partId: string | null;
  partOrdinal: number;
  sourceRow: number;
  recordNumber: number;
  fieldKey: string | null;
  beforeValue: string | null;
  afterValue: string | null;
  reason: string;
  action: CleaningAction;
}

export interface CleaningRowOutcome {
  values: Record<string, string>;
  errors: Record<string, string>;
  removed: boolean;
  changes: CleaningChangeDraft[];
}

const DEFAULT_PLACEHOLDERS = ['N/A', 'NA', '-', '--', '未知', '无', '待定'];

export function normalizeCleaningOptions(input: CleaningOptionsInput): CleaningPlanOptions {
  const defaultActions: CleaningAction[] = ['trim_whitespace', 'normalize_date'];
  const actions: CleaningAction[] = Array.isArray(input.actions)
    ? [...new Set(input.actions)]
    : defaultActions;
  return {
    actions: actions.filter((action) => action !== 'remove_exact_duplicates'),
    removeExactDuplicates: input.removeExactDuplicates === true,
    ...(input.quickCheck === undefined ? {} : { quickCheck: input.quickCheck }),
    placeholders:
      Array.isArray(input.placeholders) && input.placeholders.length > 0
        ? input.placeholders.map((value) => value.trim()).filter((value) => value.length > 0)
        : DEFAULT_PLACEHOLDERS,
    confirmedPlaceholderFields: Array.isArray(input.confirmedPlaceholderFields)
      ? [...new Set(input.confirmedPlaceholderFields.map((value) => value.trim()).filter(Boolean))]
      : [],
    dateOutputFormat: 'iso_date',
    unitConversion: input.unitConversion ?? null,
    keyFields: input.keyFields ?? []
  };
}

function decimalMultiply(value: string, factor: string): string | null {
  const left = parseDecimal(value);
  const right = parseDecimal(factor);
  if (!left || !right) {
    return null;
  }
  const leftDigits = BigInt(`${left.integer}${left.fraction}` || '0');
  const rightDigits = BigInt(`${right.integer}${right.fraction}` || '0');
  const scale = left.fraction.length + right.fraction.length;
  const product = leftDigits * rightDigits;
  const negative = (left.sign === '-') !== (right.sign === '-');
  const digits = product.toString().padStart(scale + 1, '0');
  const integerPart = digits.slice(0, digits.length - scale);
  const fractionPart = scale > 0 ? digits.slice(digits.length - scale) : '';
  return canonicalDecimal({
    sign: negative ? '-' : '',
    integer: integerPart,
    fraction: fractionPart
  });
}

/**
 * 确定性清洗：只做有明确证据的修复。
 * 同键不同内容、未知金额和含义不明的值一律保留，交由待复核清单。
 */
export class CleaningApplier {
  private readonly options: CleaningPlanOptions;
  private readonly fields: FieldInput[];
  private readonly keyFields: string[];
  private readonly seenSignatures = new Map<string, number>();
  private readonly seenNormalizedSignatures = new Set<string>();
  private readonly keySignatures = new Map<string, Map<string, number[]>>();
  private readonly changes: CleaningChangeDraft[] = [];
  private readonly affected = new Map<string, Map<CleaningAction, number>>();
  private changeTotal = 0;
  private processedRows = 0;
  private removedRows = 0;
  private suspectedDuplicateRows = 0;
  private readonly counts: Record<CleaningAction, number> = {
    trim_whitespace: 0,
    normalize_placeholder: 0,
    normalize_date: 0,
    unit_conversion: 0,
    remove_exact_duplicates: 0
  };

  private readonly eligibleRecords: ReadonlySet<number> | null;
  constructor(fields: FieldInput[], options: CleaningOptionsInput) {
    this.eligibleRecords = options.quickCheck ? new Set(options.quickCheck.eligibleRecords) : null;
    this.fields = fields;
    this.options = normalizeCleaningOptions(options);
    this.keyFields = options.keyFields ?? [];
  }

  apply(row: RowInput): CleaningRowOutcome {
    this.processedRows += 1;
    const values: Record<string, string> = {};
    const changes: CleaningChangeDraft[] = [];
    for (const field of this.fields) {
      const raw = row.values[field.stableKey] ?? '';
      const next = this.cleanValue(field, raw, row, changes);
      values[field.stableKey] = next;
    }
    const errors: Record<string, string> = {};
    for (const field of this.fields) {
      const converted = convertValue(values[field.stableKey] ?? '', field.logicalType);
      if (!converted.ok) {
        errors[field.stableKey] = converted.code;
      }
    }

    const rawTuple = recordTupleKey(row.values, this.fields);
    const normalizedTuple = normalizedTupleKey(row.values, this.fields, (field, value) =>
      this.normalizeForCompare(field, value)
    );
    let removed = false;
    if (this.options.removeExactDuplicates) {
      const existing = this.seenSignatures.get(rawTuple);
      if (existing !== undefined && (!this.eligibleRecords || this.eligibleRecords.has(row.recordNumber))) {
        removed = true;
        this.removedRows += 1;
        this.counts.remove_exact_duplicates += 1;
        changes.push({
          partId: row.partId,
          partOrdinal: row.partOrdinal,
          sourceRow: row.sourceRow,
          recordNumber: row.recordNumber,
          fieldKey: null,
          beforeValue: `记录 ${row.recordNumber}`,
          afterValue: '已移除',
          reason: `与记录 ${existing} 原始字段元组完全相同的重复记录，保留首条`,
          action: 'remove_exact_duplicates'
        });
      } else {
        this.seenSignatures.set(rawTuple, row.recordNumber);
      }
    }
    if (!removed) {
      if (this.seenNormalizedSignatures.has(normalizedTuple)) {
        this.suspectedDuplicateRows += 1;
      } else {
        this.seenNormalizedSignatures.add(normalizedTuple);
      }
    }

    if (this.keyFields.length > 0) {
      const key = businessKeyOf(row, this.keyFields);
      if (key !== null) {
        const byKey = this.keySignatures.get(key) ?? new Map<string, number[]>();
        const rows = byKey.get(rawTuple) ?? [];
        rows.push(row.recordNumber);
        byKey.set(rawTuple, rows);
        this.keySignatures.set(key, byKey);
      }
    }

    this.changeTotal += changes.length;
    if (this.changes.length < 20) this.changes.push(...changes.slice(0, 20 - this.changes.length));
    return { values, errors, removed, changes };
  }

  private cleanValue(
    field: FieldInput,
    raw: string,
    row: RowInput,
    changes: CleaningChangeDraft[]
  ): string {
    const push = (next: string, action: CleaningAction, reason: string): string => {
      this.counts[action] += 1;
      const fieldCounts = this.affected.get(field.stableKey) ?? new Map<CleaningAction, number>();
      fieldCounts.set(action, (fieldCounts.get(action) ?? 0) + 1);
      this.affected.set(field.stableKey, fieldCounts);
      changes.push({
        partId: row.partId,
        partOrdinal: row.partOrdinal,
        sourceRow: row.sourceRow,
        recordNumber: row.recordNumber,
        fieldKey: field.stableKey,
        beforeValue: raw,
        afterValue: next,
        reason,
        action
      });
      return next;
    };

    const confirmedPlaceholderFields = this.options.confirmedPlaceholderFields ?? [];
    if (!this.options.actions.includes('normalize_placeholder')) {
      // 未勾选占位符标准化时保留原值。
    } else {
      const token = raw.trim().toLowerCase();
      if (
        token.length > 0 &&
        confirmedPlaceholderFields.includes(field.stableKey) &&
        this.options.placeholders.some((placeholder) => placeholder.toLowerCase() === token)
      ) {
        return push('', 'normalize_placeholder', `字段已确认，占位符 ${raw} 标准化为空值`);
      }
    }

    let value = raw;
    if (
      this.options.actions.includes('trim_whitespace') &&
      value.length > 0 &&
      value !== value.trim()
    ) {
      value = push(value.trim(), 'trim_whitespace', '去除首尾空白');
    }

    if (this.options.actions.includes('normalize_date') && isDateLike(field.logicalType)) {
      const normalized = normalizeDate(value);
      if (normalized !== null && normalized !== value) {
        value = push(normalized, 'normalize_date', '统一为 ISO 日期格式');
      }
    }

    const conversion = this.options.unitConversion;
    if (
      this.options.actions.includes('unit_conversion') &&
      conversion &&
      conversion.fieldKey === field.stableKey &&
      classifyRaw(value) === 'value'
    ) {
      const converted = decimalMultiply(value, conversion.factor);
      if (converted !== null && compareDecimal(converted, value) !== 0) {
        value = push(
          converted,
          'unit_conversion',
          `单位换算 ${conversion.from} → ${conversion.to}（系数 ${conversion.factor}）`
        );
      }
    }

    return value;
  }

  private normalizeForCompare(field: FieldInput, raw: string): string {
    let value = raw.trim();
    if (
      this.options.actions.includes('normalize_placeholder') &&
      (this.options.confirmedPlaceholderFields ?? []).includes(field.stableKey)
    ) {
      const token = value.toLowerCase();
      if (
        token.length > 0 &&
        this.options.placeholders.some((placeholder) => placeholder.toLowerCase() === token)
      ) {
        value = '';
      }
    }
    if (this.options.actions.includes('normalize_date') && isDateLike(field.logicalType)) {
      value = normalizeDate(value) ?? value;
    }
    return value;
  }

  finish(): CleaningPlanPreview & { processedRows: number } {
    const conflicts: CleaningPlanPreview['conflicts'] = [];
    for (const [key, signatures] of this.keySignatures) {
      if (signatures.size > 1) {
        const rowCount = [...signatures.values()].reduce((sum, rows) => sum + rows.length, 0);
        conflicts.push({
          key,
          rows: rowCount,
          message: `同一业务主键存在 ${signatures.size} 种不同内容，保留原始记录并标记待复核`
        });
      }
    }
    const sampleChanges = this.changes.slice(0, 20).map((change) => ({
      sourceRow: change.sourceRow,
      partOrdinal: change.partOrdinal,
      fieldKey: change.fieldKey,
      beforeValue: change.beforeValue ?? '',
      afterValue: change.afterValue ?? '',
      action: change.action
    }));
    const affectedFields = [...this.affected.entries()].map(([fieldKey, counts]) => {
      const [action, count] = [...counts.entries()].sort((left, right) => right[1] - left[1])[0] ?? [
        'trim_whitespace' as CleaningAction,
        0
      ];
      return { fieldKey, action, count };
    });
    return {
      rowCount: this.processedRows,
      duplicateRows: this.counts.remove_exact_duplicates,
      suspectedDuplicateRows: this.suspectedDuplicateRows,
      trimmedValues: this.counts.trim_whitespace,
      placeholderValues: this.counts.normalize_placeholder,
      normalizedDates: this.counts.normalize_date,
      unitConvertedValues: this.counts.unit_conversion,
      totalChanges: this.changeTotal,
      affectedFields,
      sampleChanges,
      conflicts,
      processedRows: this.processedRows
    };
  }
}

function isDateLike(type: FieldLogicalType): boolean {
  return type === 'date' || type === 'timestamp';
}
