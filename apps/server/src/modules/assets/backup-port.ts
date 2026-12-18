import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync, statSync } from 'node:fs';
import type {
  FieldLogicalType, PhysicalPartSummary, ProjectBackupAssetPart
} from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import {
  fallbackSourcePrefix, MAX_LOCAL_SOURCES, portableSourceName, schemaDigest, uploadPath,
  type BackupAsset, type BackupAssets, type BackupVersion, type LocalSourceEntry
} from '../projects/backup-manifest.js';
import type { ProjectRepository } from '../projects/repository.js';
import type { NormalizedRowRecord } from './ndjson.js';
import type { AssetRepository } from './repository.js';
import type { AssetService } from './service.js';
import type { AssetStorage } from './storage.js';

const MAX_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 48 * 1024 * 1024;
const MAX_ENTRIES = 1200;

function sha256(buffer: Buffer | string): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function invalid(message: string): AppError {
  return new AppError(400, 'BACKUP_INVALID', message, { details: [{ path: 'assets', message }] });
}

function tooLarge(message: string): AppError {
  return new AppError(413, 'BACKUP_TOO_LARGE', message, {
    details: [{ path: 'assets', message: '备份必须完整包含资产版本与关联文件，不能静默遗漏' }]
  });
}

export interface CollectedAssets {
  manifest: BackupAssets;
  files: Array<{ archivePath: string; content: Buffer }>;
}

function describePart(part: PhysicalPartSummary): ProjectBackupAssetPart {
  return {
    name: part.sourceName, relativePath: part.sourcePath ?? part.sourceName, sheetName: part.sheetName,
    archivePath: 'assets/' + part.sha256 + '.' + part.format, sha256: part.sha256,
    ordinal: part.ordinal, partitionKey: part.partitionKey
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 不直接解压行存储到项目：检查全量类型和业务哈希，随后逐行对照父版本的真实来源坐标。 */
function parseDerived(data: Buffer, version: BackupVersion, asset: BackupAsset): NormalizedRowRecord[] {
  const keys = new Set(asset.fields.map(f => f.stableKey));
  function columns(value: unknown, complete: boolean): value is Record<string, string> {
    return isRecord(value) && (!complete || Object.keys(value).length === keys.size) &&
      Object.entries(value).every(([key, cell]) => keys.has(key) && typeof cell === 'string');
  }
  const rows: NormalizedRowRecord[] = [];
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let start = 0;
  while (start < data.length) {
    const end = data.indexOf(10, start);
    if (end < 0) throw invalid('派生行未完整结束');
    let row: unknown;
    try {
      row = JSON.parse(decoder.decode(data.subarray(start, end)));
    } catch {
      throw invalid('派生行不是合法的 UTF-8 JSON');
    }
    if (!isRecord(row) || row.n !== rows.length + 1 || typeof row.p !== 'number' ||
        !Number.isSafeInteger(row.p) || row.p < 0 || row.p >= version.parts.length ||
        typeof row.s !== 'number' || !Number.isSafeInteger(row.s) || row.s < 1 ||
        !columns(row.r, true) || (row.e !== undefined && !columns(row.e, false)) ||
        Object.keys(row).some(key => !['n', 'p', 's', 'r', 'e'].includes(key))) {
      throw invalid('派生行号、字段或来源坐标无效');
    }
    hash.update(JSON.stringify({ r: row.r, e: row.e ?? null }) + '\n');
    rows.push({ n: row.n, p: row.p, s: row.s, r: row.r, ...(row.e ? { e: row.e } : {}) });
    start = end + 1;
  }
  if (rows.length !== version.recordCount || hash.digest('hex') !== version.contentHash) {
    throw invalid('派生版本行数或内容校验失败');
  }
  return rows;
}

/**
 * 旧包仅有活动版本原始文件。0.5.1 起按实际版本顺序重建，每个资产、版本都生成新的 ID；
 * 不在目标库按名称、旧 ID、全局内容哈希寻找可复用资产。
 */
export class AssetBackupPort {
  constructor(
    private readonly repo: AssetRepository,
    private readonly service: AssetService,
    private readonly storage: AssetStorage,
    private readonly projects: ProjectRepository
  ) {}

  collect(projectId: string): CollectedAssets {
    const project = this.projects.findById(projectId);
    if (!project) throw new AppError(404, 'PROJECT_NOT_FOUND', '项目不存在');
    const candidates=this.repo.listPortableSourceCandidates(projectId);
    if(candidates.length>MAX_LOCAL_SOURCES)throw tooLarge('数据源超过 500 个，已拒绝生成不完整备份');
    const byId=new Map(candidates.map(s=>[s.id,s]));
    const localSources=new Map<string,LocalSourceEntry>();
    let fallbackNumber=0;
    for(const s of candidates){
      if((s.kind==='local_file'||s.kind==='local_directory')&&portableSourceName(s.name)&&!s.name.startsWith(fallbackSourcePrefix))
        localSources.set(s.id,{key:s.id,name:s.name,kind:s.kind,status:s.status,fallback:false});
    }
    function sourceFor(key:string) {
      const cached=localSources.get(key);
      if(cached)return cached;
      if(!byId.has(key))throw invalid('资产或导入版本引用其他项目的数据源，已停止备份');
      const isolated={key,name:fallbackSourcePrefix+(++fallbackNumber),kind:'local_file',status:'disabled',fallback:true} as const;
      localSources.set(key,isolated);
      return isolated;
    }
    const files = new Map<string, Buffer>();
    let totalBytes = 0;
    const include = (path: string, extension: string, expected?: string) => {
      if (statSync(path).size > MAX_ENTRY_BYTES) throw tooLarge('单个资产文件或派生行存储超过 10 MiB');
      const content = readFileSync(path);
      const sum = sha256(content);
      if (expected && sum !== expected) throw invalid('原始文件哈希与记录不符，已拒绝生成备份');
      const archivePath = 'assets/' + sum + '.' + extension;
      if (!files.has(archivePath)) {
        totalBytes += content.byteLength;
        if (totalBytes > MAX_TOTAL_BYTES || files.size >= MAX_ENTRIES) {
          throw tooLarge('资产文件累计超过 48 MiB 或 1200 个，已拒绝生成不完整备份');
        }
        files.set(archivePath, content);
      }
      return { archivePath, sha256: sum };
    };
    const entries = this.repo.listBackupAssets(projectId).map((asset): BackupAsset => {
      const record=this.repo.findAsset(projectId,asset.assetId),active=record?.active_version_id;
      if (!record || !active) throw invalid('资产活动版本缺失');
      const owner=sourceFor(record.source_id);
      const storedFields = this.repo.listFields(asset.assetId);
      const fields = storedFields.map(f => ({
        stableKey: f.stableKey, name: f.name, logicalType: f.logicalType,
        confirmedType: f.confirmedType, ordinal: f.ordinal
      }));
      const original = storedFields.map(f => f.evidence?.logicalType);
      const current = fields.map(f => f.logicalType);
      const versions = this.repo.listVersions(asset.assetId).reverse().map((v): BackupVersion => {
        if ((v.status !== 'sealed' && v.status !== 'archived') || this.repo.findVersion(projectId, v.id)?.assetId !== asset.assetId) {
          throw invalid('资产版本未封存或不属于本项目');
        }
        const parts = this.repo.listParts(v.id);
        if (!parts.length || parts.length !== v.coverage.acceptedParts || v.coverage.missingParts ||
            parts.some(p => p.status !== 'accepted')) {
          throw invalid('资产版本的来源分片不完整');
        }
        for (const part of parts) {
          include(this.storage.resolve(project.directoryName, part.sourceRef), part.format, part.sha256);
        }
        const version: BackupVersion = {
          id: v.id, versionNumber: v.versionNumber, parentId: v.parentId,
          status: v.status, createdAt: v.createdAt, sealedAt: v.sealedAt,
          contentHash: v.contentHash, schemaHash: v.schemaHash, declaredParts: v.coverage.declaredParts,
          parts: parts.map(describePart), recordCount: v.coverage.scannedRows,
          rejectedCount: v.coverage.rejectedRows
        };
        const fromImport = v.sourceBatchId && this.repo.findBatch(projectId, v.sourceBatchId);
        if (fromImport) {
          version.sourceLink=sourceFor(fromImport.source_id).key;
          if(v.versionNumber===1&&version.sourceLink!==owner.key)throw invalid('首次导入的来源与资产所有者不一致');
          const mappings = this.repo.listImportTypes(projectId, asset.assetId, v.id);
          if (mappings.length !== fields.length || mappings.some((m,i) => m.key !== fields[i]?.stableKey)) {
            throw invalid('导入版本存在缺失或错位的字段映射');
          }
          // 旧库只可能使用可由封存哈希精确验证的完整类型向量；缺少证据则拒绝备份。
          const candidates = mappings.some(m => m.sealed !== null)
            ? [mappings.map(m => m.sealed)]
            : [mappings.map(m => m.inferred), original, current];
          const sealedTypes = candidates.find((types): types is FieldLogicalType[] =>
            types.every((type): type is FieldLogicalType => typeof type === 'string') &&
            schemaDigest(fields, types) === v.schemaHash);
          if (!sealedTypes) {
            throw invalid('无法核实资产 ' + asset.name + ' 第 ' + v.versionNumber +
              ' 版的封存字段类型，已拒绝生成无法还原历史的备份');
          }
          version.sealedTypes = sealedTypes;
        } else {
          if (!v.parentId) throw invalid('非导入版本缺少父版本，不能安全重建');
          version.derivedRows = include(this.storage.rowStorePaths(project.directoryName, v.id).rows, 'ndjson');
          parseDerived(files.get(version.derivedRows.archivePath)!, version, { ...asset, fields, parts: version.parts });
        }
        return version;
      });
      return {
        sourceAssetId: asset.assetId, activeVersionId: active, versions, name: asset.name,
        description: asset.description, sourceName: owner.name, sourceLink: owner.key, fields, parts: asset.parts.map(describePart),
        recordCount: asset.recordCount, rejectedCount: asset.rejectedCount
      };
    });

    return {
      manifest: { included: true, entryCount: files.size, totalBytes, assets: entries,
        localSources:{formatVersion:1,projectId,items:[...localSources.values()]} },
      files: [...files].map(([archivePath, content]) => ({ archivePath, content }))
    };
  }

  restore(projectId: string, manifest: BackupAssets, files: Map<string, Buffer>, actorId: string) {
    const assetIds = new Map<string, string>();
    const versionIds = new Map<string, string>();
    let rows = 0;
    let rejectedRows = 0;
    const sources=new Map<string,string>();
    if(manifest.localSources){
      // Stage under new local IDs; disabled state is restored only after all imports, before commit.
      for(const s of manifest.localSources.items)
        sources.set(s.key,this.service.createDataSource(projectId,{name:s.name,kind:s.kind},actorId).id);
    }
    for (const asset of manifest.assets) {
      const legacy=manifest.localSources?null:
        this.service.listDataSources(projectId).find(s=>s.name===asset.sourceName)??
          this.service.createDataSource(projectId,{name:asset.sourceName},actorId);
      const owner=legacy?.id??(asset.sourceLink&&sources.get(asset.sourceLink));
      if(!owner)throw invalid('资产来源未恢复');
      let assetId: string | undefined;
      for (const v of asset.versions ?? [undefined]) {
        const parent = v?.parentId ? versionIds.get(v.parentId) : null;
        if (v?.parentId && !parent) throw invalid('无法解析父版本');
        if (assetId && parent) {
          if (this.repo.findVersion(projectId, parent)?.assetId !== assetId) {
            throw invalid('父版本不属于本项目的同一资产');
          }
          this.repo.setActiveVersion(projectId, assetId, parent);
          if (v?.sealedTypes) {
            // 只在未发布的新副本中回放该次导入实际使用的字段类型；最终再应用当前类型。
            const fields = this.repo.listFields(assetId);
            for (const [index, type] of v.sealedTypes.entries()) {
              const field = fields[index];
              if (!field || field.stableKey !== asset.fields[index]?.stableKey) throw invalid('版本字段映射错位');
              if (field.logicalType !== type) {
                if (asset.fields[index]?.confirmedType === null) throw invalid('推断字段不应存在人工改型历史');
                this.repo.updateFieldType(assetId, field.stableKey, type);
              }
            }
          }
        }
        let versionId: string;
        if (v?.derivedRows) {
          const base = parent && this.repo.findVersion(projectId, parent);
          const data = files.get(v.derivedRows.archivePath);
          if (!assetId || !base || !data) throw invalid('无法重建派生版本');
          const records = parseDerived(data, v, asset);
          let next = 0;
          const created = this.service.createDerivedVersion({
            projectId, assetId, baseVersion: base, note: '由项目备份重建的清洗结果',
            sourceBatchPrefix: 'restore', batchId: null,
            transform(row) {
              const record = records[next];
              if (!record || record.p !== row.p || record.s !== row.s) return { removed: true, row: null };
              next++;
              return { removed: false, row: record };
            }
          });
          if (next !== records.length) throw invalid('派生版本存在无法追溯到父版本的来源行');
          versionId = created.versionId;
        } else {
          const sourceId=legacy?.id??(v?.sourceLink&&sources.get(v.sourceLink));
          if(!sourceId)throw invalid('导入版本的本地来源未恢复');
          const created = this.importVersion(projectId, sourceId, asset, v, files, actorId, assetId);
          const imported=this.repo.findVersion(projectId,created.versionId);
          if(!imported?.sourceBatchId||this.repo.findBatch(projectId,imported.sourceBatchId)?.source_id!==sourceId)
            throw invalid('实际导入版本的数据源映射不一致');
          if (assetId && assetId !== created.assetId) throw invalid('追加版本错误地生成了新资产');
          assetId = created.assetId;
          versionId = created.versionId;
        }
        const stored = this.repo.findVersion(projectId, versionId);
        if (!stored || stored.assetId !== assetId ||
            stored.coverage.scannedRows !== (v ?? asset).recordCount ||
            stored.coverage.rejectedRows !== (v ?? asset).rejectedCount) {
          throw invalid('恢复后资产、版本及接受/拒绝行数与备份不一致：' + asset.name);
        }
        if (v) {
          if (stored.parentId !== parent || stored.versionNumber !== v.versionNumber ||
              stored.contentHash !== v.contentHash || stored.schemaHash !== v.schemaHash ||
              stored.coverage.declaredParts !== v.declaredParts ||
              !isDeepStrictEqual(this.repo.listParts(versionId).map(describePart), v.parts)) {
            throw invalid('版本内容、字段签名、分片或父级不一致，已撤销恢复：' + asset.name);
          }
          versionIds.set(v.id, versionId);
        }
      }
      if (!assetId || this.repo.findAsset(projectId,assetId)?.source_id!==owner) throw invalid('恢复资产缺少其原始来源');
      if (asset.sourceAssetId && asset.activeVersionId) {
        const active = versionIds.get(asset.activeVersionId);
        if (!active || this.repo.findVersion(projectId, active)?.assetId !== assetId) {
          throw invalid('恢复的活动版本不属于本项目的目标资产');
        }
        this.repo.setActiveVersion(projectId, assetId, active);
        assetIds.set(asset.sourceAssetId, assetId);
      }
      this.applyFieldTypes(assetId, asset);
      this.repo.renameAssetDirect(projectId, assetId, asset.name, asset.description);
      rows += asset.recordCount;
      rejectedRows += asset.rejectedCount;
    }
    for(const s of manifest.localSources?.items??[]){
      const target=sources.get(s.key);
      if(!target)throw invalid('数据源重新映射缺失');
      if(s.status==='disabled')this.service.updateDataSource(projectId,target,{status:'disabled'});
    }
    return { assets: manifest.assets.length, rows, rejectedRows, maps: { assetIds, versionIds, assets: this.service } };
  }

  private applyFieldTypes(assetId: string, asset: BackupAsset): void {
    const fields = this.repo.listFields(assetId);
    if (fields.length !== asset.fields.length) throw invalid('恢复后资产字段数不符');
    for (const f of asset.fields) {
      const stored = fields[f.ordinal];
      if (!stored || stored.stableKey !== f.stableKey || stored.name !== f.name ||
          (f.confirmedType === null && stored.logicalType !== f.logicalType)) {
        throw invalid('恢复后字段名称、类型或稳定标识不一致');
      }
      if (f.confirmedType !== null) {
        this.repo.updateFieldType(assetId, f.stableKey, f.logicalType as FieldLogicalType);
      }
    }
  }

  private importVersion(
    projectId: string, sourceId: string, asset: BackupAsset, v: BackupVersion | undefined,
    files: Map<string, Buffer>, actorId: string, targetAssetId?: string
  ) {
    const batch = this.service.startBatch(projectId, sourceId);
    const parts = (v ?? asset).parts;
    const uploaded = new Set<string>();
    for (const part of parts) {
      const relativePath = uploadPath(part);
      if (uploaded.has(relativePath)) continue; // 同一 XLSX 只上传一次，再按工作表精确选取。
      uploaded.add(relativePath);
      const buffer = files.get(part.archivePath);
      if (!buffer) throw invalid('备份缺少资产原始文件');
      this.service.uploadFile(projectId, batch.id, { name: part.name, relativePath, buffer });
    }
    const view = this.service.getBatch(projectId, batch.id);
    const fileIds = parts.map(part => {
      const file = view.files.find(f => f.relativePath === part.relativePath && f.sheetName === part.sheetName &&
        f.sha256 === part.sha256 && f.status !== 'duplicate');
      if (!file) throw invalid('无法定位原始文件或工作表');
      return file.id;
    });
    const group = view.groups.find(g => g.fileIds.some(id => fileIds.includes(id)));
    if (!group) throw invalid('无法重建资产分组');
    const result = this.service.commitBatch(projectId, batch.id, [{
      groupId: group.id, tableName: asset.name, targetAssetId, fileIds, mode: 'row_parts',
      declaredParts: v?.declaredParts
    }], actorId, [group.id]);
    const created = result.assets[0];
    if (result.assets.length !== 1 || !created) throw invalid('无法重建资产：' + asset.name);
    return created;
  }
}
