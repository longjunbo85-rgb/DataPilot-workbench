import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  ApiFailure,
  ApiSuccess,
  Project,
  ProjectBackup,
  ProjectRestorePreview,
  ProjectRestoreResult
} from '@datapilot/contracts';
import { createTestRuntime, type TestRuntime } from './helpers.js';
import { ProjectStorage, assertSafeRelativePath } from '../src/modules/projects/storage.js';

let runtime: TestRuntime;

interface TestResponse {
  statusCode: number;
  headers: Record<string, string | number | string[] | undefined>;
  json(): unknown;
  rawPayload: Buffer;
}

function bodyOf<T>(response: TestResponse): T {
  return response.json() as T;
}

async function createProject(
  name: string,
  templateId = 'blank',
  layers?: string[],
  key = `key-${randomUUID()}`
): Promise<Project> {
  const response = await runtime.app.inject({
    method: 'POST',
    url: '/api/v1/projects',
    headers: { 'idempotency-key': key },
    payload: {
      name,
      templateId,
      ...(layers ? { layers } : {})
    }
  });
  expect(response.statusCode).toBe(201);
  return bodyOf<ApiSuccess<Project>>(response).data;
}

function filesDir(project: Project): string {
  return path.join(runtime.dataRoot, 'projects', project.directoryName, 'files');
}

function writeProjectFile(project: Project, name: string, content: string): void {
  const directory = filesDir(project);
  mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
  writeFileSync(path.join(directory, name), content, 'utf8');
}

async function createBackup(project: Project): Promise<ProjectBackup> {
  const response = await runtime.app.inject({
    method: 'POST',
    url: `/api/v1/projects/${project.id}/backups`
  });
  expect(response.statusCode).toBe(201);
  return bodyOf<ApiSuccess<ProjectBackup>>(response).data;
}

async function downloadBackup(project: Project, backup: ProjectBackup): Promise<Buffer> {
  const response = await runtime.app.inject({
    method: 'GET',
    url: `/api/v1/projects/${project.id}/backups/${backup.id}/download`
  });
  expect(response.statusCode).toBe(200);
  return response.rawPayload;
}

function manifestOf(buffer: Buffer): Record<string, unknown> {
  const zip = new AdmZip(buffer);
  const entry = zip.getEntry('manifest.json');
  expect(entry).not.toBeNull();
  return JSON.parse((entry as NonNullable<typeof entry>).getData().toString('utf8')) as Record<
    string,
    unknown
  >;
}

beforeAll(async () => {
  runtime = await createTestRuntime();
});

afterAll(async () => {
  await runtime.close();
});

describe('T1 项目模板、目录与幂等', () => {
  it('创建空白与模板项目，目录和分层独立', async () => {
    const blank = await createProject('空白项目');
    expect(blank.templateId).toBe('blank');
    expect(blank.layers).toEqual([]);
    expect(blank.directoryName).toBe(`project-${blank.id}`);
    expect(existsSync(path.join(filesDir(blank), 'README.md'))).toBe(true);
    expect(blank.lastOpenedAt).not.toBeNull();

    const warehouse = await createProject('离线仓库项目', 'warehouse');
    expect(warehouse.templateId).toBe('warehouse');
    expect(warehouse.layers).toEqual(['ODS', 'DWD', 'DWS', 'ADS']);
    expect(warehouse.config).toMatchObject({
      warehouse: { layers: ['ODS', 'DWD', 'DWS', 'ADS'], custom: false }
    });
    expect(warehouse.directoryName).not.toBe(blank.directoryName);

    const custom = await createProject('自定义分层项目', 'blank', ['RAW', 'CURATED', 'MART']);
    expect(custom.layers).toEqual(['RAW', 'CURATED', 'MART']);

    const list = await runtime.app.inject({ method: 'GET', url: '/api/v1/projects?limit=200' });
    const items = bodyOf<ApiSuccess<{ items: Project[] }>>(list).data.items;
    expect(items.map((item) => item.id)).toEqual(
      expect.arrayContaining([blank.id, warehouse.id, custom.id])
    );
  });

  it('同名项目被拒绝，不覆盖已有项目目录', async () => {
    const first = await createProject('同名保护项目');
    const before = readFileSync(path.join(filesDir(first), 'README.md'), 'utf8');

    const duplicate = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': `key-${randomUUID()}` },
      payload: { name: '同名保护项目', templateId: 'warehouse' }
    });
    expect(duplicate.statusCode).toBe(409);
    expect(bodyOf<ApiFailure>(duplicate).error.code).toBe('PROJECT_NAME_CONFLICT');

    const after = readFileSync(path.join(filesDir(first), 'README.md'), 'utf8');
    expect(after).toBe(before);
  });

  it('同一幂等键同请求重放，不同内容冲突', async () => {
    const key = `key-${randomUUID()}`;
    const first = await createProject('幂等项目', 'blank', undefined, key);

    const replay = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': key },
      payload: { name: '幂等项目', templateId: 'blank' }
    });
    expect(replay.statusCode).toBe(200);
    expect(bodyOf<ApiSuccess<Project>>(replay).data.id).toBe(first.id);

    const different = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': key },
      payload: { name: '幂等项目', templateId: 'warehouse' }
    });
    expect(different.statusCode).toBe(409);
    expect(bodyOf<ApiFailure>(different).error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('项目名称支持中英文与合理特殊字符且不影响目录', async () => {
    const name = '研发/数据 & 指标（2026）';
    const project = await createProject(name);
    expect(project.name).toBe(name);
    expect(project.directoryName).toMatch(/^project-[0-9a-f-]{36}$/);
    expect(project.directoryName).not.toContain('研发');
    expect(existsSync(path.join(runtime.dataRoot, 'projects', project.directoryName, 'files'))).toBe(
      true
    );
  });

  it('非自定义模板拒绝客户端覆盖分层', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': `key-${randomUUID()}` },
      payload: { name: '非法分层项目', templateId: 'warehouse', layers: ['X'] }
    });
    expect(response.statusCode).toBe(400);
    expect(bodyOf<ApiFailure>(response).error.code).toBe('VALIDATION_FAILED');
  });

  it('未知模板返回明确错误', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': `key-${randomUUID()}` },
      payload: { name: '未知模板项目', templateId: 'not-exists' }
    });
    expect(response.statusCode).toBe(400);
    expect(bodyOf<ApiFailure>(response).error.code).toBe('TEMPLATE_NOT_FOUND');
  });
});

describe('T1 项目更新、并发与生命周期', () => {
  it('更新名称与描述递增 revision，过期 revision 返回冲突', async () => {
    const project = await createProject('待编辑项目');
    const update = await runtime.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${project.id}`,
      payload: { name: '已编辑项目', description: '新的项目说明', expectedRevision: 1 }
    });
    expect(update.statusCode).toBe(200);
    const updated = bodyOf<ApiSuccess<Project>>(update).data;
    expect(updated.name).toBe('已编辑项目');
    expect(updated.description).toBe('新的项目说明');
    expect(updated.revision).toBe(2);

    const stale = await runtime.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${project.id}`,
      payload: { name: '过期编辑', expectedRevision: 1 }
    });
    expect(stale.statusCode).toBe(409);
    const failure = bodyOf<ApiFailure>(stale);
    expect(failure.error.code).toBe('REVISION_CONFLICT');
    expect(failure.error.details?.[0]?.message).toContain('当前版本 2');

    const current = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${project.id}`
    });
    expect(bodyOf<ApiSuccess<Project>>(current).data.name).toBe('已编辑项目');
  });

  it('归档后不可编辑，恢复后可继续编辑', async () => {
    const project = await createProject('归档生命周期项目');
    const archived = await runtime.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${project.id}/status`,
      payload: { status: 'archived', expectedRevision: 1 }
    });
    expect(archived.statusCode).toBe(200);
    const archivedProject = bodyOf<ApiSuccess<Project>>(archived).data;
    expect(archivedProject.status).toBe('archived');
    expect(archivedProject.archivedAt).not.toBeNull();
    expect(archivedProject.revision).toBe(2);

    const edit = await runtime.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${project.id}`,
      payload: { name: '归档后编辑', expectedRevision: 2 }
    });
    expect(edit.statusCode).toBe(409);
    expect(bodyOf<ApiFailure>(edit).error.code).toBe('PROJECT_ARCHIVED');

    const activeList = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects?q=${encodeURIComponent('归档生命周期项目')}`
    });
    expect(bodyOf<ApiSuccess<{ items: Project[] }>>(activeList).data.items).toEqual([]);

    const archivedList = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects?status=archived&q=${encodeURIComponent('归档生命周期项目')}`
    });
    expect(bodyOf<ApiSuccess<{ items: Project[] }>>(archivedList).data.items).toHaveLength(1);

    const restored = await runtime.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${project.id}/status`,
      payload: { status: 'active', expectedRevision: 2 }
    });
    expect(restored.statusCode).toBe(200);
    const active = bodyOf<ApiSuccess<Project>>(restored).data;
    expect(active.status).toBe('active');
    expect(active.archivedAt).toBeNull();
    expect(active.revision).toBe(3);

    const editAfter = await runtime.app.inject({
      method: 'PATCH',
      url: `/api/v1/projects/${project.id}`,
      payload: { description: '恢复后编辑', expectedRevision: 3 }
    });
    expect(editAfter.statusCode).toBe(200);
  });

  it('搜索、状态过滤与最近使用排序使用真实数据', async () => {
    const alpha = await createProject(`检索 Alpha ${randomUUID().slice(0, 6)}`);
    const beta = await createProject(`检索 Beta ${randomUUID().slice(0, 6)}`);

    const search = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects?q=${encodeURIComponent('检索 Alpha')}`
    });
    const items = bodyOf<ApiSuccess<{ items: Project[] }>>(search).data.items;
    expect(items.some((item) => item.id === alpha.id)).toBe(true);
    expect(items.some((item) => item.id === beta.id)).toBe(false);

    const opened = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${beta.id}/open`
    });
    expect(opened.statusCode).toBe(200);
    expect(bodyOf<ApiSuccess<Project>>(opened).data.lastOpenedAt).not.toBeNull();

    const recent = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/projects?sort=recent&limit=20'
    });
    const recentItems = bodyOf<ApiSuccess<{ items: Project[] }>>(recent).data.items;
    expect(recentItems[0]?.id).toBe(beta.id);
  });

  it('跨项目事件、目录与备份互不泄漏', async () => {
    const a = await createProject('隔离项目 A');
    const b = await createProject('隔离项目 B');
    writeProjectFile(a, 'a.txt', 'only-a');

    expect(filesDir(a)).not.toBe(filesDir(b));
    expect(readFileSync(path.join(filesDir(a), 'a.txt'), 'utf8')).toBe('only-a');
    expect(existsSync(path.join(filesDir(b), 'a.txt'))).toBe(false);

    const eventsA = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${a.id}/events?limit=50`
    });
    const eventsB = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${b.id}/events?limit=50`
    });
    const payloadA = JSON.stringify(bodyOf<ApiSuccess<{ items: unknown[] }>>(eventsA).data);
    const payloadB = JSON.stringify(bodyOf<ApiSuccess<{ items: unknown[] }>>(eventsB).data);
    expect(payloadA).not.toContain(b.id);
    expect(payloadB).not.toContain(a.id);

    const backupsA = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${a.id}/backups`
    });
    expect(bodyOf<ApiSuccess<{ items: ProjectBackup[] }>>(backupsA).data.items).toEqual([]);
  });
});

describe('T1 项目备份与恢复', () => {
  it('备份预览拒绝 on-disk 名称冲突，不先写入恢复目录', async () => {
    const project=await createProject('跨平台名称验证');
    const original=await downloadBackup(project,await createBackup(project));
    const zip=new AdmZip(original);
    const manifest=manifestOf(original);
    const files=manifest.files as Array<{path:string;sizeBytes:number;sha256:string}>;
    const entry=files[0]!;
    const duplicate=entry.path.toLowerCase() === entry.path ? entry.path.toUpperCase() : entry.path.toLowerCase();
    const content=zip.getEntry('files/'+entry.path)!.getData();
    zip.addFile('files/'+duplicate,content);
    zip.updateFile('manifest.json',Buffer.from(JSON.stringify({...manifest,
      files:[...files,{...entry,path:duplicate}]
    })));
    const result=await runtime.app.inject({
      method:'POST',url:'/api/v1/projects/restores/preview',
      headers:{'content-type':'application/zip'},payload:zip.toBuffer()
    });
    expect(result.statusCode).toBe(400);
    expect(bodyOf<ApiFailure>(result).error.code).toBe('BACKUP_INVALID');
  });

  it('仅配置 ZIP 不携带项目文件，恢复到新的项目标识并提示覆盖范围', async () => {
    const project=await createProject('仅设置备份');
    writeProjectFile(project,'private-notes.txt','不应进入配置备份');
    const result=await runtime.app.inject({
      method:'POST',url:`/api/v1/projects/${project.id}/backups?scope=configuration`
    });
    expect(result.statusCode).toBe(201);
    const {data: backup}=bodyOf<ApiSuccess<ProjectBackup>>(result);
    const buffer=await downloadBackup(project,backup);
    expect(new AdmZip(buffer).getEntries().map(entry=>entry.entryName)).toEqual(['manifest.json']);
    expect(manifestOf(buffer)).toMatchObject({scope:'configuration',projectId:project.id,files:[]});
    const preview=await runtime.app.inject({
      method:'POST',url:'/api/v1/projects/restores/preview',headers:{'content-type':'application/zip'},payload:buffer
    });
    expect(bodyOf<ApiSuccess<ProjectRestorePreview>>(preview).data.warnings).toContain(
      '此包只恢复项目配置，不含项目文件、数据资产或历史。'
    );
    const restore=await runtime.app.inject({
      method:'POST',url:`/api/v1/projects/${project.id}/backups/${backup.id}/restore`,
      headers:{'idempotency-key':`config-restore-${randomUUID()}`}
    });
    expect(restore.statusCode).toBe(201);
    const {data}=bodyOf<ApiSuccess<ProjectRestoreResult>>(restore);
    expect(data).toMatchObject({restoredFiles:0,restoredAssets:0});
    expect(data.project.id).not.toBe(project.id);
  });
  it('备份生成清单、文件哈希并排除疑似凭据文件', async () => {
    const project = await createProject('备份项目');
    writeProjectFile(project, 'notes.txt', 'hello backup');
    writeProjectFile(project, '.env', 'API_KEY=should-not-be-backed-up');
    writeProjectFile(project, 'id_rsa', 'PRIVATE KEY should not be backed up');

    const backup = await createBackup(project);
    expect(backup.projectId).toBe(project.id);
    expect(backup.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(backup.sizeBytes).toBeGreaterThan(0);

    const buffer = await downloadBackup(project, backup);
    const manifest = manifestOf(buffer);
    const manifestFiles = manifest.files as Array<{ path: string; sha256: string }>;
    expect(manifestFiles.map((file) => file.path)).toEqual(
      expect.arrayContaining(['README.md', 'notes.txt'])
    );
    expect(manifest.excludedSensitiveFiles).toBe(2);
    expect(buffer.includes(Buffer.from('should-not-be-backed-up'))).toBe(false);
    expect(buffer.includes(Buffer.from('PRIVATE KEY'))).toBe(false);

    const zip = new AdmZip(buffer);
    expect(zip.getEntry('files/.env')).toBeNull();
    expect(zip.getEntry('files/id_rsa')).toBeNull();
    const notes = zip.getEntry('files/notes.txt');
    expect(notes?.getData().toString('utf8')).toBe('hello backup');

    const list = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${project.id}/backups`
    });
    expect(bodyOf<ApiSuccess<{ items: ProjectBackup[] }>>(list).data.items[0]?.id).toBe(backup.id);
  });

  it('备份恢复创建独立项目，文件内容与哈希一致', async () => {
    const source = await createProject('待恢复备份项目');
    writeProjectFile(source, 'restore-me.txt', 'hash-me-please');
    const backup = await createBackup(source);
    const buffer = await downloadBackup(source, backup);

    const preview = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects/restores/preview',
      headers: { 'content-type': 'application/zip' },
      payload: buffer
    });
    expect(preview.statusCode).toBe(200);
    const previewData = bodyOf<ApiSuccess<ProjectRestorePreview>>(preview).data;
    expect(previewData.fileCount).toBeGreaterThanOrEqual(2);
    expect(previewData.projectName).toBe('待恢复备份项目');

    const beforeCount = bodyOf<ApiSuccess<{ items: Project[] }>>(
      await runtime.app.inject({ method: 'GET', url: '/api/v1/projects?limit=200' })
    ).data.items.length;

    const restore = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${source.id}/backups/${backup.id}/restore`,
      headers: { 'idempotency-key': `restore-${randomUUID()}` }
    });
    expect(restore.statusCode).toBe(201);
    const result = bodyOf<ApiSuccess<ProjectRestoreResult>>(restore).data;
    expect(result.project.id).not.toBe(source.id);
    expect(result.project.name).toContain('待恢复备份项目');
    expect(result.project.directoryName).not.toBe(source.directoryName);
    expect(result.restoredFiles).toBeGreaterThanOrEqual(2);

    const restoredFile = path.join(filesDir(result.project), 'restore-me.txt');
    const restoredContent = readFileSync(restoredFile);
    expect(restoredContent.toString('utf8')).toBe('hash-me-please');
    expect(createHash('sha256').update(restoredContent).digest('hex')).toBe(
      createHash('sha256').update('hash-me-please').digest('hex')
    );
    expect(result.sourceSha256).toBe(backup.sha256);

    const afterCount = bodyOf<ApiSuccess<{ items: Project[] }>>(
      await runtime.app.inject({ method: 'GET', url: '/api/v1/projects?limit=200' })
    ).data.items.length;
    expect(afterCount).toBe(beforeCount + 1);

    // 原项目内容保持不变
    expect(readFileSync(path.join(filesDir(source), 'restore-me.txt'), 'utf8')).toBe(
      'hash-me-please'
    );
  });

  it('恢复幂等键重放返回同一项目，不同备份冲突', async () => {
    const source = await createProject('恢复幂等项目');
    const backup = await createBackup(source);
    const key = `restore-key-${randomUUID()}`;

    const first = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${source.id}/backups/${backup.id}/restore`,
      headers: { 'idempotency-key': key }
    });
    expect(first.statusCode).toBe(201);
    const firstProject = bodyOf<ApiSuccess<ProjectRestoreResult>>(first).data.project;

    const replay = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${source.id}/backups/${backup.id}/restore`,
      headers: { 'idempotency-key': key }
    });
    expect(replay.statusCode).toBe(201);
    expect(bodyOf<ApiSuccess<ProjectRestoreResult>>(replay).data.project.id).toBe(firstProject.id);

    const secondSource = await createProject('恢复冲突项目');
    const secondBackup = await createBackup(secondSource);
    const conflict = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/${secondSource.id}/backups/${secondBackup.id}/restore`,
      headers: { 'idempotency-key': key }
    });
    expect(conflict.statusCode).toBe(409);
    expect(bodyOf<ApiFailure>(conflict).error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('损坏备份、格式不兼容、路径穿越、缺失文件与压缩炸弹被拦截', async () => {
    const corrupt = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects/restores/preview',
      headers: { 'content-type': 'application/zip' },
      payload: Buffer.from('not-a-zip')
    });
    expect(corrupt.statusCode).toBe(400);
    expect(bodyOf<ApiFailure>(corrupt).error.code).toBe('BACKUP_INVALID');

    const source = await createProject('恶意备份源');
    writeProjectFile(source, 'safe.txt', 'safe');
    const valid = await downloadBackup(source, await createBackup(source));
    const manifest = manifestOf(valid) as {
      formatVersion: number;
      files: Array<{ path: string; sizeBytes: number; sha256: string }>;
      project: Record<string, unknown>;
    };

    const incompatible = { ...manifest, formatVersion: 99 };
    const incompatibleZip = new AdmZip();
    incompatibleZip.addFile('manifest.json', Buffer.from(JSON.stringify(incompatible)));
    const incompatibleResponse = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects/restores/preview',
      headers: { 'content-type': 'application/zip' },
      payload: incompatibleZip.toBuffer()
    });
    expect(incompatibleResponse.statusCode).toBe(400);
    expect(bodyOf<ApiFailure>(incompatibleResponse).error.code).toBe('BACKUP_INVALID');

    const traversalManifest = {
      ...manifest,
      files: [
        ...manifest.files,
        { path: '../evil.txt', sizeBytes: 4, sha256: 'a'.repeat(64) }
      ]
    };
    const traversalZip = new AdmZip();
    traversalZip.addFile('manifest.json', Buffer.from(JSON.stringify(traversalManifest)));
    traversalZip.addFile('files/../evil.txt', Buffer.from('evil'));
    const traversal = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects/restores/preview',
      headers: { 'content-type': 'application/zip' },
      payload: traversalZip.toBuffer()
    });
    expect(traversal.statusCode).toBe(400);
    expect(bodyOf<ApiFailure>(traversal).error.code).toBe('BACKUP_INVALID');

    const missingZip = new AdmZip();
    missingZip.addFile('manifest.json', Buffer.from(JSON.stringify(manifest)));
    const missing = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects/restores/preview',
      headers: { 'content-type': 'application/zip' },
      payload: missingZip.toBuffer()
    });
    expect(missing.statusCode).toBe(400);
    expect(bodyOf<ApiFailure>(missing).error.code).toBe('BACKUP_INVALID');

    const bombContent = Buffer.alloc(2 * 1024 * 1024, 0);
    const bombManifest = {
      ...manifest,
      files: [
        {
          path: 'bomb.bin',
          sizeBytes: bombContent.byteLength,
          sha256: createHash('sha256').update(bombContent).digest('hex')
        }
      ]
    };
    const bombZip = new AdmZip();
    bombZip.addFile('manifest.json', Buffer.from(JSON.stringify(bombManifest)));
    bombZip.addFile('files/bomb.bin', bombContent);
    const bomb = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects/restores/preview',
      headers: { 'content-type': 'application/zip' },
      payload: bombZip.toBuffer()
    });
    expect(bomb.statusCode).toBeGreaterThanOrEqual(400);
    expect(['BACKUP_INVALID', 'BACKUP_TOO_LARGE']).toContain(
      bodyOf<ApiFailure>(bomb).error.code
    );
  });

  it('恢复名称冲突可由调用方阻止，预览给出建议名称', async () => {
    const source = await createProject('名称冲突源');
    const backup = await createBackup(source);
    const buffer = await downloadBackup(source, backup);

    const preview = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects/restores/preview',
      headers: { 'content-type': 'application/zip' },
      payload: buffer
    });
    const previewData = bodyOf<ApiSuccess<ProjectRestorePreview>>(preview).data;
    expect(previewData.nameConflict).toBe(true);
    expect(previewData.suggestedName).not.toBe(previewData.projectName);

    const conflict = await runtime.app.inject({
      method: 'POST',
      url: `/api/v1/projects/restores?name=${encodeURIComponent('名称冲突源')}`,
      headers: {
        'content-type': 'application/zip',
        'idempotency-key': `restore-${randomUUID()}`
      },
      payload: buffer
    });
    expect(conflict.statusCode).toBe(409);
    expect(bodyOf<ApiFailure>(conflict).error.code).toBe('PROJECT_NAME_CONFLICT');
  });

  it('路径安全工具拒绝绝对路径与目录逃逸', () => {
    expect(() => assertSafeRelativePath('../evil.txt')).toThrow();
    expect(() => assertSafeRelativePath('/etc/passwd')).toThrow();
    expect(() => assertSafeRelativePath('C:/Windows/x')).toThrow();
    expect(() => assertSafeRelativePath('safe/file.txt')).not.toThrow();

    const storage = new ProjectStorage(runtime.dataRoot);
    expect(() => storage.projectRoot('project-../../escape')).toThrow();
    expect(() => storage.projectRoot('project-not-a-uuid')).toThrow();
  });
});

describe('T1 服务重启与迁移兼容', () => {
  it('关闭并重新打开服务后项目仍可读取', async () => {
    const first = await createTestRuntime({}, { cleanup: false });
    let project: Project;
    try {
      const response = await first.app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: { 'idempotency-key': 'restart-key-0001' },
        payload: { name: '重启持久化项目' }
      });
      expect(response.statusCode).toBe(201);
      project = bodyOf<ApiSuccess<Project>>(response).data;
    } finally {
      await first.close();
    }

    const second = await createTestRuntime(
      { DATAPILOT_DATA_ROOT: first.dataRoot },
      { dataRoot: first.dataRoot, cleanup: false }
    );
    try {
      const response = await second.app.inject({
        method: 'GET',
        url: `/api/v1/projects/${project.id}`
      });
      expect(response.statusCode).toBe(200);
      const loaded = bodyOf<ApiSuccess<Project>>(response).data;
      expect(loaded.name).toBe('重启持久化项目');
      expect(loaded.directoryName).toBe(project.directoryName);
      expect(
        existsSync(path.join(second.dataRoot, 'projects', loaded.directoryName, 'files'))
      ).toBe(true);
    } finally {
      await second.close();
      rmSync(first.dataRoot, { recursive: true, force: true });
    }
  });
});
