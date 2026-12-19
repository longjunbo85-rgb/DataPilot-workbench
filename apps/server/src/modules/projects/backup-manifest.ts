import { createHash } from 'node:crypto';
import { isIsoUtcDateTime } from '@datapilot/contracts';
import type {
  FieldLogicalType,
  ProjectBackupAsset,
  ProjectBackupAssetPart,
  ProjectBackupAssets,
  ProjectBackupManifest
} from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { assertSafeRelativePath, isSensitiveFileName } from './storage.js';
import type { EtlHistoryDescriptor } from './etl-history.js';
import type { QualityHistoryDescriptor } from './quality-history.js';
import type { TrainingHistoryDescriptor } from './training-history.js';
import type { DraftArchiveDescriptor } from './etl-draft-archive.js';
import type { RuleArchiveDescriptor } from './quality-rule-archive.js';
import type { ArtifactDescriptor, ArtifactOmissions } from './metric-artifact-format.js';
import type { MetricHistoryDescriptor } from './metric-history.js';
import type { WorkflowHistoryDescriptor } from './workflow-history.js';
import type { HistoryDescriptor } from './publication-history.js';
import type { WikiPortableDescriptor } from './wiki-portable.js';

/** ZIP v1 的可选扩展。旧包仍走原始文件重建路径；有 T4 时绝不按资产名称推断引用。 */
export interface BackupVersion {
  id: string;
  /** Package-local source key for an import, never a live connector. */
  sourceLink?: string;
  versionNumber: number;
  status: 'sealed' | 'archived';
  createdAt: string;
  sealedAt: string | null;
  parentId: string | null;
  schemaHash: string;
  /** 仅重放导入时需要。顺序对应资产字段的 ordinal，哈希必须与版本一致。 */
  sealedTypes?: FieldLogicalType[];
  contentHash: string;
  declaredParts: number | null;
  parts: ProjectBackupAssetPart[];
  recordCount: number;
  rejectedCount: number;
  /** 清洗版本不是原始文件的直接解析结果，必须保留规范化行及物理坐标。 */
  derivedRows?: { archivePath: string; sha256: string };
}

export interface BackupAsset extends ProjectBackupAsset {
  fields: Array<ProjectBackupAsset['fields'][number] & { confirmedType?: FieldLogicalType | null }>;
  sourceAssetId?: string;
  sourceLink?: string;
  activeVersionId?: string;
  versions?: BackupVersion[];
}

export type LocalSourceEntry={key:string;name:string;kind:'local_file'|'local_directory';status:'enabled'|'disabled';fallback:boolean};
export interface LocalSourceManifest {formatVersion:1;projectId:string;items:LocalSourceEntry[]}
export interface BackupAssets extends ProjectBackupAssets {
  assets: BackupAsset[];
  localSources?: LocalSourceManifest;
}
export const MAX_LOCAL_SOURCES=500;
export const fallbackSourcePrefix='恢复文件来源 ';
export function portableSourceName(v:unknown):v is string {
  // Labels only: no path, URL, DNS, attribute assignment, bearer-like label or opaque long token.
  return typeof v==='string'&&v.length<=120&&v===v.trim()&&/^[\p{L}\p{N} _（）()·-]+$/u.test(v)&&
    !/(?:api[ _-]*key|token|secret|password|passwd|credential|private[ _-]*key|bearer|ssh|access[ _-]*key|密钥|密码|令牌|凭据)/iu.test(v)&&
    !/[A-Za-z0-9_-]{24,}/.test(v);
}
const fallbackName=(v:string)=>/^恢复文件来源 [1-9][0-9]{0,2}$/.test(v);
function localSourceManifest(raw:unknown,projectId:string):LocalSourceManifest|undefined {
  if(raw===undefined)return;
  if(!record(raw)||Object.keys(raw).length!==3||raw.formatVersion!==1||raw.projectId!==projectId||
     !Array.isArray(raw.items)||raw.items.length>MAX_LOCAL_SOURCES)throw invalid('本地数据源清单无效或不属于原项目');
  const keys=new Set<string>(),names=new Set<string>();
  const items=raw.items.map((s):LocalSourceEntry=>{
    if(!record(s)||Object.keys(s).length!==5||!portableSourceName(s.name)||
       (s.kind!=='local_file'&&s.kind!=='local_directory')||
       (s.status!=='enabled'&&s.status!=='disabled')||typeof s.fallback!=='boolean'||
       (s.fallback?(!fallbackName(s.name)||s.kind!=='local_file'||s.status!=='disabled'):
         s.name.startsWith(fallbackSourcePrefix))||names.has(s.name))throw invalid('数据源条目包含未支持字段或非便携标签');
    const key=id(s.key);
    if(keys.has(key))throw invalid('数据源映射键重复');
    keys.add(key);names.add(s.name);
    return {key,name:s.name,kind:s.kind,status:s.status,fallback:s.fallback};
  });
  return {formatVersion:1,projectId,items};
}

export const KNOWLEDGE_PATH = 'knowledge/t4.json';
export interface KnowledgeDescriptor {
  formatVersion: 1;
  path: typeof KNOWLEDGE_PATH;
  sizeBytes: number;
  sha256: string;
}

export interface BackupManifest extends ProjectBackupManifest {
  studio?:import('../../r3-store/portable.js').ManifestStudio;
  scope?: 'configuration'|'wiki-portable';
  wikiPortable?: WikiPortableDescriptor;
  history?: HistoryDescriptor;
  etlHistory?: EtlHistoryDescriptor;
  qualityHistory?: QualityHistoryDescriptor;
  trainingHistory?: TrainingHistoryDescriptor;
  workflowHistory?: WorkflowHistoryDescriptor;
  metricHistory?: MetricHistoryDescriptor;
  metricArtifacts?: ArtifactDescriptor;
  omittedMetricArtifacts?: ArtifactOmissions;
  omittedGroupMetrics?: {revisions:number; receipts:number};
  omittedPairMetrics?: {definitions:number; receipts:number};
  ruleArchive?: RuleArchiveDescriptor;
  draftArchive?: DraftArchiveDescriptor;
  assets?: BackupAssets;
  knowledge?: KnowledgeDescriptor;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const FIELD_TYPES = new Set([
  'string', 'text', 'integer', 'bigint', 'decimal', 'float',
  'boolean', 'date', 'time', 'timestamp', 'unknown'
]);

function invalid(message: string): AppError {
  return new AppError(400, 'BACKUP_INVALID', message, {
    details: [{ path: 'assets', message }]
  });
}

function record(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function unsigned(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

function digest(v: unknown): string {
  if (typeof v !== 'string' || !SHA256.test(v)) throw invalid('备份校验值无效');
  return v;
}

function id(v: unknown): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw invalid('备份资产或版本标识无效');
  return v;
}

export function validateDescriptor(raw: unknown): KnowledgeDescriptor | undefined {
  if (raw === undefined) return undefined;
  if (!record(raw) || raw.formatVersion !== 1 || raw.path !== KNOWLEDGE_PATH ||
      !unsigned(raw.sizeBytes) || raw.sizeBytes === 0 || raw.sizeBytes > 10 * 1024 * 1024) {
    throw invalid('知识与关系备份清单无效');
  }
  return { formatVersion: 1, path: KNOWLEDGE_PATH, sizeBytes: raw.sizeBytes, sha256: digest(raw.sha256) };
}

export function uploadPath(part: ProjectBackupAssetPart): string {
  const suffix = part.sheetName === null ? '' : '#' + part.sheetName;
  if (suffix && !part.relativePath.endsWith(suffix)) throw invalid('工作表与资产来源路径不一致');
  const path = suffix ? part.relativePath.slice(0, -suffix.length) : part.relativePath;
  assertSafeRelativePath(path);
  if (isSensitiveFileName(path)) throw invalid('备份中的原始文件疑似含凭据');
  return path;
}

function partsOf(raw: unknown): ProjectBackupAssetPart[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 500) {
    throw invalid('备份资产分片清单无效');
  }
  const seen = new Set<string>();
  return raw.map((value, ordinal) => {
    if (!record(value) || typeof value.name !== 'string' || typeof value.relativePath !== 'string' ||
        typeof value.archivePath !== 'string' || value.ordinal !== ordinal ||
        !(value.sheetName === null || typeof value.sheetName === 'string') ||
        !(value.partitionKey === null || typeof value.partitionKey === 'string') ||
        seen.has(value.relativePath)) {
      throw invalid('备份资产分片元数据无效或重复');
    }
    const sha256 = digest(value.sha256);
    const part = {
      name: value.name, relativePath: value.relativePath, archivePath: value.archivePath, ordinal,
      sheetName: value.sheetName, partitionKey: value.partitionKey, sha256
    };
    const path = uploadPath(part);
    const ext = value.sheetName === null ? 'csv' : 'xlsx';
    const expectedName = path.split('/').at(-1) + (value.sheetName === null ? '' : ' · ' + value.sheetName);
    if (part.archivePath !== 'assets/' + sha256 + '.' + ext ||
        !path.toLowerCase().endsWith('.' + ext) || part.name !== expectedName) {
      throw invalid('备份资产文件地址、文件名或格式不一致');
    }
    seen.add(value.relativePath);
    return part;
  });
}

function counts(item: Record<string, unknown>): {recordCount: number; rejectedCount: number} {
  if (!unsigned(item.recordCount) || !unsigned(item.rejectedCount)) throw invalid('备份资产行数无效');
  return { recordCount: item.recordCount, rejectedCount: item.rejectedCount };
}

export function schemaDigest(fields: Array<{stableKey: string}>, types: string[]): string {
  return createHash('sha256').update(fields.map((f, i) => f.stableKey + ':' + types[i])
    .sort((a, b) => a.localeCompare(b)).join('|')).digest('hex');
}

function versionsOf(
  raw: unknown,
  seen: Set<string>,
  asset: ProjectBackupAsset,
  activeId: string,
  sources:Map<string,LocalSourceEntry>|undefined
): BackupVersion[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 500) throw invalid('资产版本清单无效');
  const local = new Map<string, BackupVersion>();
  for (const item of raw) {
    if (!record(item) || item.versionNumber !== local.size + 1 ||
        (item.status !== 'sealed' && item.status !== 'archived') ||
        typeof item.createdAt !== 'string' || !isIsoUtcDateTime(item.createdAt) ||
        !(item.sealedAt === null || (typeof item.sealedAt === 'string' && isIsoUtcDateTime(item.sealedAt))) ||
        !(item.declaredParts === null || (unsigned(item.declaredParts) && item.declaredParts <= 500))) {
      throw invalid('资产版本顺序或覆盖范围无效');
    }
    const versionId = id(item.id);
    const parentId = item.parentId === null ? null : id(item.parentId);
    if (seen.has(versionId) || (parentId === null ? local.size !== 0 : !local.has(parentId))) {
      throw invalid('资产版本重复或父版本不存在于同一资产');
    }
    const version: BackupVersion = {
      id: versionId, versionNumber: item.versionNumber, parentId,
      status: item.status, createdAt: item.createdAt, sealedAt: item.sealedAt,
      schemaHash: digest(item.schemaHash), contentHash: digest(item.contentHash),
      declaredParts: item.declaredParts, parts: partsOf(item.parts), ...counts(item)
    };
    if (item.derivedRows !== undefined) {
      const parent = parentId && local.get(parentId);
      if (!parent || !record(item.derivedRows) || version.recordCount > parent.recordCount ||
          version.rejectedCount !== 0 || parent.schemaHash !== version.schemaHash ||
          parent.declaredParts !== version.declaredParts ||
          JSON.stringify(version.parts) !== JSON.stringify(parent.parts)) {
        throw invalid('派生版本与来源版本的字段、分片或范围不一致');
      }
      const sha256 = digest(item.derivedRows.sha256);
      const archivePath = 'assets/' + sha256 + '.ndjson';
      if (item.derivedRows.archivePath !== archivePath) throw invalid('派生行备份地址无效');
      if (item.sealedTypes !== undefined || item.sourceLink!==undefined) throw invalid('清洗派生版本不能冒充原始导入');
      version.derivedRows = { archivePath, sha256 };
    } else {
      const types = item.sealedTypes;
      if (!Array.isArray(types) || types.length !== asset.fields.length ||
          types.some(t => typeof t !== 'string' || !FIELD_TYPES.has(t)) ||
          schemaDigest(asset.fields, types) !== version.schemaHash) {
        throw invalid('导入版本封存字段类型与结构摘要不符');
      }
      version.sealedTypes = types;
      if(sources){
        version.sourceLink=id(item.sourceLink);
        if(!sources.has(version.sourceLink))throw invalid('导入版本的数据源不在本项目清单');
      } else if(item.sourceLink!==undefined)throw invalid('导入版本缺少本地数据源清单');
    }
    seen.add(versionId);
    local.set(versionId, version);
  }
  const active = local.get(activeId);
  if (!active || active.recordCount !== asset.recordCount || active.rejectedCount !== asset.rejectedCount ||
      JSON.stringify(active.parts) !== JSON.stringify(asset.parts)) {
    throw invalid('资产的活动版本引用、行数或分片不一致');
  }
  return [...local.values()];
}

export function* archivedFiles(assets?: BackupAssets): Generator<{ archivePath: string; sha256: string }> {
  for (const asset of assets?.assets ?? []) {
    if (!asset.versions) {
      yield* asset.parts;
      continue;
    }
    for (const version of asset.versions) {
      if (version.derivedRows) yield version.derivedRows;
      else yield* version.parts;
    }
  }
}

export function validateManifestAssets(raw: unknown, withHistory: boolean, projectId:string): BackupAssets | undefined {
  if (raw === undefined) return undefined;
  if (!record(raw) || raw.included !== true || !Array.isArray(raw.assets)) throw invalid('备份资产清单无效');
  if (raw.assets.length > 500) throw new AppError(413, 'BACKUP_TOO_LARGE', '备份资产数量超过限制');
  const localSources=localSourceManifest(raw.localSources,projectId);
  if(localSources&&!withHistory)throw invalid('数据源清单必须与资产版本一同恢复');
  const sources=localSources&&new Map(localSources.items.map(s=>[s.key,s]));
  const used=new Set<string>();
  const assetIds = new Set<string>();
  const versionIds = new Set<string>();
  const assets: BackupAsset[] = raw.assets.map((item) => {
    if (!record(item) || typeof item.name !== 'string' || !item.name.trim() || item.name.length > 120 ||
        typeof item.sourceName !== 'string' || !item.sourceName.trim() ||
        !Array.isArray(item.fields) || item.fields.length > 300 || !item.fields.length) {
      throw invalid('备份资产条目、数据源或字段清单无效');
    }
    const keys = new Set<string>();
    const fields = item.fields.map((field, ordinal) => {
      if (!record(field) || typeof field.stableKey !== 'string' || !field.stableKey || keys.has(field.stableKey) ||
          typeof field.name !== 'string' || typeof field.logicalType !== 'string' ||
          !FIELD_TYPES.has(field.logicalType) || field.ordinal !== ordinal ||
          (withHistory && field.confirmedType !== null && field.confirmedType !== field.logicalType)) {
        throw invalid('备份资产字段无效或重复');
      }
      keys.add(field.stableKey);
      return {
        stableKey: field.stableKey, name: field.name, logicalType: field.logicalType, ordinal,
        ...(withHistory ? { confirmedType: field.confirmedType as FieldLogicalType | null } : {})
      };
    });
    const asset: BackupAsset = {
      name: item.name.trim(),
      description: typeof item.description === 'string' ? item.description.slice(0, 500) : null,
      sourceName: item.sourceName,
      fields, parts: partsOf(item.parts), ...counts(item)
    };
    if (withHistory) {
      asset.sourceAssetId = id(item.sourceAssetId);
      if (assetIds.has(asset.sourceAssetId)) throw invalid('资产来源标识重复');
      assetIds.add(asset.sourceAssetId);
      asset.activeVersionId = id(item.activeVersionId);
      asset.versions = versionsOf(item.versions, versionIds, asset, asset.activeVersionId, sources);
      if(sources){
        asset.sourceLink=id(item.sourceLink);
        const source=sources.get(asset.sourceLink);
        if(!source||source.name!==asset.sourceName||asset.versions[0]?.sourceLink!==source.key)
          throw invalid('资产来源、名称和首次导入不一致');
        for(const v of asset.versions)if(v.sourceLink)used.add(v.sourceLink);
      } else if(item.sourceLink!==undefined)throw invalid('资产缺少本地数据源清单');
    } else if (item.sourceAssetId !== undefined || item.activeVersionId !== undefined || item.versions !== undefined || item.sourceLink!==undefined) {
      throw invalid('包含版本历史的项目缺少知识与关系清单');
    }
    return asset;
  });
  if (!unsigned(raw.entryCount) || !unsigned(raw.totalBytes)) throw invalid('备份资产文件统计无效');
  if(localSources?.items.some(s=>s.fallback&&!used.has(s.key)))throw invalid('隔离来源必须绑定实际导入资产');
  const out: BackupAssets = { included: true, entryCount: raw.entryCount, totalBytes: raw.totalBytes, assets,
    ...(localSources?{localSources}:{}) };
  const refs = [...archivedFiles(out)];
  if (refs.length > 5000 || new Set(refs.map(f => f.archivePath)).size !== raw.entryCount) {
    throw invalid('备份资产文件数量超过限制或与清单不符');
  }
  return out;
}
