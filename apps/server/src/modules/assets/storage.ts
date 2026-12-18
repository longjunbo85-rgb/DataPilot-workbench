import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { copyFileSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '../../errors.js';

const SAFE_EXTENSION = new Set(['csv', 'xlsx']);

function isInside(parent: string, candidate: string): boolean {
  const base = path.resolve(parent);
  const target = path.resolve(candidate);
  return target === base || target.startsWith(`${base}${path.sep}`);
}

/**
 * 项目级资产存储边界：
 * - original/<sha256>.<ext> 原始文件，内容寻址、只读；
 * - staging/<batchId>/ 导入暂存，取消或失败可整体删除；
 * - derived/<versionId>/ 规范化行、索引、剖析与解析拒绝，派生物可重建。
 * 任何路径都必须落在项目目录内。
 */
export class AssetStorage {
  constructor(private readonly projectsRoot: string) {}

  projectRoot(directoryName: string): string {
    const root = path.resolve(this.projectsRoot, directoryName);
    if (!isInside(this.projectsRoot, root) || root === path.resolve(this.projectsRoot)) {
      throw new AppError(400, 'PROJECT_DIRECTORY_INVALID', '项目目录逃逸授权根目录');
    }
    return root;
  }

  ensureDirs(directoryName: string): void {
    const root = this.projectRoot(directoryName);
    for (const child of ['original', 'staging', 'derived']) {
      mkdirSync(path.join(root, child), { recursive: true });
    }
  }

  resolve(directoryName: string, relativePath: string): string {
    if (relativePath.includes('\0') || relativePath.includes('\\')) {
      throw new AppError(400, 'INGEST_FILE_INVALID', '资产路径包含非法字符');
    }
    if (relativePath.startsWith('/') || /^[A-Za-z]:/.test(relativePath)) {
      throw new AppError(400, 'INGEST_FILE_INVALID', '资产路径必须是相对路径');
    }
    const segments = relativePath.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      throw new AppError(400, 'INGEST_FILE_INVALID', '资产路径包含上跳或空路径段');
    }
    const root = this.projectRoot(directoryName);
    const target = path.resolve(root, relativePath);
    if (!isInside(root, target) || root === target) {
      throw new AppError(400, 'INGEST_FILE_INVALID', '资产路径逃逸项目目录');
    }
    return target;
  }

  batchStaging(directoryName: string, batchId: string): string {
    const directory = this.resolve(directoryName, `staging/${batchId}`);
    mkdirSync(directory, { recursive: true });
    return directory;
  }

  saveStagingFile(directoryName: string, batchId: string, sha256: string, extension: string, buffer: Buffer): string {
    const ext = extension.toLowerCase().replace(/^\./, '');
    if (!SAFE_EXTENSION.has(ext)) {
      throw new AppError(400, 'UNSUPPORTED_FORMAT', '暂存文件扩展名不受支持');
    }
    this.batchStaging(directoryName, batchId);
    const relativePath = `staging/${batchId}/${sha256}.${ext}`;
    const target = this.resolve(directoryName, relativePath);
    if (!existsSync(target)) {
      writeFileSync(target, buffer, { flag: 'wx' });
    }
    return relativePath;
  }

  originalRelativePath(sha256: string, extension: string): string {
    const ext = extension.toLowerCase().replace(/^\./, '');
    if (!SAFE_EXTENSION.has(ext) || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new AppError(400, 'INGEST_FILE_INVALID', '原始文件引用非法');
    }
    return `original/${sha256}.${ext}`;
  }

  /** 把暂存文件提升为内容寻址原始文件；同一内容只保留一份。 */
  promoteToOriginal(directoryName: string, stagedRelativePath: string, sha256: string, extension: string): {
    relativePath: string;
    deduped: boolean;
    sizeBytes: number;
  } {
    const relativePath = this.originalRelativePath(sha256, extension);
    const source = this.resolve(directoryName, stagedRelativePath);
    const target = this.resolve(directoryName, relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    if (existsSync(target)) {
      const stats = readFileSync(target);
      if (createHash('sha256').update(stats).digest('hex') !== sha256) {
        throw new AppError(409, 'INGEST_FILE_INVALID', '内容寻址文件已存在但哈希不一致，拒绝覆盖');
      }
      return { relativePath, deduped: true, sizeBytes: stats.byteLength };
    }
    copyFileSync(source, target);
    const written = readFileSync(target);
    if (createHash('sha256').update(written).digest('hex') !== sha256) {
      rmSync(target, { force: true });
      throw new AppError(500, 'STORAGE_UNAVAILABLE', '原始文件写入后哈希校验失败');
    }
    return { relativePath, deduped: false, sizeBytes: written.byteLength };
  }

  deriveTempRelative(batchId: string, versionId: string): string {
    return `staging/${batchId}/derived-${versionId}`;
  }

  createDerivedTemp(directoryName: string, batchId: string, versionId: string): {
    relativePath: string;
    absolutePath: string;
  } {
    const relativePath = this.deriveTempRelative(batchId, versionId);
    const absolutePath = this.resolve(directoryName, relativePath);
    rmSync(absolutePath, { recursive: true, force: true });
    mkdirSync(absolutePath, { recursive: true });
    return { relativePath, absolutePath };
  }

  derivedRelative(versionId: string): string {
    return `derived/${versionId}`;
  }

  derivedAbsolute(directoryName: string, versionId: string): string {
    return this.resolve(directoryName, this.derivedRelative(versionId));
  }

  /** 校验后原子更名，失败时清理临时目录，不留下半成品派生结果。 */
  promoteDerived(directoryName: string, tempAbsolute: string, versionId: string): string {
    const target = this.derivedAbsolute(directoryName, versionId);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(path.dirname(target), { recursive: true });
    renameSync(tempAbsolute, target);
    return this.derivedRelative(versionId);
  }

  removeDerived(directoryName: string, versionId: string): void {
    rmSync(this.derivedAbsolute(directoryName, versionId), { recursive: true, force: true });
  }

  removeDerivedTemp(directoryName: string, batchId: string, versionId: string): void {
    const relative = this.deriveTempRelative(batchId, versionId);
    rmSync(this.resolve(directoryName, relative), { recursive: true, force: true });
  }

  removeBatchStaging(directoryName: string, batchId: string): void {
    rmSync(this.resolve(directoryName, `staging/${batchId}`), { recursive: true, force: true });
  }

  rowStorePaths(directoryName: string, versionId: string): {
    rows: string;
    index: string;
    rejects: string;
    profile: string;
  } {
    const base = this.derivedAbsolute(directoryName, versionId);
    return {
      rows: path.join(base, 'rows.ndjson'),
      index: path.join(base, 'rows.index.json'),
      rejects: path.join(base, 'rejects.ndjson'),
      profile: path.join(base, 'profile.json')
    };
  }
}
