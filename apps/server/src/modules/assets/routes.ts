import type { FastifyInstance } from 'fastify';
import {
  assetIdParamSchema,
  assetListQuerySchema,
  assetPreviewQuerySchema,
  commitIngestRequestSchema,
  confirmFieldTypeRequestSchema,
  confirmIngestGroupsRequestSchema,
  createDataSourceRequestSchema,
  createIngestBatchRequestSchema,
  datasourceIdParamSchema,
  ingestBatchParamSchema,
  parseRejectQuerySchema,
  projectScopedParamSchema,
  updateAssetRequestSchema,
  updateDataSourceRequestSchema,
  type ConfirmIngestGroupsRequest,
  type CreateDataSourceRequest,
  type FieldLogicalType,
  type UpdateAssetRequest
} from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import type { AssetService } from './service.js';

function readUploadQuery(query: unknown): { name: string; path?: string } {
  const parsed = query as { name?: string; path?: string };
  if (!parsed.name || parsed.name.trim().length === 0) {
    throw new AppError(400, 'VALIDATION_FAILED', '缺少文件名称', {
      details: [{ path: 'name', message: '通过查询参数提供文件名' }]
    });
  }
  return { name: parsed.name, path: parsed.path };
}

function rawUploadBuffer(body: unknown): Buffer {
  if (!Buffer.isBuffer(body) || body.byteLength === 0) {
    throw new AppError(400, 'INGEST_FILE_INVALID', '请上传非空文件内容');
  }
  return body;
}

export function registerAssetRoutes(app: FastifyInstance, service: AssetService): void {
  app.get(
    '/api/v1/projects/:projectId/data-sources',
    { schema: { params: projectScopedParamSchema } },
    async (request) => {
      const { projectId } = request.params as { projectId: string };
      return success({ items: service.listDataSources(projectId) }, request.id);
    }
  );

  app.post(
    '/api/v1/projects/:projectId/data-sources',
    { schema: { params: projectScopedParamSchema, body: createDataSourceRequestSchema } },
    async (request, reply) => {
      const { projectId } = request.params as { projectId: string };
      const body = request.body as CreateDataSourceRequest;
      const created = service.createDataSource(
        projectId,
        { name: body.name, kind: body.kind, scope: body.scope },
        LOCAL_ACTOR_ID
      );
      return reply.status(201).send(success(created, request.id));
    }
  );

  app.patch(
    '/api/v1/projects/:projectId/data-sources/:sourceId',
    { schema: { params: datasourceIdParamSchema, body: updateDataSourceRequestSchema } },
    async (request) => {
      const { projectId, sourceId } = request.params as { projectId: string; sourceId: string };
      const body = request.body as { name?: string; status?: 'enabled' | 'disabled' };
      return success(service.updateDataSource(projectId, sourceId, body), request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/assets',
    { schema: { params: projectScopedParamSchema, querystring: assetListQuerySchema } },
    async (request) => {
      const { projectId } = request.params as { projectId: string };
      const query = request.query as { sourceId?: string; q?: string; limit: number; offset: number };
      const page = service.listAssets(projectId, query);
      return success({ items: page.items, total: page.total }, request.id, {
        limit: query.limit,
        returned: page.items.length,
        hasMore: query.offset + page.items.length < page.total
      });
    }
  );

  app.get(
    '/api/v1/projects/:projectId/assets/:assetId',
    { schema: { params: assetIdParamSchema } },
    async (request) => {
      const { projectId, assetId } = request.params as { projectId: string; assetId: string };
      return success(service.getAsset(projectId, assetId), request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/assets/:assetId/version-metadata',
    {schema:{params:assetIdParamSchema, querystring:{type:'object',required:['versionId'],additionalProperties:false,properties:{versionId:{type:'string',format:'uuid'}}}}},
    async request => {
      const {projectId,assetId}=request.params as {projectId:string;assetId:string};
      return success(service.readVersionMetadata(projectId,assetId,(request.query as {versionId:string}).versionId),request.id);
    }
  );

  app.patch(
    '/api/v1/projects/:projectId/assets/:assetId',
    { schema: { params: assetIdParamSchema, body: updateAssetRequestSchema } },
    async (request) => {
      const { projectId, assetId } = request.params as { projectId: string; assetId: string };
      const body = request.body as UpdateAssetRequest;
      service.updateAsset(projectId, assetId, {
        name: body.name,
        description: body.description,
        expectedRevision: body.expectedRevision
      });
      return success(service.getAsset(projectId, assetId), request.id);
    }
  );

  app.post(
    '/api/v1/projects/:projectId/assets/:assetId/field-type',
    { schema: { params: assetIdParamSchema, body: confirmFieldTypeRequestSchema } },
    async (request) => {
      const { projectId, assetId } = request.params as { projectId: string; assetId: string };
      const body = request.body as { fieldKey: string; logicalType: string };
      service.confirmFieldType(
        projectId,
        assetId,
        body.fieldKey,
        body.logicalType as FieldLogicalType,
        LOCAL_ACTOR_ID
      );
      return success(service.getAsset(projectId, assetId), request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/assets/:assetId/preview',
    { schema: { params: assetIdParamSchema, querystring: assetPreviewQuerySchema } },
    async (request) => {
      const { projectId, assetId } = request.params as { projectId: string; assetId: string };
      const query = request.query as { versionId?: string; offset: number; limit: number };
      return success(
        service.preview(projectId, assetId, query.versionId, query.offset, query.limit),
        request.id
      );
    }
  );

  app.get(
    '/api/v1/projects/:projectId/assets/:assetId/profile',
    { schema: { params: assetIdParamSchema, querystring: assetPreviewQuerySchema } },
    async (request) => {
      const { projectId, assetId } = request.params as { projectId: string; assetId: string };
      const query = request.query as { versionId?: string };
      return success(service.profile(projectId, assetId, query.versionId), request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/assets/:assetId/rejects',
    { schema: { params: assetIdParamSchema, querystring: parseRejectQuerySchema } },
    async (request) => {
      const { projectId, assetId } = request.params as { projectId: string; assetId: string };
      const query = request.query as { versionId?: string; offset: number; limit: number };
      return success(
        service.rejects(projectId, assetId, query.versionId, query.offset, query.limit),
        request.id
      );
    }
  );

  app.post(
    '/api/v1/projects/:projectId/ingest/batches',
    { schema: { params: projectScopedParamSchema, body: createIngestBatchRequestSchema } },
    async (request, reply) => {
      const { projectId } = request.params as { projectId: string };
      const body = request.body as { sourceId: string };
      return reply.status(201).send(success(service.startBatch(projectId, body.sourceId), request.id));
    }
  );

  app.get(
    '/api/v1/projects/:projectId/ingest/batches/:batchId',
    { schema: { params: ingestBatchParamSchema } },
    async (request) => {
      const { projectId, batchId } = request.params as { projectId: string; batchId: string };
      return success(service.getBatch(projectId, batchId), request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/ingest/batches/:batchId/receipt',
    { schema: { params: ingestBatchParamSchema } },
    async request => {
      const {projectId,batchId} = request.params as {projectId:string;batchId:string};
      return success(service.completedReceipt(projectId,batchId),request.id);
    }
  );

  app.post(
    '/api/v1/projects/:projectId/ingest/batches/:batchId/files',
    {
      bodyLimit: 12 * 1024 * 1024,
      schema: { params: ingestBatchParamSchema }
    },
    async (request, reply) => {
      const { projectId, batchId } = request.params as { projectId: string; batchId: string };
      const query = readUploadQuery(request.query);
      const buffer = rawUploadBuffer(request.body);
      const batch = service.uploadFile(projectId, batchId, {
        name: query.name,
        relativePath: query.path ?? query.name,
        buffer
      });
      return reply.status(201).send(success(batch, request.id));
    }
  );

  app.patch(
    '/api/v1/projects/:projectId/ingest/batches/:batchId/groups',
    { schema: { params: ingestBatchParamSchema, body: confirmIngestGroupsRequestSchema } },
    async (request) => {
      const { projectId, batchId } = request.params as { projectId: string; batchId: string };
      const body = request.body as ConfirmIngestGroupsRequest;
      return success(service.confirmGroups(projectId, batchId, body.groups), request.id);
    }
  );

  app.post(
    '/api/v1/projects/:projectId/ingest/batches/:batchId/commit',
    {
      schema: { params: ingestBatchParamSchema, body: commitIngestRequestSchema }
    },
    async (request, reply) => {
      const { projectId, batchId } = request.params as { projectId: string; batchId: string };
      const body = request.body as { groups?: ConfirmIngestGroupsRequest['groups']; groupIds?: string[] };
      const result = service.commitBatch(
        projectId,
        batchId,
        body.groups ?? [],
        LOCAL_ACTOR_ID,
        body.groupIds
      );
      return reply.status(result.replayed ? 200 : 201).send(success(result, request.id));
    }
  );

  app.post(
    '/api/v1/projects/:projectId/ingest/batches/:batchId/cancel',
    { schema: { params: ingestBatchParamSchema } },
    async (request) => {
      const { projectId, batchId } = request.params as { projectId: string; batchId: string };
      return success(service.cancelBatch(projectId, batchId, LOCAL_ACTOR_ID), request.id);
    }
  );
}
