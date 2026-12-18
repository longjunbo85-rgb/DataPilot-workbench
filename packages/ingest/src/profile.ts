import type { FieldProfile, FieldLogicalType } from '@datapilot/contracts';
import { classifyRaw, compareDecimal, convertValue } from './types.js';

/**
 * 全量剖析器：只保留计数、极值、样本与有上限的不同值集合，
 * 不保留全部原始行，可在一次扫描中完成。
 */

const DISTINCT_CAP = 2000;

export class FieldProfiler {
  total = 0;
  nullCount = 0;
  emptyCount = 0;
  placeholderCount = 0;
  parsedCount = 0;
  rejectedCount = 0;
  private distinct = new Map<string, number>();
  private distinctCapped = false;
  private numericMin: string | null = null;
  private numericMax: string | null = null;
  private numericScale = 0;
  private lengthMin: number | null = null;
  private lengthMax: number | null = null;
  private dateMin: string | null = null;
  private dateMax: string | null = null;
  private samples: string[] = [];

  constructor(
    readonly fieldKey: string,
    private readonly logicalType: FieldLogicalType
  ) {}

  add(raw: string): void {
    this.total += 1;
    const kind = classifyRaw(raw);
    if (kind === 'null') {
      this.nullCount += 1;
    } else if (kind === 'empty') {
      this.emptyCount += 1;
    } else if (kind === 'placeholder') {
      this.placeholderCount += 1;
    }

    const result = convertValue(raw, this.logicalType);
    if (result.ok) {
      this.parsedCount += 1;
    } else {
      this.rejectedCount += 1;
    }

    if (this.samples.length < 5) {
      this.samples.push(raw);
    }

    const distinctKey = raw;
    const existing = this.distinct.get(distinctKey);
    if (existing !== undefined) {
      this.distinct.set(distinctKey, existing + 1);
    } else if (this.distinct.size < DISTINCT_CAP) {
      this.distinct.set(distinctKey, 1);
    } else {
      this.distinctCapped = true;
    }

    const length = raw.length;
    this.lengthMin = this.lengthMin === null ? length : Math.min(this.lengthMin, length);
    this.lengthMax = this.lengthMax === null ? length : Math.max(this.lengthMax, length);

    if (
      result.ok &&
      (this.logicalType === 'integer' ||
        this.logicalType === 'bigint' ||
        this.logicalType === 'decimal' ||
        this.logicalType === 'float')
    ) {
      const value = result.value;
      if (this.numericMin === null || compareDecimal(value, this.numericMin) === -1) {
        this.numericMin = value;
      }
      if (this.numericMax === null || compareDecimal(value, this.numericMax) === 1) {
        this.numericMax = value;
      }
      const dot = value.indexOf('.');
      this.numericScale = Math.max(this.numericScale, dot >= 0 ? value.length - dot - 1 : 0);
    }

    if (result.ok && (this.logicalType === 'date' || this.logicalType === 'timestamp')) {
      const value = result.value;
      if (this.dateMin === null || value < this.dateMin) {
        this.dateMin = value;
      }
      if (this.dateMax === null || value > this.dateMax) {
        this.dateMax = value;
      }
    }
  }

  snapshot(): FieldProfile {
    const topValues = [...this.distinct.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 5)
      .map(([value, count]) => ({ value, count }));
    return {
      total: this.total,
      nullCount: this.nullCount,
      emptyCount: this.emptyCount,
      placeholderCount: this.placeholderCount,
      parsedCount: this.parsedCount,
      rejectedCount: this.rejectedCount,
      distinctCount: this.distinct.size,
      distinctCapped: this.distinctCapped,
      numeric:
        this.numericMin !== null && this.numericMax !== null
          ? { min: this.numericMin, max: this.numericMax, scale: this.numericScale }
          : null,
      textLength:
        this.lengthMin !== null && this.lengthMax !== null
          ? { min: this.lengthMin, max: this.lengthMax }
          : null,
      dateRange:
        this.dateMin !== null && this.dateMax !== null
          ? { min: this.dateMin, max: this.dateMax }
          : null,
      topValues,
      candidates: [],
      samples: this.samples
    };
  }
}

export class VersionProfiler {
  private readonly profilers = new Map<string, FieldProfiler>();

  constructor(fields: Array<{ stableKey: string; logicalType: FieldLogicalType }>) {
    for (const field of fields) {
      this.profilers.set(field.stableKey, new FieldProfiler(field.stableKey, field.logicalType));
    }
  }

  addRow(values: Record<string, string>): void {
    for (const [key, profiler] of this.profilers) {
      profiler.add(values[key] ?? '');
    }
  }

  snapshot(): Record<string, FieldProfile> {
    const result: Record<string, FieldProfile> = {};
    for (const [key, profiler] of this.profilers) {
      result[key] = profiler.snapshot();
    }
    return result;
  }
}
