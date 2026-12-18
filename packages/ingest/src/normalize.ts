import type { FieldLogicalType } from '@datapilot/contracts';
import { classifyRaw, convertValue, type ParseErrorCode } from './types.js';

export interface FieldColumnMapping {
  stableKey: string;
  columnIndex: number;
  logicalType: FieldLogicalType;
}

export interface NormalizedRowValues {
  values: Record<string, string>;
  errors: Record<string, string>;
}

/**
 * 将一行物理单元格映射为字段值。
 * 原始值始终保留；转换失败时只记录错误码，不擅自修正。
 */
export function mapRowValues(
  cells: string[],
  mappings: FieldColumnMapping[]
): NormalizedRowValues {
  const values: Record<string, string> = {};
  const errors: Record<string, string> = {};
  for (const mapping of mappings) {
    const raw = cells[mapping.columnIndex] ?? '';
    values[mapping.stableKey] = raw;
    const result = convertValue(raw, mapping.logicalType);
    if (!result.ok) {
      errors[mapping.stableKey] = result.code satisfies ParseErrorCode;
    }
  }
  return { values, errors };
}

export function isBusinessPlaceholder(raw: string, placeholders: string[]): boolean {
  if (classifyRaw(raw) !== 'placeholder') {
    return false;
  }
  const token = raw.trim().toLowerCase();
  return placeholders.some((placeholder) => placeholder.trim().toLowerCase() === token);
}

export function isNullLike(raw: string): boolean {
  const kind = classifyRaw(raw);
  return kind === 'null' || kind === 'placeholder' || kind === 'empty';
}
