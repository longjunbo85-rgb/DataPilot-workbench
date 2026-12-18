import type { FastifyInstance } from 'fastify';
import { projectScopedParamSchema } from '@datapilot/contracts';
import { success } from '../../http/envelope.js';
import { AppError } from '../../errors.js';
import type { RelationInput } from './diagnostics.js';
import {
  confirmRelationship, createCandidate, listRelationships, preview, suggestions,
  type RelationshipDeps
} from './service.js';

const id = { type: 'string', pattern: '^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$' };
const field = { type: 'string', minLength: 1, maxLength: 512 };
const sequence = { type: 'array', minItems: 1, maxItems: 8, uniqueItems: true, items: field };
const days = { type: 'integer', minimum: -36525, maximum: 36525 };
const spec = {
  type: 'object', additionalProperties: false,
  required: ['leftAssetId', 'rightAssetId', 'leftVersionId', 'rightVersionId', 'leftKeys', 'rightKeys', 'cardinality'],
  properties: {
    leftAssetId: id, rightAssetId: id, leftVersionId: id, rightVersionId: id,
    leftKeys: sequence, rightKeys: sequence,
    cardinality: { type: 'string', enum: ['1:1', '1:N', 'N:1', 'N:N'] },
    window: {
      type: 'object', additionalProperties: false,
      required: ['leftKey', 'rightKey', 'minDays', 'maxDays'],
      properties: { leftKey: field, rightKey: field, minDays: days, maxDays: days }
    },
    knowledgeIds: { type: 'array', uniqueItems: true, maxItems: 32, items: id }
  }
};
const pair = {
  type: 'object', additionalProperties: false, required: ['leftAssetId', 'rightAssetId'],
  properties: { leftAssetId: id, rightAssetId: id }
};
const list = {
  type: 'object', additionalProperties: false,
  properties: {
    offset: { type: 'integer', minimum: 0, maximum: 1_000_000 },
    limit: { type: 'integer', minimum: 1, maximum: 100 }
  }
};
const confirmation = {
  type: 'object', additionalProperties: false, required: ['reason'],
  properties: { reason: { type: 'string', minLength: 1, maxLength: 500 } }
};
const confirmParams = {
  type: 'object', additionalProperties: false, required: ['projectId', 'id'], properties: { projectId: id, id }
};
// The host uses Ajv's coerceTypes for query strings. JSON decisions/days must never be inferred
// from booleans, null or numeric-looking strings.
async function strictBody(req: { body: unknown }): Promise<void> {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    throw new AppError(400, 'VALIDATION_FAILED', '请输入有效的关系参数');
  }
  const b = req.body as Record<string, unknown>;
  if (Object.hasOwn(b, 'reason') && (typeof b.reason !== 'string' || b.reason.includes('\0'))) {
    throw new AppError(400, 'VALIDATION_FAILED', '签认依据必须为有效文本');
  }
  if (Object.hasOwn(b, 'window')) {
    const w = b.window as Record<string, unknown> | undefined;
    if (!w || !Number.isSafeInteger(w.minDays) || !Number.isSafeInteger(w.maxDays)) {
      throw new AppError(400, 'VALIDATION_FAILED', '时间窗口必须填写整数天数');
    }
  }
}
type ProjectPath = { projectId: string };
type Input = { Params: ProjectPath; Body: RelationInput };

export function registerRelationshipRoutes(app: FastifyInstance, deps: RelationshipDeps) {
  const base = '/api/v1/projects/:projectId/relationships';
  const params = projectScopedParamSchema;
  app.get<{Params: ProjectPath; Querystring: {offset?: number; limit?: number}}>(
    base, { schema: { params, querystring: list } }, async (req) => {
      const data = listRelationships(deps, req.params.projectId, req.query.offset, req.query.limit);
      return success(data, req.id);
    });
  app.get<{ Params: ProjectPath; Querystring: {leftAssetId:string; rightAssetId:string} }>(
    base + '/suggestions', { schema: { params, querystring: pair } }, async (req) => {
      const { leftAssetId, rightAssetId } = req.query;
      return success(suggestions(deps, req.params.projectId, leftAssetId, rightAssetId), req.id);
    });
  app.post<Input>(base + '/preview', { bodyLimit: 65536, preValidation: strictBody, schema: { params, body: spec } }, async (req) =>
    success(preview(deps, req.params.projectId, req.body), req.id));
  app.post<Input>(base, { bodyLimit: 65536, preValidation: strictBody, schema: { params, body: spec } }, async (req, reply) => {
    const data = createCandidate(deps, req.params.projectId, req.body);
    return reply.status(201).send(success(data, req.id));
  });
  app.post<{ Params: ProjectPath & { id:string }; Body: {reason:string} }>(
    base + '/:id/confirm', { bodyLimit: 4096, preValidation: strictBody, schema: { params: confirmParams, body: confirmation } }, async (req) =>
      success(confirmRelationship(deps, req.params.projectId, req.params.id, req.body.reason), req.id));
}
