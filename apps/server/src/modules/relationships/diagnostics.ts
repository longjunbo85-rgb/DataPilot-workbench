import { createHash } from 'node:crypto';
import type { AssetDetail } from '@datapilot/contracts';
import { classifyRaw } from '@datapilot/ingest';
import { AppError } from '../../errors.js';
import type { AssetService } from '../assets/service.js';
import type { NormalizedRowRecord } from '../assets/ndjson.js';

export type Side = 'left' | 'right';
export interface RelationInput {
  leftAssetId: string;
  leftVersionId: string;
  leftKeys: string[];
  rightAssetId: string;
  rightVersionId: string;
  rightKeys: string[];
  cardinality: '1:1' | '1:N' | 'N:1' | 'N:N';
  window?: { leftKey: string; rightKey: string; minDays: number; maxDays: number };
  knowledgeIds?: string[];
}

export interface Issue {
  kind: 'missing_key' | 'invalid_date' | 'duplicate_key' | 'unmatched' | 'outside_window';
  side: Side;
  row: number;
  part: number;
  key: string;
  blocking: boolean;
}

const MAX_ROWS = 20_000;
const MAX_ISSUES = 100;
const MAX_SAMPLE_ROWS = 256;
const MAX_FIELDS = 64;
const MAX_KEY_BYTES = 1024;

function invalid(message: string): never {
  throw new AppError(400, 'VALIDATION_FAILED', message);
}

function conflict(message: string): never {
  throw new AppError(409, 'CONFLICT', message);
}

export function checkSides(input: Pick<RelationInput, 'leftAssetId' | 'rightAssetId'>): void {
  if (input.leftAssetId === input.rightAssetId) invalid('请选择两个不同的数据资产');
}

function dayNumber(iso: string): number | null {
  // 日历日而非 UTC 时刻。仅接受显式 YYYY-MM-DD，防止自动归一化 2026-02-30。
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(iso)) return null;
  const date = new Date(iso + 'T00:00:00.000Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso) return null;
  return date.getTime() / 86_400_000;
}

function isPresent(raw: string): boolean {
  return raw.trim().length > 0 && classifyRaw(raw) === 'value';
}

function ensureAsset(asset: AssetDetail, versionId: string, keys: string[], timeField?: string) {
  const active = asset.activeVersion;
  const version = active?.version;
  if (!active || !version || asset.activeVersionId !== versionId || version.id !== versionId ||
      version.assetId !== asset.id || version.status !== 'sealed') {
    conflict('输入资产版本已变化或未封存，请刷新后重新选择');
  }
  const coverage = version.coverage;
  if (coverage.missingParts || coverage.rejectedRows || coverage.unreadRanges.length ||
      (coverage.declaredParts !== null && coverage.acceptedParts !== coverage.declaredParts)) {
    conflict('输入存在缺片、拒绝行或未读区间，请先完成数据治理');
  }
  if (!coverage.scannedRows) conflict('空表没有足够的关联证据');
  if (coverage.scannedRows > MAX_ROWS) {
    throw new AppError(422, 'VALIDATION_FAILED', '关联检测每张表最多 20,000 行，请缩小输入后再试');
  }
  const allowed = new Set(asset.fields.map((f) => f.stableKey));
  if (keys.some((key) => !allowed.has(key)) || (timeField !== undefined && !allowed.has(timeField))) {
    invalid('关联字段或日期字段不属于所选资产');
  }
  return version;
}

function scan(assets: AssetService, asset: AssetDetail, onRow: (row: NormalizedRowRecord) => void) {
  const version = asset.activeVersion!.version;
  const hash = createHash('sha256');
  const locations = createHash('sha256');
  let scanned = 0;
  const result = assets.iterateVersionRows(asset.projectId, version.id, (row) => {
    if (++scanned > version.coverage.scannedRows || scanned > MAX_ROWS) {
      conflict('实际读取数量超过资产版本的登记数量');
    }
    if (row.n !== scanned || !Number.isSafeInteger(row.p) || row.p < 0 ||
        !Number.isSafeInteger(row.s) || row.s < 1) conflict('源坐标不完整，请重新接入');
    locations.update(JSON.stringify([row.n, row.p, row.s]) + '\n');
    // 与 RowStoreWriter 的业务内容摘要标准相同，不信任数量相同但内容已变的副本。
    hash.update(JSON.stringify({ r: row.r, e: row.e ?? null }) + '\n', 'utf8');
    onRow(row);
  });
  if (result.rowCount !== version.coverage.scannedRows || hash.digest('hex') !== version.contentHash) {
    conflict('资产内容或行数与封存版本不一致，请重新接入');
  }
  return {
    assetId: asset.id, versionId: version.id, contentHash: version.contentHash,
    schemaHash: version.schemaHash, scannedRows: result.rowCount, coordinateHash: locations.digest('hex'),
    declaredParts: version.coverage.declaredParts, acceptedParts: version.coverage.acceptedParts,
    versionNumber: version.versionNumber
  };
}

interface Point {
  part: number;
  row: number;
  key: string;
  day: number;
}

// Pair counts come from sorted equal-key buckets, never materialize an N×M join.
function lowerBound(values: number[], target: number): number {
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (values[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function diagnose(assets: AssetService, left: AssetDetail, right: AssetDetail, input: RelationInput) {
  checkSides(input);
  if (input.leftKeys.length !== input.rightKeys.length || !input.leftKeys.length ||
      input.leftKeys.length > 8 || new Set(input.leftKeys).size !== input.leftKeys.length ||
      new Set(input.rightKeys).size !== input.rightKeys.length) {
    invalid('复合键必须两侧等长、次序一致，每侧 1–8 个互不重复的字段');
  }
  const range = input.window;
  if (range && range.minDays > range.maxDays) invalid('时间窗口起点不能大于终点');
  ensureAsset(left, input.leftVersionId, input.leftKeys, range?.leftKey);
  ensureAsset(right, input.rightVersionId, input.rightKeys, range?.rightKey);
  const warnings: string[] = [];
  let issueCount = 0, blockingCount = 0;
  const blockingExamples: Issue[] = [], informational: Issue[] = [];
  const issue = (side: Side, kind: Issue['kind'], point: Point, blocking: boolean): void => {
    issueCount++;
    if (blocking) blockingCount++;
    const examples = blocking ? blockingExamples : informational;
    if (examples.length >= MAX_ISSUES) return;
    examples.push({
      side, kind, blocking, part: point.part, row: point.row,
      key: point.key.length > 120 ? point.key.slice(0, 119) + '…' : point.key
    });
  };

  function build(asset: AssetDetail, side: Side, keys: string[], unique: boolean, timeField?: string) {
    const points: Point[] = [];
    const byKey = new Map<string, number[]>();
    const seen = new Set<string>();
    let missing = 0, invalidDate = 0, duplicates = 0;
    const evidence = scan(assets, asset, (row) => {
      const values = keys.map((key) => row.r[key] ?? '');
      const key = JSON.stringify(values);
      if (Buffer.byteLength(key) > MAX_KEY_BYTES) invalid('单行复合键过长，请选用稳定的短编号');
      const point = { row: row.s, part: row.p + 1, key, day: 0 };
      const missingKey = values.some((v) => !isPresent(v));
      if (missingKey) {
        missing++;
        issue(side, 'missing_key', point, true);
      } else if (seen.has(key)) {
        duplicates++;
        if (unique) issue(side, 'duplicate_key', point, true);
      } else {
        seen.add(key);
      }
      const day = timeField ? dayNumber(row.r[timeField] ?? '') : 0;
      if (day === null) {
        invalidDate++;
        issue(side, 'invalid_date', point, true);
      }
      if (missingKey || day === null) return;
      point.day = day;
      points.push(point);
      const bucket = byKey.get(key);
      if (bucket) bucket.push(day);
      else byKey.set(key, [day]);
    });
    for (const bucket of byKey.values()) bucket.sort((a, b) => a - b);
    return { evidence, missing, invalidDate, duplicates, points, byKey };
  }

  const l = build(left, 'left', input.leftKeys, input.cardinality[0] === '1', range?.leftKey);
  const r = build(right, 'right', input.rightKeys, input.cardinality[2] === '1', range?.rightKey);
  function count(side: Side, points: Point[], other: Map<string, number[]>, required: boolean) {
    let pairs = 0, matched = 0;
    for (const point of points) {
      const bucket = other.get(point.key);
      if (!bucket) {
        issue(side, 'unmatched', point, required);
        continue;
      }
      const lo = range ? point.day + (side === 'left' ? range.minDays : -range.maxDays) : 0;
      const hi = range ? point.day + (side === 'left' ? range.maxDays : -range.minDays) : 0;
      const matches = range ? lowerBound(bucket, hi + 1) - lowerBound(bucket, lo) : bucket.length;
      if (!matches) {
        issue(side, 'outside_window', point, required);
        continue;
      }
      pairs += matches;
      matched++;
    }
    return { matched, pairs, unmatched: points.length - matched };
  }
  const a = count('left', l.points, r.byKey, input.cardinality !== '1:N');
  const b = count('right', r.points, l.byKey, input.cardinality !== 'N:1');
  if (a.pairs !== b.pairs) throw new AppError(409, 'CONFLICT', '双向匹配数量不同，请重新检测');
  if (l.evidence.declaredParts === null || r.evidence.declaredParts === null) {
    warnings.push('部分输入没有分片清单，结果仅覆盖当前版本的已读记录。');
  }
  if (input.cardinality === '1:N' && a.unmatched) warnings.push('左表有未被引用的主记录，已单独计数。');
  if (input.cardinality === 'N:1' && b.unmatched) warnings.push('右表有未被引用的主记录，已单独计数。');
  if (input.cardinality === 'N:N' || a.pairs > a.matched || b.pairs > b.matched) {
    warnings.push('关联可能放大汇总值。请先按业务粒度聚合，不能直接汇总重复的主表金额。');
  }
  if (!a.pairs) warnings.push('没有可匹配的记录，无法确认该关系。');
  if (range) warnings.push('按上海自然日计算右表日期减左表日期，含窗口两端，保留所有符合条件的记录。');
  const issues = [...blockingExamples, ...informational].slice(0, MAX_ISSUES);
  if (issueCount > issues.length) warnings.push('明细仅展示前 100 条，优先列出阻断问题；统计按全量计算。');
  const lineage = { left: l.evidence, right: r.evidence };
  const leftRows = l.evidence.scannedRows, rightRows = r.evidence.scannedRows;
  return {
    leftRows, rightRows,
    leftDuplicates: l.duplicates, rightDuplicates: r.duplicates,
    leftMissing: l.missing, rightMissing: r.missing,
    leftInvalidDate: l.invalidDate, rightInvalidDate: r.invalidDate,
    leftUnmatched: a.unmatched, rightUnmatched: b.unmatched,
    leftCoverage: a.matched / leftRows, rightCoverage: b.matched / rightRows,
    leftExpansion: a.pairs / leftRows, rightExpansion: b.pairs / rightRows,
    matchedPairs: a.pairs, blockingCount, issueCount, issues, issuesTruncated: issues.length < issueCount,
    blocked: blockingCount > 0 || !a.pairs, warnings, lineage
  };
}
export type Report = ReturnType<typeof diagnose>;

export function suggest(assets: AssetService, left: AssetDetail, right: AssetDetail) {
  checkSides({ leftAssetId: left.id, rightAssetId: right.id });
  function sample(asset: AssetDetail) {
    ensureAsset(asset, asset.activeVersionId ?? '', []);
    const columns = asset.fields.slice(0, MAX_FIELDS).map((field) => ({
      field, values: new Set<string>(), nonEmpty: 0
    }));
    const evidence = scan(assets, asset, (row) => {
      if (row.n > MAX_SAMPLE_ROWS) return;
      for (const col of columns) {
        const raw = row.r[col.field.stableKey] ?? '';
        if (raw.length <= 256 && isPresent(raw)) { col.nonEmpty++; col.values.add(raw); }
      }
    });
    return { columns, count: Math.min(evidence.scannedRows, MAX_SAMPLE_ROWS) };
  }
  const l = sample(left), r = sample(right);
  const items = [];
  for (const a of l.columns) {
    for (const b of r.columns) {
      if (!a.values.size || !b.values.size) continue;
      let matches = 0;
      for (const key of a.values) if (b.values.has(key)) matches++;
      if (!matches) continue;
      const name = a.field.name.toLowerCase() === b.field.name.toLowerCase();
      const sameType = (a.field.confirmedType ?? a.field.logicalType) === (b.field.confirmedType ?? b.field.logicalType);
      const unique = a.values.size === a.nonEmpty || b.values.size === b.nonEmpty;
      const overlap = matches / Math.min(a.values.size, b.values.size);
      const score = Math.round(50 * overlap + (name ? 20 : 0) + (sameType ? 10 : 0) + (unique ? 20 : 0));
      const reason = '前 ' + l.count + ' / ' + r.count + ' 行 · 交集占较小去重集 ' +
        Math.round(overlap * 100) + '%（最高 50 分）' + (name ? ' · 同名 +20' : '') +
        (sameType ? ' · 同型 +10' : '') + (unique ? ' · 单侧或双侧唯一 +20' : '') +
        '。仅结构建议，仍需完整核对与人工签认。';
      items.push({ leftKey: a.field.stableKey, rightKey: b.field.stableKey, reason, score });
    }
  }
  items.sort((a, b) => b.score - a.score);
  return {
    items: items.slice(0, 12),
    sample: { leftRows: l.count, rightRows: r.count, maxFields: MAX_FIELDS, maxValueLength: 256 },
    truncated: items.length > 12 || left.fields.length > MAX_FIELDS || right.fields.length > MAX_FIELDS
  };
}
