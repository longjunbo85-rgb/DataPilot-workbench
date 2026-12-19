import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  ApiFailure,
  ApiSuccess,
  HealthResponse,
  Project,
  SystemInfo,
  TaskEvent
} from '@datapilot/contracts';
import { createTestRuntime, type TestRuntime } from './helpers.js';

let runtime: TestRuntime;
let firstProjectId = '';

interface TestResponse {
  statusCode: number;
  headers: Record<string, string | number | string[] | undefined>;
  json(): unknown;
}

function bodyOf<T>(response: TestResponse): T {
  return response.json() as T;
}

beforeAll(async () => {
  runtime = await createTestRuntime();
});

afterAll(async () => {
  await runtime.close();
});

describe('T0 健康检查与系统信息', () => {
  it('健康检查读取真实数据库与存储状态', async () => {
    const response = await runtime.app.inject({ method: 'GET', url: '/api/v1/health' });
    expect(response.statusCode).toBe(200);
    const body = bodyOf<ApiSuccess<HealthResponse>>(response);
    expect(body.data.status).toBe('ok');
    expect(body.data.stage).toBe('T4');
    expect(body.data.checks.database.status).toBe('ok');
    expect(body.data.checks.database.schemaVersion).toBe(23);
    expect(body.data.checks.database.migrationsApplied).toBe(23);
    expect(body.data.checks.database.journalMode).toBe('wal');
    expect(body.data.checks.storage.writable).toBe(true);
    expect(body.data.checks.storage.dataRoot).toBe(runtime.dataRoot);
    expect(body.data.checks.config.host).toBe('127.0.0.1');
    expect(body.meta.requestId).toBe(response.headers['x-request-id']);
  });

  it('系统信息返回真实运行环境与路径', async () => {
    const response = await runtime.app.inject({ method: 'GET', url: '/api/v1/system/info' });
    expect(response.statusCode).toBe(200);
    const body = bodyOf<ApiSuccess<SystemInfo>>(response);
    expect(body.data.stage).toBe('T4');
    expect(body.data.contractVersion).toBe('0.9.0-preview.3');
    expect(body.data.environment).toBe('test');
    expect(body.data.nodeVersion).toBe(process.version);
    expect(body.data.database.schemaVersion).toBe(23);
    expect(body.data.server.loopbackOnly).toBe(true);
    expect(body.data.paths.databaseFile).toBe(
      path.join(runtime.dataRoot, 'db', 'datapilot.db')
    );
  });

  it('客户端伪造 x-request-id 不会覆盖服务端 traceId', async () => {
    const response = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { 'x-request-id': 'client-chosen-id' }
    });
    const body = bodyOf<ApiSuccess<HealthResponse>>(response);
    expect(body.meta.requestId).not.toBe('client-chosen-id');
    expect(body.meta.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
  });
});

describe('T0 项目接口契约负例', () => {
  it('空工作区返回空列表', async () => {
    const response = await runtime.app.inject({ method: 'GET', url: '/api/v1/projects' });
    expect(response.statusCode).toBe(200);
    const body = bodyOf<ApiSuccess<{ items: Project[]; nextCursor: string | null }>>(response);
    expect(body.data.items).toEqual([]);
    expect(body.data.nextCursor).toBeNull();
    expect(body.meta.page).toEqual({ limit: 50, returned: 0, hasMore: false });
  });

  it('拒绝空项目名并给出字段路径', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': 'validation-key-1' },
      payload: { name: '' }
    });
    expect(response.statusCode).toBe(400);
    const body = bodyOf<ApiFailure>(response);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details?.some((detail) => detail.path === 'name')).toBe(true);
    expect(body.error.traceId).toBe(response.headers['x-request-id']);
  });

  it('拒绝未知字段而不是静默忽略', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': 'validation-key-2' },
      payload: { name: '合法名称', template: 'x' }
    });
    expect(response.statusCode).toBe(400);
    const body = bodyOf<ApiFailure>(response);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details?.some((detail) => detail.path === 'template')).toBe(true);
  });

  it('拒绝非法 JSON 请求体', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'validation-key-3' },
      payload: '{"name":'
    });
    expect(response.statusCode).toBe(400);
    expect(bodyOf<ApiFailure>(response).error.code).toBe('VALIDATION_FAILED');
  });

  it('缺少幂等键时返回专用错误码', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { name: '缺少幂等键' }
    });
    expect(response.statusCode).toBe(400);
    expect(bodyOf<ApiFailure>(response).error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('拒绝格式错误的幂等键', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': 'short' },
      payload: { name: '幂等键格式错误' }
    });
    expect(response.statusCode).toBe(400);
    const body = bodyOf<ApiFailure>(response);
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.details?.[0]?.path).toBe('Idempotency-Key');
  });

  it('拒绝越界分页与非法游标', async () => {
    const overLimit = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/projects?limit=201'
    });
    expect(overLimit.statusCode).toBe(400);

    const badCursor = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/projects?cursor=not-a-cursor'
    });
    expect(badCursor.statusCode).toBe(400);
    expect(bodyOf<ApiFailure>(badCursor).error.code).toBe('CURSOR_INVALID');
  });

  it('未知接口返回 JSON 404，而不是 HTML', async () => {
    const response = await runtime.app.inject({ method: 'GET', url: '/api/v1/unknown' });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('application/json');
    expect(bodyOf<ApiFailure>(response).error.code).toBe('ROUTE_NOT_FOUND');
  });
});

describe('T0 项目创建、幂等与事件游标', () => {
  it('创建项目并写入事件与审计', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': 'project-key-0001' },
      payload: { name: '科研资助数据治理' }
    });
    expect(response.statusCode).toBe(201);
    const body = bodyOf<ApiSuccess<Project>>(response);
    expect(body.data.name).toBe('科研资助数据治理');
    expect(body.data.revision).toBe(1);
    expect(body.data.status).toBe('active');
    expect(body.data.workspaceId).toBe('local-workspace');
    expect(body.data.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    firstProjectId = body.data.id;

    const auditCount = runtime.db.db
      .prepare('SELECT COUNT(*) AS count FROM audit_events')
      .get() as { count: number };
    expect(auditCount.count).toBe(1);
  });

  it('同一幂等键重复提交返回同一项目', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': 'project-key-0001' },
      payload: { name: '科研资助数据治理' }
    });
    expect(response.statusCode).toBe(200);
    expect(bodyOf<ApiSuccess<Project>>(response).data.id).toBe(firstProjectId);
  });

  it('同一幂等键承载不同名称时拒绝', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': 'project-key-0001' },
      payload: { name: '另一个项目名' }
    });
    expect(response.statusCode).toBe(409);
    expect(bodyOf<ApiFailure>(response).error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('同一工作区重名项目被拒绝', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': 'project-key-0002' },
      payload: { name: '科研资助数据治理' }
    });
    expect(response.statusCode).toBe(409);
    expect(bodyOf<ApiFailure>(response).error.code).toBe('PROJECT_NAME_CONFLICT');
  });

  it('读取项目与不存在的项目', async () => {
    const found = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${firstProjectId}`
    });
    expect(found.statusCode).toBe(200);
    expect(bodyOf<ApiSuccess<Project>>(found).data.id).toBe(firstProjectId);

    const missing = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${randomUUID()}`
    });
    expect(missing.statusCode).toBe(404);
    expect(bodyOf<ApiFailure>(missing).error.code).toBe('PROJECT_NOT_FOUND');

    const invalid = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/projects/not-a-uuid'
    });
    expect(invalid.statusCode).toBe(400);
    expect(bodyOf<ApiFailure>(invalid).error.code).toBe('VALIDATION_FAILED');
  });

  it('事件游标按创建顺序返回且可续读', async () => {
    const first = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${firstProjectId}/events`
    });
    expect(first.statusCode).toBe(200);
    const body = bodyOf<
      ApiSuccess<{ items: TaskEvent[]; nextCursor: number | null }>
    >(first);
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0]?.cursor).toBe(1);
    expect(body.data.items[0]?.type).toBe('project.created');
    expect(body.data.items[0]?.taskId).toBeNull();
    expect(body.data.items[0]?.safePayload).toEqual({
      name: '科研资助数据治理',
      templateId: 'blank',
      revision: 1
    });
    expect(body.data.nextCursor).toBeNull();

    const after = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${firstProjectId}/events?after=1`
    });
    const afterBody = bodyOf<ApiSuccess<{ items: TaskEvent[] }>>(after);
    expect(afterBody.data.items).toEqual([]);

    const missing = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${randomUUID()}/events`
    });
    expect(missing.statusCode).toBe(404);
  });

  it('游标分页可遍历全部项目且不重复', async () => {
    const second = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { 'idempotency-key': 'project-key-0003' },
      payload: { name: '资助合同指标工程' }
    });
    expect(second.statusCode).toBe(201);

    const pageOne = await runtime.app.inject({
      method: 'GET',
      url: '/api/v1/projects?limit=1'
    });
    const firstPage = bodyOf<ApiSuccess<{ items: Project[]; nextCursor: string | null }>>(pageOne);
    expect(firstPage.data.items).toHaveLength(1);
    expect(firstPage.data.nextCursor).not.toBeNull();
    expect(firstPage.meta.page).toEqual({ limit: 1, returned: 1, hasMore: true });

    const pageTwo = await runtime.app.inject({
      method: 'GET',
      url: `/api/v1/projects?limit=1&cursor=${encodeURIComponent(
        firstPage.data.nextCursor ?? ''
      )}`
    });
    const secondPage = bodyOf<ApiSuccess<{ items: Project[]; nextCursor: string | null }>>(pageTwo);
    expect(secondPage.data.items).toHaveLength(1);
    expect(secondPage.data.items[0]?.id).not.toBe(firstPage.data.items[0]?.id);
    expect(secondPage.data.nextCursor).toBeNull();
  });
});

it('核对 API 拦截旧快照、错账和未授权模型操作',async()=>{
 const {samples}=await import('@datapilot/contracts');
 const input=samples();
 const run=(fixed:boolean,publish=false,expectedHash='')=>runtime.app.inject({method:'POST',url:'/api/v1/ledger/run',payload:{fixed,input,publish,expectedHash}});
 const snapshot=(await run(false)).json().snapshot;
 expect(snapshot).toHaveLength(64);
 expect((await run(false,true,snapshot)).statusCode).toBe(409);
 expect((await run(true,true,snapshot)).json().verified).toBe(true);
 input.month=7;
 expect((await run(true,true,snapshot)).statusCode).toBe(409);
 const result=await runtime.app.inject({method:'POST',url:'/api/v1/ledger/assistant',payload:{question:'核对',meta:{subjects:1,contracts:1,payments:2,month:6}}});
 expect(result.statusCode).toBe(409);
});
