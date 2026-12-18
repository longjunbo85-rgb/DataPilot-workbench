import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 从当前模块位置向上查找带 name=datapilot 的根 package.json。
 * 兼容 tsx 运行 src 与 tsc 运行 dist 两种方式。
 */
export function findRepoRoot(startDir: string): string {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < 10; depth += 1) {
    const pkgPath = path.join(current, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string };
        if (pkg.name === 'datapilot') {
          return current;
        }
      } catch {
        // 继续向上查找，损坏的中间 package.json 不应中断定位。
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  throw new Error('无法定位 DataPilot 仓库根目录（未找到 name=datapilot 的 package.json）');
}

export const repoRoot = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));

export interface PathLayout {
  repoRoot: string;
  dataRoot: string;
  databaseFile: string;
  migrationsDir: string;
  webDist: string;
  logDir: string;
  workspaceDirs: {
    original: string;
    staging: string;
    derived: string;
    cache: string;
    tmp: string;
  };
}

export function createPathLayout(input: {
  repoRoot: string;
  dataRoot: string;
  databaseFile: string;
}): PathLayout {
  return {
    repoRoot: input.repoRoot,
    dataRoot: input.dataRoot,
    databaseFile: input.databaseFile,
    migrationsDir: path.join(input.repoRoot, 'db', 'migrations'),
    webDist: path.join(input.repoRoot, 'apps', 'web', 'dist'),
    logDir: path.join(input.dataRoot, 'logs'),
    workspaceDirs: {
      original: path.join(input.dataRoot, 'original'),
      staging: path.join(input.dataRoot, 'staging'),
      derived: path.join(input.dataRoot, 'derived'),
      cache: path.join(input.dataRoot, 'cache'),
      tmp: path.join(input.dataRoot, 'tmp')
    }
  };
}

/**
 * 建立运行目录边界：原始、暂存、派生、缓存、临时、日志与数据库目录彼此分离。
 * 原始文件后续只读写入 original，派生结果不得写回原始目录。
 */
export function ensureRuntimeDirectories(layout: PathLayout): void {
  const directories = [
    layout.dataRoot,
    layout.logDir,
    path.dirname(layout.databaseFile),
    layout.workspaceDirs.original,
    layout.workspaceDirs.staging,
    layout.workspaceDirs.derived,
    layout.workspaceDirs.cache,
    layout.workspaceDirs.tmp
  ];
  for (const directory of directories) {
    mkdirSync(directory, { recursive: true });
  }
}
