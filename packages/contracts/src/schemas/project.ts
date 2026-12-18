import {
  PROJECT_DESCRIPTION_MAX_LENGTH,
  PROJECT_LAYER_MAX_LENGTH,
  PROJECT_MAX_LAYERS,
  PROJECT_NAME_MAX_LENGTH
} from '../projects.js';

export const IDEMPOTENCY_KEY_MIN_LENGTH = 8;
export const IDEMPOTENCY_KEY_MAX_LENGTH = 128;

const uuidPattern =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$';

const isoUtcDateTimeSchema = {
  type: 'string',
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$'
} as const;

const nullableIsoUtcDateTimeSchema = {
  type: ['string', 'null'],
  pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$'
} as const;

const projectNameSchema = {
  type: 'string',
  minLength: 1,
  maxLength: PROJECT_NAME_MAX_LENGTH,
  pattern: '^(?=.*\\S)[^\\u0000-\\u001f\\u007f]+$'
} as const;

const projectDescriptionSchema = {
  type: ['string', 'null'],
  maxLength: PROJECT_DESCRIPTION_MAX_LENGTH,
  pattern: '^[^\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]*$'
} as const;

const projectLayersSchema = {
  type: 'array',
  maxItems: PROJECT_MAX_LAYERS,
  uniqueItems: true,
  items: {
    type: 'string',
    minLength: 1,
    maxLength: PROJECT_LAYER_MAX_LENGTH,
    pattern: '^(?=.*\\S)[^\\u0000-\\u001f\\u007f]+$'
  }
} as const;

export const projectIdParamSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['projectId'],
  properties: {
    projectId: { type: 'string', pattern: uuidPattern }
  }
} as const;

export const backupIdParamSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['projectId', 'backupId'],
  properties: {
    projectId: { type: 'string', pattern: uuidPattern },
    backupId: { type: 'string', pattern: uuidPattern }
  }
} as const;

export const idempotencyKeySchema = {
  type: 'string',
  minLength: IDEMPOTENCY_KEY_MIN_LENGTH,
  maxLength: IDEMPOTENCY_KEY_MAX_LENGTH,
  pattern: '^[A-Za-z0-9._:-]+$'
} as const;

export const createProjectRequestSchema = {
  $id: 'datapilot.createProjectRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['name'],
  properties: {
    name: projectNameSchema,
    description: projectDescriptionSchema,
    templateId: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._-]+$' },
    layers: projectLayersSchema
  }
} as const;

export const updateProjectRequestSchema = {
  $id: 'datapilot.updateProjectRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['expectedRevision'],
  minProperties: 2,
  properties: {
    name: projectNameSchema,
    description: projectDescriptionSchema,
    expectedRevision: { type: 'integer', minimum: 1 }
  }
} as const;

export const projectStatusRequestSchema = {
  $id: 'datapilot.projectStatusRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['status', 'expectedRevision'],
  properties: {
    status: { type: 'string', enum: ['active', 'archived'] },
    expectedRevision: { type: 'integer', minimum: 1 }
  }
} as const;

export const projectSchema = {
  $id: 'datapilot.project',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'name',
    'description',
    'revision',
    'workspaceId',
    'status',
    'templateId',
    'templateVersion',
    'projectType',
    'layers',
    'config',
    'directoryName',
    'createdAt',
    'updatedAt',
    'lastOpenedAt',
    'archivedAt',
    'restoredFromBackupId'
  ],
  properties: {
    id: { type: 'string', pattern: uuidPattern },
    name: projectNameSchema,
    description: projectDescriptionSchema,
    revision: { type: 'integer', minimum: 1 },
    workspaceId: { type: 'string', minLength: 1, maxLength: 128 },
    status: { type: 'string', enum: ['active', 'archived'] },
    templateId: { type: 'string', minLength: 1, maxLength: 64 },
    templateVersion: { type: 'integer', minimum: 1 },
    projectType: { type: 'string', minLength: 1, maxLength: 64 },
    layers: projectLayersSchema,
    config: { type: 'object' },
    directoryName: { type: 'string', pattern: '^project-[0-9a-fA-F-]{36}$' },
    createdAt: isoUtcDateTimeSchema,
    updatedAt: isoUtcDateTimeSchema,
    lastOpenedAt: nullableIsoUtcDateTimeSchema,
    archivedAt: nullableIsoUtcDateTimeSchema,
    restoredFromBackupId: { type: ['string', 'null'], pattern: uuidPattern }
  }
} as const;

export const projectListQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    q: { type: 'string', minLength: 1, maxLength: 80 },
    status: { type: 'string', enum: ['active', 'archived', 'all'], default: 'active' },
    sort: { type: 'string', enum: ['recent', 'created', 'name'], default: 'recent' },
    limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
    cursor: { type: 'string', minLength: 1, maxLength: 512 }
  }
} as const;

export const projectEventsQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    after: { type: 'integer', minimum: 0, maximum: 2147483647, default: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 }
  }
} as const;

export const projectRestoreQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: projectNameSchema
  }
} as const;

export const projectEventSchema = {
  $id: 'datapilot.projectEvent',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['cursor', 'projectId', 'taskId', 'type', 'occurredAt', 'safePayload'],
  properties: {
    cursor: { type: 'integer', minimum: 1 },
    projectId: { type: 'string', pattern: uuidPattern },
    taskId: { type: ['string', 'null'] },
    type: { type: 'string', minLength: 1, maxLength: 128 },
    occurredAt: isoUtcDateTimeSchema,
    safePayload: { type: 'object' }
  }
} as const;

export const projectBackupSchema = {
  $id: 'datapilot.projectBackup',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: [
    'id',
    'projectId',
    'fileName',
    'formatVersion',
    'projectRevision',
    'sizeBytes',
    'sha256',
    'createdAt',
    'createdBy'
  ],
  properties: {
    id: { type: 'string', pattern: uuidPattern },
    projectId: { type: 'string', pattern: uuidPattern },
    fileName: { type: 'string', minLength: 1, maxLength: 255 },
    formatVersion: { type: 'integer', minimum: 1 },
    projectRevision: { type: 'integer', minimum: 1 },
    sizeBytes: { type: 'integer', minimum: 0 },
    sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    createdAt: isoUtcDateTimeSchema,
    createdBy: { type: 'string', minLength: 1, maxLength: 128 }
  }
} as const;
