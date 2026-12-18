import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import path from 'node:path';
import { AppError } from '../../errors.js';

const DIRECTORY_PATTERN =
  /^project-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BACKUP_FILE_PATTERN = /^[A-Za-z0-9._-]+\.zip$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  '.npmrc',
  '.netrc',
  'id_rsa',
  'id_dsa',
  'id_ed25519',
  'credentials',
  'credentials.json',
  'secrets',
  'secrets.json'
]);

const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx']);

export interface ProjectFileSnapshot {
  path: string;
  sizeBytes: number;
  sha256: string;
  content: Buffer;
}

export interface ProjectFileScan {
  files: ProjectFileSnapshot[];
  totalBytes: number;
  excludedSensitiveFiles: number;
}

export interface ProjectStorageOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

const README_CONTENT = [
  '# DataPilot 项目文件',
  '',
  '此目录保存当前项目的文件。T1 只验证项目隔离与备份机制，不包含数据接入。',
  '原始文件、派生结果与缓存将在后续阶段按目录边界分别管理。',
  ''
].join('\n');

function isInside(parent: string, candidate: string): boolean {
  const base = path.resolve(parent);
  const target = path.resolve(candidate);
  return target === base || target.startsWith(`${base}${path.sep}`);
}

export function isSensitiveFileName(relativePath: string): boolean {
  const base = path.basename(relativePath).toLowerCase();
  if (SENSITIVE_BASENAMES.has(base)) {
    return true;
  }
  if (base.startsWith('.env.')) {
    return true;
  }
  if (base.startsWith('credentials') || base.startsWith('secrets')) {
    return true;
  }
  return SENSITIVE_EXTENSIONS.has(path.extname(base));
}

/** 校验备份中的相对文件路径，拒绝绝对路径、盘符、上跳与空段。 */
export function assertSafeRelativePath(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 240) {
    throw new AppError(400, 'BACKUP_INVALID', '备份文件路径为空或过长', {
      details: [{ path: 'files.path', message: '文件路径长度必须在 1–240 之间' }]
    });
  }
  if (raw.includes('\0') || raw.includes('\\')) {
    throw new AppError(400, 'BACKUP_INVALID', '备份包含非法路径分隔符', {
      details: [{ path: 'files.path', message: '不允许空字符或反斜杠' }]
    });
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw new AppError(400, 'BACKUP_INVALID', '备份包含绝对路径', {
      details: [{ path: 'files.path', message: '文件路径必须是相对路径' }]
    });
  }
  const segments = raw.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new AppError(400, 'BACKUP_INVALID', '备份包含路径上跳或空路径段', {
      details: [{ path: 'files.path', message: '不允许 .、.. 或空路径段' }]
    });
  }
  // Backups must restore consistently on Windows as well as Linux.
  if (segments.some(segment => /[<>:"|?*\x00-\x1f]|[. ]$/u.test(segment) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(segment))) {
    throw new AppError(400, 'BACKUP_INVALID', '备份包含与 Windows 不兼容的文件名',
      { details: [{ path: 'files.path', message: '请使用可跨系统恢复的文件名' }] });
  }
  return segments.join('/');
}

export class ProjectStorage {
  readonly projectsRoot: string;
  readonly backupsRoot: string;
  readonly tmpRoot: string;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;

  constructor(dataRoot: string, options: ProjectStorageOptions = {}) {
    this.projectsRoot = path.join(dataRoot, 'projects');
    this.backupsRoot = path.join(dataRoot, 'backups');
    this.tmpRoot = path.join(dataRoot, 'tmp');
    this.maxFiles = options.maxFiles ?? 500;
    this.maxFileBytes = options.maxFileBytes ?? 10 * 1024 * 1024;
    this.maxTotalBytes = options.maxTotalBytes ?? 25 * 1024 * 1024;
  }

  ensureRoots(): void {
    for (const directory of [this.projectsRoot, this.backupsRoot, this.tmpRoot]) {
      mkdirSync(directory, { recursive: true });
    }
  }

  directoryNameFor(projectId: string): string {
    if (!UUID_PATTERN.test(projectId)) {
      throw new AppError(400, 'PROJECT_DIRECTORY_INVALID', '项目 ID 非法，无法生成目录');
    }
    return `project-${projectId}`;
  }

  projectRoot(directoryName: string): string {
    if (!DIRECTORY_PATTERN.test(directoryName)) {
      throw new AppError(400, 'PROJECT_DIRECTORY_INVALID', '项目目录名非法');
    }
    const root = path.resolve(this.projectsRoot, directoryName);
    if (!isInside(this.projectsRoot, root) || root === path.resolve(this.projectsRoot)) {
      throw new AppError(400, 'PROJECT_DIRECTORY_INVALID', '项目目录逃逸授权根目录');
    }
    return root;
  }

  filesRoot(directoryName: string): string {
    return path.join(this.projectRoot(directoryName), 'files');
  }

  createWorkspace(directoryName: string): void {
    this.ensureRoots();
    const root = this.projectRoot(directoryName);
    if (existsSync(root)) {
      throw new AppError(409, 'STORAGE_UNAVAILABLE', '项目目录已存在，拒绝覆盖');
    }
    try {
      mkdirSync(root, { recursive: false });
      mkdirSync(path.join(root, 'files'), { recursive: true });
    } catch (error) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // 保留原始错误。
      }
      throw new AppError(500, 'STORAGE_UNAVAILABLE', '无法创建项目目录', { cause: error });
    }
  }

  ensureWorkspace(directoryName: string): void {
    this.ensureRoots();
    const root = this.projectRoot(directoryName);
    const files = path.join(root, 'files');
    mkdirSync(files, { recursive: true });
    const readme = path.join(files, 'README.md');
    if (!existsSync(readme)) {
      writeFileSync(readme, README_CONTENT, { encoding: 'utf8', flag: 'wx' });
    }
  }

  removeWorkspace(directoryName: string): void {
    const root = this.projectRoot(directoryName);
    rmSync(root, { recursive: true, force: true });
  }

  scanFiles(directoryName: string): ProjectFileScan {
    this.ensureWorkspace(directoryName);
    return this.inspectFiles(directoryName,true);
  }

  estimateFiles(directoryName:string) {
    const scan=this.inspectFiles(directoryName,false);
    return {bytes:scan.totalBytes,count:scan.files.length};
  }

  private inspectFiles(directoryName:string, read:boolean):ProjectFileScan {
    const filesRoot=this.filesRoot(directoryName);
    const root=lstatSync(filesRoot,{throwIfNoEntry:false});
    if(root&&(!root.isDirectory()||root.isSymbolicLink()))
      throw new AppError(409,'BACKUP_INVALID','项目文件目录不是原始目录，不能备份');
    const files: ProjectFileSnapshot[] = [];
    let totalBytes = 0;
    let excludedSensitiveFiles = 0;

    const walk = (current: string, relative: string): void => {
      const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      for (const entry of entries) {
        const fullPath = path.join(current, entry.name);
        const relativePath = relative.length > 0 ? `${relative}/${entry.name}` : entry.name;
        const stats = lstatSync(fullPath);
        if (stats.isSymbolicLink()) {
          throw new AppError(409, 'BACKUP_INVALID', '项目文件包含符号链接，已拒绝备份', {
            details: [{ path: 'files', message: relativePath }]
          });
        }
        if (entry.isDirectory()) {
          walk(fullPath, relativePath);
          continue;
        }
        if (!entry.isFile()) {
          continue;
        }
        if (isSensitiveFileName(relativePath)) {
          excludedSensitiveFiles += 1;
          continue;
        }
        if (stats.size > this.maxFileBytes) {
          throw new AppError(413, 'BACKUP_TOO_LARGE', '单个项目文件超过备份上限', {
            details: [{ path: 'files', message: `${relativePath} 超过 10 MiB` }]
          });
        }
        totalBytes += stats.size;
        if (totalBytes > this.maxTotalBytes) {
          throw new AppError(413, 'BACKUP_TOO_LARGE', '项目文件总大小超过备份上限', {
            details: [{ path: 'files', message: '项目文件总大小超过 25 MiB' }]
          });
        }
        if (files.length >= this.maxFiles) {
          throw new AppError(413, 'BACKUP_TOO_LARGE', '项目文件数量超过备份上限', {
            details: [{ path: 'files', message: `最多 ${this.maxFiles} 个文件` }]
          });
        }
        const content = read ? readFileSync(fullPath) : Buffer.alloc(0);
        files.push({
          path: relativePath,
          sizeBytes: stats.size,
          sha256: read ? createHash('sha256').update(content).digest('hex') : '',
          content
        });
      }
    };

    if(root)walk(filesRoot, '');
    return { files, totalBytes, excludedSensitiveFiles };
  }

  writeProjectFiles(
    directoryName: string,
    files: Array<{ path: string; content: Buffer }>
  ): number {
    const filesRoot = this.filesRoot(directoryName);
    mkdirSync(filesRoot, { recursive: true });
    let written = 0;
    for (const file of files) {
      const relative = assertSafeRelativePath(file.path);
      const target = path.resolve(filesRoot, relative);
      if (!isInside(filesRoot, target) || target === path.resolve(filesRoot)) {
        throw new AppError(400, 'BACKUP_INVALID', '恢复文件路径逃逸项目目录');
      }
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, file.content, { flag: 'wx' });
      written += 1;
    }
    return written;
  }

  backupDirectory(projectId: string): string {
    if (!UUID_PATTERN.test(projectId)) {
      throw new AppError(400, 'BACKUP_NOT_FOUND', '项目 ID 非法');
    }
    const directory = path.resolve(this.backupsRoot, projectId);
    if (!isInside(this.backupsRoot, directory)) {
      throw new AppError(400, 'BACKUP_INVALID', '备份目录逃逸授权根目录');
    }
    mkdirSync(directory, { recursive: true });
    return directory;
  }

  backupFilePath(projectId: string, fileName: string): string {
    if (!BACKUP_FILE_PATTERN.test(fileName) || fileName.includes('..')) {
      throw new AppError(400, 'BACKUP_INVALID', '备份文件名非法');
    }
    const file = path.resolve(this.backupDirectory(projectId), fileName);
    if (!isInside(this.backupsRoot, file)) {
      throw new AppError(400, 'BACKUP_INVALID', '备份文件路径逃逸授权根目录');
    }
    return file;
  }

  backupFileName(backupId: string): string {
    return `backup-${Date.now()}-${backupId.slice(0, 8)}.zip`;
  }

  newTempDirectory(prefix = 'restore'): string {
    mkdirSync(this.tmpRoot, { recursive: true });
    const directory = path.join(this.tmpRoot, `${prefix}-${randomUUID()}`);
    mkdirSync(directory, { recursive: false });
    return directory;
  }
}
