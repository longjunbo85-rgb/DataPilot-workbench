import { MAX_ISSUE_PAGE_SIZE, RULE_DESCRIPTION_MAX_LENGTH, RULE_NAME_MAX_LENGTH } from '../quality.js';

const uuidPattern =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$';
const uuid = { type: 'string', pattern: uuidPattern } as const;

const ruleArgsSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    fieldKeys: {
      type: 'array',
      maxItems: 20,
      items: { type: 'string', minLength: 1, maxLength: 120 }
    },
    keyFields: {
      type: 'array',
      maxItems: 8,
      items: { type: 'string', minLength: 1, maxLength: 120 }
    },
    targetType: {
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
    },
    pattern: { type: 'string', minLength: 1, maxLength: 300 },
    patternPreset: { type: 'string', enum: ['email', 'phone_cn', 'code', 'uuid'] },
    allowedValues: {
      type: 'array',
      maxItems: 100,
      items: { type: 'string', maxLength: 120 }
    },
    min: { type: 'string', maxLength: 40 },
    max: { type: 'string', maxLength: 40 },
    allowNegative: { type: 'boolean' },
    scale: { type: 'integer', minimum: 0, maximum: 8 },
    compare: {
      type: 'object',
      additionalProperties: false,
      required: ['left', 'op'],
      properties: {
        left: { type: 'string', minLength: 1, maxLength: 120 },
        op: { type: 'string', enum: ['eq', 'ne', 'lt', 'lte', 'gt', 'gte'] },
        rightField: { type: 'string', minLength: 1, maxLength: 120 },
        rightValue: { type: 'string', maxLength: 120 }
      }
    },
    treatEmptyAsNull: { type: 'boolean' }
  }
} as const;

export const ruleIdParamSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['projectId', 'ruleId'],
  properties: { projectId: uuid, ruleId: uuid }
} as const;

export const mappingIdParamSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['projectId', 'mappingId'],
  properties: { projectId: uuid, mappingId: uuid }
} as const;

export const qualityBatchParamSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['projectId', 'batchId'],
  properties: { projectId: uuid, batchId: uuid }
} as const;

export const qualityIssueParamSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['projectId', 'batchId', 'issueId'],
  properties: { projectId: uuid, batchId: uuid, issueId: uuid }
} as const;

export const issueStatusRequestSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['status'],
  properties: {
    status: { type: 'string', enum: ['open', 'accepted', 'ignored', 'resolved'] }
  }
} as const;

export const qualityMappingListQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    assetId: uuid,
    assetVersionId: uuid
  }
} as const;

export const cleaningPlanListQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    assetId: uuid,
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
  }
} as const;

export const cleaningPlanParamSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['projectId', 'planId'],
  properties: { projectId: uuid, planId: uuid }
} as const;

export const createQualityRuleRequestSchema = {
  $id: 'datapilot.createQualityRuleRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['name', 'kind', 'args'],
  properties: {
    name: {
      type: 'string',
      minLength: 1,
      maxLength: RULE_NAME_MAX_LENGTH,
      pattern: '^(?=.*\\S)[^\\u0000-\\u001f\\u007f]+$'
    },
    description: { type: ['string', 'null'], maxLength: RULE_DESCRIPTION_MAX_LENGTH },
    kind: {
      type: 'string',
      enum: [
        'not_null',
        'exact_duplicate',
        'primary_key_missing',
        'primary_key_unique',
        'conflicting_key',
        'type_check',
        'numeric_range',
        'date_check',
        'text_pattern',
        'regex',
        'enum_values',
        'placeholder_value',
        'cross_field',
        'cross_part_duplicate'
      ]
    },
    severity: { type: 'string', enum: ['blocking', 'warning', 'info'], default: 'warning' },
    args: ruleArgsSchema
  }
} as const;

export const updateQualityRuleRequestSchema = {
  $id: 'datapilot.updateQualityRuleRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['expectedVersion'],
  minProperties: 2,
  properties: {
    name: {
      type: 'string',
      minLength: 1,
      maxLength: RULE_NAME_MAX_LENGTH,
      pattern: '^(?=.*\\S)[^\\u0000-\\u001f\\u007f]+$'
    },
    description: { type: ['string', 'null'], maxLength: RULE_DESCRIPTION_MAX_LENGTH },
    severity: { type: 'string', enum: ['blocking', 'warning', 'info'] },
    args: ruleArgsSchema,
    expectedVersion: { type: 'integer', minimum: 1 }
  }
} as const;

export const createRuleMappingRequestSchema = {
  $id: 'datapilot.createRuleMappingRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['ruleId', 'assetVersionId'],
  properties: {
    ruleId: uuid,
    assetVersionId: uuid,
    fieldKeys: {
      type: 'array',
      maxItems: 20,
      items: { type: 'string', minLength: 1, maxLength: 120 }
    }
  }
} as const;

export const startQualityBatchRequestSchema = {
  $id: 'datapilot.startQualityBatchRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['assetVersionId'],
  properties: {
    assetVersionId: uuid,
    ruleIds: { type: 'array', maxItems: 60, items: uuid }
  }
} as const;

export const qualityIssueQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    severity: { type: 'string', enum: ['blocking', 'warning', 'info'] },
    ruleId: uuid,
    fieldKey: { type: 'string', maxLength: 120 },
    status: { type: 'string', enum: ['open', 'accepted', 'ignored', 'resolved'] },
    q: { type: 'string', maxLength: 120 },
    offset: { type: 'integer', minimum: 0, maximum: 10000000, default: 0 },
    limit: { type: 'integer', minimum: 1, maximum: MAX_ISSUE_PAGE_SIZE, default: 50 }
  }
} as const;

export const qualityBatchListQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    assetId: uuid,
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
  }
} as const;

export const createCleaningPlanRequestSchema = {
  $id: 'datapilot.createCleaningPlanRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['assetVersionId'],
  properties: {
    assetVersionId: uuid,
    batchId: uuid,
    keyFields: {
      type: 'array',
      maxItems: 8,
      items: { type: 'string', minLength: 1, maxLength: 120 }
    },
    options: {
      type: 'object',
      additionalProperties: false,
      properties: {
        actions: {
          type: 'array',
          maxItems: 5,
          items: {
            type: 'string',
            enum: [
              'trim_whitespace',
              'normalize_placeholder',
              'normalize_date',
              'unit_conversion',
              'remove_exact_duplicates'
            ]
          }
        },
        removeExactDuplicates: { type: 'boolean' },
        placeholders: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string', maxLength: 40 }
        },
        confirmedPlaceholderFields: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string', minLength: 1, maxLength: 120 }
        },
        dateOutputFormat: { type: 'string', enum: ['iso_date'] },
        unitConversion: {
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['fieldKey', 'from', 'to', 'factor'],
          properties: {
            fieldKey: { type: 'string', minLength: 1, maxLength: 120 },
            from: { type: 'string', minLength: 1, maxLength: 20 },
            to: { type: 'string', minLength: 1, maxLength: 20 },
            factor: { type: 'string', minLength: 1, maxLength: 20 }
          }
        }
      }
    }
  }
} as const;

export const executeCleaningPlanRequestSchema = {
  $id: 'datapilot.executeCleaningPlanRequest',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['expectedVersionId'],
  properties: {
    expectedVersionId: uuid,
    expectedAssetRevision: { type: 'integer', minimum: 1 }
  }
} as const;

export const qualityExportQuerySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['kind'],
  properties: {
    kind: {
      type: 'string',
      enum: [
        'cleaned_csv',
        'issues_csv',
        'rejects_csv',
        'review_csv',
        'changes_csv',
        'report_html',
        'report_json'
      ]
    },
    batchId: uuid
  }
} as const;
