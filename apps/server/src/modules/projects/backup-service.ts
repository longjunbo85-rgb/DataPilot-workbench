import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { deflateRawSync } from 'node:zlib';
import AdmZip, { type IZipEntry } from 'adm-zip';
import {
  isIsoUtcDateTime,
  PROJECT_NAME_MAX_LENGTH,
  type Project,
  type ProjectBackup,
  type ProjectBackupScope,
  type WikiPortableSelection,
  type ProjectRestorePreview,
  type ProjectRestoreResult
} from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { withReadTransaction, withTransaction } from '../../db/transaction.js';
import { MODEL_LAB_CONFIG_KEY, SERVER_VERSION } from '../../constants.js';
import type { AuditRepository } from '../audit/repository.js';
import type { TaskEventRepository } from '../tasks/events.js';
import {
  archivedFiles, KNOWLEDGE_PATH, validateDescriptor, validateManifestAssets,
  type BackupManifest, type BackupAssets, type BackupVersion
} from './backup-manifest.js';
import {
  collectKnowledge, validateKnowledge, restoreKnowledge, type KnowledgeSnapshot
} from './knowledge-backup-port.js';
import type { AssetService } from '../assets/service.js';
import {
  collectPublicationHistory, decodeHistory, downloadPublicationHistory, HISTORY_PATH, listPublicationHistory,
  MAX_HISTORY_BYTES, savePublicationHistory, validateHistoryDescriptor
} from './publication-history.js';
import {
  collectEtlHistory, decodeEtlHistory, ETL_HISTORY_PATH, ETL_HISTORY_BYTES,
  readEtlHistory, restoreEtlHistory, validateEtlHistoryDescriptor
} from './etl-history.js';
import {
  collectQualityHistory, decodeQualityHistory, QUALITY_HISTORY_PATH, QUALITY_HISTORY_BYTES,
  readQualityHistory, restoreQualityHistory, validateQualityHistoryDescriptor
} from './quality-history.js';
import {
  collectTrainingHistory, decodeTrainingHistory, TRAINING_HISTORY_PATH, TRAINING_HISTORY_BYTES,
  readTrainingHistory, restoreTrainingHistory, validateTrainingHistoryDescriptor
} from './training-history.js';
import { collectWorkflowHistory, decodeWorkflowHistory, WORKFLOW_HISTORY_PATH, WORKFLOW_HISTORY_BYTES,
  readWorkflowHistory, restoreWorkflowHistory, validateWorkflowHistoryDescriptor } from './workflow-history.js';
import { collectMetricHistory, decodeMetricHistory, METRIC_HISTORY_PATH, METRIC_HISTORY_BYTES,
  readMetricHistory, restoreMetricHistory, validateMetricHistoryDescriptor } from './metric-history.js';
import { artifactDetail, artifactOmissions, collectMetricArtifacts, decodeMetricArtifacts,
  downloadArtifact, planMetricArtifacts, readArtifactIndex, restoreMetricArtifacts,
  type ArtifactCollection } from './metric-artifacts.js';
import { ARTIFACT_PREFIX, RESTORE_TOTAL_BYTES, artifactCounts, artifactDescriptor, artifactLarge,
  decodeOmissions, omissionDescriptor } from './metric-artifact-format.js';
import { collectRuleArchive, decodeRuleArchive, RULE_ARCHIVE_PATH, RULE_ARCHIVE_BYTES,
  readRuleArchive, restoreRuleArchive, validateRuleArchiveDescriptor } from './quality-rule-archive.js';
import { collectDraftArchive, decodeDraftArchive, DRAFT_ARCHIVE_PATH, DRAFT_ARCHIVE_BYTES,
  readDraftArchive, restoreDraftArchive, validateDraftArchiveDescriptor } from './etl-draft-archive.js';
import type { ProjectBackupRepository } from './backup-repository.js';
import { WIKI_PORTABLE_PATH,WIKI_PORTABLE_BYTES,validateWikiPortableDescriptor,decodeWikiPortable,describeWikiPortable,type WikiPortable } from './wiki-portable.js';
import type { WikiPortablePort } from './wiki-portable-journal.js';
import {
  normalizeDescription,
  normalizeLayerList,
  normalizeName
} from './service.js';
import type { ProjectRepository } from './repository.js';
import {
  assertSafeRelativePath,
  isSensitiveFileName,
  type ProjectStorage
} from './storage.js';

const BACKUP_FORMAT_VERSION = 1;
const MAX_BACKUP_BYTES = 20 * 1024 * 1024;
const MAX_BACKUP_BYTES_WITH_ASSETS = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_RESTORE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_RESTORE_TOTAL_BYTES = 30 * 1024 * 1024;
const MAX_RESTORE_TOTAL_BYTES_WITH_ASSETS = 80 * 1024 * 1024;
const MAX_COMPRESSION_RATIO = 200;
const ZIP_METHOD_STORED = 0;
const MAX_BACKUP_ENTRIES = 600;
const MAX_BACKUP_ENTRIES_WITH_ASSETS = 1500;
const MAX_CONFIG_BYTES = 16 * 1024;
const SENSITIVE_KEY_PATTERN = /password|passwd|secret|token|api[_-]?key|credential|private[_-]?key/i;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

import {STUDIO_PATH,STUDIO_MAX,collectStudio,studioDescriptor,decodeStudio,restoreStudio,type StudioPack} from '../../r3-store/portable.js';
interface ParsedBackup {
  studio?:StudioPack;
  manifest: BackupManifest;
  knowledge?: KnowledgeSnapshot;
  wikiPortable?: WikiPortable;
  publicationHistory: ReturnType<typeof decodeHistory>;
  etlHistory: ReturnType<typeof decodeEtlHistory>;
  qualityHistory: ReturnType<typeof decodeQualityHistory>;
  trainingHistory: ReturnType<typeof decodeTrainingHistory>;
  workflowHistory: ReturnType<typeof decodeWorkflowHistory>;
  metricHistory: ReturnType<typeof decodeMetricHistory>;
  metricArtifacts?:ArtifactCollection;
  omittedMetricArtifacts?:ReturnType<typeof decodeOmissions>;
  ruleArchive: ReturnType<typeof decodeRuleArchive>;
  draftArchive: ReturnType<typeof decodeDraftArchive>;
  files: Array<{ path: string; content: Buffer }>;
  assetFiles: Map<string, Buffer>;
  totalBytes: number;
}

/** 资产备份/恢复端口，避免备份模块直接依赖接入实现细节。 */
export interface AssetBackupPort {
  collect(projectId: string): {
    manifest: BackupAssets;
    files: Array<{ archivePath: string; content: Buffer }>;
  };
  restore(
    projectId: string,
    manifest: BackupAssets,
    fileContents: Map<string, Buffer>,
    actorId: string
  ): {
    assets: number; rows: number; rejectedRows: number;
    maps: {assetIds: Map<string, string>; versionIds: Map<string, string>; assets: AssetService};
  };
}

export interface RestoreOptions {
  name?: string;
  idempotencyKey: string;
  actorId: string;
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function invalid(message: string, path = 'backup'): AppError {
  return new AppError(400, 'BACKUP_INVALID', message, {
    details: [{ path, message }]
  });
}

function tooLarge(message: string): AppError {
  return new AppError(413, 'BACKUP_TOO_LARGE', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeConfig(value: unknown, depth = 0): unknown {
  if (depth > 6) {
    return null;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeConfig(item, depth + 1));
  }
  if (isRecord(value)) {
    const result: Record<string, unknown> = Object.create(null);
    for (const [key, item] of Object.entries(value).slice(0, 100)) {
      if (SENSITIVE_KEY_PATTERN.test(key) || [MODEL_LAB_CONFIG_KEY, '__proto__', 'constructor', 'prototype'].includes(key)) {
        continue;
      }
      result[key] = sanitizeConfig(item, depth + 1);
    }
    return result;
  }
  if (typeof value === 'string') {
    const trimmed = value.slice(0, 1000);
    if (/^[A-Za-z]:[\\/]/.test(trimmed) || /^\/(Users|home|root|var|etc|opt|tmp)\//.test(trimmed)) {
      return '[local-path]';
    }
    if (/^[a-z][a-z\d+.-]*:\/\/[^/\s]+@/i.test(trimmed) ||
        /-----BEGIN [^-]*PRIVATE KEY-----|\bBearer\s+\S+|[?&](?:access_token|api_key|password)=/i.test(trimmed)) {
      return '[redacted]';
    }
    return trimmed;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  return null;
}

function sanitizeConfigObject(value: unknown): Record<string, unknown> {
  const sanitized = sanitizeConfig(value);
  if (!isRecord(sanitized)) {
    throw invalid('备份中的项目配置不是对象', 'project.config');
  }
  const serialized = JSON.stringify(sanitized);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_CONFIG_BYTES) {
    throw invalid('备份中的项目配置过大', 'project.config');
  }
  return sanitized;
}

function readZipEntry(entry: IZipEntry, maxBytes: number, label: string): Buffer {
  const size = Number(entry.header.size);
  const compressed = Number(entry.header.compressedSize);
  if (!Number.isInteger(size) || size < 0) {
    throw invalid(`${label} 大小无效`);
  }
  if (size > maxBytes) {
    throw tooLarge(`${label} 超过允许大小`);
  }
  if (size > 0 && (!Number.isInteger(compressed) || compressed <= 0)) {
    throw invalid(`${label} 压缩信息无效`);
  }
  if (size > 0 && size / Math.max(compressed, 1) > MAX_COMPRESSION_RATIO) {
    throw invalid(`${label} 压缩比异常，拒绝解压`);
  }
  let data: Buffer;
  try {
    data = entry.getData();
  } catch (error) {
    throw new AppError(400, 'BACKUP_INVALID', `${label} 无法解压`, { cause: error });
  }
  if (data.byteLength !== size) {
    throw invalid(`${label} 解压后大小与声明不一致`);
  }
  return data;
}

function validateManifest(raw: unknown, currentSchemaVersion: number): BackupManifest {
  if (!isRecord(raw)) {
    throw invalid('备份清单不是 JSON 对象');
  }
  if (raw.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw invalid('备份格式版本不受支持', 'formatVersion');
  }
  if (typeof raw.generatedAt !== 'string' || !isIsoUtcDateTime(raw.generatedAt)) {
    throw invalid('备份生成时间无效', 'generatedAt');
  }
  if (typeof raw.appVersion !== 'string' || raw.appVersion.length === 0) {
    throw invalid('备份应用版本无效', 'appVersion');
  }
  if (
    !Number.isInteger(raw.schemaVersion) ||
    Number(raw.schemaVersion) < 1 ||
    Number(raw.schemaVersion) > currentSchemaVersion
  ) {
    throw invalid('备份数据库版本与当前版本不兼容', 'schemaVersion');
  }
  if (typeof raw.projectId !== 'string' || !UUID_PATTERN.test(raw.projectId)) {
    throw invalid('备份项目标识无效', 'projectId');
  }
  if (!isRecord(raw.project)) {
    throw invalid('备份缺少项目元数据', 'project');
  }
  const project = raw.project;
  if (typeof project.name !== 'string') {
    throw invalid('备份项目名称无效', 'project.name');
  }
  let name: string;
  try {
    name = normalizeName(project.name);
  } catch {
    throw invalid('备份项目名称无效', 'project.name');
  }
  let description: string | null;
  try {
    description = normalizeDescription(
      typeof project.description === 'string' || project.description === null
        ? project.description
        : null
    ) ?? null;
  } catch {
    throw invalid('备份项目描述无效', 'project.description');
  }
  if (
    typeof project.templateId !== 'string' ||
    project.templateId.length === 0 ||
    project.templateId.length > 64
  ) {
    throw invalid('备份模板标识无效', 'project.templateId');
  }
  if (!Number.isInteger(project.templateVersion) || Number(project.templateVersion) < 1) {
    throw invalid('备份模板版本无效', 'project.templateVersion');
  }
  if (
    typeof project.projectType !== 'string' ||
    project.projectType.length === 0 ||
    project.projectType.length > 64
  ) {
    throw invalid('备份项目类型无效', 'project.projectType');
  }
  if (!Array.isArray(project.layers)) {
    throw invalid('备份数据分层无效', 'project.layers');
  }
  let layers: string[];
  try {
    layers = normalizeLayerList(project.layers as string[]);
  } catch {
    throw invalid('备份数据分层无效', 'project.layers');
  }
  if (!Number.isInteger(project.revision) || Number(project.revision) < 1) {
    throw invalid('备份项目版本无效', 'project.revision');
  }
  if (
    typeof project.createdAt !== 'string' ||
    !isIsoUtcDateTime(project.createdAt) ||
    typeof project.updatedAt !== 'string' ||
    !isIsoUtcDateTime(project.updatedAt)
  ) {
    throw invalid('备份项目时间无效', 'project.createdAt');
  }
  if (project.status !== 'active' && project.status !== 'archived') {
    throw invalid('备份项目状态无效', 'project.status');
  }
  if (
    project.archivedAt !== null &&
    project.archivedAt !== undefined &&
    (typeof project.archivedAt !== 'string' || !isIsoUtcDateTime(project.archivedAt))
  ) {
    throw invalid('备份项目归档时间无效', 'project.archivedAt');
  }
  const config = sanitizeConfigObject(project.config ?? {});
  if (!Array.isArray(raw.files)) {
    throw invalid('备份文件清单无效', 'files');
  }
  if (raw.files.length > MAX_BACKUP_ENTRIES) {
    throw tooLarge('备份文件数量超过限制');
  }
  const files: BackupManifest['files'] = [];
  const seen = new Set<string>();
  const portableFolders = new Set<string>();
  for (const item of raw.files) {
    if (!isRecord(item) || typeof item.path !== 'string') {
      throw invalid('备份文件条目无效', 'files');
    }
    const filePath = assertSafeRelativePath(item.path);
    const segments = filePath.normalize('NFC').toLowerCase().split('/');
    const key = segments.join('/');
    if (seen.has(key) || portableFolders.has(key)) {
      throw invalid('备份文件清单包含重复路径或文件与目录冲突', 'files');
    }
    for (let end = 1; end < segments.length; end++) {
      const folder = segments.slice(0, end).join('/');
      if (seen.has(folder)) throw invalid('备份文件与目录冲突', 'files');
      portableFolders.add(folder);
    }
    if (isSensitiveFileName(filePath)) {
      throw invalid('备份包含疑似凭据文件', 'files');
    }
    if (
      !Number.isInteger(item.sizeBytes) ||
      Number(item.sizeBytes) < 0 ||
      Number(item.sizeBytes) > MAX_RESTORE_FILE_BYTES
    ) {
      throw invalid('备份文件大小无效', filePath);
    }
    if (typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) {
      throw invalid('备份文件校验值无效', filePath);
    }
    seen.add(key);
    files.push({
      path: filePath,
      sizeBytes: Number(item.sizeBytes),
      sha256: item.sha256
    });
  }
  if (
    raw.excludedSensitiveFiles !== undefined &&
    (!Number.isInteger(raw.excludedSensitiveFiles) || Number(raw.excludedSensitiveFiles) < 0)
  ) {
    throw invalid('备份排除文件计数无效', 'excludedSensitiveFiles');
  }

  const knowledge = validateDescriptor(raw.knowledge);
  const assets = validateManifestAssets(raw.assets, !!knowledge, raw.projectId);
  const history = validateHistoryDescriptor(raw.history);
  const etlHistory = validateEtlHistoryDescriptor(raw.etlHistory);
  if (etlHistory && (!assets || !knowledge)) throw invalid('ETL 历史必须关联项目的版本清单');
  const qualityHistory = validateQualityHistoryDescriptor(raw.qualityHistory);
  if (qualityHistory && (!assets || !knowledge)) throw invalid('质检历史必须关联项目的版本清单');
  const trainingHistory = validateTrainingHistoryDescriptor(raw.trainingHistory);
  if (trainingHistory && Number(raw.schemaVersion) < 13) throw invalid('实训回执不支持此数据库版本');
  const draftArchive=validateDraftArchiveDescriptor(raw.draftArchive);
  if(draftArchive&&(!assets||!knowledge||Number(raw.schemaVersion)<6))throw invalid('加工草稿归档必须关联版本清单');
  const ruleArchive=validateRuleArchiveDescriptor(raw.ruleArchive);
  if(ruleArchive&&(!assets||!knowledge||Number(raw.schemaVersion)<5))throw invalid('质检规则归档必须关联版本清单');
  const metricArtifacts=artifactDescriptor(raw.metricArtifacts),omissions=omissionDescriptor(raw.omittedMetricArtifacts);
  if(metricArtifacts&&(!assets||!knowledge||Number(raw.schemaVersion)<14||omissions||
    raw.omittedGroupMetrics!==undefined||raw.omittedPairMetrics!==undefined))throw invalid('新指标历史必须关联唯一的封存版本清单');
  if(Number(raw.schemaVersion)<15&&metricArtifacts&&(metricArtifacts.counts.pairDefinitions||metricArtifacts.counts.pairReceipts))
    throw invalid('双表历史的来源 schema 不支持该类型');
  if(Number(raw.schemaVersion)<16&&metricArtifacts?.counts.ratioDefinitions)
    throw invalid('比率历史要求来源 schema v16 或更高版本');
  if(omissions&&Number(raw.schemaVersion)<14)throw invalid('省略的指标证据格式不受支持');
  const metricHistory = validateMetricHistoryDescriptor(raw.metricHistory);
  if (metricHistory && (!assets || !knowledge || Number(raw.schemaVersion)<8)) throw invalid('指标核验历史必须关联有效版本清单');
  let omittedGroupMetrics: BackupManifest['omittedGroupMetrics'];
  if(raw.omittedGroupMetrics!==undefined){
    const o=raw.omittedGroupMetrics;
    if(!isRecord(o)||Object.keys(o).length!==2||!Number.isSafeInteger(o.revisions)||Number(o.revisions)<1||
        Number(o.revisions)>12500||!Number.isSafeInteger(o.receipts)||Number(o.receipts)<0||
        Number(o.receipts)>Number(o.revisions)||Number(raw.schemaVersion)<14)
      throw invalid('省略的分组指标计数无效','omittedGroupMetrics');
    omittedGroupMetrics={revisions:Number(o.revisions),receipts:Number(o.receipts)};
  }
  let omittedPairMetrics: BackupManifest['omittedPairMetrics'];
  if(raw.omittedPairMetrics!==undefined){
    const o=raw.omittedPairMetrics;
    if(!isRecord(o)||Object.keys(o).length!==2||!Number.isSafeInteger(o.definitions)||Number(o.definitions)<1||
      Number(o.definitions)>50||!Number.isSafeInteger(o.receipts)||Number(o.receipts)<0||Number(o.receipts)>250||
      Number(raw.schemaVersion)<15)throw invalid('省略的双表口径计数无效','omittedPairMetrics');
    omittedPairMetrics={definitions:Number(o.definitions),receipts:Number(o.receipts)};
  }
  const workflowHistory = validateWorkflowHistoryDescriptor(raw.workflowHistory);
  if (workflowHistory && Number(raw.schemaVersion) < 12) throw invalid('工作流回执不支持此数据库版本');
  const studio=studioDescriptor(raw.studio);
  if(studio&&(Number(raw.schemaVersion)<23||raw.scope!==undefined||!assets))throw invalid('Studio 模块必须与同包的资产版本清单一同恢复。');
  const wikiPortable=validateWikiPortableDescriptor(raw.wikiPortable);
  if(wikiPortable&&Number(raw.schemaVersion)<18)throw invalid('Wiki 便携证据要求来源 schema v18 或更高版本。','wikiPortable');
  if(raw.scope!==undefined&&raw.scope!=='configuration'&&raw.scope!=='wiki-portable')throw invalid('备份范围无效','scope');
  if(raw.scope!==undefined&&(files.length||assets||knowledge||history||etlHistory||qualityHistory||trainingHistory||workflowHistory||metricHistory||metricArtifacts||ruleArchive||draftArchive))
    throw invalid('配置/资料专用包不得包含业务文件、资产或执行记录','scope');
  if(raw.scope==='configuration'&&wikiPortable)throw invalid('配置备份不装载 Wiki 资料','scope');
  if(raw.scope==='wiki-portable'&&(!wikiPortable||!isRecord(project.config)||Object.keys(project.config).length!==0||description!==null||layers.length||omissions||omittedGroupMetrics||omittedPairMetrics))
    throw invalid('Wiki 资料专用包只能携带选中的文档、备注和引用；不得携带项目配置','scope');
  if (knowledge && (Number(raw.schemaVersion) < 5 || !assets)) {
    throw invalid('包含知识与关系的备份必须提供完整资产清单且来自 schema v5 及以上');
  }

  return {
    formatVersion: BACKUP_FORMAT_VERSION,
    generatedAt: raw.generatedAt,
    ...(raw.scope==='configuration'||raw.scope==='wiki-portable'?{scope:raw.scope}:{}),
    ...(wikiPortable?{wikiPortable}:{}), ...(studio?{studio}:{}),
    appVersion: raw.appVersion,
    schemaVersion: Number(raw.schemaVersion),
    projectId: raw.projectId,
    project: {
      name,
      description,
      status: project.status,
      archivedAt: typeof project.archivedAt === 'string' ? project.archivedAt : null,
      templateId: project.templateId,
      templateVersion: Number(project.templateVersion),
      projectType: project.projectType,
      layers,
      config,
      revision: Number(project.revision),
      createdAt: project.createdAt,
      updatedAt: project.updatedAt
    },
    files,
    excludedSensitiveFiles:
      raw.excludedSensitiveFiles === undefined ? 0 : Number(raw.excludedSensitiveFiles),
    ...(assets ? { assets } : {}),
    ...(knowledge ? { knowledge } : {}),
    ...(history ? { history } : {}),
    ...(etlHistory ? { etlHistory } : {}),
    ...(qualityHistory ? { qualityHistory } : {}),
    ...(trainingHistory ? { trainingHistory } : {}),
    ...(workflowHistory ? { workflowHistory } : {}),
    ...(metricHistory ? { metricHistory } : {}),
    ...(metricArtifacts?{metricArtifacts}:{}),
    ...(omissions?{omittedMetricArtifacts:omissions}:{}),
    ...(omittedGroupMetrics ? { omittedGroupMetrics } : {}),
    ...(omittedPairMetrics ? { omittedPairMetrics } : {}),
    ...(ruleArchive ? { ruleArchive } : {}),
    ...(draftArchive ? { draftArchive } : {})
  };
}

function readKnowledge(data: Buffer, manifest: BackupManifest): KnowledgeSnapshot {
  const descriptor = manifest.knowledge;
  if (!descriptor || data.byteLength !== descriptor.sizeBytes || sha256Hex(data) !== descriptor.sha256) {
    throw invalid('知识与关系文件校验失败', 'knowledge');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    throw invalid('知识与关系文件不是合法 UTF-8 JSON', 'knowledge');
  }
  const versions = new Map<string, string>();
  const evidence = new Map<string, BackupVersion>();
  const fields = new Map<string, ReadonlySet<string>>();
  for (const asset of manifest.assets?.assets ?? []) {
    if (!asset.sourceAssetId || !asset.versions) throw invalid('知识与关系所需的资产版本信息缺失');
    for (const v of asset.versions) {
      versions.set(v.id, asset.sourceAssetId);
      evidence.set(v.id, v);
    }
    fields.set(asset.sourceAssetId, new Set(asset.fields.map(f => f.stableKey)));
  }
  return validateKnowledge(raw, manifest.projectId, versions, fields, evidence);
}

function parseBackup(buffer: Buffer, currentSchemaVersion: number): ParsedBackup {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    throw invalid('备份文件为空');
  }
  if (buffer.byteLength > MAX_BACKUP_BYTES_WITH_ASSETS) {
    throw tooLarge('备份文件超过 64 MiB 限制');
  }

  let entries: IZipEntry[];
  try {
    entries = new AdmZip(buffer).getEntries();
  } catch (error) {
    throw new AppError(400, 'BACKUP_INVALID', '备份不是可识别的 ZIP 文件', { cause: error });
  }
  if (entries.length > MAX_BACKUP_ENTRIES_WITH_ASSETS) {
    throw tooLarge('备份条目数量超过限制');
  }
  if (entries.filter(e => e.entryName === 'manifest.json').length !== 1) {
    throw invalid('备份必须且只能包含一份 manifest.json');
  }

  const manifestEntry = entries.find(
    (entry) => !entry.isDirectory && entry.entryName === 'manifest.json'
  );
  if (!manifestEntry) {
    throw invalid('备份缺少 manifest.json');
  }
  const manifestBuffer = readZipEntry(manifestEntry, MAX_MANIFEST_BYTES, '备份清单');
  let manifestRaw: unknown;
  try {
    manifestRaw = JSON.parse(manifestBuffer.toString('utf8'));
  } catch (error) {
    throw new AppError(400, 'BACKUP_INVALID', '备份清单不是合法 JSON', { cause: error });
  }
  const manifest = validateManifest(manifestRaw, currentSchemaVersion);
  if (!manifest.assets && buffer.byteLength > MAX_BACKUP_BYTES) {
    throw tooLarge('备份文件超过 20 MiB 限制');
  }
  const expected = new Map(manifest.files.map((file) => [file.path, file]));
  const files = new Map<string, Buffer>();
  const assetExpected = new Map<string, { sha256: string }>();
  for (const part of archivedFiles(manifest.assets)) {
    assetExpected.set(part.archivePath, { sha256: part.sha256 });
  }
  let knowledge: KnowledgeSnapshot | undefined;
  let wikiPortable:WikiPortable|undefined,studio:StudioPack|undefined;
  let publicationHistory: ReturnType<typeof decodeHistory> | undefined;
  let etlHistory: ReturnType<typeof decodeEtlHistory> | undefined;
  let qualityHistory: ReturnType<typeof decodeQualityHistory> | undefined;
  let trainingHistory: ReturnType<typeof decodeTrainingHistory> | undefined;
  let workflowHistory: ReturnType<typeof decodeWorkflowHistory> | undefined;
  let metricHistory: ReturnType<typeof decodeMetricHistory> | undefined;
  let ruleArchive: ReturnType<typeof decodeRuleArchive> | undefined;
  let draftArchive: ReturnType<typeof decodeDraftArchive> | undefined;
  const assetFiles = new Map<string, Buffer>();
  let totalBytes = 0;
  let assetBytes = 0;
  const maxEntries = manifest.assets ? MAX_BACKUP_ENTRIES_WITH_ASSETS : MAX_BACKUP_ENTRIES;

  if (entries.length > maxEntries) {
    throw tooLarge('备份条目数量超过限制');
  }

  const artifactEntries=new Map<string,IZipEntry>();
  if(manifest.studio||manifest.metricArtifacts||manifest.omittedMetricArtifacts||manifest.wikiPortable){
    const size=entries.reduce((n,e)=>n+Number(e.header.size),0);
    if(!Number.isSafeInteger(size)||size>RESTORE_TOTAL_BYTES)throw tooLarge('备份全部内容展开后超过 80 MiB');
    for(const e of entries)if(e.entryName.startsWith(ARTIFACT_PREFIX)){
      if(e.isDirectory||artifactEntries.has(e.entryName))throw invalid('指标历史文件重复或包含目录');
      artifactEntries.set(e.entryName,e);
    }
  }
  const readArtifactEntry=(name:string,bytes:number)=>{
    const e=artifactEntries.get(name);
    if(!e)throw invalid('缺少原定义、回执或指标证据索引',name);
    const data=readZipEntry(e,bytes,'指标历史 '+name);
    artifactEntries.delete(name);
    return data;
  };
  const metricArtifacts=manifest.metricArtifacts?decodeMetricArtifacts(manifest.metricArtifacts,manifest.projectId,manifest.assets,readArtifactEntry):undefined;
  const omitted=manifest.omittedMetricArtifacts;
  const omittedMetricArtifacts=omitted?decodeOmissions(readArtifactEntry(omitted.path,omitted.sizeBytes),omitted):undefined;
  if(manifest.schemaVersion<16&&omittedMetricArtifacts?.some(x=>x.kind==='ratio'))
    throw invalid('比率省略清单要求来源 schema v16 或更高版本');
  if(artifactEntries.size)throw invalid('备份包含未声明的指标历史文件');
  for (const entry of entries) {
    if (entry.entryName === 'manifest.json' || entry.isDirectory || (entry.entryName.startsWith(ARTIFACT_PREFIX)&&(metricArtifacts||omitted))) {
      continue;
    }
    const entryName = entry.entryName;
    if (entryName.includes('\0') || entryName.includes('\\')) {
      throw invalid('备份包含非法路径分隔符');
    }
    if(entryName===STUDIO_PATH){
      if(!manifest.studio||studio)throw invalid('Studio 附件重复或未声明。');
      studio=decodeStudio(readZipEntry(entry,STUDIO_MAX,'Studio 历史'),manifest.studio,manifest.projectId); continue;
    }
    if(entryName===WIKI_PORTABLE_PATH){
      if(!manifest.wikiPortable||wikiPortable)throw invalid('Wiki 便携附件重复或未在清单中声明','wikiPortable');
      wikiPortable=decodeWikiPortable(readZipEntry(entry,WIKI_PORTABLE_BYTES,'Wiki 便携附件'),manifest.wikiPortable,manifest.projectId);
      continue;
    }
    if(entryName===DRAFT_ARCHIVE_PATH){
      if(!manifest.draftArchive||draftArchive)throw invalid('加工草稿归档重复或未声明');
      draftArchive=decodeDraftArchive(readZipEntry(entry,DRAFT_ARCHIVE_BYTES,'加工草稿归档'),manifest.draftArchive,manifest.projectId,manifest.assets);
      continue;
    }
    if(entryName===RULE_ARCHIVE_PATH){
      if(!manifest.ruleArchive||ruleArchive)throw invalid('质检规则归档重复或未声明');
      ruleArchive=decodeRuleArchive(readZipEntry(entry,RULE_ARCHIVE_BYTES,'质检规则归档'),manifest.ruleArchive,manifest.projectId,manifest.assets);
      continue;
    }
    if (entryName === METRIC_HISTORY_PATH) {
      if (!manifest.metricHistory || metricHistory) throw invalid('指标核验历史重复或未声明');
      metricHistory=decodeMetricHistory(readZipEntry(entry,METRIC_HISTORY_BYTES,'指标核验历史'),manifest.metricHistory,manifest.projectId,manifest.assets);
      continue;
    }
    if (entryName === WORKFLOW_HISTORY_PATH) {
      if (!manifest.workflowHistory || workflowHistory) throw invalid('工作流回执重复或未在清单中声明');
      workflowHistory=decodeWorkflowHistory(readZipEntry(entry,WORKFLOW_HISTORY_BYTES,'工作流回执'),manifest.workflowHistory);
      continue;
    }
    if (entryName === TRAINING_HISTORY_PATH) {
      if (!manifest.trainingHistory || trainingHistory) throw invalid('实训回执重复或未在清单中声明');
      trainingHistory=decodeTrainingHistory(readZipEntry(entry,TRAINING_HISTORY_BYTES,'实训回执'),manifest.trainingHistory);
      continue;
    }
    if (entryName === QUALITY_HISTORY_PATH) {
      if (!manifest.qualityHistory || qualityHistory) throw invalid('质检历史重复或未在清单中声明');
      qualityHistory=decodeQualityHistory(readZipEntry(entry,QUALITY_HISTORY_BYTES,'质检历史'),manifest.qualityHistory,manifest.assets);
      continue;
    }
    if (entryName === ETL_HISTORY_PATH) {
      if (!manifest.etlHistory || etlHistory) throw invalid('ETL 历史重复或未在清单中声明');
      etlHistory=decodeEtlHistory(readZipEntry(entry,ETL_HISTORY_BYTES,'ETL 历史'),manifest.etlHistory,manifest.assets);
      continue;
    }
    if (entryName === HISTORY_PATH) {
      if (!manifest.history || publicationHistory) throw invalid('历史指标归档重复或未在清单中声明');
      publicationHistory = decodeHistory(readZipEntry(entry,MAX_HISTORY_BYTES,'历史指标归档'),manifest.history);
      continue;
    }
    if (entryName === KNOWLEDGE_PATH) {
      if (!manifest.knowledge || knowledge) throw invalid('知识与关系文件重复或未在备份清单中声明');
      knowledge = readKnowledge(readZipEntry(entry, MAX_RESTORE_FILE_BYTES, '知识与关系'), manifest);
      continue;
    }
    if (entryName.startsWith('assets/')) {
      const expectedPart = assetExpected.get(entryName);
      if (!expectedPart) {
        throw invalid('备份包含资产清单外文件', entryName);
      }
      if (assetFiles.has(entryName)) {
        throw invalid('备份包含重复资产文件', entryName);
      }
      const data = readZipEntry(entry, MAX_RESTORE_FILE_BYTES, `资产文件 ${entryName}`);
      assetBytes += data.byteLength;
      if (assetBytes > MAX_RESTORE_TOTAL_BYTES_WITH_ASSETS) {
        throw tooLarge('备份资产文件解压后总大小超过 80 MiB 限制');
      }
      if (sha256Hex(data) !== expectedPart.sha256) {
        throw invalid('备份资产文件校验失败', entryName);
      }
      assetFiles.set(entryName, data);
      continue;
    }
    if (!entryName.startsWith('files/')) {
      throw invalid('备份包含清单外条目');
    }
    const path = assertSafeRelativePath(entryName.slice('files/'.length));
    if (isSensitiveFileName(path)) {
      throw invalid('备份包含疑似凭据文件');
    }
    if (files.has(path)) {
      throw invalid('备份包含重复文件', path);
    }
    const expectedFile = expected.get(path);
    if (!expectedFile) {
      throw invalid('备份包含清单外文件', path);
    }
    const data = readZipEntry(entry, MAX_RESTORE_FILE_BYTES, `备份文件 ${path}`);
    totalBytes += data.byteLength;
    if (totalBytes > MAX_RESTORE_TOTAL_BYTES) {
      throw tooLarge('备份解压后总大小超过 30 MiB 限制');
    }
    if (
      data.byteLength !== expectedFile.sizeBytes ||
      sha256Hex(data) !== expectedFile.sha256
    ) {
      throw invalid('备份文件校验失败', path);
    }
    files.set(path, data);
  }

  if (files.size !== expected.size) {
    throw invalid('备份文件缺失或数量不一致', 'files');
  }
  if (assetFiles.size !== assetExpected.size) {
    throw invalid('备份资产文件缺失或数量不一致', 'assets');
  }

  if(manifest.studio&&!studio)throw invalid('缺少 Studio 对象历史。');
  if(manifest.wikiPortable&&!wikiPortable)throw invalid('备份缺少 Wiki 便携附件','wikiPortable');
  if (manifest.knowledge && !knowledge) throw invalid('备份缺少知识与关系文件');
  if (manifest.history && !publicationHistory) throw invalid('备份缺少历史指标归档');
  if (manifest.etlHistory && !etlHistory) throw invalid('备份缺少 ETL 历史');
  if (manifest.qualityHistory && !qualityHistory) throw invalid('备份缺少质检历史');
  if (manifest.trainingHistory && !trainingHistory) throw invalid('备份缺少实训回执');
  if (manifest.draftArchive && !draftArchive) throw invalid('备份缺少加工草稿归档');
  if (manifest.ruleArchive && !ruleArchive) throw invalid('备份缺少质检规则归档');
  if (manifest.metricHistory && !metricHistory) throw invalid('备份缺少指标核验历史');
  if (manifest.workflowHistory && !workflowHistory) throw invalid('备份缺少工作流回执');
  if (manifest.assets && assetBytes !== manifest.assets.totalBytes) {
    throw invalid('资产解压大小与清单不一致');
  }
  // 内容寻址去重后，同一文件仍可能被多个版本引用。限制实际重放量，不能只看 ZIP 体积。
  let replayBytes = 0;
  for (const part of archivedFiles(manifest.assets)) {
    replayBytes += assetFiles.get(part.archivePath)?.byteLength ?? 0;
    if (replayBytes > 160 * 1024 * 1024) throw tooLarge('重建资产版本需重放超过 160 MiB 的内容');
  }

  return {
    manifest, knowledge, wikiPortable, studio, publicationHistory: publicationHistory ?? [], etlHistory: etlHistory ?? [],
    qualityHistory: qualityHistory ?? [],
    trainingHistory: trainingHistory ?? [],
    workflowHistory: workflowHistory ?? [],
    metricHistory: metricHistory ?? [],
    metricArtifacts,omittedMetricArtifacts,
    ruleArchive: ruleArchive ?? [],
    draftArchive: draftArchive ?? [],
    files: manifest.files.map((file) => ({
      path: file.path,
      content: files.get(file.path) as Buffer
    })),
    assetFiles,
    totalBytes: totalBytes + assetBytes + (manifest.studio?.sizeBytes??0) + (manifest.wikiPortable?.sizeBytes ?? 0) + (manifest.knowledge?.sizeBytes ?? 0) + (manifest.history?.sizeBytes ?? 0) + (manifest.etlHistory?.sizeBytes ?? 0) + (manifest.qualityHistory?.sizeBytes ?? 0) + (manifest.trainingHistory?.sizeBytes ?? 0) + (manifest.workflowHistory?.sizeBytes ?? 0) + (manifest.metricHistory?.sizeBytes ?? 0) + (manifest.ruleArchive?.sizeBytes ?? 0) + (manifest.draftArchive?.sizeBytes ?? 0) + (manifest.metricArtifacts?.sizeBytes??0) + (manifest.metricArtifacts?.totalBytes??0) + (omitted?.sizeBytes??0)
  };
}

export class ProjectBackupService {
  constructor(
    private readonly repo: ProjectRepository,
    private readonly backups: ProjectBackupRepository,
    private readonly storage: ProjectStorage,
    private readonly events: TaskEventRepository,
    private readonly audit: AuditRepository,
    private readonly db: DatabaseSync,
    private readonly workspaceId: string,
    private readonly assetPort: AssetBackupPort | null = null,
    private readonly wikiPort: WikiPortablePort | null = null
  ) {}

  list(projectId: string): ProjectBackup[] {
    this.getProject(projectId);
    return this.backups.list(projectId);
  }

  /** Local CLI only. Read a verified cold snapshot without copying its live state or writing into it. */
  exportColdData(projectId:string):Buffer {
    if (this.currentSchemaVersion()<5 || !this.assetPort) throw invalid('版本不支持冷备份的数据迁移');
    return this.buildArchive(projectId,'project',true).buffer;
  }

  private artifactSource(projectId:string) {
    const project=this.getProject(projectId);
    return {db:this.db,storage:this.storage,p:project.id,dir:project.directoryName};
  }

  preflight(projectId:string) {
    return withReadTransaction(this.db,()=>{
      const src=this.artifactSource(projectId),a=this.assetPort?.collect(projectId).manifest,scan=this.storage.estimateFiles(src.dir);
      return planMetricArtifacts(src,this.currentSchemaVersion(),(a?.totalBytes??0)+scan.bytes,(a?.entryCount??0)+scan.count).preflight;
    });
  }

  listMetricArtifacts(projectId:string) {
    return withReadTransaction(this.db,()=>readArtifactIndex(this.artifactSource(projectId)));
  }
  metricArtifact(projectId:string,id:string) {
    return withReadTransaction(this.db,()=>artifactDetail(this.artifactSource(projectId),id));
  }
  downloadMetricArtifact(projectId:string,id:string,receiptId?:string) {
    return withReadTransaction(this.db,()=>downloadArtifact(this.artifactSource(projectId),id,receiptId));
  }

  private buildArchive(projectId:string,scope:ProjectBackupScope,coldDataOnly=false,wiki?:WikiPortableSelection) {
    const wikiOnly=scope==='wiki-portable';
    if(wikiOnly&&!wiki)throw invalid('资料专用包须至少选择一个确切版本或已保存的备注','wiki');
    if(wiki&&(!this.wikiPort||scope==='configuration'||coldDataOnly))throw invalid('当前备份范围不支持携带 Wiki 资料','wiki');
    const includeAssets=scope!=='configuration'&&!wikiOnly,complete=scope==='project';
    // One transaction holds asset versions, knowledge, definitions, audit and receipt metadata.
    const {project,schemaVersion,collectedAssets,knowledge,history,etlHistory,qualityHistory,trainingHistory,
      workflowHistory,metricHistory,ruleArchive,draftArchive,metricArtifacts,omissions,wikiPortable,studio}=withReadTransaction(this.db,()=>{
      const src=this.artifactSource(projectId),project=this.getProject(projectId),schemaVersion=this.currentSchemaVersion();
      const collectedAssets=includeAssets?this.assetPort?.collect(projectId):undefined;
      const manifest=collectedAssets?.manifest,scan=coldDataOnly||!includeAssets?{bytes:0,count:0}:this.storage.estimateFiles(src.dir);
      const plan=planMetricArtifacts(src,schemaVersion,(manifest?.totalBytes??0)+scan.bytes,(manifest?.entryCount??0)+scan.count);
      const metricArtifacts=complete?collectMetricArtifacts(src,manifest,plan):null;
      const omissions=complete||!includeAssets?null:artifactOmissions(plan);
      const wikiPortable=wiki?this.wikiPort?.capture(projectId,wiki):undefined;
      const knowledge=includeAssets&&schemaVersion>=5&&collectedAssets
        ? Buffer.from(JSON.stringify(coldDataOnly?{events:[],relationships:[]}:collectKnowledge(this.db,projectId)),'utf8'):null;
      const history=includeAssets?collectPublicationHistory(this.db,this.storage,projectId,src.dir,schemaVersion):null;
      const etlHistory=includeAssets?collectEtlHistory(this.db,this.storage,projectId,src.dir,schemaVersion,manifest):null;
      const qualityHistory=includeAssets?collectQualityHistory(this.db,this.storage,projectId,src.dir,schemaVersion,manifest):null;
      const trainingHistory=includeAssets?collectTrainingHistory(this.db,this.storage,projectId,src.dir,schemaVersion):null;
      const workflowHistory=includeAssets?collectWorkflowHistory(this.db,this.storage,projectId,src.dir,schemaVersion):null;
      const metricHistory=includeAssets?collectMetricHistory(this.db,this.storage,projectId,src.dir,schemaVersion,manifest):null;
      const ruleArchive=includeAssets?collectRuleArchive(this.db,this.storage,projectId,src.dir,schemaVersion,manifest):null;
      const draftArchive=includeAssets?collectDraftArchive(this.db,this.storage,projectId,src.dir,schemaVersion,manifest):null;
      return {project,schemaVersion,collectedAssets,knowledge,history,etlHistory,qualityHistory,trainingHistory,workflowHistory,
        metricHistory,ruleArchive,draftArchive,metricArtifacts,omissions,wikiPortable,studio:complete&&includeAssets&&!coldDataOnly&&schemaVersion>=23&&collectedAssets?collectStudio(this.db,projectId):undefined};
    });
    const scan=includeAssets&&!coldDataOnly?this.storage.scanFiles(project.directoryName):{files:[],excludedSensitiveFiles:0};
    if (knowledge && knowledge.byteLength > MAX_RESTORE_FILE_BYTES) {
      throw tooLarge('知识与关系历史超过 10 MiB，已拒绝生成不完整备份');
    }
    const manifest: BackupManifest = {
      formatVersion: BACKUP_FORMAT_VERSION,
      generatedAt: new Date().toISOString(),
      ...(scope==='configuration'||wikiOnly?{scope}:{}),
      ...(wikiPortable?{wikiPortable:wikiPortable.descriptor}:{}), ...(studio?{studio:studio.descriptor}:{}),
      appVersion: SERVER_VERSION,
      schemaVersion,
      projectId: project.id,
      project: {
        name: project.name,
        description: wikiOnly?null:project.description,
        status: wikiOnly?'active':project.status,
        archivedAt: wikiOnly?null:project.archivedAt,
        templateId: wikiOnly?'blank':project.templateId,
        templateVersion: wikiOnly?1:project.templateVersion,
        projectType: wikiOnly?'general':project.projectType,
        layers: wikiOnly?[]:project.layers,
        config: coldDataOnly||wikiOnly?{}:sanitizeConfigObject(project.config),
        revision: project.revision,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt
      },
      files: scan.files.map((file) => ({
        path: file.path,
        sizeBytes: file.sizeBytes,
        sha256: file.sha256
      })),
      excludedSensitiveFiles: scan.excludedSensitiveFiles,
      ...(collectedAssets ? { assets: collectedAssets.manifest } : {}),
      ...(history ? { history: history.descriptor } : {}),
      ...(etlHistory ? { etlHistory: etlHistory.descriptor } : {}),
      ...(qualityHistory ? { qualityHistory: qualityHistory.descriptor } : {}),
      ...(trainingHistory ? { trainingHistory: trainingHistory.descriptor } : {}),
      ...(workflowHistory ? { workflowHistory: workflowHistory.descriptor } : {}),
      ...(metricHistory ? { metricHistory: metricHistory.descriptor } : {}),
      ...(metricArtifacts?{metricArtifacts:metricArtifacts.descriptor}:{}),
      ...(omissions?{omittedMetricArtifacts:omissions.descriptor}:{}),
      ...(ruleArchive ? { ruleArchive: ruleArchive.descriptor } : {}),
      ...(draftArchive ? { draftArchive: draftArchive.descriptor } : {}),
      ...(knowledge ? { knowledge: {
        formatVersion: 1, path: KNOWLEDGE_PATH, sizeBytes: knowledge.byteLength, sha256: sha256Hex(knowledge)
      } } : {})
    };

    const zip = new AdmZip();
    let bytesToUnpack=0;
    function add(name:string,content:Buffer){

      bytesToUnpack+=content.byteLength;
      if((studio||metricArtifacts||omissions||wikiPortable)&&bytesToUnpack>RESTORE_TOTAL_BYTES){
        if(metricArtifacts)artifactLarge('全量备份展开后超过 80 MiB');
        throw tooLarge('精简备份展开后仍超过 80 MiB');
      }
      const entry=zip.addFile(name,content);
      // Measure our own payload with the same DEFLATE default as the ZIP library.
      // Choose STORED before the first serialization; the read-side budget still applies.
      if(content.length>0&&content.length/Math.max(deflateRawSync(content).length,1)>MAX_COMPRESSION_RATIO*0.95)
        entry.header.method=ZIP_METHOD_STORED;
    }
    const manifestBuffer = Buffer.from(JSON.stringify(manifest), 'utf8');
    if (manifestBuffer.byteLength > MAX_MANIFEST_BYTES) throw tooLarge('项目备份清单超过 1 MiB');
    add('manifest.json',manifestBuffer);
    if(wikiPortable)add(WIKI_PORTABLE_PATH,wikiPortable.bytes);
    if(studio)add(STUDIO_PATH,studio.bytes);
    if (knowledge) add(KNOWLEDGE_PATH, knowledge);
    if (history) add(HISTORY_PATH,history.data);
    if (etlHistory) add(ETL_HISTORY_PATH,etlHistory.bytes);
    if (qualityHistory) add(QUALITY_HISTORY_PATH,qualityHistory.bytes);
    if (trainingHistory) add(TRAINING_HISTORY_PATH,trainingHistory.bytes);
    if (workflowHistory) add(WORKFLOW_HISTORY_PATH,workflowHistory.bytes);
    if (metricHistory) add(METRIC_HISTORY_PATH,metricHistory.bytes);
    for(const f of metricArtifacts?.files??[])add(f.name,f.bytes);
    if(omissions)add(omissions.descriptor.path,omissions.bytes);
    if (ruleArchive) add(RULE_ARCHIVE_PATH,ruleArchive.bytes);
    if (draftArchive) add(DRAFT_ARCHIVE_PATH,draftArchive.bytes);
    for (const file of scan.files) {
      add(`files/${file.path}`, file.content);
    }
    for (const assetFile of collectedAssets?.files ?? []) {
      add(assetFile.archivePath, assetFile.content);
    }
    const buffer=zip.toBuffer();
    const maxBytes = collectedAssets ? MAX_BACKUP_BYTES_WITH_ASSETS : MAX_BACKUP_BYTES;
    if (buffer.byteLength > maxBytes) {
      if(metricArtifacts)artifactLarge('完整 ZIP 超过 64 MiB');
      throw tooLarge(
        collectedAssets
          ? `生成的备份超过 64 MiB 限制（含数据资产原始文件 ${collectedAssets.files.length} 个）`
          : '生成的备份超过 20 MiB 限制'
      );
    }
    // 写入文件和登记备份前使用实际的恢复校验器检查，避免交付无法读取的 ZIP。
    parseBackup(buffer, schemaVersion);
    return {buffer,manifest,project};
  }

  create(projectId:string,actorId:string,scope:ProjectBackupScope='project',wiki?:WikiPortableSelection):ProjectBackup {
    const {buffer,manifest,project}=this.buildArchive(projectId,scope,false,wiki);
    const backupId = randomUUID();
    const fileName = this.storage.backupFileName(backupId);
    const filePath = this.storage.backupFilePath(projectId, fileName);
    const tempPath = `${filePath}.tmp-${randomUUID()}`;
    try {
      writeFileSync(tempPath, buffer, { flag: 'wx' });
      renameSync(tempPath, filePath);
    } catch (error) {
      try { rmSync(tempPath, { force: true }); } catch { /* preserve failure */ }
      const diskFull = (error as NodeJS.ErrnoException).code === 'ENOSPC';
      throw new AppError(diskFull ? 507 : 500, 'STORAGE_UNAVAILABLE',
        diskFull ? '磁盘空间不足，备份未登记。释放空间后可重新创建。' : '备份写入失败，未登记备份。',
        { cause: error });
    }

    const backup: ProjectBackup = {
      id: backupId,
      projectId,
      fileName,
      formatVersion: BACKUP_FORMAT_VERSION,
      projectRevision: project.revision,
      sizeBytes: buffer.byteLength,
      sha256: sha256Hex(buffer),
      createdAt: manifest.generatedAt,
      createdBy: actorId
    };

    try {
      withTransaction(this.db, () => {
        this.backups.insert(backup);
        this.audit.append({
          projectId,
          actorId,
          subject: backupId,
          action: 'project.backup.create',
          outcome: 'success',
          safeMetadata: {
            backupId,
            sizeBytes: backup.sizeBytes,
            fileCount: manifest.files.length,
            projectRevision: project.revision,
            excludedSensitiveFiles: manifest.excludedSensitiveFiles
          }
        });
        this.events.append({
          projectId,
          taskId: null,
          type: 'project.backup.created',
          safePayload: {
            backupId,
            sizeBytes: backup.sizeBytes,
            fileCount: manifest.files.length,
            revision: project.revision
          }
        });
      });
    } catch (error) {
      try {
        rmSync(filePath, { force: true });
      } catch {
        // 保留原始错误。
      }
      throw error;
    }

    return backup;
  }

  download(projectId: string, backupId: string): { backup: ProjectBackup; filePath: string } {
    this.getProject(projectId);
    const backup = this.backups.findById(projectId, backupId);
    if (!backup) {
      throw new AppError(404, 'BACKUP_NOT_FOUND', '项目备份不存在');
    }
    const filePath = this.storage.backupFilePath(projectId, backup.fileName);
    if (!existsSync(filePath)) {
      throw new AppError(404, 'BACKUP_FILE_MISSING', '项目备份文件缺失');
    }
    return { backup, filePath };
  }

  preview(buffer: Buffer, nameOverride?: string): ProjectRestorePreview {
    const parsed = parseBackup(buffer, this.currentSchemaVersion());
    let requestedName: string;
    if (nameOverride !== undefined) {
      requestedName = normalizeName(nameOverride);
    } else {
      requestedName = parsed.manifest.project.name;
    }
    const nameConflict = this.repo.findByName(this.workspaceId, requestedName) !== null;
    const suggestedName = nameConflict ? this.uniqueName(requestedName) : requestedName;
    const sd=parsed.manifest.studio;
    const warnings: string[] = [sd?'包含 Studio 对象 '+sd.objects+' 个、'+sd.revisions+' 个版本、'+sd.references+' 条引用；运行和定稿保留快照，草稿、外部服务与凭据不导入。':'旧版或精简备份：未包含 Studio 对象、画布、分析及定稿报告。'];
    if (parsed.manifest.excludedSensitiveFiles > 0) {
      warnings.push(`备份创建时排除了 ${parsed.manifest.excludedSensitiveFiles} 个疑似凭据文件`);
    }
    if (parsed.manifest.schemaVersion < this.currentSchemaVersion()) {
      warnings.push(
        `备份来自 schema v${parsed.manifest.schemaVersion}，当前为 v${this.currentSchemaVersion()}`
      );
    }
    if (nameConflict) {
      warnings.push('项目名称已存在，恢复时将使用建议名称');
    }
    const localSources=parsed.manifest.assets?.localSources;
    if(localSources?.items.length){
      const kept=localSources.items.filter(s=>!s.fallback).length;
      warnings.push('将重建 '+kept+' 个本地数据源标签与启停状态；'+(localSources.items.length-kept)+
        ' 个来源仅作为停用的文件占位。路径、凭据和连接不会恢复。');
    }
    const assetCount = parsed.manifest.assets?.assets.length ?? 0;
    if (assetCount > 0) {
      warnings.push(
        `备份包含 ${assetCount} 个数据资产、${parsed.manifest.assets?.entryCount ?? 0} 个资产文件；恢复时将重建并校验数据`
      );
    }

    warnings.push('本机模型预演设置与模拟回执不会随备份恢复。');
    const wikiPortable=describeWikiPortable(parsed.wikiPortable);
    if(wikiPortable)warnings.push('仅恢复明确选择的 '+wikiPortable.documents+' 份资料 / '+wikiPortable.docVersions+' 个版本、'+
      wikiPortable.notePages+' 个 Wiki 备注和 '+wikiPortable.metricLinks+' 条只读引用（'+wikiPortable.missingDocumentLinks+
      ' 条缺原文）。资料进入新项目的只读历史；不会恢复旧授权、认定口径或按同名替补。');
    else warnings.push('本地文档库、历史版本及指标段落关联不随项目备份恢复，请使用保留的文档原件。');
    const omittedPairMetrics=parsed.manifest.omittedPairMetrics;
    if(omittedPairMetrics) warnings.push('此包不包含已存的 '+omittedPairMetrics.definitions+' 个双表口径和 '+
      omittedPairMetrics.receipts+' 份双表复算回执。请在原工作区单独下载留档。');
    const omittedGroupMetrics=parsed.manifest.omittedGroupMetrics;
    if(omittedGroupMetrics) warnings.push('此包不包含单表分组指标的 '+omittedGroupMetrics.revisions+' 个定义版本和 '+
      omittedGroupMetrics.receipts+' 份复算回执。需要留档时请在原工作区单独下载。');

    if(parsed.omittedMetricArtifacts?.length)warnings.push('此包明确省略 '+parsed.omittedMetricArtifacts.length+
      ' 个单、双表定义版本及相应回执，本版不支持分卷；仍可在来源项目逐份下载。');
    if(parsed.metricArtifacts)warnings.push('单、双表历史只读导入，不恢复复算资格、当前签认或发布。SHA-256 仅检查内容一致性。');
    if(parsed.manifest.metricArtifacts?.counts.ratioDefinitions)
      warnings.push('双表回款率仅保留原始定义与历史回执，不能从历史直接建草稿。须在新项目重新签认字段、关系和口径后另建定义。');
    const omittedRatios=parsed.omittedMetricArtifacts?.filter(x=>x.kind==='ratio');
    if(omittedRatios?.length)warnings.push('其中省略双表回款率 '+omittedRatios.length+' 个定义、'+
      omittedRatios.reduce((n,x)=>n+x.receiptIds.length,0)+' 份回执。');
    if (parsed.manifest.scope === 'configuration') {
      warnings.push('此包只恢复项目配置，不含项目文件、数据资产或历史。');
    } else if(parsed.manifest.scope==='wiki-portable'){
      warnings.push('独立资料包不含原项目配置、数据资产、业务计算回执或执行资格。');
    } else {
      warnings.push('此项目备份不包含质检批次、ETL 执行历史、当前指标签认、助手授权、工作流执行和实训进度。');
      if(parsed.draftArchive.length)warnings.push('将恢复 '+parsed.draftArchive.length+' 份加工设计摘要；不带筛选值，不会复活或执行旧任务。');
      if(parsed.ruleArchive.length){
        const limited=parsed.ruleArchive.filter(r=>r.original.args===null).length;
        warnings.push('将恢复 '+parsed.ruleArchive.length+' 个只读质检规则版本（'+limited+' 个不带参数），不会启用规则或自动执行。');
      }
      if (parsed.metricHistory.length) {
        warnings.push('将恢复 '+parsed.metricHistory.length+' 份指标核验摘要，不恢复指标运行、旧签认或发布。');
      }
      if (parsed.workflowHistory.length) {
        warnings.push('将恢复 '+parsed.workflowHistory.length+' 份本机工作流完成回执，仅供查阅，不会恢复运行、旧指标签认或调度。');
      }
      if (parsed.trainingHistory.length) {
        warnings.push('将恢复 '+parsed.trainingHistory.length+' 份只读实训完成回执，不包含答题内容、未完成进度或历史授权。');
      }
      if (parsed.qualityHistory.length) {
        warnings.push('将恢复 '+parsed.qualityHistory.length+' 条只读质检与清洗摘要。每类最多纳入最近 25 条本地记录，不包含问题明细或活动任务。');
      }
      if (parsed.etlHistory.length) {
        warnings.push('将恢复 '+parsed.etlHistory.length+' 个 ETL 产物的版本血缘，仅供查阅；不会恢复可执行任务。');
      }
      if (parsed.publicationHistory.length) {
        warnings.push('将恢复 '+parsed.publicationHistory.length+' 份指标发布历史，仅供查阅，不会作为新项目的发布或签认。');
      } else {
        warnings.push('此包不含指标发布历史。');
      }
    }
    if (parsed.knowledge) {
      const { events, relationships } = parsed.knowledge;
      const versions = parsed.manifest.assets?.assets.reduce((n, asset) => n + (asset.versions?.length ?? 0), 0);
      if (events.length || relationships.length || (versions ?? 0) > assetCount) {
        warnings.push('将重建 ' + versions + ' 个资产版本、' + events.length +
          ' 条知识历史和 ' + relationships.length + ' 条关系记录；旧版本关联不会自动生效');
      }
    } else if (parsed.manifest.scope === undefined) {
      warnings.push('此备份未包含知识与关系历史，仅恢复清单内项目文件和数据资产');
    }

    return {
      formatVersion: parsed.manifest.formatVersion,
      generatedAt: parsed.manifest.generatedAt,
      appVersion: parsed.manifest.appVersion,
      schemaVersion: parsed.manifest.schemaVersion,
      projectName: parsed.manifest.project.name,
      templateId: parsed.manifest.project.templateId,
      projectType: parsed.manifest.project.projectType,
      layers: parsed.manifest.project.layers,
      fileCount: parsed.files.length,
      totalBytes: parsed.totalBytes,
      suggestedName,
      nameConflict,
      warnings,
      assetCount,
      ...(wikiPortable?{wikiPortable}:{}),
      ...(parsed.metricArtifacts?{metricArtifacts:artifactCounts(parsed.metricArtifacts.items)}:{}),
      ...(parsed.omittedMetricArtifacts?{omittedMetricArtifacts:parsed.omittedMetricArtifacts}:{})
    };
  }

  listDraftArchive(projectId:string) {
    const project=this.getProject(projectId);
    return readDraftArchive(this.db,this.storage,project.id,project.directoryName);
  }

  listRuleArchive(projectId:string) {
    const project=this.getProject(projectId);
    return readRuleArchive(this.db,this.storage,project.id,project.directoryName);
  }

  listMetricHistory(projectId:string) {
    const project=this.getProject(projectId);
    return readMetricHistory(this.db,this.storage,project.id,project.directoryName);
  }

  listWorkflowHistory(projectId:string) {
    const project=this.getProject(projectId);
    return readWorkflowHistory(this.db,this.storage,project.id,project.directoryName);
  }

  listTrainingHistory(projectId:string) {
    const project=this.getProject(projectId);
    return readTrainingHistory(this.db,this.storage,project.id,project.directoryName);
  }

  listQualityHistory(projectId:string) {
    const project=this.getProject(projectId);
    return readQualityHistory(this.db,this.storage,project.id,project.directoryName);
  }

  listEtlHistory(projectId:string) {
    const project=this.getProject(projectId);
    return readEtlHistory(this.db,this.storage,project.id,project.directoryName);
  }

  listHistory(projectId:string) {
    const project=this.getProject(projectId);
    return listPublicationHistory(this.db,this.storage,project.id,project.directoryName);
  }

  downloadHistory(projectId:string,id:string) {
    const project=this.getProject(projectId);
    return downloadPublicationHistory(this.db,this.storage,project.id,project.directoryName,id);
  }

  restoreUpload(buffer: Buffer, options: RestoreOptions): ProjectRestoreResult {
    const parsed = parseBackup(buffer, this.currentSchemaVersion());
    return this.restoreParsed(parsed, {
      ...options,
      sourceSha256: sha256Hex(buffer),
      sourceBackupId: null
    });
  }

  private checkedBackupFile(projectId:string,backupId:string) {
    const {backup,filePath}=this.download(projectId,backupId);
    const buffer=readFileSync(filePath);
    if(buffer.length!==backup.sizeBytes||sha256Hex(buffer)!==backup.sha256)
      throw invalid('项目备份文件校验失败，拒绝恢复或预检');
    return {backup,buffer};
  }

  previewStored(projectId:string,backupId:string):ProjectRestorePreview {
    return this.preview(this.checkedBackupFile(projectId,backupId).buffer);
  }

  restoreStored(
    projectId: string,
    backupId: string,
    options: RestoreOptions
  ): ProjectRestoreResult {
    const {backup,buffer}=this.checkedBackupFile(projectId,backupId);
    const parsed = parseBackup(buffer, this.currentSchemaVersion());
    return this.restoreParsed(parsed, {
      ...options,
      sourceSha256: backup.sha256,
      sourceBackupId: backup.id
    });
  }

  private restoreParsed(
    parsed: ParsedBackup,
    options: RestoreOptions & { sourceSha256: string; sourceBackupId: string | null }
  ): ProjectRestoreResult {
    const wikiPortable=describeWikiPortable(parsed.wikiPortable);
    if(parsed.wikiPortable&&!this.wikiPort)throw invalid('当前恢复入口不装载 Wiki 便携资料','wikiPortable');
    const existing = this.repo.findByIdempotencyKey(options.idempotencyKey);
    if (existing) {
      const existingSource = this.repo.restoreSourceSha256(existing.id);
      if (existingSource === options.sourceSha256) {
        return {
          project: existing,
          restoredFiles: parsed.files.length,
          restoredAssets: parsed.manifest.assets?.assets.length ?? 0,
          ...(wikiPortable?{wikiPortable}:{}),
          sourceSha256: options.sourceSha256
        };
      }
      throw new AppError(
        409,
        'IDEMPOTENCY_KEY_REUSED',
        '该幂等键已用于不同请求，请更换 Idempotency-Key',
        {
          details: [{ path: 'Idempotency-Key', message: '同一幂等键不能恢复不同备份' }]
        }
      );
    }

    let requestedName: string | null = null;
    if (options.name !== undefined) {
      requestedName = normalizeName(options.name);
      if (this.repo.findByName(this.workspaceId, requestedName)) {
        throw new AppError(409, 'PROJECT_NAME_CONFLICT', `同一工作区内已存在项目：${requestedName}`, {
          details: [{ path: 'name', message: '请更换恢复项目名称' }]
        });
      }
    }
    const name = requestedName ?? this.uniqueName(parsed.manifest.project.name);
    const projectId = randomUUID();
    const directoryName = this.storage.directoryNameFor(projectId);
    this.storage.createWorkspace(directoryName);

    try {
      const restoredFiles = this.storage.writeProjectFiles(directoryName, parsed.files);
      this.storage.ensureWorkspace(directoryName);
      // 仓储与接入层只释放各自的保存点；后续任一历史或关联校验失败均整体回滚，
      // 包括新项目、幂等键、事件、审计、资产和所有映射。文件只在本次新目录中落盘。
      const restoredResult=withTransaction(this.db, () => {
        const result = this.repo.create({
          id: projectId,
          name,
          description: parsed.manifest.project.description,
          templateId: parsed.manifest.project.templateId,
          templateVersion: parsed.manifest.project.templateVersion,
          projectType: parsed.manifest.project.projectType,
          layers: parsed.manifest.project.layers,
          config: parsed.manifest.project.config,
          directoryName,
          idempotencyKey: options.idempotencyKey,
          workspaceId: this.workspaceId,
          actorId: options.actorId,
          restoredFromBackupId: options.sourceBackupId,
          restoreSourceSha256: options.sourceSha256,
          restoredFileCount: restoredFiles
        });
        if (result.replayed) {
          this.storage.removeWorkspace(directoryName);
        } else if (parsed.manifest.assets) {
          if (!this.assetPort) throw invalid('当前工作台未提供数据资产恢复能力');
          const restored = this.assetPort.restore(
            result.project.id, parsed.manifest.assets, parsed.assetFiles, options.actorId
          );
          if (restored.assets !== parsed.manifest.assets.assets.length) {
            throw invalid('恢复的资产数量与备份不一致');
          }
          if(parsed.studio)restoreStudio(this.db,result.project.id,parsed.studio,restored.maps);
          if (parsed.knowledge) {
            // 先恢复历史封存时间和归档状态，再校验知识/关系；不能把归档证据当成当前结果。
            const update = this.db.prepare(
              'UPDATE asset_versions SET status=?, created_at=?, sealed_at=? WHERE project_id=? AND asset_id=? AND id=?'
            );
            for (const a of parsed.manifest.assets.assets) {
              const aid = a.sourceAssetId && restored.maps.assetIds.get(a.sourceAssetId);
              for (const v of a.versions ?? []) {
                const vid = restored.maps.versionIds.get(v.id);
                if (!aid || !vid || update.run(v.status, v.createdAt, v.sealedAt, projectId, aid, vid).changes !== 1) {
                  throw invalid('无法恢复本项目历史版本状态');
                }
              }
            }
            restoreKnowledge(this.db, result.project.id, parsed.knowledge, restored.maps);
            restoreEtlHistory(this.db,this.storage,result.project.id,directoryName,parsed.etlHistory,restored.maps);
            restoreQualityHistory(this.db,this.storage,result.project.id,directoryName,parsed.qualityHistory,restored.maps);
            restoreMetricHistory(this.db,this.storage,result.project.id,directoryName,parsed.metricHistory,restored.maps);
            restoreMetricArtifacts({db:this.db,storage:this.storage,p:result.project.id,dir:directoryName},parsed.metricArtifacts,restored.maps);
            restoreRuleArchive(this.db,this.storage,result.project.id,directoryName,parsed.ruleArchive,restored.maps);
            restoreDraftArchive(this.db,this.storage,result.project.id,directoryName,parsed.draftArchive,restored.maps);
          }
        }
        if (!result.replayed) {
          savePublicationHistory(this.db,this.storage,result.project.id,directoryName,parsed.publicationHistory);
          restoreTrainingHistory(this.db,this.storage,result.project.id,directoryName,parsed.trainingHistory);
          restoreWorkflowHistory(this.db,this.storage,result.project.id,directoryName,parsed.workflowHistory);
          if(parsed.wikiPortable)this.wikiPort!.restore(result.project.id,parsed.wikiPortable);
        }
        return {
          project: result.project,
          restoredFiles,
          restoredAssets: parsed.manifest.assets?.assets.length ?? 0,
          ...(wikiPortable?{wikiPortable}:{}),
          sourceSha256: options.sourceSha256
        };
      });
      if(parsed.wikiPortable)this.settleWiki(projectId);
      return restoredResult;
    } catch (error) {
      if(parsed.wikiPortable)this.settleWiki(projectId);
      this.storage.removeWorkspace(directoryName);
      throw error;
    }
  }

  // A marker survives an interrupted or failed cleanup; boot can retry only for this UUID.
  private settleWiki(projectId:string):void {
    try{this.wikiPort!.settle(projectId);}catch{/* Preserve original result and durable, scope-limited marker. */}
  }

  private uniqueName(base: string): string {
    const normalized = base.trim().slice(0, PROJECT_NAME_MAX_LENGTH) || '恢复的项目';
    for (let index = 1; index <= 100; index += 1) {
      if (!this.repo.findByName(this.workspaceId, normalized)) {
        return normalized;
      }
      const suffix = index === 1 ? '（恢复）' : `（恢复 ${index}）`;
      const stem = normalized.slice(0, Math.max(1, PROJECT_NAME_MAX_LENGTH - suffix.length));
      const candidate = `${stem}${suffix}`;
      if (!this.repo.findByName(this.workspaceId, candidate)) {
        return candidate;
      }
    }
    const fallbackSuffix = `-${randomUUID().slice(0, 8)}`;
    return `${normalized.slice(0, PROJECT_NAME_MAX_LENGTH - fallbackSuffix.length)}${fallbackSuffix}`;
  }

  private getProject(projectId: string): Project {
    const project = this.repo.findById(projectId);
    if (!project) {
      throw new AppError(404, 'PROJECT_NOT_FOUND', '项目不存在');
    }
    return project;
  }

  private currentSchemaVersion(): number {
    const row = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    return Number(row?.user_version ?? 0);
  }
}
