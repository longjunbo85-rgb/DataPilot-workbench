import { randomUUID } from 'node:crypto';
import type {
  CursorPage,
  Project,
  ProjectListQuery,
  ProjectListStatus,
  ProjectSort,
  ProjectStatus
} from '@datapilot/contracts';
import {
  PROJECT_DESCRIPTION_MAX_LENGTH,
  PROJECT_LAYER_MAX_LENGTH,
  PROJECT_MAX_LAYERS,
  PROJECT_NAME_MAX_LENGTH,
  PROJECT_TEMPLATES,
  getProjectTemplate,
  type ProjectTemplate
} from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import type { TaskEventRepository, EventPage } from '../tasks/events.js';
import type { ProjectActivityQuery } from './activity.js';
import type { CreateProjectResult, ProjectRepository } from './repository.js';
import type { ProjectStorage } from './storage.js';

export interface CreateProjectServiceInput {
  name: string;
  description?: string | null;
  templateId?: string;
  layers?: string[];
  idempotencyKey: string;
  workspaceId: string;
  actorId: string;
}

export interface UpdateProjectServiceInput {
  name?: string;
  description?: string | null;
  expectedRevision: number;
  actorId: string;
}

const SORT_VALUES: readonly ProjectSort[] = ['recent', 'created', 'name'];
const STATUS_VALUES: readonly ProjectListStatus[] = ['active', 'archived', 'all'];

export function normalizeName(raw: string): string {
  const name = raw.trim();
  if (name.length === 0 || name.length > PROJECT_NAME_MAX_LENGTH) {
    throw new AppError(400, 'VALIDATION_FAILED', '项目名称长度必须在 1–120 个字符之间', {
      details: [{ path: 'name', message: '名称不能为空且不能超过 120 个字符' }]
    });
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new AppError(400, 'VALIDATION_FAILED', '项目名称包含控制字符', {
      details: [{ path: 'name', message: '不允许控制字符' }]
    });
  }
  return name;
}

export function normalizeDescription(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === null) {
    return null;
  }
  const value = raw.trim();
  if (value.length === 0) {
    return null;
  }
  if (value.length > PROJECT_DESCRIPTION_MAX_LENGTH) {
    throw new AppError(400, 'VALIDATION_FAILED', '项目描述不能超过 1000 个字符', {
      details: [{ path: 'description', message: '描述过长' }]
    });
  }
  return value;
}

export function normalizeLayerList(raw: string[]): string[] {
  if (raw.length > PROJECT_MAX_LAYERS) {
    throw new AppError(400, 'VALIDATION_FAILED', `数据分层最多 ${PROJECT_MAX_LAYERS} 层`, {
      details: [{ path: 'layers', message: '请减少分层数量' }]
    });
  }
  const layers: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const layer = item.trim();
    if (layer.length === 0 || layer.length > PROJECT_LAYER_MAX_LENGTH) {
      throw new AppError(400, 'VALIDATION_FAILED', '数据分层名称长度无效', {
        details: [{ path: 'layers', message: '每层名称长度必须在 1–32 之间' }]
      });
    }
    if (/[\u0000-\u001f\u007f]/.test(layer)) {
      throw new AppError(400, 'VALIDATION_FAILED', '数据分层名称包含控制字符', {
        details: [{ path: 'layers', message: '不允许控制字符' }]
      });
    }
    if (seen.has(layer)) {
      throw new AppError(400, 'VALIDATION_FAILED', '数据分层名称重复', {
        details: [{ path: 'layers', message: `重复的分层：${layer}` }]
      });
    }
    seen.add(layer);
    layers.push(layer);
  }
  return layers;
}

export function normalizeLayers(raw: string[] | undefined, template: ProjectTemplate): string[] {
  if (raw !== undefined && !template.customLayersAllowed) {
    throw new AppError(400, 'VALIDATION_FAILED', '该模板不允许自定义分层', {
      details: [{ path: 'layers', message: '请使用模板预置分层或选择空白模板' }]
    });
  }
  return normalizeLayerList(raw ?? template.layers);
}

export function cloneConfig(config: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(config)) as Record<string, unknown>;
}

export class ProjectService {
  constructor(
    private readonly repo: ProjectRepository,
    private readonly events: TaskEventRepository,
    private readonly storage: ProjectStorage
  ) {}

  list(query: ProjectListQuery): CursorPage<Project> {
    const sort = SORT_VALUES.includes(query.sort ?? 'recent') ? (query.sort ?? 'recent') : 'recent';
    const status = STATUS_VALUES.includes(query.status ?? 'active')
      ? (query.status ?? 'active')
      : 'active';
    return this.repo.list({
      limit: query.limit ?? 50,
      cursor: query.cursor,
      q: query.q?.trim(),
      status,
      sort
    });
  }

  create(input: CreateProjectServiceInput): CreateProjectResult {
    const templateId = input.templateId ?? 'blank';
    const template = getProjectTemplate(templateId);
    if (!template) {
      throw new AppError(400, 'TEMPLATE_NOT_FOUND', '项目模板不存在', {
        details: [{ path: 'templateId', message: templateId }]
      });
    }

    const name = normalizeName(input.name);
    const description = normalizeDescription(input.description) ?? null;
    const layers = normalizeLayers(input.layers, template);
    const config = cloneConfig(template.config);

    const existing = this.repo.findByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      const sameRequest =
        existing.name === name &&
        existing.description === description &&
        existing.templateId === template.id &&
        existing.templateVersion === template.templateVersion &&
        existing.projectType === template.projectType &&
        JSON.stringify(existing.layers) === JSON.stringify(layers) &&
        JSON.stringify(existing.config) === JSON.stringify(config);
      if (!sameRequest || this.repo.restoreSourceSha256(existing.id)) {
        throw new AppError(
          409,
          'IDEMPOTENCY_KEY_REUSED',
          '该幂等键已用于不同请求，请更换 Idempotency-Key',
          {
            details: [{ path: 'Idempotency-Key', message: '同一幂等键不能承载不同项目内容' }]
          }
        );
      }
      return { project: existing, replayed: true };
    }

    const projectId = randomUUID();
    const directoryName = this.storage.directoryNameFor(projectId);
    this.storage.createWorkspace(directoryName);

    try {
      const result = this.repo.create({
        id: projectId,
        name,
        description,
        templateId: template.id,
        templateVersion: template.templateVersion,
        projectType: template.projectType,
        layers,
        config,
        directoryName,
        idempotencyKey: input.idempotencyKey,
        workspaceId: input.workspaceId,
        actorId: input.actorId
      });
      if (result.replayed) {
        this.storage.removeWorkspace(directoryName);
      } else {
        this.storage.ensureWorkspace(directoryName);
      }
      return result;
    } catch (error) {
      this.storage.removeWorkspace(directoryName);
      throw error;
    }
  }

  get(projectId: string): Project {
    const project = this.repo.findById(projectId);
    if (!project) {
      throw new AppError(404, 'PROJECT_NOT_FOUND', '项目不存在', {
        details: [{ path: 'projectId', message: projectId }]
      });
    }
    return project;
  }

  update(projectId: string, input: UpdateProjectServiceInput): Project {
    const name = input.name !== undefined ? normalizeName(input.name) : undefined;
    const description =
      input.description !== undefined ? normalizeDescription(input.description) : undefined;
    return this.repo.update(projectId, {
      name,
      description,
      expectedRevision: input.expectedRevision,
      actorId: input.actorId
    });
  }

  setStatus(projectId: string, status: ProjectStatus, expectedRevision: number, actorId: string): Project {
    return this.repo.setStatus(projectId, status, expectedRevision, actorId);
  }

  markOpened(projectId: string): Project {
    const project = this.repo.markOpened(projectId);
    this.storage.ensureWorkspace(project.directoryName);
    return project;
  }

  activity(projectId:string,query:ProjectActivityQuery) {
    this.get(projectId);
    return this.events.activity(projectId,query);
  }

  recentEvents(projectId: string, limit: number): EventPage {
    this.get(projectId);
    return this.events.recent(projectId, limit);
  }

  listEvents(projectId: string, after: number, limit: number): EventPage {
    this.get(projectId);
    return this.events.list(projectId, after, limit);
  }

  templates(): readonly ProjectTemplate[] {
    return PROJECT_TEMPLATES;
  }
}
