import { createReadStream } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { Ajv } from 'ajv';
import {
  ACTIVITY_GROUPS,
  backupIdParamSchema,
  createProjectRequestSchema,
  idempotencyKeySchema,
  projectEventsQuerySchema,
  projectIdParamSchema,
  projectListQuerySchema,
  projectRestoreQuerySchema,
  projectStatusRequestSchema,
  updateProjectRequestSchema,
  type CreateProjectRequest,
  type ProjectBackupScope,
  type ProjectListQuery,
  type UpdateProjectRequest,
  type UpdateProjectStatusRequest
} from '@datapilot/contracts';
import { AppError } from '../../errors.js';
import { success } from '../../http/envelope.js';
import { LOCAL_ACTOR_ID, LOCAL_WORKSPACE_ID } from '../../constants.js';
import type { ProjectService } from './service.js';
import type { ProjectActivityQuery } from './activity.js';
import type { ProjectBackupService } from './backup-service.js';
import { parseWikiPortableSelection } from './wiki-portable.js';

const ajv = new Ajv({ allErrors: true, strict: false });
const validateIdempotencyKey = ajv.compile(idempotencyKeySchema);

interface EventsQuery {
  after: number;
  limit: number;
}

function readIdempotencyKey(
  headers: Record<string, string | string[] | undefined>,
  action = '该操作'
): string {
  const raw = headers['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value.trim().length === 0) {
    throw new AppError(
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
      `${action}必须提供 Idempotency-Key 请求头`,
      {
        details: [
          {
            path: 'Idempotency-Key',
            message: '缺少幂等键；重试同一请求时必须复用同一个键'
          }
        ]
      }
    );
  }
  if (!validateIdempotencyKey(value)) {
    throw new AppError(400, 'VALIDATION_FAILED', 'Idempotency-Key 格式无效', {
      details: [
        {
          path: 'Idempotency-Key',
          message: '长度 8–128，仅允许字母、数字与 . _ : -'
        }
      ]
    });
  }
  return value;
}

function rawBackupBuffer(body: unknown): Buffer {
  if (!Buffer.isBuffer(body) || body.byteLength === 0) {
    throw new AppError(400, 'BACKUP_INVALID', '请上传非空的项目备份 ZIP 文件');
  }
  return body;
}

export function registerProjectRoutes(
  app: FastifyInstance,
  service: ProjectService,
  backupService: ProjectBackupService
): void {
  app.get(
    '/api/v1/project-templates',
    async (request) => {
      return success({ items: service.templates() }, request.id);
    }
  );

  app.get(
    '/api/v1/projects',
    { schema: { querystring: projectListQuerySchema } },
    async (request) => {
      const query = request.query as ProjectListQuery;
      const page = service.list(query);
      return success(page, request.id, {
        limit: query.limit ?? 50,
        returned: page.items.length,
        hasMore: page.nextCursor !== null
      });
    }
  );

  app.post(
    '/api/v1/projects',
    { schema: { body: createProjectRequestSchema } },
    async (request, reply) => {
      const body = request.body as CreateProjectRequest;
      const idempotencyKey = readIdempotencyKey(request.headers, '创建项目');
      const result = service.create({
        name: body.name,
        description: body.description,
        templateId: body.templateId,
        layers: body.layers,
        idempotencyKey,
        workspaceId: LOCAL_WORKSPACE_ID,
        actorId: LOCAL_ACTOR_ID
      });
      return reply.status(result.replayed ? 200 : 201).send(success(result.project, request.id));
    }
  );

  app.patch(
    '/api/v1/projects/:projectId',
    { schema: { params: projectIdParamSchema, body: updateProjectRequestSchema } },
    async (request) => {
      const { projectId } = request.params as { projectId: string };
      const body = request.body as UpdateProjectRequest;
      const project = service.update(projectId, {
        name: body.name,
        description: body.description,
        expectedRevision: body.expectedRevision,
        actorId: LOCAL_ACTOR_ID
      });
      return success(project, request.id);
    }
  );

  app.patch(
    '/api/v1/projects/:projectId/status',
    { schema: { params: projectIdParamSchema, body: projectStatusRequestSchema } },
    async (request) => {
      const { projectId } = request.params as { projectId: string };
      const body = request.body as UpdateProjectStatusRequest;
      const project = service.setStatus(
        projectId,
        body.status,
        body.expectedRevision,
        LOCAL_ACTOR_ID
      );
      return success(project, request.id);
    }
  );

  app.post(
    '/api/v1/projects/:projectId/open',
    { schema: { params: projectIdParamSchema } },
    async (request) => {
      const { projectId } = request.params as { projectId: string };
      return success(service.markOpened(projectId), request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId',
    { schema: { params: projectIdParamSchema } },
    async (request) => {
      const { projectId } = request.params as { projectId: string };
      return success(service.get(projectId), request.id);
    }
  );

  app.get('/api/v1/projects/:projectId/activity',{
    schema:{params:projectIdParamSchema,querystring:{type:'object',additionalProperties:false,properties:{
      category:{type:'string',enum:Object.keys(ACTIVITY_GROUPS)},from:{type:'string',maxLength:24},
      until:{type:'string',maxLength:24},cursor:{type:'string',maxLength:400},
      limit:{type:'integer',minimum:1,maximum:100,default:20}
    }}}
  },async(request,reply)=>{
    reply.header('Cache-Control','no-store');
    const {projectId}=request.params as {projectId:string};
    return success(service.activity(projectId,request.query as ProjectActivityQuery),request.id);
  });

  // A snapshot is deliberately distinct from the resumable /events feed.
  // Reject "after" here rather than silently discarding a consumer cursor.
  app.get(
    '/api/v1/projects/:projectId/events/recent',
    { schema: { params: projectIdParamSchema, querystring: {
      type: 'object', additionalProperties: false,
      properties: { limit: { ...projectEventsQuerySchema.properties.limit, default: 12 } }
    } } },
    async (request, reply) => {
      const { projectId } = request.params as { projectId: string };
      const { limit } = request.query as { limit: number };
      const page = service.recentEvents(projectId, limit);
      reply.header('Cache-Control', 'no-store');
      return success(page, request.id, { limit, returned: page.items.length, hasMore: false });
    }
  );

  app.get(
    '/api/v1/projects/:projectId/events',
    { schema: { params: projectIdParamSchema, querystring: projectEventsQuerySchema } },
    async (request) => {
      const { projectId } = request.params as { projectId: string };
      const query = request.query as EventsQuery;
      const page = service.listEvents(projectId, query.after, query.limit);
      return success({ items: page.items, nextCursor: page.nextCursor }, request.id, {
        limit: query.limit,
        returned: page.items.length,
        hasMore: page.nextCursor !== null
      });
    }
  );

  app.get(
    '/api/v1/projects/:projectId/backups',
    { schema: { params: projectIdParamSchema } },
    async (request) => {
      const { projectId } = request.params as { projectId: string };
      return success({ items: backupService.list(projectId) }, request.id);
    }
  );

  app.post(
    '/api/v1/projects/:projectId/backups',
    { schema: { params: projectIdParamSchema, querystring: {
      type: 'object', properties: { scope: { type: 'string', enum: ['project','configuration','project-light','wiki-portable'] } }
    } }, bodyLimit:64*1024 },
    async (request, reply) => {
      const { projectId } = request.params as { projectId: string };
      const { scope } = request.query as { scope?: ProjectBackupScope };
      const body=request.body;
      let wiki: ReturnType<typeof parseWikiPortableSelection>|undefined;
      if(body!==undefined){
        if(!body||typeof body!=='object'||Array.isArray(body)||Buffer.isBuffer(body)||Object.keys(body).some(key=>key!=='wiki'))
          throw new AppError(400,'VALIDATION_FAILED','备份只允许明确提供 Wiki 便携选择。');
        if(Object.hasOwn(body,'wiki'))wiki=parseWikiPortableSelection((body as {wiki:unknown}).wiki);
      }
      if(wiki&&(request.headers['sec-fetch-site']==='cross-site'||request.headers['sec-fetch-site']==='same-site'))
        throw new AppError(403,'FORBIDDEN','只有本地工作台可创建所选 Wiki 便携包。');
      const backup=backupService.create(projectId,LOCAL_ACTOR_ID,scope,wiki);
      reply.header('Cache-Control','no-store');
      return reply.status(201).send(success(backup,request.id));
    }
  );

  app.get<{Params:{projectId:string;backupId:string}}>('/api/v1/projects/:projectId/backups/:backupId/preview',
    {schema:{params:backupIdParamSchema}},async(r,reply)=>{
      reply.header('Cache-Control','no-store');
      return success(backupService.previewStored(r.params.projectId,r.params.backupId),r.id);
    });

  app.get(
    '/api/v1/projects/:projectId/backups/:backupId/download',
    { schema: { params: backupIdParamSchema } },
    async (request, reply) => {
      const { projectId, backupId } = request.params as {
        projectId: string;
        backupId: string;
      };
      const { backup, filePath } = backupService.download(projectId, backupId);
      return reply
        .header('content-type', 'application/zip')
        .header('content-disposition', `attachment; filename="${backup.fileName}"`)
        .header('cache-control', 'no-store')
        .send(createReadStream(filePath));
    }
  );

  app.post(
    '/api/v1/projects/:projectId/backups/:backupId/restore',
    {
      schema: {
        params: backupIdParamSchema,
        querystring: projectRestoreQuerySchema
      }
    },
    async (request, reply) => {
      const { projectId, backupId } = request.params as {
        projectId: string;
        backupId: string;
      };
      const query = request.query as { name?: string };
      const idempotencyKey = readIdempotencyKey(request.headers, '恢复项目');
      const result = backupService.restoreStored(projectId, backupId, {
        name: query.name,
        idempotencyKey,
        actorId: LOCAL_ACTOR_ID
      });
      return reply.status(201).send(success(result, request.id));
    }
  );

  app.get(
    '/api/v1/projects/:projectId/backup-etl-drafts',
    { schema: { params: projectIdParamSchema } },
    async (request, reply) => {
      reply.header('Cache-Control','no-store');
      const {projectId}=request.params as {projectId:string};
      return success({items:backupService.listDraftArchive(projectId)},request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/backup-quality-rules',
    { schema: { params: projectIdParamSchema } },
    async (request, reply) => {
      reply.header('Cache-Control','no-store');
      const {projectId}=request.params as {projectId:string};
      return success({items:backupService.listRuleArchive(projectId)},request.id);
    }
  );

  const artifactPath='/api/v1/projects/:projectId/backup-metric-artifacts';
  app.get<{Params:{projectId:string}}>('/api/v1/projects/:projectId/backups/preflight',
    {schema:{params:projectIdParamSchema}},async(r,reply)=>{
      reply.header('Cache-Control','no-store');
      return success(backupService.preflight(r.params.projectId),r.id);
    });
  app.get<{Params:{projectId:string}}>(artifactPath,{schema:{params:projectIdParamSchema}},async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    return success({items:backupService.listMetricArtifacts(r.params.projectId)},r.id);
  });
  type ArtifactParams={projectId:string;artifactId:string;receiptId?:string};
  app.get<{Params:ArtifactParams}>(artifactPath+'/:artifactId',async(r,reply)=>{
    reply.header('Cache-Control','no-store');
    return success(backupService.metricArtifact(r.params.projectId,r.params.artifactId),r.id);
  });
  for(const suffix of ['/:artifactId/download','/:artifactId/receipts/:receiptId/download']) {
    app.get<{Params:ArtifactParams}>(artifactPath+suffix,async(r,reply)=>{
      const {projectId,artifactId,receiptId}=r.params;
      const bytes=backupService.downloadMetricArtifact(projectId,artifactId,receiptId);
      return reply.type('application/json; charset=utf-8')
        .header('Cache-Control','no-store')
        .header('X-Content-Type-Options','nosniff')
        .header('Content-Disposition','attachment; filename="metric-'+(receiptId??artifactId)+'.json"')
        .send(bytes);
    });
  }

  app.get(
    '/api/v1/projects/:projectId/backup-metric-history',
    { schema: { params: projectIdParamSchema } },
    async (request, reply) => {
      reply.header('Cache-Control','no-store');
      const {projectId}=request.params as {projectId:string};
      return success({items:backupService.listMetricHistory(projectId)},request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/backup-workflow-history',
    { schema: { params: projectIdParamSchema } },
    async (request, reply) => {
      reply.header('Cache-Control','no-store');
      const {projectId}=request.params as {projectId:string};
      return success({items:backupService.listWorkflowHistory(projectId)},request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/backup-training-history',
    { schema: { params: projectIdParamSchema } },
    async (request, reply) => {
      reply.header('Cache-Control','no-store');
      const {projectId}=request.params as {projectId:string};
      return success({items:backupService.listTrainingHistory(projectId)},request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/backup-quality-history',
    { schema: { params: projectIdParamSchema } },
    async (request, reply) => {
      reply.header('Cache-Control','no-store');
      const {projectId}=request.params as {projectId:string};
      return success({items:backupService.listQualityHistory(projectId)},request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/backup-etl-lineage',
    { schema: { params: projectIdParamSchema } },
    async (request, reply) => {
      reply.header('Cache-Control','no-store');
      const {projectId}=request.params as {projectId:string};
      return success({items:backupService.listEtlHistory(projectId)},request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/backup-history',
    { schema: { params: projectIdParamSchema } },
    async (request, reply) => {
      reply.header('Cache-Control','no-store');
      const {projectId}=request.params as {projectId:string};
      return success({items:backupService.listHistory(projectId)},request.id);
    }
  );

  app.get(
    '/api/v1/projects/:projectId/backup-history/:backupId/download',
    { schema: { params: backupIdParamSchema } },
    async (request, reply) => {
      const {projectId,backupId}=request.params as {projectId:string;backupId:string};
      const data=backupService.downloadHistory(projectId,backupId);
      return reply.header('Cache-Control','no-store')
        .header('Content-Disposition','attachment; filename="historical-publication-'+backupId+'.json"')
        .header('X-Content-Type-Options','nosniff')
        .type('application/json').send(data);
    }
  );

  app.post(
    '/api/v1/projects/restores/preview',
    { bodyLimit: 64 * 1024 * 1024 },
    async (request) => {
      const buffer = rawBackupBuffer(request.body);
      return success(backupService.preview(buffer), request.id);
    }
  );

  app.post(
    '/api/v1/projects/restores',
    {
      bodyLimit: 64 * 1024 * 1024,
      schema: { querystring: projectRestoreQuerySchema }
    },
    async (request, reply) => {
      const query = request.query as { name?: string };
      const idempotencyKey = readIdempotencyKey(request.headers, '恢复项目');
      const buffer = rawBackupBuffer(request.body);
      const result = backupService.restoreUpload(buffer, {
        name: query.name,
        idempotencyKey,
        actorId: LOCAL_ACTOR_ID
      });
      return reply.status(201).send(success(result, request.id));
    }
  );
}
