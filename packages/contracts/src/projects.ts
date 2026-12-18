import type { IsoUtcDateTime, Sha256Hex, UUID } from './ids.js';

export type ProjectStatus = 'active' | 'archived';
export type ProjectSort = 'recent' | 'created' | 'name';
export type ProjectListStatus = ProjectStatus | 'all';

/** 项目模板只提供结构化配置元数据，不宣称已经具备执行能力。 */
export interface ProjectTemplate {
  id: string;
  name: string;
  description: string;
  projectType: string;
  templateVersion: number;
  layers: string[];
  customLayersAllowed: boolean;
  config: Record<string, unknown>;
  implementation: 'config-only';
  notes: string;
}

/**
 * T1 项目对象。名称、目录名与 ID 相互解耦：
 * - name 可修改且要求工作区内唯一；
 * - directoryName 创建后不变，不包含用户输入；
 * - id 是稳定主键。
 */
export interface Project {
  id: UUID;
  name: string;
  description: string | null;
  /** 乐观并发版本，创建时为 1，每次内容更新或状态变更递增。 */
  revision: number;
  workspaceId: string;
  status: ProjectStatus;
  templateId: string;
  templateVersion: number;
  projectType: string;
  layers: string[];
  config: Record<string, unknown>;
  /** 相对运行数据根的项目目录名，不包含绝对路径。 */
  directoryName: string;
  createdAt: IsoUtcDateTime;
  updatedAt: IsoUtcDateTime;
  lastOpenedAt: IsoUtcDateTime | null;
  archivedAt: IsoUtcDateTime | null;
  restoredFromBackupId: UUID | null;
}

export interface CreateProjectRequest {
  name: string;
  description?: string;
  templateId?: string;
  /** 仅空白/允许自定义分层的模板使用。 */
  layers?: string[];
}

export interface UpdateProjectRequest {
  name?: string;
  description?: string | null;
  expectedRevision: number;
}

export interface UpdateProjectStatusRequest {
  status: ProjectStatus;
  expectedRevision: number;
}

export interface ProjectListQuery {
  q?: string;
  status?: ProjectListStatus;
  sort?: ProjectSort;
  limit?: number;
  cursor?: string;
}

export interface ProjectBackup {
  id: UUID;
  projectId: UUID;
  fileName: string;
  formatVersion: number;
  projectRevision: number;
  sizeBytes: number;
  sha256: Sha256Hex;
  createdAt: IsoUtcDateTime;
  createdBy: string;
}

export interface ProjectSnapshot {
  name: string;
  description: string | null;
  status: ProjectStatus;
  archivedAt: IsoUtcDateTime | null;
  templateId: string;
  templateVersion: number;
  projectType: string;
  layers: string[];
  config: Record<string, unknown>;
  revision: number;
  createdAt: IsoUtcDateTime;
  updatedAt: IsoUtcDateTime;
}

export interface ProjectBackupAssetPart {
  name: string;
  relativePath: string;
  sheetName: string | null;
  archivePath: string;
  sha256: Sha256Hex;
  ordinal: number;
  partitionKey: string | null;
}

/** 备份中的资产元数据。原始文件随备份携带，派生行可在恢复时重建。 */
export interface ProjectBackupAsset {
  name: string;
  description: string | null;
  sourceName: string;
  fields: Array<{
    stableKey: string;
    name: string;
    logicalType: string;
    ordinal: number;
  }>;
  parts: ProjectBackupAssetPart[];
  recordCount: number;
  rejectedCount: number;
}

export interface ProjectBackupAssets {
  included: true;
  entryCount: number;
  totalBytes: number;
  assets: ProjectBackupAsset[];
}

export interface ProjectBackupManifest {
  formatVersion: number;
  generatedAt: IsoUtcDateTime;
  appVersion: string;
  schemaVersion: number;
  projectId: UUID;
  project: ProjectSnapshot;
  files: Array<{
    path: string;
    sizeBytes: number;
    sha256: Sha256Hex;
  }>;
  /** 跳过的疑似凭据文件数量，不记录文件名。 */
  excludedSensitiveFiles: number;
  /** T2 起可选：数据资产原始文件与元数据。缺失表示该备份不含数据资产。 */
  assets?: ProjectBackupAssets;
}

export interface ProjectRestorePreview {
  formatVersion: number;
  generatedAt: IsoUtcDateTime;
  appVersion: string;
  schemaVersion: number;
  projectName: string;
  templateId: string;
  projectType: string;
  layers: string[];
  fileCount: number;
  totalBytes: number;
  suggestedName: string;
  nameConflict: boolean;
  warnings: string[];
  assetCount?: number;
  metricArtifacts?: import('./metric-artifacts.js').MetricArtifactCounts;
  omittedMetricArtifacts?: import('./metric-artifacts.js').MetricArtifactOmission[];
  wikiPortable?: import('./wiki-portable.js').WikiPortableCounts;
}

export interface ProjectRestoreResult {
  project: Project;
  restoredFiles: number;
  /** 恢复的数据资产数量（备份不含资产时为 0）。 */
  restoredAssets?: number;
  sourceSha256: Sha256Hex;
  wikiPortable?: import('./wiki-portable.js').WikiPortableCounts;
}

export const PROJECT_NAME_MAX_LENGTH = 120;
export const PROJECT_DESCRIPTION_MAX_LENGTH = 1000;
export const PROJECT_MAX_LAYERS = 8;
export const PROJECT_LAYER_MAX_LENGTH = 32;
