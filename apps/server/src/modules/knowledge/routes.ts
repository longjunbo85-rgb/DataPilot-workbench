import type { FastifyInstance } from 'fastify';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import { registerProvenanceRoutes } from './provenance-routes.js';
import { changeKnowledge, listKnowledge, type Change, type KnowledgeDeps, type KnowledgeQuery } from './service.js';
export { getKnowledgeById, getKnowledgeSnapshot } from './service.js';

const route = '/api/v1/projects/:projectId/knowledge';
const baseKeys = ['assetId', 'assetVersionId', 'fieldKey', 'expectedRevision'];
function invalid(message: string): never {
  throw new AppError(400, 'VALIDATION_FAILED', message);
}
function record(body: unknown, allowed: string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
    Object.keys(body).some(k => !allowed.includes(k))) invalid('请求结构包含未知字段');
  return body as Record<string, unknown>;
}
function text(value: unknown, key: string, limit: number, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) ||
    value.includes('\0') || value.length > limit) invalid('请检查 ' + key + '，最多 ' + limit + ' 个字符');
  return value;
}
function parse(body: unknown, kind: Change['kind']): Change {
  const payload = record(body, [...baseKeys, ...(kind === 'candidate'
    ? ['definition', 'unit', 'sourceRef'] : ['candidateId', 'reason'])]);
  const expectedRevision = payload.expectedRevision;
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0) invalid('请提供当前字段的版本号');
  const base = {
    assetId: text(payload.assetId, '资产', 128),
    assetVersionId: text(payload.assetVersionId, '资产版本', 128),
    fieldKey: text(payload.fieldKey, '字段', 1024),
    expectedRevision
  };
  if (kind === 'candidate') {
    return {...base, kind, definition:text(payload.definition, '字段释义', 2000),
      unit:payload.unit === undefined ? '' : text(payload.unit, '单位', 60, true),
      sourceRef:text(payload.sourceRef, '来源依据', 500)};
  }
  return {...base, kind, candidateId:text(payload.candidateId, '候选口径', 128),
    reason:text(payload.reason, '签认理由', 1000)};
}
function query(raw: unknown): KnowledgeQuery {
  const fields = record(raw, ['assetId', 'assetVersionId', 'q', 'status']);
  const result: KnowledgeQuery = {};
  if (fields.assetId !== undefined && fields.assetId !== '') result.assetId = text(fields.assetId, '资产', 128);
  if (fields.assetVersionId !== undefined) result.assetVersionId = text(fields.assetVersionId, '资产版本', 128);
  if (fields.q !== undefined) result.q = text(fields.q, '搜索内容', 200, true);
  if (fields.status !== undefined) {
    const status = fields.status;
    if (status !== 'missing' && status !== 'candidate' && status !== 'conflict' && status !== 'confirmed') {
      invalid('未知口径状态');
    }
    result.status = status;
  }
  return result;
}
export function registerKnowledgeRoutes(app: FastifyInstance, deps: KnowledgeDeps): void {
  registerProvenanceRoutes(app,deps.db);
  app.get<{Params:{projectId:string}}>(route, async request =>
    success(listKnowledge(deps.db, request.params.projectId, query(request.query)), request.id));
  for (const kind of ['candidate', 'decision'] as const) {
    app.post<{Params:{projectId:string}}>(route + '/' + kind + 's', {bodyLimit: 32768},
      async (request, reply) => {
        const updated = changeKnowledge(deps, request.params.projectId, parse(request.body, kind));
        return reply.code(201).send(success(updated, request.id));
      });
  }
}
