import type { IsoUtcDateTime, Sha256Hex, UUID } from './ids.js';
import type { DataSourceKind, Coverage, VersionStatus } from './domain.js';

/**
 * T2 数据资产契约。
 * 名称、资产 ID 与物理存储位置相互解耦：
 * - name 是项目内唯一业务名，可修改；
 * - id 是稳定主键；
 * - sourceRef 是内容寻址引用（sha256 + 扩展名），不保存可变绝对路径。
 */

export const DATASOURCE_NAME_MAX_LENGTH = 120;
export const ASSET_NAME_MAX_LENGTH = 120;
export const ASSET_DESCRIPTION_MAX_LENGTH = 500;
export const MAX_BATCH_FILES = 200;
export const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_TOTAL_BYTES = 64 * 1024 * 1024;

export type StoredFormat = 'csv' | 'xlsx';
export type SupportedImportFormat = StoredFormat;
export const SUPPORTED_IMPORT_FORMATS: readonly SupportedImportFormat[] = ['csv', 'xlsx'];
export const UNSUPPORTED_IMPORT_FORMATS = [
  'xls',
  'json',
  'jsonl',
  'parquet',
  'tsv',
  'zip',
  'txt'
] as const;

export type FieldLogicalType =
  | 'string'
  | 'text'
  | 'integer'
  | 'bigint'
  | 'decimal'
  | 'float'
  | 'boolean'
  | 'date'
  | 'time'
  | 'timestamp'
  | 'unknown';

export type RawValueKind = 'value' | 'empty' | 'null' | 'placeholder';

export interface FieldTypeEvidence {
  logicalType: FieldLogicalType;
  matched: number;
  total: number;
  conflicts: number;
  samples: string[];
  reason: string;
}

export interface FieldCandidate {
  logicalType: FieldLogicalType;
  matched: number;
  total: number;
  conflicts: number;
  reason: string;
}

export interface FieldProfile {
  total: number;
  nullCount: number;
  emptyCount: number;
  placeholderCount: number;
  parsedCount: number;
  rejectedCount: number;
  distinctCount: number;
  distinctCapped: boolean;
  numeric: { min: string; max: string; scale: number } | null;
  textLength: { min: number; max: number } | null;
  dateRange: { min: string; max: string } | null;
  topValues: Array<{ value: string; count: number }>;
  candidates: FieldCandidate[];
  samples: string[];
}

export interface DataSourceSummary {
  id: UUID;
  projectId: UUID;
  name: string;
  kind: DataSourceKind;
  scope: string;
  status: 'enabled' | 'disabled';
  assetCount: number;
  createdAt: IsoUtcDateTime;
  updatedAt: IsoUtcDateTime;
}

export interface AssetField {
  id: UUID;
  assetId: UUID;
  stableKey: string;
  name: string;
  ordinal: number;
  logicalType: FieldLogicalType;
  /** 用户确认类型；未人工确认时为 null，界面必须区分推断与确认。 */
  confirmedType: FieldLogicalType | null;
  nullable: boolean;
  evidence: FieldTypeEvidence | null;
}

export interface AssetSummary {
  id: UUID;
  projectId: UUID;
  sourceId: UUID;
  sourceName: string;
  name: string;
  description: string | null;
  activeVersionId: UUID | null;
  versionCount: number;
  fieldCount: number;
  recordCount: number;
  rejectedCount: number;
  completeness: 'complete' | 'incomplete' | 'unknown';
  updatedAt: IsoUtcDateTime;
  createdAt: IsoUtcDateTime;
}

export interface AssetVersionSummary {
  id: UUID;
  assetId: UUID;
  versionNumber: number;
  parentId: UUID | null;
  status: VersionStatus;
  schemaHash: Sha256Hex;
  contentHash: Sha256Hex;
  coverage: Coverage;
  createdAt: IsoUtcDateTime;
  sealedAt: IsoUtcDateTime | null;
  note: string | null;
  sourceBatchId: UUID | null;
}

export interface PhysicalPartSummary {
  id: UUID;
  ordinal: number;
  partitionKey: string | null;
  sourceName: string;
  sourcePath: string | null;
  sourceRef: string;
  sha256: Sha256Hex;
  sizeBytes: number;
  format: StoredFormat;
  encoding: string;
  delimiter: string | null;
  sheetName: string | null;
  rowCount: number;
  acceptedRows: number;
  rejectedRows: number;
  status: 'accepted' | 'quarantined' | 'missing';
}

export interface FieldMappingSummary {
  fieldId: UUID;
  stableKey: string;
  sourceColumn: string;
  sourceOrdinal: number;
}

export interface AssetVersionDetail {
  version: AssetVersionSummary;
  parts: PhysicalPartSummary[];
  mappings: FieldMappingSummary[];
  profile: Record<string, FieldProfile>;
  profileCoverage: { fullScan: boolean; scannedRows: number; rejectedRows: number };
}

export interface AssetDetail extends AssetSummary {
  fields: AssetField[];
  versions: AssetVersionSummary[];
  activeVersion: AssetVersionDetail | null;
}

export interface AssetPreviewPage {
  items: Array<{
    recordNumber: number;
    partOrdinal: number;
    sourceRow: number;
    values: Record<string, string>;
    parseErrors: Record<string, string>;
  }>;
  offset: number;
  limit: number;
  total: number;
  hasMore: boolean;
}

export interface ParseRejectPage {
  items: Array<{
    id: UUID;
    partId: UUID;
    partOrdinal: number;
    sourceRow: number;
    reason: string;
    detail: string;
    rawLine: string;
  }>;
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

/* ----------------------------- 导入批次 ----------------------------- */

export type IngestBatchStatus =
  | 'staging'
  | 'ready'
  | 'committing'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface IngestSheetInfo {
  name: string;
  header: string[];
  rowCount: number;
}

export interface IngestFileSummary {
  id: UUID;
  name: string;
  relativePath: string;
  sizeBytes: number;
  sha256: Sha256Hex;
  format: StoredFormat;
  encoding: string;
  delimiter: string | null;
  /** XLSX 多工作表时，一个文件按工作表拆成多个逻辑来源。 */
  sheetName: string | null;
  sheets: IngestSheetInfo[];
  header: string[];
  rowCount: number;
  duplicateOf: string | null;
  contentConflict: boolean;
  status: 'staged' | 'parsed' | 'duplicate' | 'rejected' | 'imported';
  errorMessage: string | null;
}

export interface IngestGroupField {
  stableKey: string;
  name: string;
  /** 每个物理文件在该字段上的源列名；null 表示该文件缺少此列。 */
  sourceColumns: Record<string, string | null>;
  logicalType: FieldLogicalType;
  nullable: boolean;
  evidence: FieldTypeEvidence | null;
}

export interface IngestGroup {
  id: string;
  tableName: string;
  fileIds: UUID[];
  mode: 'row_parts' | 'field_split';
  confidence: 'high' | 'medium' | 'low';
  completeness: 'complete' | 'incomplete' | 'unknown';
  declaredParts: number | null;
  missingParts: number[];
  header: string[];
  fields: IngestGroupField[];
  issues: Array<{ code: string; message: string; fileId: UUID | null }>;
  duplicateFileIds: UUID[];
  conflictFileIds: UUID[];
  targetAssetId: UUID | null;
  supported: boolean;
}

export interface IngestBatch {
  id: UUID;
  projectId: UUID;
  sourceId: UUID;
  sourceName: string;
  status: IngestBatchStatus;
  request: Record<string, unknown>;
  groups: IngestGroup[];
  files: IngestFileSummary[];
  summary: {
    fileCount: number;
    totalBytes: number;
    groupCount: number;
    importedAssets: number;
    importedRows: number;
    rejectedRows: number;
  };
  errorMessage: string | null;
  createdAt: IsoUtcDateTime;
  updatedAt: IsoUtcDateTime;
  finishedAt: IsoUtcDateTime | null;
}

export interface CreateDataSourceRequest {
  name: string;
  kind?: DataSourceKind;
  scope?: string;
}

export interface UpdateDataSourceRequest {
  name?: string;
  status?: 'enabled' | 'disabled';
}

export interface CreateIngestBatchRequest {
  sourceId: UUID;
}

export interface ConfirmIngestGroupsRequest {
  groups: Array<{
    groupId: string;
    tableName?: string;
    fileIds?: UUID[];
    mode?: 'row_parts' | 'field_split';
    declaredParts?: number | null;
    targetAssetId?: UUID | null;
  }>;
}

export interface CommitIngestRequest {
  groups?: ConfirmIngestGroupsRequest['groups'];
  /** 仅提交指定分组；用于备份恢复时按资产精确重建。 */
  groupIds?: UUID[];
}

export interface UpdateAssetRequest {
  name?: string;
  description?: string | null;
  expectedRevision: number;
}

export interface ConfirmFieldTypeRequest {
  fieldKey: string;
  logicalType: FieldLogicalType;
}

export interface AssetListQuery {
  sourceId?: UUID;
  q?: string;
  limit?: number;
  offset?: number;
}

/* ----------------------------- 数据剖析 ----------------------------- */

export interface AssetProfile {
  assetId: UUID;
  versionId: UUID;
  versionNumber: number;
  recordCount: number;
  fieldCount: number;
  rejectedCount: number;
  partCount: number;
  fullScan: boolean;
  fields: Record<string, FieldProfile>;
  generatedAt: IsoUtcDateTime;
}

export const ASSET_TYPE_LABELS: Record<FieldLogicalType, string> = {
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

export const DATA_SOURCE_KIND_LABELS: Record<DataSourceKind, string> = {
  local_file: '本地文件',
  local_directory: '本地目录',
  sqlite: 'SQLite',
  mysql: 'MySQL',
  postgresql: 'PostgreSQL',
  hdfs: 'HDFS',
  hive: 'Hive',
  other: '其他'
};
