import type { FastifyInstance } from 'fastify';
import {
  cleaningPlanListQuerySchema,
  cleaningPlanParamSchema,
  createCleaningPlanRequestSchema,
  createQualityRuleRequestSchema,
  createRuleMappingRequestSchema,
  executeCleaningPlanRequestSchema,
  issueStatusRequestSchema,
  mappingIdParamSchema,
  qualityBatchListQuerySchema,
  qualityBatchParamSchema,
  qualityExportQuerySchema,
  qualityIssueParamSchema,
  qualityIssueQuerySchema,
  qualityMappingListQuerySchema,
  ruleIdParamSchema,
  startQualityBatchRequestSchema,
  updateQualityRuleRequestSchema,
  type CreateCleaningPlanRequest,
  type CreateQualityRuleRequest,
  type CreateRuleMappingRequest,
  type QualityExportKind,
  type QualityIssueStatus,
  type StartQualityBatchRequest,
  type UpdateQualityRuleRequest
} from '@datapilot/contracts';
import { success } from '../../http/envelope.js';
import { LOCAL_ACTOR_ID } from '../../constants.js';
import type { QualityService } from './service.js';
import type { QualityExportService } from './export-service.js';

export function registerQualityRoutes(
  app: FastifyInstance,
  service: QualityService,
  exportsService: QualityExportService
): void {
  app.get(
    '/api/v1/projects/:projectId/quality/rules',
    async (request) => {
      const { projectId } = request.params as { projectId: string };
      return success({ items: service.listRules(projectId) }, request.id);
    }
  );

  app.post(
    '/api/v1/projects/:projectId/quality/rules',
    { schema: { body: createQualityRuleRequestSchema } },
    async (request, reply) => {
      const { projectId } = request.params as { projectId: string };
      const rule = service.createRule(projectId, request.body as CreateQualityRuleRequest, LOCAL_ACTOR_ID);
      return reply.status(201).send(success(rule, request.id));
    }
  );

  app.patch(
    '/api/v1/projects/:projectId/quality/rules/:ruleId',
    { schema: { params: ruleIdParamSchema, body: updateQualityRuleRequestSchema } },
    async (request) => {
      const { projectId, ruleId } = request.params as { projectId: string; ruleId: string };
      return success(
        service.updateRule(projectId, ruleId, request.body as UpdateQualityRuleRequest, LOCAL_ACTOR_ID),
        request.id
      );
    }
  );

  app.get(
    '/api/v1/projects/:projectId/quality/rules/:ruleId/versions',
    { schema: { params: ruleIdParamSchema } },
    async (request) => {
      const { projectId, ruleId } = request.params as { projectId: string; ruleId: string };
      return success({ items: service.listRuleVersions(projectId, ruleId) }, request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/quality/mappings',
    { schema: { querystring: qualityMappingListQuerySchema } },
    async (request) => {
      const { projectId } = request.params as { projectId: string };
      const query = request.query as { assetId?: string; assetVersionId?: string };
      return success({ items: service.listMappings(projectId, query) }, request.id);
    }
  );

  app.post(
    '/api/v1/projects/:projectId/quality/mappings',
    { schema: { body: createRuleMappingRequestSchema } },
    async (request, reply) => {
      const { projectId } = request.params as { projectId: string };
      const mapping = service.createMapping(
        projectId,
        request.body as CreateRuleMappingRequest,
        LOCAL_ACTOR_ID
      );
      return reply.status(201).send(success(mapping, request.id));
    }
  );

  app.delete(
    '/api/v1/projects/:projectId/quality/mappings/:mappingId',
    { schema: { params: mappingIdParamSchema } },
    async (request, reply) => {
      const { projectId, mappingId } = request.params as { projectId: string; mappingId: string };
      service.deleteMapping(projectId, mappingId, LOCAL_ACTOR_ID);
      return reply.status(204).send();
    }
  );

  app.get(
    '/api/v1/projects/:projectId/quality/batches',
    { schema: { querystring: qualityBatchListQuerySchema } },
    async (request) => {
      const { projectId } = request.params as { projectId: string };
      const query = request.query as { assetId?: string; limit: number };
      return success(
        { items: service.listBatches(projectId, query.assetId, query.limit) },
        request.id
      );
    }
  );

  app.post(
    '/api/v1/projects/:projectId/quality/batches',
    { schema: { body: startQualityBatchRequestSchema } },
    async (request, reply) => {
      const { projectId } = request.params as { projectId: string };
      const batch = service.startBatch(
        projectId,
        request.body as StartQualityBatchRequest,
        LOCAL_ACTOR_ID
      );
      return reply.status(202).send(success(batch, request.id));
    }
  );

  app.get(
    '/api/v1/projects/:projectId/quality/batches/:batchId',
    { schema: { params: qualityBatchParamSchema } },
    async (request) => {
      const { projectId, batchId } = request.params as { projectId: string; batchId: string };
      return success(service.getBatch(projectId, batchId), request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/quality/batches/:batchId/detail',
    { schema: { params: qualityBatchParamSchema } },
    async (request) => {
      const { projectId, batchId } = request.params as { projectId: string; batchId: string };
      return success(service.getBatchDetail(projectId, batchId), request.id);
    }
  );

  app.post(
    '/api/v1/projects/:projectId/quality/batches/:batchId/cancel',
    { schema: { params: qualityBatchParamSchema } },
    async (request) => {
      const { projectId, batchId } = request.params as { projectId: string; batchId: string };
      return success(service.cancelBatch(projectId, batchId), request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/quality/batches/:batchId/issues',
    { schema: { params: qualityBatchParamSchema, querystring: qualityIssueQuerySchema } },
    async (request) => {
      const { projectId, batchId } = request.params as { projectId: string; batchId: string };
      const query = request.query as {
        severity?: 'blocking' | 'warning' | 'info';
        ruleId?: string;
        fieldKey?: string;
        status?: QualityIssueStatus;
        q?: string;
        offset: number;
        limit: number;
      };
      const page = service.listIssues(
        projectId,
        batchId,
        {
          severity: query.severity,
          ruleId: query.ruleId,
          fieldKey: query.fieldKey,
          status: query.status,
          q: query.q
        },
        query.offset,
        query.limit
      );
      return success(page, request.id, {
        limit: query.limit,
        returned: page.items.length,
        hasMore: page.hasMore
      });
    }
  );

  app.patch(
    '/api/v1/projects/:projectId/quality/batches/:batchId/issues/:issueId',
    { schema: { params: qualityIssueParamSchema, body: issueStatusRequestSchema } },
    async (request, reply) => {
      const { projectId, batchId, issueId } = request.params as {
        projectId: string;
        batchId: string;
        issueId: string;
      };
      const body = request.body as { status: QualityIssueStatus };
      service.setIssueStatus(projectId, batchId, issueId, body.status);
      return reply.status(204).send();
    }
  );

  app.get(
    '/api/v1/projects/:projectId/quality/cleaning-plans',
    { schema: { querystring: cleaningPlanListQuerySchema } },
    async (request) => {
      const { projectId } = request.params as { projectId: string };
      const query = request.query as { assetId?: string; limit: number };
      return success({ items: service.listPlans(projectId, query.assetId, query.limit) }, request.id);
    }
  );

  app.post(
    '/api/v1/projects/:projectId/quality/cleaning-plans',
    { schema: { body: createCleaningPlanRequestSchema } },
    async (request, reply) => {
      const { projectId } = request.params as { projectId: string };
      const plan = service.createPlan(projectId, request.body as CreateCleaningPlanRequest);
      return reply.status(201).send(success(plan, request.id));
    }
  );

  app.get(
    '/api/v1/projects/:projectId/quality/cleaning-plans/:planId',
    { schema: { params: cleaningPlanParamSchema } },
    async (request) => {
      const { projectId, planId } = request.params as { projectId: string; planId: string };
      return success(service.getPlan(projectId, planId), request.id);
    }
  );

  app.post(
    '/api/v1/projects/:projectId/quality/cleaning-plans/:planId/execute',
    { schema: { params: cleaningPlanParamSchema, body: executeCleaningPlanRequestSchema } },
    async (request) => {
      const { projectId, planId } = request.params as { projectId: string; planId: string };
      const body = request.body as { expectedVersionId: string };
      return success(
        service.executePlan(projectId, planId, body, LOCAL_ACTOR_ID),
        request.id
      );
    }
  );

  app.get(
    '/api/v1/projects/:projectId/quality/exports',
    { schema: { querystring: qualityExportQuerySchema } },
    async (request, reply) => {
      const { projectId } = request.params as { projectId: string };
      const query = request.query as { kind: QualityExportKind; batchId?: string };
      const result = exportsService.generate(projectId, query.kind, query.batchId);
      return reply
        .header('content-type', result.contentType)
        .header('content-disposition', `attachment; filename="${result.fileName}"`)
        .header('cache-control', 'no-store')
        .send(result.buffer);
    }
  );
}
