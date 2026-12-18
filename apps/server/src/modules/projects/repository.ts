import type { DatabaseSync } from 'node:sqlite';
import type {
  CursorPage,
  Project,
  ProjectListStatus,
  ProjectSort,
  ProjectStatus
} from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { MODEL_LAB_CONFIG_KEY } from '../../constants.js';
import { withTransaction } from '../../db/transaction.js';
import type { AuditRepository } from '../audit/repository.js';
import type { TaskEventRepository } from '../tasks/events.js';
import {
  decodeProjectCursor,
  encodeProjectCursor,
  projectSortKey
} from './cursor.js';

interface ProjectRow {
  id: string;
  name: string;
  description: string | null;
  template_id: string;
  template_version: number;
  project_type: string;
  layers: string;
  config: string;
  directory_name: string;
  revision: number;
  workspace_id: string;
  status: ProjectStatus;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
  last_opened_at: string | null;
  archived_at: string | null;
  restore_source_sha256: string | null;
  restore_source_backup_id: string | null;
}

export interface CreateProjectInput {
  id: string;
  name: string;
  description: string | null;
  templateId: string;
  templateVersion: number;
  projectType: string;
  layers: string[];
  config: Record<string, unknown>;
  directoryName: string;
  idempotencyKey: string;
  workspaceId: string;
  actorId: string;
  restoredFromBackupId?: string | null;
  restoreSourceSha256?: string | null;
  restoredFileCount?: number;
}

export interface CreateProjectResult {
  project: Project;
  replayed: boolean;
}

export interface UpdateProjectInput {
  name?: string;
  description?: string | null;
  expectedRevision: number;
  actorId: string;
}

export interface ListProjectsInput {
  limit: number;
  cursor?: string;
  q?: string;
  status: ProjectListStatus;
  sort: ProjectSort;
}

function parseLayers(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === 'string') ? parsed : [];
  } catch {
    return [];
  }
}

function portable(config: Record<string, unknown>): Record<string, unknown> {
  const { [MODEL_LAB_CONFIG_KEY]: _internal, ...settings } = config;
  return settings;
}

function parseConfig(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? portable(parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mapProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    revision: row.revision,
    workspaceId: row.workspace_id,
    status: row.status,
    templateId: row.template_id,
    templateVersion: row.template_version,
    projectType: row.project_type,
    layers: parseLayers(row.layers),
    config: parseConfig(row.config),
    directoryName: row.directory_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastOpenedAt: row.last_opened_at,
    archivedAt: row.archived_at,
    restoredFromBackupId: row.restore_source_backup_id
  };
}

const SELECT_COLUMNS = `id, name, description, template_id, template_version, project_type,
  layers, config, directory_name, revision, workspace_id, status, idempotency_key,
  created_at, updated_at, last_opened_at, archived_at, restore_source_sha256,
  restore_source_backup_id`;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function sortKeyExpression(sort: ProjectSort): string {
  if (sort === 'created') {
    return 'created_at';
  }
  if (sort === 'name') {
    return 'name';
  }
  return 'COALESCE(last_opened_at, created_at)';
}

function revisionConflict(row: ProjectRow, expectedRevision: number): AppError {
  return new AppError(
    409,
    'REVISION_CONFLICT',
    '项目已被其他窗口修改，请重新加载后再保存',
    {
      details: [
        {
          path: 'expectedRevision',
          message: `提交版本 ${expectedRevision}，当前版本 ${row.revision}`
        }
      ]
    }
  );
}

export class ProjectRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly events: TaskEventRepository,
    private readonly audit: AuditRepository
  ) {}

  list(input: ListProjectsInput): CursorPage<Project> {
    const cursor = input.cursor ? decodeProjectCursor(input.cursor) : null;
    if (cursor && cursor.sort !== input.sort) {
      throw new AppError(400, 'CURSOR_INVALID', '游标与当前排序不一致，请从第一页重新查询', {
        details: [{ path: 'cursor', message: '请勿在翻页时改变排序' }]
      });
    }

    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (input.status !== 'all') {
      conditions.push('status = ?');
      params.push(input.status);
    }
    if (input.q) {
      const pattern = `%${escapeLike(input.q)}%`;
      conditions.push(
        "(name LIKE ? ESCAPE '\\' OR COALESCE(description, '') LIKE ? ESCAPE '\\')"
      );
      params.push(pattern, pattern);
    }

    if (cursor) {
      if (input.sort === 'name') {
        conditions.push('(name > ? OR (name = ? AND id > ?))');
      } else {
        const key = sortKeyExpression(input.sort);
        conditions.push(`(${key} < ? OR (${key} = ? AND id < ?))`);
      }
      params.push(cursor.key, cursor.key, cursor.id);
    }

    const where = conditions.length > 0 ? conditions.join(' AND ') : '1 = 1';
    const order =
      input.sort === 'name'
        ? 'name ASC, id ASC'
        : `${sortKeyExpression(input.sort)} DESC, id DESC`;
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS} FROM projects
         WHERE ${where}
         ORDER BY ${order}
         LIMIT ?`
      )
      .all(...params, input.limit + 1) as unknown as ProjectRow[];

    const hasMore = rows.length > input.limit;
    const visible = hasMore ? rows.slice(0, input.limit) : rows;
    const last = visible.at(-1);

    return {
      items: visible.map(mapProject),
      nextCursor:
        hasMore && last
          ? encodeProjectCursor({
              sort: input.sort,
              key: projectSortKey(last, input.sort),
              id: last.id
            })
          : null
    };
  }

  findById(id: string): Project | null {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM projects WHERE id = ?`)
      .get(id) as ProjectRow | undefined;
    return row ? mapProject(row) : null;
  }

  findByIdempotencyKey(key: string): Project | null {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM projects WHERE idempotency_key = ?`)
      .get(key) as ProjectRow | undefined;
    return row ? mapProject(row) : null;
  }

  findByName(workspaceId: string, name: string): Project | null {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM projects WHERE workspace_id = ? AND name = ?`)
      .get(workspaceId, name) as ProjectRow | undefined;
    return row ? mapProject(row) : null;
  }

  restoreSourceSha256(projectId: string): string | null {
    const row = this.db
      .prepare('SELECT restore_source_sha256 FROM projects WHERE id = ?')
      .get(projectId) as { restore_source_sha256: string | null } | undefined;
    return row?.restore_source_sha256 ?? null;
  }

  create(input: CreateProjectInput): CreateProjectResult {
    return withTransaction(this.db, () => {
      const existingByKey = this.db
        .prepare(`SELECT ${SELECT_COLUMNS} FROM projects WHERE idempotency_key = ?`)
        .get(input.idempotencyKey) as ProjectRow | undefined;

      if (existingByKey) {
        const replayed = input.restoreSourceSha256
          ? existingByKey.restore_source_sha256 === input.restoreSourceSha256
          : this.matchesCreatePayload(existingByKey, input);
        if (!replayed) {
          throw new AppError(
            409,
            'IDEMPOTENCY_KEY_REUSED',
            '该幂等键已用于不同请求，请更换 Idempotency-Key',
            {
              details: [
                {
                  path: 'Idempotency-Key',
                  message: '同一幂等键不能承载不同项目内容或不同备份'
                }
              ]
            }
          );
        }
        return { project: mapProject(existingByKey), replayed: true };
      }

      const existingByName = this.db
        .prepare('SELECT id FROM projects WHERE workspace_id = ? AND name = ?')
        .get(input.workspaceId, input.name) as { id: string } | undefined;
      if (existingByName) {
        throw new AppError(409, 'PROJECT_NAME_CONFLICT', `同一工作区内已存在项目：${input.name}`, {
          details: [{ path: 'name', message: '项目名称必须唯一' }]
        });
      }

      const now = new Date().toISOString();
      const layersJson = JSON.stringify(input.layers);
      const configJson = JSON.stringify(portable(input.config));

      this.db
        .prepare(
          `INSERT INTO projects
             (id, name, description, template_id, template_version, project_type, layers, config,
              directory_name, revision, workspace_id, status, idempotency_key, created_at,
              updated_at, last_opened_at, archived_at, restore_source_sha256,
              restore_source_backup_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'active', ?, ?, ?, ?, NULL, ?, ?)`
        )
        .run(
          input.id,
          input.name,
          input.description,
          input.templateId,
          input.templateVersion,
          input.projectType,
          layersJson,
          configJson,
          input.directoryName,
          input.workspaceId,
          input.idempotencyKey,
          now,
          now,
          now,
          input.restoreSourceSha256 ?? null,
          input.restoredFromBackupId ?? null
        );

      const project = this.findByIdInternal(input.id);
      this.audit.append({
        projectId: project.id,
        actorId: input.actorId,
        subject: project.id,
        action: input.restoreSourceSha256 ? 'project.restore' : 'project.create',
        outcome: 'success',
        safeMetadata: {
          name: project.name,
          templateId: project.templateId,
          revision: project.revision,
          ...(input.restoreSourceSha256
            ? {
                sourceBackupId: input.restoredFromBackupId ?? null,
                sourceSha256: input.restoreSourceSha256
              }
            : {})
        }
      });
      this.events.append({
        projectId: project.id,
        taskId: null,
        type: input.restoreSourceSha256 ? 'project.restored' : 'project.created',
        safePayload: input.restoreSourceSha256
          ? {
              sourceBackupId: input.restoredFromBackupId ?? null,
              sourceSha256: input.restoreSourceSha256,
              fileCount: input.restoredFileCount ?? 0,
              revision: project.revision
            }
          : {
              name: project.name,
              templateId: project.templateId,
              revision: project.revision
            }
      });

      return { project, replayed: false };
    });
  }

  update(projectId: string, input: UpdateProjectInput): Project {
    return withTransaction(this.db, () => {
      const row = this.requireRow(projectId);
      if (row.status === 'archived') {
        throw new AppError(409, 'PROJECT_ARCHIVED', '已归档项目不能编辑，请先恢复项目');
      }
      if (row.revision !== input.expectedRevision) {
        throw revisionConflict(row, input.expectedRevision);
      }

      const name = input.name ?? row.name;
      const description = input.description !== undefined ? input.description : row.description;
      const changed: string[] = [];
      if (name !== row.name) {
        changed.push('name');
      }
      if (description !== row.description) {
        changed.push('description');
      }
      if (changed.length === 0) {
        return mapProject(row);
      }

      const conflict = this.db
        .prepare('SELECT id FROM projects WHERE workspace_id = ? AND name = ? AND id <> ?')
        .get(row.workspace_id, name, projectId) as { id: string } | undefined;
      if (conflict) {
        throw new AppError(409, 'PROJECT_NAME_CONFLICT', `同一工作区内已存在项目：${name}`, {
          details: [{ path: 'name', message: '项目名称必须唯一' }]
        });
      }

      const now = new Date().toISOString();
      this.db
        .prepare(
          `UPDATE projects
           SET name = ?, description = ?, revision = revision + 1, updated_at = ?
           WHERE id = ?`
        )
        .run(name, description, now, projectId);

      this.audit.append({
        projectId,
        actorId: input.actorId,
        subject: projectId,
        action: 'project.update',
        outcome: 'success',
        safeMetadata: { changed, revision: row.revision + 1 }
      });
      this.events.append({
        projectId,
        taskId: null,
        type: 'project.updated',
        safePayload: { changed, revision: row.revision + 1 }
      });

      return mapProject(this.requireRow(projectId));
    });
  }

  setStatus(
    projectId: string,
    status: ProjectStatus,
    expectedRevision: number,
    actorId: string
  ): Project {
    return withTransaction(this.db, () => {
      const row = this.requireRow(projectId);
      if (row.revision !== expectedRevision) {
        throw revisionConflict(row, expectedRevision);
      }
      if (row.status === status) {
        return mapProject(row);
      }

      const now = new Date().toISOString();
      const archivedAt = status === 'archived' ? now : null;
      this.db
        .prepare(
          `UPDATE projects
           SET status = ?, archived_at = ?, revision = revision + 1, updated_at = ?
           WHERE id = ?`
        )
        .run(status, archivedAt, now, projectId);

      const eventType = status === 'archived' ? 'project.archived' : 'project.unarchived';
      const auditAction = status === 'archived' ? 'project.archive' : 'project.unarchive';
      this.audit.append({
        projectId,
        actorId,
        subject: projectId,
        action: auditAction,
        outcome: 'success',
        safeMetadata: { revision: row.revision + 1, status }
      });
      this.events.append({
        projectId,
        taskId: null,
        type: eventType,
        safePayload: { revision: row.revision + 1, status }
      });

      return mapProject(this.requireRow(projectId));
    });
  }

  markOpened(projectId: string): Project {
    return withTransaction(this.db, () => {
      const row = this.requireRow(projectId);
      if (row.status === 'archived') {
        return mapProject(row);
      }
      const now = new Date().toISOString();
      this.db
        .prepare('UPDATE projects SET last_opened_at = ? WHERE id = ?')
        .run(now, projectId);
      this.events.append({
        projectId,
        taskId: null,
        type: 'project.opened',
        safePayload: { revision: row.revision }
      });
      return mapProject(this.requireRow(projectId));
    });
  }

  private requireRow(projectId: string): ProjectRow {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM projects WHERE id = ?`)
      .get(projectId) as ProjectRow | undefined;
    if (!row) {
      throw new AppError(404, 'PROJECT_NOT_FOUND', '项目不存在');
    }
    return row;
  }

  private findByIdInternal(projectId: string): Project {
    return mapProject(this.requireRow(projectId));
  }

  private matchesCreatePayload(row: ProjectRow, input: CreateProjectInput): boolean {
    return (
      row.name === input.name &&
      row.description === input.description &&
      row.template_id === input.templateId &&
      row.template_version === input.templateVersion &&
      row.project_type === input.projectType &&
      row.layers === JSON.stringify(input.layers) &&
      JSON.stringify(parseConfig(row.config)) === JSON.stringify(portable(input.config))
    );
  }
}
