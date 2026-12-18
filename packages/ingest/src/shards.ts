import type { FieldLogicalType, FieldTypeEvidence } from '@datapilot/contracts';
import { createHash } from 'node:crypto';
import { inferFieldType } from './types.js';

/**
 * 分片候选识别：结合文件名、分片编号、字段结构、字段顺序与类型特征。
 * 绝不仅凭文件名相似就合并；无法定界时完整性标记为 unknown。
 */

export interface ShardFileInput {
  id: string;
  name: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  sheetName: string | null;
  header: string[];
  rowCount: number;
  sampleRows: string[][];
}

export interface GroupFieldSuggestion {
  stableKey: string;
  name: string;
  sourceColumns: Record<string, string | null>;
  logicalType: FieldLogicalType;
  nullable: boolean;
  evidence: FieldTypeEvidence | null;
}

export interface GroupIssue {
  code: string;
  message: string;
  fileId: string | null;
}

export interface GroupSuggestion {
  id: string;
  tableName: string;
  fileIds: string[];
  header: string[];
  mode: 'row_parts' | 'field_split';
  confidence: 'high' | 'medium' | 'low';
  completeness: 'complete' | 'incomplete' | 'unknown';
  declaredParts: number | null;
  missingParts: number[];
  fields: GroupFieldSuggestion[];
  issues: GroupIssue[];
  duplicateFileIds: string[];
  conflictFileIds: string[];
  supported: boolean;
  /** 用户指定的目标资产；null 表示新建资产。 */
  targetAssetId: string | null;
}

export interface GroupOptions {
  declaredParts?: number | null;
}

const SHARD_PATTERNS: Array<{ pattern: RegExp; base: (match: RegExpExecArray) => string }> = [
  {
    pattern: /(?:^|[_\-.\s])(?:part|chunk|shard|分片)[_\-.\s]?(\d+)(?:[_\-.\s]?of[_\-.\s]?(\d+))?/i,
    base: (match) => match[0].replace(/(?:part|chunk|shard|分片)[_\-.\s]?\d+(?:[_\-.\s]?of[_\-.\s]?\d+)?/i, '')
  },
  {
    pattern: /(\d+)\s*of\s*(\d+)/i,
    base: (match) => match[0]
  },
  {
    pattern: /[_\-.\s](\d+)$/,
    base: (match) => match[0]
  }
];

interface ShardHint {
  number: number | null;
  total: number | null;
}

// An explicit single-file declaration must not mask contradictory part counts/numbers.
function singleFileConflict(declared: number|null, hints: ShardHint[]): boolean {
  return declared === 1 && (hints.length !== 1 || hints.some(h => (h.total !== null && h.total !== 1) || (h.number !== null && h.number !== 1)));
}
function shardHint(nameWithoutExtension: string): ShardHint {
  const combine = /(?:^|[_\-.\s])(\d+)[_\-](\d+)$/.exec(nameWithoutExtension);
  if (combine) {
    return { number: Number(combine[2]), total: Number(combine[1]) };
  }
  for (const entry of SHARD_PATTERNS) {
    const match = entry.pattern.exec(nameWithoutExtension);
    if (!match) {
      continue;
    }
    if (match[2] !== undefined) {
      return { number: Number(match[1]), total: Number(match[2]) };
    }
    return { number: Number(match[1]), total: null };
  }
  return { number: null, total: null };
}

export function baseNameFor(fileName: string): string {
  const withoutDirectory = fileName.replace(/\\/g, '/').split('/').pop() ?? fileName;
  const withoutExtension = withoutDirectory.replace(/\.(csv|xlsx)$/i, '');
  let base = withoutExtension;
  for (const entry of SHARD_PATTERNS) {
    if (entry.pattern.test(base)) {
      base = base.replace(entry.pattern, '');
      break;
    }
  }
  const combined = /(?:^|[_\-.\s])\d+[_\-]\d+$/.exec(base);
  if (combined) {
    base = base.slice(0, combined.index);
  }
  base = base.replace(/[_\-\s]+$/g, '').trim();
  return base.length > 0 ? base : withoutExtension;
}

/** 分片编号：仅从文件名中的显式编号读取，读不到就返回 null，不猜测。 */
export function shardNumberFor(fileName: string): number | null {
  return hintForFile(fileName).number;
}

function hintForFile(fileName: string): ShardHint {
  const withoutDirectory = fileName.replace(/\\/g, '/').split('/').pop() ?? fileName;
  const withoutExtension = withoutDirectory.replace(/\.(csv|xlsx)$/i, '');
  return shardHint(withoutExtension);
}

export function stableKeyFor(columnName: string): string {
  const normalized = columnName
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^\p{L}\p{N}_]/gu, '_')
    .replace(/^_+|_+$/g, '');
  const safe = normalized.length > 0 ? normalized.slice(0, 40) : 'field';
  if (safe !== normalized || normalized.length === 0) {
    const hash = createHash('sha1').update(columnName).digest('hex').slice(0, 6);
    return `col_${safe}_${hash}`;
  }
  return `col_${safe}`;
}

function headerKey(header: string[]): string {
  return header
    .map((column) => column.trim().toLowerCase())
    .sort((a, b) => a.localeCompare(b))
    .join('\u0001');
}

function normalizeTableName(raw: string, fallback: string): string {
  const trimmed = raw
    .trim()
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '');
  return trimmed.length > 0 ? trimmed.slice(0, 80) : fallback;
}

function groupId(key: string): string {
  return `g_${createHash('sha1').update(key).digest('hex').slice(0, 12)}`;
}

function buildFields(
  fileIds: string[],
  headers: Map<string, string[]>,
  sampleRows: Map<string, string[][]>
): GroupFieldSuggestion[] {
  const firstFile = fileIds[0];
  const baseHeader = firstFile ? headers.get(firstFile) ?? [] : [];
  const columns: string[] = [];
  const seen = new Set<string>();
  for (const fileId of fileIds) {
    for (const column of headers.get(fileId) ?? []) {
      const key = column.trim().toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(column.trim());
      }
    }
  }
  void baseHeader;

  return columns.map((columnName) => {
    const sourceColumns: Record<string, string | null> = {};
    const sampleValues: string[] = [];
    for (const fileId of fileIds) {
      const header = headers.get(fileId) ?? [];
      const index = header.findIndex(
        (candidate) => candidate.trim().toLowerCase() === columnName.toLowerCase()
      );
      sourceColumns[fileId] = index >= 0 ? (header[index] ?? null) : null;
      if (index >= 0) {
        for (const row of sampleRows.get(fileId) ?? []) {
          sampleValues.push(row[index] ?? '');
        }
      }
    }
    const inference = inferFieldType(sampleValues);
    return {
      stableKey: stableKeyFor(columnName),
      name: columnName,
      sourceColumns,
      logicalType: inference.type,
      nullable: sampleValues.some((value) => value.trim().length === 0) || sampleValues.length === 0,
      evidence: inference.evidence
    };
  });
}

/** 业务内容去重键：同一工作簿的不同工作表是不同逻辑来源。 */
function contentKeyOf(file: ShardFileInput): string {
  return `${file.sha256}#${file.sheetName ?? ''}`;
}

/** 生成候选分组；同一 base name 与字段结构一致的文件才会进入同一组。 */
export function suggestShardGroups(
  files: ShardFileInput[],
  options: GroupOptions = {}
): GroupSuggestion[] {
  const contentIndex = new Map<string, string[]>();
  for (const file of files) {
    const key = contentKeyOf(file);
    const list = contentIndex.get(key) ?? [];
    list.push(file.id);
    contentIndex.set(key, list);
  }

  const buckets = new Map<string, ShardFileInput[]>();
  for (const file of files) {
    const base = baseNameFor(file.name);
    const key = `${base.toLowerCase()}\u0002${headerKey(file.header)}`;
    const bucket = buckets.get(key);
    if (bucket) {
      bucket.push(file);
    } else {
      buckets.set(key, [file]);
    }
  }

  const usedNames = new Set<string>();
  const groups: GroupSuggestion[] = [];
  let ordinal = 0;

  for (const [key, bucket] of buckets) {
    ordinal += 1;
    const baseName = baseNameFor(bucket[0]?.name ?? `table_${ordinal}`);
    let tableName = normalizeTableName(baseName, `table_${ordinal}`);
    let suffix = 2;
    while (usedNames.has(tableName.toLowerCase())) {
      tableName = `${normalizeTableName(baseName, `table_${ordinal}`)}_${suffix}`;
      suffix += 1;
    }
    usedNames.add(tableName.toLowerCase());

    const headers = new Map<string, string[]>();
    const samples = new Map<string, string[][]>();
    for (const file of bucket) {
      headers.set(file.id, file.header);
      samples.set(file.id, file.sampleRows);
    }

    const fileIds = bucket.map((file) => file.id);
    const issues: GroupIssue[] = [];
    // 相同内容的不同文件不自动丢弃：保留业务引用，只提示复用物理存储并让用户确认。
    const duplicateFileIds: string[] = [];
    for (const file of bucket) {
      const sameContent = (contentIndex.get(contentKeyOf(file)) ?? []).filter(
        (candidateId) => candidateId !== file.id && fileIds.includes(candidateId)
      );
      if (sameContent.length > 0) {
        duplicateFileIds.push(file.id);
        issues.push({
          code: 'DUPLICATE_CONTENT',
          message: `文件内容与 ${sameContent
            .map((id) => bucket.find((member) => member.id === id)?.name ?? id)
            .join('、')} 完全相同；物理存储会复用，但业务引用保留，请确认是否为重复上传`,
          fileId: file.id
        });
      }
    }

    const headerSets = new Set(bucket.map((file) => headerKey(file.header)));
    const drift = headerSets.size > 1;
    if (drift) {
      issues.push({
        code: 'COLUMN_DRIFT',
        message: '同组文件字段结构不一致，请确认字段映射后再导入',
        fileId: null
      });
    }

    const missingByFile = new Map<string, string[]>();
    for (const file of bucket) {
      const memberColumns = new Set(file.header.map((column) => column.trim().toLowerCase()));
      const missing = [...new Set(bucket.flatMap((member) => member.header))]
        .map((column) => column.trim())
        .filter((column) => !memberColumns.has(column.toLowerCase()));
      if (missing.length > 0) {
        missingByFile.set(file.id, missing);
        issues.push({
          code: 'MISSING_COLUMN',
          message: `缺少字段：${missing.join('、')}`,
          fileId: file.id
        });
      }
    }

    const hints = bucket.map((file) => hintForFile(file.name));
    const explicitTotals = hints.map((hint) => hint.total).filter((total): total is number => total !== null);
    const declaredFromNames = explicitTotals.length === bucket.length ? Math.max(...explicitTotals) : null;
    const declaredParts = options.declaredParts ?? declaredFromNames;
    const numbers = hints
      .map((hint) => hint.number)
      .filter((value): value is number => value !== null);
    const missingParts: number[] = [];
    let completeness: 'complete' | 'incomplete' | 'unknown' = 'unknown';
    if (declaredParts !== null && declaredParts >= 1) {
      const present = new Set(numbers);
      // A user may explicitly declare one complete, unnumbered file. Unknown groups remain unknown.
      if (declaredParts === 1 && hints.length === 1 && hints[0]!.number === null && hints[0]!.total === null) present.add(1);
      for (let index = 1; index <= declaredParts; index += 1) {
        if (!present.has(index)) {
          missingParts.push(index);
        }
      }
      completeness = missingParts.length > 0 ? 'incomplete' : 'complete';
      if (missingParts.length > 0) {
        issues.push({
          code: 'SHARD_MISSING',
          message: `已声明 ${declaredParts} 个分片，缺少第 ${missingParts.join('、')} 片`,
          fileId: null
        });
      }
    } else if (numbers.length === bucket.length && numbers.length > 1) {
      const sorted = [...numbers].sort((a, b) => a - b);
      const expected = Array.from({ length: (sorted.at(-1) ?? 0) }, (_value, index) => index + 1);
      const gaps = expected.filter((value) => !sorted.includes(value));
      if (gaps.length > 0) {
        issues.push({
          code: 'SHARD_SEQUENCE_GAP',
          message: `分片编号不连续（缺 ${gaps.join('、')}），但缺少分片清单，完整性未知`,
          fileId: null
        });
      }
    }

    if (singleFileConflict(declaredParts,hints)) { completeness='incomplete'; issues.push({code:'SINGLE_FILE_SCOPE_CONFLICT',message:'单表声明与文件数量或分片编号不符。',fileId:null}); }
    const conflictFileIds: string[] = [];
    const byNumber = new Map<number, ShardFileInput[]>();
    for (const file of bucket) {
      const hint = hintForFile(file.name);
      if (hint.number === null) {
        continue;
      }
      const list = byNumber.get(hint.number) ?? [];
      list.push(file);
      byNumber.set(hint.number, list);
    }
    for (const [number, list] of byNumber) {
      const distinctSha = new Set(list.map((file) => file.sha256));
      if (list.length > 1 && distinctSha.size > 1) {
        conflictFileIds.push(...list.map((file) => file.id));
        issues.push({
          code: 'CONTENT_CONFLICT',
          message: `第 ${number} 片存在同名但内容不同的文件：${list.map((file) => file.name).join('、')}`,
          fileId: null
        });
      }
    }

    const intersection = bucket
      .map((file) => new Set(file.header.map((column) => column.trim().toLowerCase())))
      .reduce<Set<string> | null>((accumulator, current) => {
        if (!accumulator) {
          return current;
        }
        return new Set([...accumulator].filter((column) => current.has(column)));
      }, null);
    const rowCounts = bucket.map((file) => file.rowCount);
    const similarRows = rowCounts.length > 0 && Math.max(...rowCounts) - Math.min(...rowCounts) <= 1;
    const fieldSplitCandidate =
      bucket.length > 1 && drift && (intersection?.size ?? 0) > 0 && similarRows && missingByFile.size > 0;
    const duplicateNumberButSameContent =
      byNumber.size > 0 &&
      [...byNumber.values()].some((list) => list.length > 1 && new Set(list.map((f) => f.sha256)).size === 1);

    const mode: 'row_parts' | 'field_split' = fieldSplitCandidate ? 'field_split' : 'row_parts';
    let supported = true;
    if (mode === 'field_split') {
      supported = false;
      issues.push({
        code: 'FIELD_SPLIT_UNSUPPORTED',
        message:
          '检测到按字段横向拆分的文件，不能作为行分片纵向拼接；T2 仅支持行分片，请分别建表或等待受控关联能力',
        fileId: null
      });
    }
    if (duplicateNumberButSameContent) {
      issues.push({
        code: 'DUPLICATE_SHARD',
        message: '同一分片编号存在内容完全相同的重复文件，已按内容哈希去重',
        fileId: null
      });
    }
    if (completeness === 'incomplete') {
      supported = false;
    }

    let confidence: 'high' | 'medium' | 'low' = 'high';
    if (drift || conflictFileIds.length > 0) {
      confidence = 'low';
    } else if (bucket.length === 1 || numbers.length !== bucket.length) {
      confidence = 'medium';
    }

    groups.push({
      id: groupId(key),
      tableName,
      fileIds,
      header: [...new Set(bucket.flatMap((file) => file.header).map((column) => column.trim()))],
      mode,
      confidence,
      completeness,
      declaredParts,
      missingParts,
      fields: buildFields(fileIds, headers, samples),
      issues,
      duplicateFileIds,
      conflictFileIds,
      supported,
      targetAssetId: null
    });
  }

  return groups.sort((a, b) => a.tableName.localeCompare(b.tableName));
}

/** 用户调整分组后重新计算字段映射与类型证据。 */
export function rebuildGroup(
  suggestion: GroupSuggestion,
  files: ShardFileInput[],
  patch: {
    tableName?: string;
    fileIds?: string[];
    mode?: 'row_parts' | 'field_split';
    declaredParts?: number | null;
  }
): GroupSuggestion {
  const fileIds = patch.fileIds ?? suggestion.fileIds;
  const members = files.filter((file) => fileIds.includes(file.id));
  const headers = new Map<string, string[]>();
  const samples = new Map<string, string[][]>();
  for (const member of members) {
    headers.set(member.id, member.header);
    samples.set(member.id, member.sampleRows);
  }
  const declaredParts =
    patch.declaredParts !== undefined ? patch.declaredParts : suggestion.declaredParts;
  const numbers = members
    .map((member) => hintForFile(member.name).number)
    .filter((value): value is number => value !== null);
  const missingParts: number[] = [];
  let completeness: 'complete' | 'incomplete' | 'unknown' = 'unknown';
  if (declaredParts !== null && declaredParts >= 1) {
    const present = new Set(numbers);
    if (declaredParts === 1 && members.length === 1 && hintForFile(members[0]!.name).number === null) present.add(1);
    for (let index = 1; index <= declaredParts; index += 1) {
      if (!present.has(index)) {
        missingParts.push(index);
      }
    }
    completeness = missingParts.length > 0 ? 'incomplete' : 'complete';
  }
  const mode = patch.mode ?? suggestion.mode;
  const issues = suggestion.issues.filter(
    (issue) => issue.code === 'DUPLICATE_CONTENT' || issue.code === 'CONTENT_CONFLICT'
  );
  if (singleFileConflict(declaredParts,members.map(member=>hintForFile(member.name)))) { completeness='incomplete'; issues.push({code:'SINGLE_FILE_SCOPE_CONFLICT',message:'单表声明与文件数量或分片编号不符。',fileId:null}); }
  if (missingParts.length>0) {
    issues.push({
      code: 'SHARD_MISSING',
      message: `已声明 ${declaredParts} 个分片，缺少第 ${missingParts.join('、')} 片`,
      fileId: null
    });
  }
  if (mode === 'field_split') {
    issues.push({
      code: 'FIELD_SPLIT_UNSUPPORTED',
      message: '字段横向拆分不能作为行分片拼接，当前阶段不支持该模式',
      fileId: null
    });
  }
  return {
    ...suggestion,
    tableName: patch.tableName ?? suggestion.tableName,
    fileIds,
    mode,
    completeness,
    declaredParts,
    missingParts,
    header: [...new Set(members.flatMap((member) => member.header).map((column) => column.trim()))],
    fields: buildFields(fileIds, headers, samples),
    issues,
    supported: mode !== 'field_split' && completeness !== 'incomplete'
  };
}
