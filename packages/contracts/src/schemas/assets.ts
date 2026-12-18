import {
  ASSET_DESCRIPTION_MAX_LENGTH,
  ASSET_NAME_MAX_LENGTH,
  DATASOURCE_NAME_MAX_LENGTH
} from '../assets.js';

const uuidPattern =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$';

const nameSchema = (maxLength: number) => ({
  type: 'string',
  minLength: 1,
  maxLength,
  pattern: '^(?=.*\\S)[^\\u0000-\\u001f\\u007f]+$'
});

const uuid = { type: 'string', pattern: uuidPattern } as const;

export const projectScopedParamSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['projectId'],
  properties: { projectId: uuid }
} as const;

export const datasourceIdParamSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['projectId', 'sourceId'],
  properties: { projectId: uuid, sourceId: uuid }
} as const;

export const assetIdParamSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['projectId', 'assetId'],
  properties: { projectId: uuid, assetId: uuid }
} as const;

export const ingestBatchParamSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['projectId', 'batchId'],
  properties: { projectId: uuid, batchId: uuid }
} as const;

export const ingestFileParamSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['projectId', 'batchId', 'fileId'],
  properties: { projectId: uuid, batchId: uuid, fileId: uuid }
} as const;

export const createDataSourceRequestSchema = {
  $id: 'datapilot.createDataSourceRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['name'],
  properties: {
    name: nameSchema(DATASOURCE_NAME_MAX_LENGTH),
    kind: {
      type: 'string',
      enum: ['local_file', 'local_directory', 'sqlite', 'mysql', 'postgresql', 'hdfs', 'hive', 'other']
    },
    scope: { type: 'string', maxLength: 512 }
  }
} as const;

export const updateDataSourceRequestSchema = {
  $id: 'datapilot.updateDataSourceRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  minProperties: 1,
  properties: {
    name: nameSchema(DATASOURCE_NAME_MAX_LENGTH),
    status: { type: 'string', enum: ['enabled', 'disabled'] }
  }
} as const;

export const createIngestBatchRequestSchema = {
  $id: 'datapilot.createIngestBatchRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['sourceId'],
  properties: { sourceId: uuid }
} as const;

const groupPatchSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['groupId'],
  properties: {
    groupId: { type: 'string', minLength: 1, maxLength: 120 },
    tableName: { type: 'string', minLength: 1, maxLength: 120 },
    fileIds: { type: 'array', maxItems: 200, items: uuid },
    mode: { type: 'string', enum: ['row_parts', 'field_split'] },
    declaredParts: { type: ['integer', 'null'], minimum: 1, maximum: 500 },
    targetAssetId: { type: ['string', 'null'], pattern: uuidPattern }
  }
} as const;

export const confirmIngestGroupsRequestSchema = {
  $id: 'datapilot.confirmIngestGroupsRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['groups'],
  properties: {
    groups: { type: 'array', minItems: 1, maxItems: 50, items: groupPatchSchema }
  }
} as const;

export const commitIngestRequestSchema = {
  $id: 'datapilot.commitIngestRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  properties: {
    groups: { type: 'array', maxItems: 50, items: groupPatchSchema },
    groupIds: { type: 'array', minItems: 1, maxItems: 50, uniqueItems: true,
      items: { anyOf: [uuid, { type: 'string', pattern: '^g_[a-f0-9]{12}_[a-f0-9]{8}$' }] } }
  }
} as const;

export const updateAssetRequestSchema = {
  $id: 'datapilot.updateAssetRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['expectedRevision'],
  minProperties: 2,
  properties: {
    name: nameSchema(ASSET_NAME_MAX_LENGTH),
    description: {
      type: ['string', 'null'],
      maxLength: ASSET_DESCRIPTION_MAX_LENGTH
    },
    expectedRevision: { type: 'integer', minimum: 1 }
  }
} as const;

export const confirmFieldTypeRequestSchema = {
  $id: 'datapilot.confirmFieldTypeRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['fieldKey', 'logicalType'],
  properties: {
    fieldKey: { type: 'string', minLength: 1, maxLength: 120 },
    logicalType: {
      type: 'string',
      enum: [
        'string',
        'text',
        'integer',
        'bigint',
        'decimal',
        'float',
        'boolean',
        'date',
        'time',
        'timestamp',
        'unknown'
      ]
    }
  }
} as const;

export const assetListQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sourceId: uuid,
    q: { type: 'string', maxLength: 80 },
    limit: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
    offset: { type: 'integer', minimum: 0, maximum: 100000, default: 0 }
  }
} as const;

export const assetPreviewQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    versionId: uuid,
    offset: { type: 'integer', minimum: 0, maximum: 10000000, default: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
  }
} as const;

export const parseRejectQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    versionId: uuid,
    offset: { type: 'integer', minimum: 0, maximum: 10000000, default: 0 },
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
  }
} as const;

export const ingestFilesQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 200 },
    path: { type: 'string', maxLength: 300 }
  }
} as const;
