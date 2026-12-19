import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  MAX_BATCH_FILES,
  MAX_IMPORT_FILE_BYTES,
  MAX_IMPORT_TOTAL_BYTES,
  SUPPORTED_IMPORT_FORMATS,
  UNSUPPORTED_IMPORT_FORMATS,
  type AssetDetail,
  type AssetField,
  type AssetListQuery,
  type AssetPreviewPage,
  type AssetProfile,
  type AssetSummary,
  type AssetVersionDetail,
  type AssetVersionSummary,
  type ConfirmIngestGroupsRequest,
  type Coverage,
  type DataSourceKind,
  type DataSourceSummary,
  type FieldLogicalType,
  type FieldProfile,
  type IngestBatch,
  type IngestGroup,
  type IngestSheetInfo,
  type ParseRejectPage
} from '@datapilot/contracts';
import {
  AppErrorLike,
  VersionProfiler,
  decodeText,
  mapRowValues,
  parseCsv,
  readXlsxSheet,
  rebuildGroup,
  shardNumberFor,
  sniffDelimiter,
  suggestShardGroups,
  xlsxSheets,
  type CsvRecord,
  type ShardFileInput
} from '@datapilot/ingest';
import { AppError } from '../../errors.js';
import { withTransaction } from '../../db/transaction.js';
import type { AuditRepository } from '../audit/repository.js';
import type { TaskEventRepository } from '../tasks/events.js';
import type { ProjectRepository } from '../projects/repository.js';
import { AssetRepository, mapFileRow } from './repository.js';
import { AssetStorage } from './storage.js';
import {
  RejectWriter,
  RowStoreWriter,
  iterateRowStore,
  iterateRowStoreChunks,
  readRowPage,
  readRowStoreIndex,
  type NormalizedRowRecord
} from './ndjson.js';

const MAX_SAMPLE_ROWS = 30;
const MAX_REJECTS_STORED = 2000;
const MAX_ROWS_PER_PART = 200000;

interface ParsedFile {
  rows: Array<{ sourceRow: number; cells: string[] }>;
  header: string[];
  encoding: string;
  delimiter: string | null;
  truncated: boolean;
}

interface FileDescriptor {
  id: string;
  name: string;
  relativePath: string;
  sha256: string;
  sizeBytes: number;
  format: 'csv' | 'xlsx';
  encoding: string;
  delimiter: string | null;
  sheetName: string | null;
  header: string[];
  rowCount: number;
  sampleRows: string[][];
  stagingPath: string;
  sheets: IngestSheetInfo[];
  truncated: boolean;
}

interface PendingPart {
  id: string;
  ordinal: number;
  descriptor: FileDescriptor;
  original: { relativePath: string; deduped: boolean; sizeBytes: number };
  rowCount: number;
  acceptedRows: number;
  rejectedRows: number;
  rejects: Array<{ id: string; partId: string; sourceRow: number; reason: string; detail: string; rawLine: string }>;
}

interface PendingField {
  id: string;
  stableKey: string;
  name: string;
  ordinal: number;
  logicalType: FieldLogicalType;
  nullable: boolean;
  evidence: unknown;
}

interface PendingGroup {
  group: IngestGroup;
  assetId: string;
  versionId: string;
  isNewAsset: boolean;
  parentId: string | null;
  fields: PendingField[];
  parts: PendingPart[];
  coverage: Coverage;
  contentHash: string;
  profile: Record<string, FieldProfile>;
  rejectsTruncated: boolean;
  mappings: Array<{
    id: string;
    fieldId: string;
    sourceColumn: string;
    sourceOrdinal: number;
    typeProfile: Record<string, unknown>;
  }>;
}

export interface AssetServiceDeps {
  repo: AssetRepository;
  projects: ProjectRepository;
  storage: AssetStorage;
  events: TaskEventRepository;
  audit: AuditRepository;
  db: DatabaseSync;
}

interface DerivedVersionResult {
  versionId: string;
  versionNumber: number;
  rowCount: number;
  removed: number;
  contentHash: string;
}

interface DerivedPublication {
  // These synchronous callbacks run inside the publishing SQLite transaction.
  check(): undefined;
  record(result: DerivedVersionResult): undefined;
}

export interface UploadFileInput {
  name: string;
  relativePath?: string;
  buffer: Buffer;
}

export interface CommitResult {
  batch: IngestBatch;
  assets: Array<{ assetId: string; versionId: string; rowCount: number; rejectedRows: number }>;
  replayed: boolean;
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function normalizeName(raw: string, field: string, maxLength: number): string {
  const name = raw.trim();
  if (name.length === 0 || name.length > maxLength) {
    throw new AppError(400, 'VALIDATION_FAILED', `${field}长度必须在 1–${maxLength} 之间`, {
      details: [{ path: field, message: '长度无效' }]
    });
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new AppError(400, 'VALIDATION_FAILED', `${field}包含控制字符`, {
      details: [{ path: field, message: '不允许控制字符' }]
    });
  }
  return name;
}

function safeSourceName(raw: string): { name: string; relativePath: string } {
  const normalized = raw.replace(/\\/g, '/').trim();
  if (normalized.length === 0 || normalized.length > 240) {
    throw new AppError(400, 'INGEST_FILE_INVALID', '文件名为空或过长');
  }
  if (normalized.includes('\0')) {
    throw new AppError(400, 'INGEST_FILE_INVALID', '文件名包含非法字符');
  }
  const segments = normalized.split('/').filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new AppError(400, 'INGEST_FILE_INVALID', '文件名包含上跳路径');
  }
  const name = segments.at(-1) ?? '';
  if (name.length === 0 || name.length > 200) {
    throw new AppError(400, 'INGEST_FILE_INVALID', '文件名长度无效');
  }
  return { name, relativePath: segments.join('/') };
}

function extensionOf(name: string): string {
  return path.extname(name).toLowerCase().replace(/^\./, '');
}

function isEmptyCells(cells: string[]): boolean {
  return cells.every((cell) => cell.trim().length === 0);
}

/** Import only: page length and the profiling sample are not input limits. */
function assertCompletePart(truncated: boolean, kind: string): void {
  if (truncated) {
    throw new AppError(413, 'FILE_TOO_LARGE',
      `${kind}单片超过 ${MAX_ROWS_PER_PART} 条数据记录（表头另计），请拆分后重新导入。`,
      { details: [{ path: 'files', message: '不能只导入文件的前半部分' }] });
  }
}

function parseCsvFile(buffer: Buffer): ParsedFile {
  const decoded = decodeText(buffer);
  const delimiter = sniffDelimiter(decoded.text);
  const parsed = parseCsv(decoded.text, { delimiter, maxRecords: MAX_ROWS_PER_PART + 1, skipBlankDataRecords: true });
  assertCompletePart(parsed.truncated, 'CSV');
  if (parsed.structuralError) {
    throw new AppErrorLike('PARSE_FAILED', `CSV 结构错误：${parsed.structuralError}`);
  }
  if (parsed.records.length === 0) {
    throw new AppErrorLike('PARSE_FAILED', 'CSV 文件为空，没有表头');
  }
  const headerRecord = parsed.records[0] as CsvRecord;
  const header = headerRecord.cells.map((cell) => cell.trim());
  const rows: Array<{ sourceRow: number; cells: string[] }> = [];
  for (const record of parsed.records.slice(1)) {
    if (isEmptyCells(record.cells)) {
      continue;
    }
    rows.push({ sourceRow: record.line, cells: record.cells });
  }
  return {
    rows,
    header,
    encoding: decoded.encoding,
    delimiter,
    truncated: parsed.truncated
  };
}

function parseXlsxSheetFile(buffer: Buffer, sheetName: string): ParsedFile {
  const sheet = readXlsxSheet(buffer, sheetName);
  assertCompletePart(sheet.truncated, 'XLSX 工作表');
  const headerRow = sheet.rows[0];
  const header = headerRow ? headerRow.cells.map((cell) => cell.trim()) : [];
  if (header.length === 0) {
    throw new AppErrorLike('PARSE_FAILED', `工作表 ${sheetName} 缺少表头`);
  }
  const rows: Array<{ sourceRow: number; cells: string[] }> = [];
  for (const row of sheet.rows.slice(1)) {
    if (isEmptyCells(row.cells)) {
      continue;
    }
    // An omitted cell at the right of an Excel row is blank, unlike a short CSV record.
    // Leave extra columns intact so the existing width check can report unexpected cells.
    const cells = row.cells.slice();
    while (cells.length < header.length) cells.push('');
    rows.push({ sourceRow: row.rowNumber, cells });
  }
  return {
    rows,
    header,
    encoding: 'utf-8',
    delimiter: null,
    truncated: sheet.truncated
  };
}

function schemaHashOf(fields: Array<{ stableKey: string; logicalType: string }>): string {
  return sha256(
    fields
      .map((field) => `${field.stableKey}:${field.logicalType}`)
      .sort((left, right) => left.localeCompare(right))
      .join('|')
  );
}

export class AssetService {
  private readonly repo: AssetRepository;
  private readonly projects: ProjectRepository;
  private readonly storage: AssetStorage;
  private readonly events: TaskEventRepository;
  private readonly audit: AuditRepository;
  private readonly db: DatabaseSync;

  constructor(deps: AssetServiceDeps) {
    this.repo = deps.repo;
    this.projects = deps.projects;
    this.storage = deps.storage;
    this.events = deps.events;
    this.audit = deps.audit;
    this.db = deps.db;
  }

  private project(projectId: string): { id: string; directoryName: string } {
    const project = this.projects.findById(projectId);
    if (!project) {
      throw new AppError(404, 'PROJECT_NOT_FOUND', '项目不存在', {
        details: [{ path: 'projectId', message: projectId }]
      });
    }
    return project;
  }

  /* ------------------------------ 数据源 ------------------------------ */

  createDataSource(
    projectId: string,
    input: { name: string; kind?: DataSourceKind; scope?: string },
    actorId: string
  ): DataSourceSummary {
    this.project(projectId);
    const name = normalizeName(input.name, 'name', 120);
    if (this.repo.findDataSourceByName(projectId, name)) {
      throw new AppError(409, 'DATASOURCE_NAME_CONFLICT', '同一项目已存在同名数据源', {
        details: [{ path: 'name', message: name }]
      });
    }
    const id = randomUUID();
    this.repo.insertDataSource({
      id,
      projectId,
      name,
      kind: input.kind ?? 'local_file',
      scope: (input.scope ?? '').slice(0, 512)
    });
    this.audit.append({
      projectId,
      actorId,
      subject: `datasource:${id}`,
      action: 'datasource.create',
      outcome: 'success',
      safeMetadata: { name, kind: input.kind ?? 'local_file' }
    });
    const created = this.repo.findDataSource(projectId, id);
    if (!created) {
      throw new AppError(500, 'STORAGE_UNAVAILABLE', '数据源写入后无法读取');
    }
    return this.mapDataSource(created);
  }

  private mapDataSource(row: {
    id: string;
    project_id: string;
    name: string;
    kind: string;
    scope: string;
    status: 'enabled' | 'disabled';
    created_at: string;
    updated_at: string;
    asset_count?: number;
  }): DataSourceSummary {
    return {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      kind: row.kind as DataSourceKind,
      scope: row.scope,
      status: row.status,
      assetCount: row.asset_count ?? 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  listDataSources(projectId: string): DataSourceSummary[] {
    this.project(projectId);
    return this.repo.listDataSources(projectId).map((row) => this.mapDataSource(row));
  }

  updateDataSource(
    projectId: string,
    sourceId: string,
    input: { name?: string; status?: 'enabled' | 'disabled' }
  ): DataSourceSummary {
    this.project(projectId);
    const current = this.repo.findDataSource(projectId, sourceId);
    if (!current) {
      throw new AppError(404, 'DATASOURCE_NOT_FOUND', '数据源不存在');
    }
    if (input.name !== undefined) {
      const name = normalizeName(input.name, 'name', 120);
      const conflict = this.repo.findDataSourceByName(projectId, name);
      if (conflict && conflict.id !== sourceId) {
        throw new AppError(409, 'DATASOURCE_NAME_CONFLICT', '同一项目已存在同名数据源', {
          details: [{ path: 'name', message: name }]
        });
      }
    }
    this.repo.updateDataSource(projectId, sourceId, input);
    const updated = this.repo.findDataSource(projectId, sourceId);
    if (!updated) {
      throw new AppError(404, 'DATASOURCE_NOT_FOUND', '数据源不存在');
    }
    return this.mapDataSource(updated);
  }

  /* ------------------------------- 资产 ------------------------------- */

  listAssets(projectId: string, query: AssetListQuery): { items: AssetSummary[]; total: number } {
    this.project(projectId);
    if (query.sourceId && !this.repo.findDataSource(projectId, query.sourceId)) {
      throw new AppError(404, 'DATASOURCE_NOT_FOUND', '数据源不存在');
    }
    return this.repo.listAssets(projectId, {
      sourceId: query.sourceId,
      q: query.q,
      limit: query.limit ?? 100,
      offset: query.offset ?? 0
    });
  }

  getAsset(projectId: string, assetId: string): AssetDetail {
    this.project(projectId);
    const row = this.repo.findAsset(projectId, assetId);
    if (!row) {
      throw new AppError(404, 'ASSET_NOT_FOUND', '数据资产不存在', {
        details: [{ path: 'assetId', message: assetId }]
      });
    }
    const versions = this.repo.listVersions(assetId);
    const active = versions.find((version) => version.id === row.active_version_id) ?? null;
    const fields = this.repo.listFields(assetId);
    const summary: AssetSummary = {
      id: row.id,
      projectId: row.project_id,
      sourceId: row.source_id,
      sourceName: row.source_name ?? '',
      name: row.name,
      description: row.description,
      activeVersionId: row.active_version_id,
      versionCount: versions.length,
      fieldCount: fields.length,
      recordCount: active?.coverage.scannedRows ?? 0,
      rejectedCount: active?.coverage.rejectedRows ?? 0,
      completeness: active
        ? active.coverage.declaredParts === null
          ? 'unknown'
          : active.coverage.missingParts > 0
            ? 'incomplete'
            : 'complete'
        : 'unknown',
      updatedAt: row.updated_at,
      createdAt: row.created_at
    };
    return {
      ...summary,
      fields,
      versions,
      activeVersion: active ? this.versionDetail(active) : null
    };
  }

  /** Read sealed metadata using the same project + asset ownership checks as row preview. */
  readVersionMetadata(projectId: string, assetId: string, versionId: string): AssetVersionDetail {
    this.project(projectId);
    const selected = versionId && this.resolveVersion(projectId, assetId, versionId);
    const asset = this.repo.findAsset(projectId,assetId);
    if(asset && this.repo.findDataSource(projectId,asset.source_id)?.status!=='enabled')throw new AppError(403,'FORBIDDEN','此来源已停用，不能读取固定版本元数据。');
    if (!selected || !['sealed', 'archived'].includes(selected.version.status)) {
      throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '未找到属于此项目和资产的已封存版本。');
    }
    return this.versionDetail(selected.version);
  }

  private versionDetail(version: AssetVersionSummary): AssetVersionDetail {
    const stored = this.repo.versionProfile(version.id);
    return {
      version,
      parts: this.repo.listParts(version.id),
      mappings: this.repo.listMappings(version.id),
      profile: stored.fields,
      profileCoverage: {
        fullScan: stored.coverage.fullScan,
        scannedRows: stored.coverage.scannedRows,
        rejectedRows: stored.coverage.rejectedRows
      }
    };
  }

  updateAsset(
    projectId: string,
    assetId: string,
    input: { name?: string; description?: string | null; expectedRevision: number }
  ): void {
    this.project(projectId);
    const name = input.name !== undefined ? normalizeName(input.name, 'name', 120) : undefined;
    let description: string | null | undefined;
    if (input.description !== undefined) {
      if (input.description === null) {
        description = null;
      } else {
        const value = input.description.trim();
        description = value.length === 0 ? null : value.slice(0, 500);
      }
    }
    this.repo.updateAsset(projectId, assetId, {
      name,
      description,
      expectedRevision: input.expectedRevision
    });
  }

  confirmFieldType(
    projectId: string,
    assetId: string,
    fieldKey: string,
    logicalType: AssetField['logicalType'],
    actorId: string
  ): void {
    // 与签认使用同一写事务边界，避免检查后、改类型前插入一条新的签认。
    withTransaction(this.db, () => {
      this.project(projectId);
      const asset = this.repo.findAsset(projectId, assetId);
      if (!asset) throw new AppError(404, 'ASSET_NOT_FOUND', '数据资产不存在');
      const field = this.repo.listFields(assetId).find(f => f.stableKey === fieldKey);
      if (!field) throw new AppError(404, 'ASSET_NOT_FOUND', '字段不存在');
      if (asset.active_version_id && (field.confirmedType ?? field.logicalType) !== logicalType) {
        const version = asset.active_version_id;
        const latest = this.db.prepare(`
          SELECT kind FROM t4_knowledge_events
          WHERE project_id=? AND asset_id=? AND asset_version_id=? AND field_key=?
          ORDER BY revision DESC LIMIT 1
        `).get(projectId, assetId, version, fieldKey);
        // 仅针对左右两边仍在用原版本的签认；复合键和日期窗口都参与匹配。
        const signed = this.db.prepare(`
          SELECT 1 FROM t4_relationships r
          JOIN assets l ON l.project_id=r.project_id AND l.id=json_extract(r.spec_json,'$.leftAssetId')
            AND l.active_version_id=json_extract(r.spec_json,'$.leftVersionId')
          JOIN assets b ON b.project_id=r.project_id AND b.id=json_extract(r.spec_json,'$.rightAssetId')
            AND b.active_version_id=json_extract(r.spec_json,'$.rightVersionId')
          WHERE r.project_id=? AND r.confirmed_at IS NOT NULL AND (
            (l.id=? AND (json_extract(r.spec_json,'$.window.leftKey')=? OR
              EXISTS (SELECT 1 FROM json_each(r.spec_json,'$.leftKeys') WHERE value=?)))
            OR (b.id=? AND (json_extract(r.spec_json,'$.window.rightKey')=? OR
              EXISTS (SELECT 1 FROM json_each(r.spec_json,'$.rightKeys') WHERE value=?)))
          ) LIMIT 1
        `).get(projectId, assetId, fieldKey, fieldKey, assetId, fieldKey, fieldKey);
        if (latest?.kind === 'decision' || signed) {
          throw new AppError(409, 'CONFLICT',
            '该字段已用于签认的字典口径或关联关系，不能原地改类型。请先追加新的资产版本，再调整类型并重新签认。');
        }
      }
      this.repo.updateFieldType(assetId, fieldKey, logicalType);
      this.audit.append({
        projectId,
        actorId,
        subject: `asset:${assetId}`,
        action: 'asset.field_type.confirm',
        outcome: 'success',
        safeMetadata: { fieldKey, logicalType }
      });
    });
  }

  private resolveVersion(
    projectId: string,
    assetId: string,
    versionId?: string
  ): { version: AssetVersionSummary; assetId: string } | null {
    const asset = this.repo.findAsset(projectId, assetId);
    if (!asset) {
      throw new AppError(404, 'ASSET_NOT_FOUND', '数据资产不存在');
    }
    if (versionId) {
      const version = this.repo.findAssetVersion(assetId, versionId);
      if (!version) {
        throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '资产版本不存在');
      }
      return { version, assetId };
    }
    if (!asset.active_version_id) {
      return null;
    }
    const version = this.repo.findAssetVersion(assetId, asset.active_version_id);
    return version ? { version, assetId } : null;
  }

  preview(
    projectId: string,
    assetId: string,
    versionId: string | undefined,
    offset: number,
    limit: number
  ): AssetPreviewPage {
    const project = this.project(projectId);
    const resolved = this.resolveVersion(projectId, assetId, versionId);
    if (!resolved) {
      return { items: [], offset, limit, total: 0, hasMore: false };
    }
    const paths = this.storage.rowStorePaths(project.directoryName, resolved.version.id);
    if (!existsSync(paths.index) || !existsSync(paths.rows)) {
      throw new AppError(409, 'STORAGE_UNAVAILABLE', '资产版本的规范化行存储缺失，请重新导入');
    }
    const index = readRowStoreIndex(paths.index);
    const page = readRowPage(paths.rows, index, offset, limit);
    return {
      items: page.items.map((row) => ({
        recordNumber: row.n,
        partOrdinal: row.p,
        sourceRow: row.s,
        values: row.r,
        parseErrors: row.e ?? {}
      })),
      offset,
      limit,
      total: index.rowCount,
      hasMore: page.hasMore
    };
  }

  profile(projectId: string, assetId: string, versionId?: string): AssetProfile {
    this.project(projectId);
    const resolved = this.resolveVersion(projectId, assetId, versionId);
    if (!resolved) {
      throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '资产版本不存在');
    }
    const stored = this.repo.versionProfile(resolved.version.id);
    return {
      assetId,
      versionId: resolved.version.id,
      versionNumber: resolved.version.versionNumber,
      recordCount: resolved.version.coverage.scannedRows,
      fieldCount: Object.keys(stored.fields).length,
      rejectedCount: resolved.version.coverage.rejectedRows,
      partCount: resolved.version.coverage.acceptedParts,
      fullScan: stored.coverage.fullScan,
      fields: stored.fields,
      generatedAt: resolved.version.createdAt
    };
  }

  rejects(
    projectId: string,
    assetId: string,
    versionId: string | undefined,
    offset: number,
    limit: number
  ): ParseRejectPage {
    this.project(projectId);
    const resolved = this.resolveVersion(projectId, assetId, versionId);
    if (!resolved) {
      return { items: [], total: 0, offset, limit, hasMore: false };
    }
    const page = this.repo.listRejects(resolved.version.id, offset, limit);
    return {
      items: page.rows.map((row) => ({
        id: row.id,
        partId: row.part_id,
        partOrdinal: row.ordinal,
        sourceRow: row.source_row,
        reason: row.reason,
        detail: row.detail,
        rawLine: row.raw_line
      })),
      total: page.total,
      offset,
      limit,
      hasMore: offset + page.rows.length < page.total
    };
  }

  /** 导出用：一次性读取版本的全部解析拒绝（带上限）。 */
  listVersionRejects(
    projectId: string,
    versionId: string,
    limit: number
  ): Array<{
    id: string;
    partId: string;
    partOrdinal: number;
    sourceRow: number;
    reason: string;
    detail: string;
    rawLine: string;
  }> {
    this.project(projectId);
    const version = this.repo.findVersion(projectId, versionId);
    if (!version) {
      throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '资产版本不存在');
    }
    return this.repo.listRejects(versionId, 0, limit).rows.map((row) => ({
      id: row.id,
      partId: row.part_id,
      partOrdinal: row.ordinal,
      sourceRow: row.source_row,
      reason: row.reason,
      detail: row.detail,
      rawLine: row.raw_line
    }));
  }

  /* ------------------------------ 导入批次 ------------------------------ */

  startBatch(projectId: string, sourceId: string, internal?: {id:string;request:Record<string,unknown>}): IngestBatch {
    const project = this.project(projectId);
    const source = this.repo.findDataSource(projectId, sourceId);
    if (!source) {
      throw new AppError(404, 'DATASOURCE_NOT_FOUND', '数据源不存在');
    }
    if (source.status === 'disabled') {
      throw new AppError(409, 'DATASOURCE_NOT_FOUND', '数据源已停用');
    }
    const id = internal?.id ?? randomUUID();
    this.storage.ensureDirs(project.directoryName);
    this.repo.insertBatch({ id, projectId, sourceId, status: 'staging', ...(internal ? {request:internal.request} : {}) });
    this.storage.batchStaging(project.directoryName, id);
    return this.getBatch(projectId, id);
  }

  getBatch(projectId: string, batchId: string): IngestBatch {
    this.project(projectId);
    const row = this.repo.findBatch(projectId, batchId);
    if (!row) {
      throw new AppError(404, 'INGEST_BATCH_NOT_FOUND', '导入批次不存在', {
        details: [{ path: 'batchId', message: batchId }]
      });
    }
    const source = this.repo.findDataSource(projectId, row.source_id);
    const files = this.repo.listFiles(batchId).map(mapFileRow);
    const groups = this.repo.listGroups(batchId);
    const summary = JSON.parse(row.summary) as Partial<IngestBatch['summary']>;
    return {
      id: row.id,
      projectId: row.project_id,
      sourceId: row.source_id,
      sourceName: source?.name ?? '',
      status: row.status,
      request: JSON.parse(row.request) as Record<string, unknown>,
      groups,
      files,
      summary: {
        fileCount: summary.fileCount ?? files.length,
        totalBytes: summary.totalBytes ?? files.reduce((sum, file) => sum + file.sizeBytes, 0),
        groupCount: summary.groupCount ?? groups.length,
        importedAssets: summary.importedAssets ?? 0,
        importedRows: summary.importedRows ?? 0,
        rejectedRows: summary.rejectedRows ?? 0
      },
      errorMessage: row.error_message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at
    };
  }

  uploadFile(projectId: string, batchId: string, input: UploadFileInput): IngestBatch {
    const project = this.project(projectId);
    const batch = this.repo.findBatch(projectId, batchId);
    if (!batch) {
      throw new AppError(404, 'INGEST_BATCH_NOT_FOUND', '导入批次不存在');
    }
    if (batch.status !== 'staging' && batch.status !== 'ready') {
      throw new AppError(409, 'INGEST_BATCH_CONFLICT', '当前导入批次已结束，不能再上传文件');
    }
    const existing = this.repo.listFiles(batchId);
    if (existing.length >= MAX_BATCH_FILES) {
      throw new AppError(413, 'FILE_TOO_LARGE', `单批次最多 ${MAX_BATCH_FILES} 个文件`, {
        details: [{ path: 'files', message: '请拆分为多个批次' }]
      });
    }
    const { name, relativePath } = safeSourceName(input.relativePath ?? input.name);
    if (existing.some((file) => file.relative_path === relativePath)) {
      throw new AppError(409, 'INGEST_FILE_INVALID', '同一批次已存在同名文件', {
        details: [{ path: 'path', message: relativePath }]
      });
    }
    if (input.buffer.byteLength === 0) {
      throw new AppError(400, 'INGEST_FILE_INVALID', '文件内容为空');
    }
    if (input.buffer.byteLength > MAX_IMPORT_FILE_BYTES) {
      throw new AppError(413, 'FILE_TOO_LARGE', '单个文件超过 10 MiB 上限', {
        details: [{ path: 'files', message: `${name} 超过 10 MiB` }]
      });
    }
    const totalBytes = existing.reduce((sum, file) => sum + file.size_bytes, 0);
    if (totalBytes + input.buffer.byteLength > MAX_IMPORT_TOTAL_BYTES) {
      throw new AppError(413, 'FILE_TOO_LARGE', '批次总大小超过 64 MiB 上限', {
        details: [{ path: 'files', message: '请拆分为多个批次' }]
      });
    }
    const extension = extensionOf(name);
    if (extension === 'xls') {
      throw new AppError(422, 'UNSUPPORTED_FORMAT', '暂不支持旧版 .xls 格式，请另存为 .xlsx', {
        details: [{ path: 'files', message: '当前阶段支持 CSV 与 XLSX' }]
      });
    }
    if (!(SUPPORTED_IMPORT_FORMATS as readonly string[]).includes(extension)) {
      throw new AppError(422, 'UNSUPPORTED_FORMAT', `暂不支持 .${extension} 格式`, {
        details: [
          {
            path: 'files',
            message: `当前阶段仅支持 ${SUPPORTED_IMPORT_FORMATS.join('、')}；明确暂不支持 ${UNSUPPORTED_IMPORT_FORMATS.join('、')}`
          }
        ]
      });
    }
    const format = extension as 'csv' | 'xlsx';
    const digest = sha256(input.buffer);
    const existingObject = this.repo.findObject(projectId, digest);
    interface DraftDescriptor {
      name: string;
      relativePath: string;
      sheetName: string | null;
      header: string[];
      rowCount: number;
      sampleRows: string[][];
      encoding: string;
      delimiter: string | null;
      sheets: IngestSheetInfo[];
      truncated: boolean;
    }

    let drafts: DraftDescriptor[];
    try {
      if (format === 'csv') {
        const parsed = parseCsvFile(input.buffer);
        drafts = [
          {
            name,
            relativePath,
            sheetName: null,
            header: parsed.header,
            rowCount: parsed.rows.length,
            sampleRows: parsed.rows.slice(0, MAX_SAMPLE_ROWS).map((row) => row.cells),
            encoding: parsed.encoding,
            delimiter: parsed.delimiter,
            sheets: [],
            truncated: parsed.truncated
          }
        ];
      } else {
        // Validate every sheet before staging any bytes. Keep only summaries
        // between sheets rather than repeatedly expanding the full workbook.
        const summaries = xlsxSheets(input.buffer).map((sheet) => {
          const full = parseXlsxSheetFile(input.buffer, sheet.name);
          return {
            name: sheet.name, header: full.header, rowCount: full.rows.length,
            sampleRows: full.rows.slice(0, MAX_SAMPLE_ROWS).map(row => row.cells)
          };
        });
        const sheetInfos: IngestSheetInfo[] = summaries.map(({ name, header, rowCount }) => ({ name, header, rowCount }));
        drafts = summaries.map(sheet => ({
          name: `${name} · ${sheet.name}`,
          relativePath: `${relativePath}#${sheet.name}`,
          sheetName: sheet.name, header: sheet.header, rowCount: sheet.rowCount,
          sampleRows: sheet.sampleRows, encoding: 'utf-8', delimiter: null,
          sheets: sheetInfos, truncated: false
        }));
      }
    } catch (error) {
      if (error instanceof AppErrorLike) {
        throw new AppError(400, 'PARSE_FAILED', error.message, {
          details: [{ path: 'files', message: name }]
        });
      }
      throw error;
    }

    const seenRelativePaths = new Set(existing.map((file) => file.relative_path));
    for (const draft of drafts) {
      if (seenRelativePaths.has(draft.relativePath)) {
        throw new AppError(409, 'INGEST_FILE_INVALID', '同一批次已存在同名工作表', {
          details: [{ path: 'path', message: draft.relativePath }]
        });
      }
      seenRelativePaths.add(draft.relativePath);
    }
    const stagingPath = this.storage.saveStagingFile(
      project.directoryName,
      batchId,
      digest,
      format,
      input.buffer
    );

    for (const draft of drafts) {
      const dupInBatch =
        existing.find((file) => file.sha256 === digest && file.sheet_name === draft.sheetName)?.id ??
        null;
      this.repo.insertFile({
        id: randomUUID(),
        batchId,
        projectId,
        name: draft.name,
        relativePath: draft.relativePath,
        sizeBytes: input.buffer.byteLength,
        sha256: digest,
        format,
        encoding: draft.encoding,
        delimiter: draft.delimiter,
        sheetName: draft.sheetName,
        header: draft.header,
        rowCount: draft.rowCount,
        duplicateOf: dupInBatch,
        contentConflict: false,
        status: 'parsed',
        meta: {
          stagingPath,
          sampleRows: draft.sampleRows,
          sheets: draft.sheets,
          truncated: draft.truncated,
          existingObject: existingObject?.relativePath ?? null
        }
      });
    }

    this.regenerateGroups(projectId, batchId, {});
    return this.getBatch(projectId, batchId);
  }

  private fileDescriptors(batchId: string): FileDescriptor[] {
    return this.repo
      .listFiles(batchId)
      .filter((row) => row.status === 'parsed' || row.status === 'duplicate')
      .map((row) => {
        const meta = JSON.parse(row.meta) as Record<string, unknown>;
        return {
          id: row.id,
          name: row.name,
          relativePath: row.relative_path,
          sha256: row.sha256,
          sizeBytes: row.size_bytes,
          format: row.format,
          encoding: row.encoding,
          delimiter: row.delimiter,
          sheetName: row.sheet_name,
          header: JSON.parse(row.header) as string[],
          rowCount: row.row_count,
          sampleRows: (meta['sampleRows'] as string[][] | undefined) ?? [],
          stagingPath:
            typeof meta['stagingPath'] === 'string'
              ? meta['stagingPath']
              : `staging/${batchId}/${row.sha256}.${row.format}`,
          sheets: (meta['sheets'] as IngestSheetInfo[] | undefined) ?? [],
          truncated: meta['truncated'] === true
        };
      });
  }

  private regenerateGroups(
    projectId: string,
    batchId: string,
    patches: Record<string, NonNullable<ConfirmIngestGroupsRequest['groups']>[number]>
  ): void {
    const batch = this.repo.findBatch(projectId, batchId);
    if (!batch) {
      throw new AppError(404, 'INGEST_BATCH_NOT_FOUND', '导入批次不存在');
    }
    const descriptors = this.fileDescriptors(batchId);
    const inputs: ShardFileInput[] = descriptors.map((file) => ({
      id: file.id,
      name: file.name,
      relativePath: file.relativePath,
      sha256: file.sha256,
      sizeBytes: file.sizeBytes,
      sheetName: file.sheetName,
      header: file.header,
      rowCount: file.rowCount,
      sampleRows: file.sampleRows
    }));
    const salt = batchId.replace(/-/g, '').slice(0, 8);
    const suggestions = suggestShardGroups(inputs).map((suggestion) => {
      const id = `${suggestion.id}_${salt}`;
      const patch = patches[id];
      if (!patch) {
        return { ...suggestion, id };
      }
      const rebuilt = rebuildGroup(suggestion, inputs, {
        tableName: patch.tableName,
        fileIds: patch.fileIds,
        mode: patch.mode,
        declaredParts: patch.declaredParts
      });
      return { ...rebuilt, id, targetAssetId: patch.targetAssetId ?? suggestion.targetAssetId };
    });
    const tableNames = new Set<string>();
    for (const suggestion of suggestions) {
      const key = suggestion.tableName.toLowerCase();
      if (tableNames.has(key)) {
        throw new AppError(409, 'ASSET_NAME_CONFLICT', `分组表名重复：${suggestion.tableName}`, {
          details: [{ path: 'groups', message: '请为每个逻辑表指定不同表名' }]
        });
      }
      tableNames.add(key);
    }
    this.repo.replaceGroups(batchId, projectId, suggestions as unknown as IngestGroup[]);
    const files = this.repo.listFiles(batchId);
    const summary = JSON.parse(batch.summary) as Record<string, unknown>;
    this.repo.updateBatch(batchId, {
      status: 'ready',
      request: { ...(JSON.parse(batch.request) as Record<string, unknown>), groupPatches: patches },
      summary: {
        ...summary,
        fileCount: files.length,
        totalBytes: files.reduce((sum, file) => sum + file.size_bytes, 0),
        groupCount: suggestions.length
      }
    });
  }

  confirmGroups(
    projectId: string,
    batchId: string,
    patches: ConfirmIngestGroupsRequest['groups']
  ): IngestBatch {
    this.project(projectId);
    const batch = this.repo.findBatch(projectId, batchId);
    if (!batch) {
      throw new AppError(404, 'INGEST_BATCH_NOT_FOUND', '导入批次不存在');
    }
    if (batch.status !== 'staging' && batch.status !== 'ready') {
      throw new AppError(409, 'INGEST_BATCH_CONFLICT', '当前导入批次已结束，不能再修改分组');
    }
    const stored = JSON.parse(batch.request) as {
      groupPatches?: Record<string, NonNullable<ConfirmIngestGroupsRequest['groups']>[number]>;
    };
    const merged = { ...(stored.groupPatches ?? {}) };
    const validIds = new Set(this.repo.listGroups(batchId).map((group) => group.id));
    for (const patch of patches) {
      if (!validIds.has(patch.groupId)) {
        throw new AppError(400, 'VALIDATION_FAILED', '分组不存在', {
          details: [{ path: 'groups', message: patch.groupId }]
        });
      }
      merged[patch.groupId] = patch;
    }
    this.regenerateGroups(projectId, batchId, merged);
    return this.getBatch(projectId, batchId);
  }

  cancelBatch(projectId: string, batchId: string, actorId: string): IngestBatch {
    const project = this.project(projectId);
    const batch = this.repo.findBatch(projectId, batchId);
    if (!batch) {
      throw new AppError(404, 'INGEST_BATCH_NOT_FOUND', '导入批次不存在');
    }
    if (batch.status === 'completed') {
      throw new AppError(409, 'INGEST_BATCH_CONFLICT', '批次已完成，不能取消');
    }
    if (batch.status === 'cancelled') {
      return this.getBatch(projectId, batchId);
    }
    this.repo.updateBatch(batchId, { status: 'cancelled', errorMessage: null, finished: true });
    this.storage.removeBatchStaging(project.directoryName, batchId);
    this.audit.append({
      projectId,
      actorId,
      subject: `ingest:${batchId}`,
      action: 'asset.ingest.cancel',
      outcome: 'success',
      safeMetadata: {}
    });
    return this.getBatch(projectId, batchId);
  }

  // Reconstruct the ORIGINAL receipt, not today's active-version pointer. A lost
  // acknowledgement must not trigger another write or turn a completed batch into zero assets.
  completedReceipt(projectId: string, batchId: string): CommitResult {
    const batch = this.getBatch(projectId, batchId);
    const refuse = () => new AppError(409, 'INGEST_BATCH_CONFLICT', '尚无可核实的完整导入回执；请查看表格列表，不要重复提交。');
    if (batch.status !== 'completed') throw refuse();
    const assets = this.db.prepare(
      "SELECT v.asset_id AS assetId, v.id AS versionId, json_extract(v.coverage,'$.scannedRows') AS rowCount, " +
      "json_extract(v.coverage,'$.rejectedRows') AS rejectedRows FROM asset_versions v " +
      'JOIN assets a ON a.id=v.asset_id AND a.project_id=v.project_id ' +
      'WHERE v.project_id=? AND v.source_batch_id=? ORDER BY v.rowid'
    ).all(projectId, batchId) as unknown as CommitResult['assets'];
    if (!assets.length || assets.length !== batch.summary.importedAssets ||
        assets.some(a => !Number.isSafeInteger(a.rowCount) || a.rowCount < 0 || !Number.isSafeInteger(a.rejectedRows) || a.rejectedRows < 0) ||
        assets.reduce((n,a)=>n+a.rowCount,0) !== batch.summary.importedRows ||
        assets.reduce((n,a)=>n+a.rejectedRows,0) !== batch.summary.rejectedRows) throw refuse();
    return {batch, assets, replayed:true};
  }

  commitBatch(
    projectId: string,
    batchId: string,
    patches: ConfirmIngestGroupsRequest['groups'],
    actorId: string,
    groupIds?: string[]
  ): CommitResult {
    const project = this.project(projectId);
    const batch = this.repo.findBatch(projectId, batchId);
    if (!batch) {
      throw new AppError(404, 'INGEST_BATCH_NOT_FOUND', '导入批次不存在');
    }
    if (batch.status === 'completed') {
      return this.completedReceipt(projectId, batchId);
    }
    if (batch.status === 'cancelled' || batch.status === 'failed') {
      throw new AppError(409, 'INGEST_BATCH_CONFLICT', '批次已取消或失败，不能提交');
    }
    if (batch.status === 'committing') {
      throw new AppError(409, 'INGEST_BATCH_CONFLICT', '批次正在提交，请稍后查看结果', {
        retryable: true
      });
    }
    const source = this.repo.findDataSource(projectId, batch.source_id);
    if (this.projects.findById(projectId)?.status !== 'active' || source?.status !== 'enabled') {
      throw new AppError(409, 'INGEST_BATCH_CONFLICT', '项目已归档或数据源已停用，不能提交');
    }
    if (patches.length > 0) {
      this.confirmGroups(projectId, batchId, patches);
    }
    const plan = this.repo.findBatch(projectId, batchId);
    const allGroups = this.repo.listGroups(batchId);
    if (groupIds && (!groupIds.length || groupIds.some(id=>!allGroups.some(g=>g.id===id)))) {
      throw new AppError(400, 'INGEST_FILE_INVALID', '所选工作表不存在于此批次，未提交任何表。');
    }
    const groups = allGroups.filter((group) => !groupIds || groupIds.includes(group.id));
    if (groups.length === 0) {
      throw new AppError(400, 'INGEST_FILE_INVALID', '没有可导入的文件分组');
    }
    for (const group of groups) {
      if (group.completeness === 'incomplete') {
        this.failBatch(batchId, `分组 ${group.tableName} 缺少分片 ${group.missingParts.join('、')}`);
        throw new AppError(
          409,
          'SHARD_INCOMPLETE',
          `已声明分片清单，但缺少第 ${group.missingParts.join('、')} 片`,
          { details: [{ path: 'groups', message: group.tableName }] }
        );
      }
      if (group.mode === 'field_split') {
        this.failBatch(batchId, `分组 ${group.tableName} 为字段拆分，不能纵向拼接`);
        throw new AppError(422, 'UNSUPPORTED', '检测到按字段横向拆分的数据，不能作为行分片纵向拼接');
      }
      if (!group.supported) {
        this.failBatch(batchId, `分组 ${group.tableName} 未满足导入条件`);
        throw new AppError(409, 'INGEST_BATCH_CONFLICT', `分组 ${group.tableName} 未满足导入条件`);
      }
    }
    const seen = new Set<string>();
    for (const group of groups) {
      for (const fileId of group.fileIds) {
        if (seen.has(fileId)) {
          throw new AppError(409, 'INGEST_FILE_INVALID', '同一文件不能同时属于多个逻辑表');
        }
        seen.add(fileId);
      }
    }

    const descriptors = new Map(this.fileDescriptors(batchId).map((file) => [file.id, file]));
    // Validate the *whole selected batch* before promoting a file or opening a row
    // writer. Older staged uploads can have missing or stale truncation metadata.
    try {
      for (const id of seen) {
        const file = descriptors.get(id);
        if (!file) throw new AppError(409, 'INGEST_FILE_INVALID', '分片未完成暂存，请重新上传');
        const bytes = this.readStagedPart(project.directoryName, batchId, file);
        const verified = file.format === 'csv' ? parseCsvFile(bytes) : parseXlsxSheetFile(bytes, file.sheetName ?? '');
        if (file.truncated && verified.rows.length !== file.rowCount) {
          throw new AppError(409, 'INGEST_FILE_INVALID', '旧暂存曾被截断且行数已变化，请重新上传');
        }
      }
    } catch (error) {
      const failure = error instanceof AppError ? error :
        new AppError(409, 'INGEST_FILE_INVALID', '暂存复核失败，请重新上传后再提交');
      this.failBatch(batchId, failure.message);
      throw failure;
    }
    // 不提前持久化 committing：构建候选或 SQLite 提交前退出，仍保留原 ready 检查点。
    const samePlan = () => {
      const live = this.repo.findBatch(projectId, batchId);
      return live?.status === 'ready' && live.source_id === source.id &&
        live.updated_at === plan?.updated_at && live.request === plan.request &&
        JSON.stringify(this.repo.listGroups(batchId)) === JSON.stringify(allGroups) &&
        JSON.stringify(this.fileDescriptors(batchId)) === JSON.stringify([...descriptors.values()]);
    };
    const pending: PendingGroup[] = [];
    const targetFields = new Map<string, string>();
    let result: CommitResult;
    let rejectsStored = 0;

    try {
      for (const group of groups) {
        const files = group.fileIds
          .map((id) => descriptors.get(id))
          .filter((file): file is FileDescriptor => file !== undefined);
        if (files.length === 0) {
          throw new AppError(400, 'INGEST_FILE_INVALID', `分组 ${group.tableName} 没有有效文件`);
        }
        const r3Ordered = typeof (JSON.parse(plan!.request) as Record<string, unknown>).r3Signature === 'string';
        const ordered = [...files].sort((left, right) => {
          // Studio confirms part order explicitly; historical native groups keep shard ordering.
          if (r3Ordered) return group.fileIds.indexOf(left.id) - group.fileIds.indexOf(right.id);
          const leftShard = shardNumberFor(left.name) ?? Number.MAX_SAFE_INTEGER;
          const rightShard = shardNumberFor(right.name) ?? Number.MAX_SAFE_INTEGER;
          return leftShard !== rightShard ? leftShard - rightShard : left.name.localeCompare(right.name);
        });

        const targetAssetId = group.targetAssetId ?? null;
        let assetId: string;
        let isNewAsset = true;
        let parentId: string | null = null;
        let existingFields: AssetField[] = [];
        if (targetAssetId) {
          const asset = this.repo.findAsset(projectId, targetAssetId);
          if (!asset) {
            throw new AppError(404, 'ASSET_NOT_FOUND', '目标数据资产不存在');
          }
          assetId = asset.id;
          isNewAsset = false;
          parentId = asset.active_version_id;
          existingFields = this.repo.listFields(assetId);
          if (targetFields.has(assetId)) {
            throw new AppError(409, 'INGEST_BATCH_CONFLICT', '同一批次不能多次覆盖同一目标资产');
          }
          targetFields.set(assetId, JSON.stringify(existingFields));
          const existingKeys = new Set(existingFields.map((field) => field.stableKey));
          const incomingKeys = new Set(group.fields.map((field) => field.stableKey));
          const drift = [...incomingKeys].filter((key) => !existingKeys.has(key));
          const lost = [...existingKeys].filter((key) => !incomingKeys.has(key));
          if (drift.length > 0 || lost.length > 0) {
            throw new AppError(
              409,
              'VALIDATION_FAILED',
              '追加版本字段结构与现有资产不一致，请创建新资产或确认字段映射',
              {
                details: [{ path: 'groups', message: `新增字段 ${drift.length}，缺失字段 ${lost.length}` }]
              }
            );
          }
        } else {
          if (this.repo.findAssetByName(projectId, group.tableName)) {
            throw new AppError(
              409,
              'ASSET_NAME_CONFLICT',
              `项目中已存在同名数据资产：${group.tableName}`,
              { details: [{ path: 'groups', message: '可改为追加版本或修改表名' }] }
            );
          }
          assetId = randomUUID();
        }

        const fields: PendingField[] = group.fields.map((field, index) => {
          const existing = existingFields.find((candidate) => candidate.stableKey === field.stableKey);
          return {
            id: existing?.id ?? randomUUID(),
            stableKey: field.stableKey,
            name: field.name,
            ordinal: existing?.ordinal ?? index,
            logicalType: existing?.logicalType ?? field.logicalType,
            nullable: existing?.nullable ?? field.nullable,
            evidence: field.evidence
          };
        });

        const versionId = randomUUID();
        const profiler = new VersionProfiler(fields);
        const temp = this.storage.createDerivedTemp(project.directoryName, batchId, versionId);
        const writer = new RowStoreWriter(path.join(temp.absolutePath, 'rows.ndjson'));
        const rejectWriter = new RejectWriter();
        const parts: PendingPart[] = [];
        let globalRecordNumber = 0;
        let totalRejected = 0;
        let rejectsTruncated = false;

        for (const [ordinal, descriptor] of ordered.entries()) {
          const buffer = this.readStagedPart(project.directoryName, batchId, descriptor);
          const original = this.storage.promoteToOriginal(
            project.directoryName,
            descriptor.stagingPath,
            descriptor.sha256,
            descriptor.format
          );
          const partId = randomUUID();
          const parsed =
            descriptor.format === 'csv'
              ? parseCsvFile(buffer)
              : parseXlsxSheetFile(buffer, descriptor.sheetName ?? '');
          const mapping = fields.map((field) => {
            const groupField = group.fields.find((candidate) => candidate.stableKey === field.stableKey);
            const columnName = groupField?.sourceColumns[descriptor.id] ?? null;
            const columnIndex = columnName ? parsed.header.indexOf(columnName) : -1;
            return {
              stableKey: field.stableKey,
              logicalType: field.logicalType as AssetField['logicalType'],
              columnIndex
            };
          });
          let acceptedRows = 0;
          let rejectedRows = 0;
          const rejects: PendingPart['rejects'] = [];
          for (const row of parsed.rows) {
            if (row.cells.length !== parsed.header.length) {
              rejectedRows += 1;
              const rejectId = randomUUID();
              const detail = `列数 ${row.cells.length} 与表头列数 ${parsed.header.length} 不一致`;
              if (rejectsStored < MAX_REJECTS_STORED) {
                rejectWriter.add({
                  p: ordinal,
                  s: row.sourceRow,
                  reason: 'COLUMN_COUNT_MISMATCH',
                  detail,
                  raw: row.cells.join(',')
                });
                rejects.push({
                  id: rejectId,
                  partId,
                  sourceRow: row.sourceRow,
                  reason: 'COLUMN_COUNT_MISMATCH',
                  detail,
                  rawLine: row.cells.join(',')
                });
                rejectsStored += 1;
              } else {
                rejectsTruncated = true;
              }
              continue;
            }
            const values = mapRowValues(row.cells, mapping);
            globalRecordNumber += 1;
            acceptedRows += 1;
            const record: NormalizedRowRecord = {
              n: globalRecordNumber,
              p: ordinal,
              s: row.sourceRow,
              r: values.values
            };
            if (Object.keys(values.errors).length > 0) {
              record.e = values.errors;
            }
            writer.write(record);
            profiler.addRow(values.values);
          }
          totalRejected += rejectedRows;
          parts.push({
            id: partId,
            ordinal,
            descriptor,
            original,
            rowCount: parsed.rows.length,
            acceptedRows,
            rejectedRows,
            rejects
          });
        }

        const written = writer.finish();
        writeFileSync(
          path.join(temp.absolutePath, 'rows.index.json'),
          JSON.stringify({ interval: written.interval, rowCount: written.rowCount, offsets: written.offsets })
        );
        const rejectsText = rejectWriter.serialize();
        if (rejectsText.length > 0) {
          writeFileSync(path.join(temp.absolutePath, 'rejects.ndjson'), rejectsText);
        }
        const profile = profiler.snapshot();
        writeFileSync(path.join(temp.absolutePath, 'profile.json'), JSON.stringify({ fields: profile }));
        this.storage.promoteDerived(project.directoryName, temp.absolutePath, versionId);

        const coverage: Coverage = {
          declaredParts: group.declaredParts,
          acceptedParts: ordered.length,
          missingParts: group.missingParts.length,
          scannedRows: written.rowCount,
          rejectedRows: totalRejected,
          unreadRanges: rejectsTruncated ? ['解析拒绝明细超过 2000 条，已截断明细但计数完整'] : []
        };
        const firstDescriptor = ordered[0] as FileDescriptor;
        pending.push({
          group,
          assetId,
          versionId,
          isNewAsset,
          parentId,
          fields,
          parts,
          coverage,
          contentHash: written.contentHash,
          profile,
          rejectsTruncated,
          mappings: group.fields.map((field) => {
            const sealed = fields.find((candidate) => candidate.stableKey === field.stableKey)!;
            const sourceColumn = field.sourceColumns[firstDescriptor.id] ?? field.name;
            const indexInHeader = firstDescriptor.header.indexOf(sourceColumn);
            return {
              id: randomUUID(),
              fieldId: sealed.id,
              sourceColumn,
              sourceOrdinal: indexInHeader >= 0 ? indexInHeader : 0,
              // inferredType 是此次样本推断值；追加版本实际使用的可能是先前人工确认的类型。
              typeProfile: { evidence: field.evidence, inferredType: field.logicalType, sealedType: sealed.logicalType, ...(r3Ordered ? {r3Title:sealed.name} : {}) }
            };
          })
        });
      }

      result = withTransaction(this.db, () => {
        // 取得写锁后复核授权边界、导入计划、上游和目标版本。不能沿用已撤销的旧意图。
        const liveProject = this.projects.findById(projectId);
        const liveSource = this.repo.findDataSource(projectId, source.id);
        if (!samePlan() || liveProject?.status !== 'active' || liveProject.directoryName !== project.directoryName ||
            liveSource?.status !== 'enabled' || liveSource.updated_at !== source.updated_at) {
          throw new AppError(409, 'INGEST_BATCH_CONFLICT', '项目、数据源或导入计划已变化，请重新确认');
        }
        for (const id of seen) this.readStagedPart(project.directoryName, batchId, descriptors.get(id)!);
        this.repo.updateBatch(batchId, { status: 'committing' });
        for (const item of pending) {
          if (!item.isNewAsset) {
            const target = this.repo.findAsset(projectId, item.assetId);
            if (!target || target.active_version_id !== item.parentId ||
                this.repo.findDataSource(projectId, target.source_id)?.status !== 'enabled' ||
                JSON.stringify(this.repo.listFields(item.assetId)) !== targetFields.get(item.assetId)) {
              throw new AppError(409, 'INGEST_BATCH_CONFLICT', '目标资产或字段已变化，请重新确认');
            }
          } else {
            this.repo.insertAsset({
              id: item.assetId,
              projectId,
              sourceId: source.id,
              name: item.group.tableName,
              description: null
            });
            this.repo.insertFields(
              item.fields.map((field) => ({
                id: field.id,
                assetId: item.assetId,
                projectId,
                stableKey: field.stableKey,
                name: field.name,
                ordinal: field.ordinal,
                logicalType: field.logicalType as AssetField['logicalType'],
                nullable: field.nullable,
                typeProfile: { evidence: field.evidence }
              }))
            );
          }
          this.repo.insertVersion({
            id: item.versionId,
            assetId: item.assetId,
            projectId,
            versionNumber: this.repo.nextVersionNumber(item.assetId),
            parentId: item.parentId,
            schemaHash: schemaHashOf(item.fields),
            contentHash: item.contentHash,
            coverage: item.coverage,
            profile: item.profile,
            profileCoverage: {
              fullScan: true,
              scannedRows: item.coverage.scannedRows,
              rejectedRows: item.coverage.rejectedRows,
              rejectsTruncated: item.rejectsTruncated
            },
            sourceBatchId: batchId,
            note: `导入批次 ${batchId.slice(0, 8)}`
          });
          this.repo.insertParts(
            item.parts.map((part) => ({
              id: part.id,
              assetVersionId: item.versionId,
              projectId,
              ordinal: part.ordinal,
              partitionKey:
                shardNumberFor(part.descriptor.name) === null
                  ? null
                  : String(shardNumberFor(part.descriptor.name)),
              sourceName: part.descriptor.name,
              sourcePath: part.descriptor.relativePath,
              sourceRef: part.original.relativePath,
              sha256: part.descriptor.sha256,
              sizeBytes: part.original.sizeBytes,
              format: part.descriptor.format,
              encoding: part.descriptor.encoding,
              delimiter: part.descriptor.delimiter,
              sheetName: part.descriptor.sheetName,
              rowCount: part.rowCount,
              acceptedRows: part.acceptedRows,
              rejectedRows: part.rejectedRows
            }))
          );
          this.repo.insertMappings(item.versionId, projectId, item.mappings);
          for (const part of item.parts) {
            if (part.rejects.length > 0) {
              this.repo.insertRejects(projectId, item.versionId, part.rejects);
            }
            this.repo.upsertObject(
              projectId,
              part.descriptor.sha256,
              part.original.relativePath,
              part.original.sizeBytes
            );
          }
          this.repo.setActiveVersion(projectId, item.assetId, item.versionId);
        }
        // 指针、文件标记、批次回执、项目事件及审计必须同成同败。
        this.repo.markFilesImported(batchId);
        const assets = pending.map((item) => ({
          assetId: item.assetId,
          versionId: item.versionId,
          rowCount: item.coverage.scannedRows,
          rejectedRows: item.coverage.rejectedRows
        }));
        const files = this.repo.listFiles(batchId);
        const summary = {
          fileCount: files.length,
          totalBytes: files.reduce((sum, file) => sum + file.size_bytes, 0),
          groupCount: groups.length,
          importedAssets: assets.length,
          importedRows: assets.reduce((sum, asset) => sum + asset.rowCount, 0),
          rejectedRows: assets.reduce((sum, asset) => sum + asset.rejectedRows, 0)
        };
        this.repo.updateBatch(batchId, {
          status: 'completed',
          summary,
          errorMessage: null,
          finished: true
        });
        this.events.append({
          projectId,
          taskId: null,
          type: 'asset.imported',
          safePayload: {
            batchId,
            assetIds: assets.map((asset) => asset.assetId),
            rows: summary.importedRows,
            rejectedRows: summary.rejectedRows
          }
        });
        this.audit.append({
          projectId,
          actorId,
          subject: `ingest:${batchId}`,
          action: 'asset.ingest.commit',
          outcome: 'success',
          safeMetadata: {
            assets: assets.length,
            rows: summary.importedRows,
            rejectedRows: summary.rejectedRows
          }
        });
        return { batch: this.getBatch(projectId, batchId), assets, replayed: false };
      });
    } catch (error) {
      // COMMIT 可能已生效但调用方未收到确认。不能盲删派生文件或覆盖另一写入者的终态。
      try {
        const canDiscard = withTransaction(this.db, () => {
          if (this.db.prepare('SELECT 1 FROM asset_versions WHERE project_id=? AND source_batch_id=? LIMIT 1')
              .get(projectId, batchId)) return false;
          if (samePlan()) this.failBatch(batchId, error instanceof AppError ? error.message : '导入失败');
          return true;
        });
        if (canDiscard) {
          for (const item of pending) this.storage.removeDerived(project.directoryName, item.versionId);
        }
      } catch {
        // 无法可靠对账或清理时，保留候选供检查，不掩盖原始错误。
      }
      throw error;
    }
    try {
      this.storage.removeBatchStaging(project.directoryName, batchId);
    } catch {
      // 暂存被占用不影响已提交的结果，绝不能进入回滚清理。
    }
    return result;
  }

  private readStagedPart(directory: string, batchId: string, file: FileDescriptor): Buffer {
    if (file.stagingPath !== `staging/${batchId}/${file.sha256}.${file.format}`) {
      throw new AppError(409, 'INGEST_FILE_INVALID', '暂存路径不匹配，请重新上传');
    }
    const absolute = this.storage.resolve(directory, file.stagingPath);
    // Normalize the workspace parent once; Windows TEMP may use an 8.3 alias.
    // The project, staging directory, batch and file must still resolve in place.
    const base = realpathSync.native(path.dirname(this.storage.projectRoot(directory)));
    const expected = path.join(base, directory, file.stagingPath);
    const stat = lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size !== file.sizeBytes || stat.size > MAX_IMPORT_FILE_BYTES ||
        path.relative(expected, realpathSync.native(absolute)) !== '') {
      throw new AppError(409, 'INGEST_FILE_INVALID', '暂存文件缺失、被替换或超过限额，请重新上传');
    }
    const bytes = readFileSync(absolute);
    if (sha256(bytes) !== file.sha256) {
      throw new AppError(409, 'INGEST_FILE_INVALID', '暂存内容已变化，请重新上传');
    }
    return bytes;
  }

  private failBatch(batchId: string, message: string): void {
    this.repo.updateBatch(batchId, {
      status: 'failed',
      errorMessage: message.slice(0, 500),
      finished: true
    });
  }

  /* --------------------------- 派生版本（供 T3） --------------------------- */

  createDerivedVersion(input: {
    projectId: string;
    assetId: string;
    baseVersion: AssetVersionSummary;
    note: string;
    batchId: string | null;
    transform: (row: NormalizedRowRecord) => { row: NormalizedRowRecord | null; removed: boolean };
    sourceBatchPrefix: string;
  }, publication?: DerivedPublication): DerivedVersionResult {
    const project = this.project(input.projectId);
    const asset = this.repo.findAsset(input.projectId, input.assetId);
    if (!asset) {
      throw new AppError(404, 'ASSET_NOT_FOUND', '数据资产不存在');
    }
    const source = publication ? this.repo.findDataSource(input.projectId, asset.source_id) : null;
    if (publication && (this.projects.findById(input.projectId)?.status !== 'active' ||
        source?.status !== 'enabled' || asset.active_version_id !== input.baseVersion.id)) {
      throw new AppError(409, 'CLEANING_PLAN_STALE', '源版本、项目或来源不可继续清洗');
    }
    const fields = this.repo.listFields(input.assetId);
    const parts = this.repo.listParts(input.baseVersion.id);
    const mappings = this.repo.listMappings(input.baseVersion.id);
    const basePaths = this.storage.rowStorePaths(project.directoryName, input.baseVersion.id);
    if (!existsSync(basePaths.rows)) {
      throw new AppError(409, 'STORAGE_UNAVAILABLE', '基础版本的规范化行存储缺失');
    }
    const versionId = randomUUID();
    let writer: RowStoreWriter | undefined;
    try {
      const temp = this.storage.createDerivedTemp(
        project.directoryName,
        input.sourceBatchPrefix,
        versionId
      );
      writer = new RowStoreWriter(path.join(temp.absolutePath, 'rows.ndjson'));
      const profiler = new VersionProfiler(fields);
      let removed = 0;
      let written = 0;
      let nextRecord = 0;
      const sink = writer;
      iterateRowStore(basePaths.rows, (row) => {
        const result = input.transform(row);
        if (result.removed || !result.row) {
          removed += 1;
          return;
        }
        nextRecord += 1;
        const next: NormalizedRowRecord = { ...result.row, n: nextRecord };
        sink.write(next);
        profiler.addRow(next.r);
        written += 1;
      });
      const stored = writer.finish();
      writeFileSync(
        path.join(temp.absolutePath, 'rows.index.json'),
        JSON.stringify({ interval: stored.interval, rowCount: stored.rowCount, offsets: stored.offsets })
      );
      const profile = profiler.snapshot();
      writeFileSync(path.join(temp.absolutePath, 'profile.json'), JSON.stringify({ fields: profile }));
      this.storage.promoteDerived(project.directoryName, temp.absolutePath, versionId);
      const coverage: Coverage = {
        declaredParts: input.baseVersion.coverage.declaredParts,
        acceptedParts: parts.length,
        missingParts: input.baseVersion.coverage.missingParts,
        scannedRows: written,
        rejectedRows: 0,
        unreadRanges: []
      };

      return withTransaction(this.db, () => {
        if (publication) {
          publication.check();
          const currentProject = this.projects.findById(input.projectId);
          const currentAsset = this.repo.findAsset(input.projectId, input.assetId);
          const currentSource = this.repo.findDataSource(input.projectId, asset.source_id);
          const currentVersion = this.repo.findVersion(input.projectId, input.baseVersion.id);
          if (currentProject?.status !== 'active' || currentProject.directoryName !== project.directoryName ||
              currentAsset?.active_version_id !== input.baseVersion.id || currentAsset.source_id !== asset.source_id ||
              currentSource?.status !== 'enabled' || currentSource.updated_at !== source?.updated_at ||
              currentVersion?.contentHash !== input.baseVersion.contentHash ||
              currentVersion.schemaHash !== input.baseVersion.schemaHash ||
              JSON.stringify(this.repo.listFields(input.assetId)) !== JSON.stringify(fields) ||
              JSON.stringify(this.repo.listParts(input.baseVersion.id)) !== JSON.stringify(parts) ||
              JSON.stringify(this.repo.listMappings(input.baseVersion.id)) !== JSON.stringify(mappings)) {
            throw new AppError(409, 'CLEANING_PLAN_STALE', '清洗来源、版本或字段已变化，请重新预览');
          }
        }
        const versionNumber = this.repo.nextVersionNumber(input.assetId);
        this.repo.insertVersion({
          id: versionId,
          assetId: input.assetId,
          projectId: input.projectId,
          versionNumber,
          parentId: input.baseVersion.id,
          schemaHash: input.baseVersion.schemaHash,
          contentHash: stored.contentHash,
          coverage,
          profile,
          profileCoverage: { fullScan: true, scannedRows: written, rejectedRows: 0 },
          sourceBatchId: input.batchId,
          note: input.note
        });
        this.repo.insertParts(
          parts.map((part) => ({
            id: randomUUID(),
            assetVersionId: versionId,
            projectId: input.projectId,
            ordinal: part.ordinal,
            partitionKey: part.partitionKey,
            sourceName: part.sourceName,
            sourcePath: part.sourcePath,
            sourceRef: part.sourceRef,
            sha256: part.sha256,
            sizeBytes: part.sizeBytes,
            format: part.format,
            encoding: part.encoding,
            delimiter: part.delimiter,
            sheetName: part.sheetName,
            rowCount: part.rowCount,
            acceptedRows: part.acceptedRows,
            rejectedRows: part.rejectedRows
          }))
        );
        this.repo.insertMappings(
          versionId,
          input.projectId,
          mappings.map((mapping) => ({
            id: randomUUID(),
            fieldId: mapping.fieldId,
            sourceColumn: mapping.sourceColumn,
            sourceOrdinal: mapping.sourceOrdinal,
            typeProfile: {}
          }))
        );
        const result = { versionId, versionNumber, rowCount: written, removed, contentHash: stored.contentHash };
        // Recheck sees the candidate's version and parts in this transaction, without making it active.
        // Publish the pointer only after the full receipts and both audit writes.
        publication?.record(result);
        this.repo.setActiveVersion(input.projectId, input.assetId, versionId);
        return result;
      });
    } catch (error) {
      try { writer?.abort(); } catch { /* Keep the original error. */ }
      try { this.storage.removeDerivedTemp(project.directoryName, input.sourceBatchPrefix, versionId); } catch {
        // A locked staging file is harmless. Do not mask the cause.
      }
      try {
        // Do not delete referenced rows if COMMIT succeeded but its acknowledgment was lost,
        // or if a failed connection prevents us from determining whether they are referenced.
        if (!this.repo.findVersion(input.projectId, versionId)) this.storage.removeDerived(project.directoryName, versionId);
      } catch { /* Leave the uncertain candidate for reconciliation. */ }
      throw error;
    }
  }

  /** 异步分块扫描版本行，用于可取消、可显示真实进度的质量检测。 */
  async scanVersionRows(
    projectId: string,
    versionId: string,
    onChunk: (rows: NormalizedRowRecord[]) => void,
    options: { shouldCancel?: () => boolean; chunkBytes?: number } = {}
  ): Promise<{ rowCount: number; cancelled: boolean }> {
    const project = this.project(projectId);
    const version = this.repo.findVersion(projectId, versionId);
    if (!version) {
      throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '资产版本不存在');
    }
    const paths = this.storage.rowStorePaths(project.directoryName, versionId);
    if (!existsSync(paths.rows)) {
      throw new AppError(409, 'STORAGE_UNAVAILABLE', '资产版本的规范化行存储缺失');
    }
    let count = 0;
    for await (const chunk of iterateRowStoreChunks(paths.rows, options.chunkBytes ?? 64 * 1024)) {
      if (options.shouldCancel?.()) {
        return { rowCount: count, cancelled: true };
      }
      onChunk(chunk);
      count += chunk.length;
    }
    return { rowCount: count, cancelled: false };
  }

  /** 逐行扫描版本存储；返回物理分片坐标映射。 */
  iterateVersionRows(
    projectId: string,
    versionId: string,
    onRow: (row: NormalizedRowRecord) => void
  ): { rowCount: number; partsByOrdinal: Map<number, { id: string; ordinal: number; sourceName: string }> } {
    const project = this.project(projectId);
    const version = this.repo.findVersion(projectId, versionId);
    if (!version) {
      throw new AppError(404, 'ASSET_VERSION_NOT_FOUND', '资产版本不存在');
    }
    const parts = this.repo.listParts(versionId);
    const partsByOrdinal = new Map(
      parts.map((part) => [part.ordinal, { id: part.id, ordinal: part.ordinal, sourceName: part.sourceName }])
    );
    const paths = this.storage.rowStorePaths(project.directoryName, versionId);
    if (!existsSync(paths.rows)) {
      throw new AppError(409, 'STORAGE_UNAVAILABLE', '资产版本的规范化行存储缺失');
    }
    let count = 0;
    iterateRowStore(paths.rows, (row) => {
      count += 1;
      onRow(row);
    });
    return { rowCount: count, partsByOrdinal };
  }

  /** Confirm the upload header separately from the normalized mapping. A repeated/empty header
   * can collapse physical columns; it must never allow a whole-row equality claim. */
  quickCheckHeader(projectId:string, sha256:string, format:string, sheetName:string|null):string[]|null {
    const row=this.db.prepare('SELECT header FROM ingest_files WHERE project_id=? AND sha256=? AND format=? AND sheet_name IS ? LIMIT 1').get(projectId,sha256,format,sheetName);
    if(typeof row?.header!=='string')return null;
    const fields:unknown=JSON.parse(row.header);
    return Array.isArray(fields)&&fields.every(f=>typeof f==='string')?fields as string[]:null;
  }

  getVersion(projectId: string, versionId: string) {
    return this.repo.findVersion(projectId, versionId);
  }

  listVersionParts(versionId: string) {
    return this.repo.listParts(versionId);
  }

  listVersionFields(assetId: string) {
    return this.repo.listFields(assetId);
  }

  listVersions(assetId: string) {
    return this.repo.listVersions(assetId);
  }

  assetDirectory(projectId: string): string {
    return this.project(projectId).directoryName;
  }
}
