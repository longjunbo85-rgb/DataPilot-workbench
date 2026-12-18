import type {
  FieldCandidate,
  FieldLogicalType,
  FieldTypeEvidence,
  RawValueKind
} from '@datapilot/contracts';

/**
 * 统一类型与原始值处理。
 * 所有数值一律以字符串规范形式保留，绝不经过 JavaScript Number，
 * 以避免大整数、前导零与高精度金额丢精度。
 */

export type ParseErrorCode =
  | 'EMPTY_VALUE'
  | 'NULL_VALUE'
  | 'PLACEHOLDER_VALUE'
  | 'TYPE_MISMATCH'
  | 'INVALID_DATE'
  | 'LEADING_ZERO'
  | 'OUT_OF_RANGE';

export interface ConvertSuccess {
  ok: true;
  value: string;
  kind: RawValueKind;
  warnings: string[];
}

export interface ConvertFailure {
  ok: false;
  code: ParseErrorCode;
  message: string;
  kind: RawValueKind;
}

export type ConvertResult = ConvertSuccess | ConvertFailure;

const NULL_TOKENS = new Set(['null', '\\n', 'none', 'nat', 'nil']);
const PLACEHOLDER_TOKENS = new Set([
  'n/a',
  'na',
  '-',
  '--',
  '—',
  '未知',
  '无',
  '待定',
  '未提供',
  '不详'
]);

const DECIMAL_PATTERN = /^([+-]?)(\d*)(?:\.(\d+))?$/;
const INTEGER_PATTERN = /^([+-]?)(\d+)$/;
const LEADING_ZERO_PATTERN = /^[+-]?0\d/;
const DATE_PATTERN = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/;
const TIMESTAMP_PATTERN =
  /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2})?$/;
const TIME_PATTERN = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,6}))?)?$/;

export function classifyRaw(raw: string): RawValueKind {
  if (raw.length === 0) {
    return 'empty';
  }
  const token = raw.trim().toLowerCase();
  if (NULL_TOKENS.has(token)) {
    return 'null';
  }
  if (PLACEHOLDER_TOKENS.has(token)) {
    return 'placeholder';
  }
  return 'value';
}

export function isMissingRaw(raw: string): boolean {
  const kind = classifyRaw(raw);
  return kind === 'null' || kind === 'placeholder';
}

function daysInMonth(year: number, month: number): number {
  const lengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return lengths[month - 1] ?? 0;
}

export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1) {
    return false;
  }
  return day <= daysInMonth(year, month);
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

/** 日期规范化：接受 YYYY-M-D、YYYY/M/D、YYYY.M.D，并校验真实日历。 */
export function normalizeDate(raw: string): string | null {
  const match = DATE_PATTERN.exec(raw.trim());
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) {
    return null;
  }
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

export function normalizeTimestamp(raw: string): string | null {
  const match = TIMESTAMP_PATTERN.exec(raw.trim());
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const fraction = match[7] === undefined ? '' : `.${match[7]}`;
  const zone = match[8] === undefined ? '' : match[8];
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}${fraction}${zone}`;
}

export function normalizeTime(raw: string): string | null {
  const match = TIME_PATTERN.exec(raw.trim());
  if (!match) {
    return null;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = match[3] === undefined ? 0 : Number(match[3]);
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const fraction = match[4] === undefined ? '' : `.${match[4]}`;
  return `${pad(hour)}:${pad(minute)}:${pad(second)}${fraction}`;
}

export interface DecimalParts {
  sign: '-' | '';
  integer: string;
  fraction: string;
}

/** 解析定点数；不接受科学计数法，避免隐式精度损失。 */
export function parseDecimal(raw: string): DecimalParts | null {
  const match = DECIMAL_PATTERN.exec(raw.trim());
  if (!match) {
    return null;
  }
  const sign = match[1] === '-' ? '-' : '';
  const integerRaw = match[2] ?? '';
  const fraction = match[3] ?? '';
  if (integerRaw.length === 0 && fraction.length === 0) {
    return null;
  }
  const integer = integerRaw.replace(/^0+(?=\d)/, '');
  return { sign, integer: integer.length === 0 ? '0' : integer, fraction };
}

export function canonicalDecimal(parts: DecimalParts): string {
  const value = parts.fraction.length > 0 ? `${parts.integer}.${parts.fraction}` : parts.integer;
  const isZero = /^0(?:\.0+)?$/.test(value);
  return parts.sign === '-' && !isZero ? `-${value}` : value;
}

export function decimalScale(value: string): number {
  const parts = parseDecimal(value);
  return parts ? parts.fraction.length : 0;
}

function alignScale(left: DecimalParts, right: DecimalParts): [string, string] {
  const scale = Math.max(left.fraction.length, right.fraction.length);
  const leftInt = `${left.integer}${left.fraction.padEnd(scale, '0')}`;
  const rightInt = `${right.integer}${right.fraction.padEnd(scale, '0')}`;
  return [
    left.sign === '-' ? `-${leftInt}` : leftInt,
    right.sign === '-' ? `-${rightInt}` : rightInt
  ];
}

/** 定点比较，返回 -1 / 0 / 1；输入非法时返回 null。 */
export function compareDecimal(left: string, right: string): -1 | 0 | 1 | null {
  const a = parseDecimal(left);
  const b = parseDecimal(right);
  if (!a || !b) {
    return null;
  }
  const [aText, bText] = alignScale(a, b);
  const aBig = BigInt(aText);
  const bBig = BigInt(bText);
  if (aBig < bBig) {
    return -1;
  }
  return aBig > bBig ? 1 : 0;
}

export function canonicalInteger(raw: string): string | null {
  const match = INTEGER_PATTERN.exec(raw.trim());
  if (!match) {
    return null;
  }
  const sign = match[1] === '-' ? '-' : '';
  const digits = (match[2] as string).replace(/^0+(?=\d)/, '');
  return sign === '-' && digits !== '0' ? `-${digits}` : digits;
}

export function isSafeIntegerText(value: string): boolean {
  const big = BigInt(value);
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  return big <= max && big >= -max;
}

/** 按目标类型转换原始值；失败时保留原始值与失败原因。 */
export function convertValue(raw: string, type: FieldLogicalType): ConvertResult {
  const kind = classifyRaw(raw);
  if (kind !== 'value') {
    if (type === 'string' || type === 'text') {
      return { ok: true, value: raw, kind, warnings: [] };
    }
    const code: ParseErrorCode =
      kind === 'empty' ? 'EMPTY_VALUE' : kind === 'null' ? 'NULL_VALUE' : 'PLACEHOLDER_VALUE';
    const label = kind === 'empty' ? '空字符串' : kind === 'null' ? 'NULL' : '业务占位符';
    return { ok: false, code, message: `原始值为${label}，无法转换为${type}`, kind };
  }

  switch (type) {
    case 'string':
      return { ok: true, value: raw, kind, warnings: [] };
    case 'text':
      return { ok: true, value: raw, kind, warnings: [] };
    case 'integer': {
      if (LEADING_ZERO_PATTERN.test(raw.trim())) {
        return {
          ok: false,
          code: 'LEADING_ZERO',
          message: '数值存在前导零，按整数转换会破坏原始编号',
          kind
        };
      }
      const value = canonicalInteger(raw);
      if (value === null) {
        return { ok: false, code: 'TYPE_MISMATCH', message: '不是合法整数', kind };
      }
      if (!isSafeIntegerText(value)) {
        return {
          ok: false,
          code: 'OUT_OF_RANGE',
          message: '超出 JavaScript 安全整数范围，应使用大整数类型',
          kind
        };
      }
      return { ok: true, value, kind, warnings: [] };
    }
    case 'bigint': {
      if (LEADING_ZERO_PATTERN.test(raw.trim())) {
        return {
          ok: false,
          code: 'LEADING_ZERO',
          message: '数值存在前导零，按整数转换会破坏原始编号',
          kind
        };
      }
      const value = canonicalInteger(raw);
      if (value === null) {
        return { ok: false, code: 'TYPE_MISMATCH', message: '不是合法整数', kind };
      }
      return { ok: true, value, kind, warnings: [] };
    }
    case 'decimal': {
      if (LEADING_ZERO_PATTERN.test(raw.trim())) {
        return {
          ok: false,
          code: 'LEADING_ZERO',
          message: '数值存在前导零，按定点数转换会破坏原始编号',
          kind
        };
      }
      const parts = parseDecimal(raw);
      if (!parts) {
        return { ok: false, code: 'TYPE_MISMATCH', message: '不是合法定点数', kind };
      }
      return { ok: true, value: canonicalDecimal(parts), kind, warnings: [] };
    }
    case 'float': {
      if (LEADING_ZERO_PATTERN.test(raw.trim())) {
        return {
          ok: false,
          code: 'LEADING_ZERO',
          message: '数值存在前导零，按浮点数转换会破坏原始编号',
          kind
        };
      }
      const trimmed = raw.trim();
      if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(trimmed)) {
        return { ok: false, code: 'TYPE_MISMATCH', message: '不是合法浮点数', kind };
      }
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        return { ok: false, code: 'OUT_OF_RANGE', message: '浮点数超出可表示范围', kind };
      }
      return { ok: true, value: trimmed, kind, warnings: [] };
    }
    case 'boolean': {
      const token = raw.trim().toLowerCase();
      if (['true', 'yes', 'y', '是'].includes(token)) {
        return { ok: true, value: 'true', kind, warnings: [] };
      }
      if (['false', 'no', 'n', '否'].includes(token)) {
        return { ok: true, value: 'false', kind, warnings: [] };
      }
      return { ok: false, code: 'TYPE_MISMATCH', message: '不是合法布尔值', kind };
    }
    case 'date': {
      const value = normalizeDate(raw);
      if (value === null) {
        return { ok: false, code: 'INVALID_DATE', message: '不是真实存在的日期', kind };
      }
      return { ok: true, value, kind, warnings: [] };
    }
    case 'timestamp': {
      const value = normalizeTimestamp(raw);
      if (value === null) {
        return { ok: false, code: 'INVALID_DATE', message: '不是合法时间戳', kind };
      }
      return { ok: true, value, kind, warnings: [] };
    }
    case 'time': {
      const value = normalizeTime(raw);
      if (value === null) {
        return { ok: false, code: 'INVALID_DATE', message: '不是合法时间', kind };
      }
      return { ok: true, value, kind, warnings: [] };
    }
    case 'unknown':
    default:
      return { ok: false, code: 'TYPE_MISMATCH', message: '未知类型', kind };
  }
}

const TYPE_ORDER: readonly FieldLogicalType[] = [
  'boolean',
  'date',
  'timestamp',
  'time',
  'integer',
  'bigint',
  'decimal',
  'float',
  'text',
  'string'
];

/**
 * 类型推断：以全部样本为依据，返回候选及冲突计数。
 * 推断结果只是候选证据，用户可确认或修改。
 */
export function inferFieldType(values: string[]): {
  type: FieldLogicalType;
  candidates: FieldCandidate[];
  evidence: FieldTypeEvidence;
} {
  const considered = values.filter((value) => classifyRaw(value) === 'value');
  if (considered.length === 0) {
    return {
      type: 'unknown',
      candidates: [],
      evidence: {
        logicalType: 'unknown',
        matched: 0,
        total: values.length,
        conflicts: 0,
        samples: values.slice(0, 5),
        reason: '样本全部为空值、NULL 或占位符，无法推断类型'
      }
    };
  }

  const total = considered.length;
  const longText = considered.some((value) => value.length > 200 || value.includes('\n'));
  const candidates: FieldCandidate[] = [];
  let chosen: FieldLogicalType = 'string';
  let bestMatched = 0;

  for (const type of TYPE_ORDER) {
    if (type === 'text' && !longText) {
      continue;
    }
    // string 始终可解析，只作为兜底，不参与“最具体类型”竞争。
    if (type === 'string') {
      continue;
    }
    let matched = 0;
    for (const value of considered) {
      if (convertValue(value, type).ok) {
        matched += 1;
      }
    }
    const conflicts = total - matched;
    if (matched > 0) {
      candidates.push({
        logicalType: type,
        matched,
        total,
        conflicts,
        reason: `${matched}/${total} 个样本可解析为${type}`
      });
    }
    // 多数样本可解析且不低于 60% 时采用该类型；冲突值保留原值并记录解析失败。
    if (matched > 0 && matched / total >= 0.6 && matched > bestMatched) {
      chosen = type;
      bestMatched = matched;
    }
  }

  if (chosen === 'string') {
    bestMatched = total;
  }
  if (!candidates.some((candidate) => candidate.logicalType === 'string')) {
    candidates.push({
      logicalType: 'string',
      matched: total,
      total,
      conflicts: 0,
      reason: '保留原始字符串，不做隐式数值转换'
    });
  }

  const chosenCandidate = candidates.find((candidate) => candidate.logicalType === chosen);
  const evidence: FieldTypeEvidence = {
    logicalType: chosen,
    matched: bestMatched,
    total: values.length,
    conflicts: chosenCandidate?.conflicts ?? 0,
    samples: considered.slice(0, 5),
    reason:
      chosen === 'string'
        ? '样本无法统一为更具体类型，保留原始值'
        : `${bestMatched}/${total} 个有效样本可解析为${chosen}，${chosenCandidate?.conflicts ?? 0} 个冲突值保留原值待复核`
  };

  return { type: chosen, candidates, evidence };
}

export const TYPE_LABELS: Record<FieldLogicalType, string> = {
  string: '字符串',
  text: '长文本',
  integer: '整数',
  bigint: '大整数',
  decimal: '定点数',
  float: '浮点数',
  boolean: '布尔值',
  date: '日期',
  time: '时间',
  timestamp: '时间戳',
  unknown: '未知'
};
