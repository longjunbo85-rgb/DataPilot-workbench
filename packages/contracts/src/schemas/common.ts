import { ERROR_CODES } from '../errors.js';

const errorDetailSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['path', 'message'],
  properties: {
    path: { type: 'string', maxLength: 256 },
    message: { type: 'string', maxLength: 512 }
  }
} as const;

export const apiErrorSchema = {
  $id: 'datapilot.apiError',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['code', 'message', 'traceId', 'retryable'],
  properties: {
    code: { type: 'string', enum: [...ERROR_CODES] },
    message: { type: 'string', minLength: 1, maxLength: 1024 },
    traceId: { type: 'string', minLength: 1, maxLength: 128 },
    retryable: { type: 'boolean' },
    details: {
      type: 'array',
      maxItems: 50,
      items: errorDetailSchema
    }
  }
} as const;

export const apiFailureSchema = {
  $id: 'datapilot.apiFailure',
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  required: ['error'],
  properties: {
    error: { $ref: 'datapilot.apiError' }
  }
} as const;
