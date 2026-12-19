import { describe, expect, it } from 'vitest';
import { Ajv } from 'ajv';
import { randomUUID } from 'node:crypto';
import {
  apiErrorSchema,
  apiFailureSchema,
  createProjectRequestSchema,
  isIsoUtcDateTime,
  projectEventsQuerySchema,
  projectIdParamSchema,
  projectListQuerySchema,
  projectSchema
} from '../src/index.js';

function createAjv(): Ajv {
  return new Ajv({ allErrors: true, useDefaults: true, strict: false });
}

describe('T0 共享契约：项目请求', () => {
  const ajv = createAjv();
  const validate = ajv.compile(createProjectRequestSchema);

  it('接受合法项目名', () => {
    expect(validate({ name: '资助数据治理' })).toBe(true);
  });

  it('拒绝空名称', () => {
    expect(validate({ name: '' })).toBe(false);
  });

  it('拒绝纯空白名称', () => {
    expect(validate({ name: '   ' })).toBe(false);
  });

  it('拒绝未知字段', () => {
    expect(validate({ name: '项目A', unexpected: true })).toBe(false);
  });

  it('拒绝超长名称', () => {
    expect(validate({ name: 'x'.repeat(121) })).toBe(false);
  });

  it('拒绝非字符串名称', () => {
    expect(validate({ name: 123 })).toBe(false);
  });
});

describe('T0 共享契约：错误与项目响应', () => {
  const ajv = createAjv();
  ajv.addSchema(apiErrorSchema);
  const validateFailure = ajv.compile(apiFailureSchema);
  const validateProject = ajv.compile(projectSchema);
  const validateParams = ajv.compile(projectIdParamSchema);

  it('接受统一错误结构', () => {
    expect(
      validateFailure({
        error: {
          code: 'VALIDATION_FAILED',
          message: '请求参数校验失败',
          traceId: 'trace-1',
          retryable: false,
          details: [{ path: 'name', message: '不能为空' }]
        }
      })
    ).toBe(true);
  });

  it('拒绝缺少 traceId 的错误结构', () => {
    expect(
      validateFailure({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'x',
          retryable: false
        }
      })
    ).toBe(false);
  });

  it('拒绝未登记的错误码', () => {
    expect(
      validateFailure({
        error: {
          code: 'SOMETHING_ELSE',
          message: 'x',
          traceId: 't',
          retryable: false
        }
      })
    ).toBe(false);
  });

  it('接受符合契约的项目对象', () => {
    const now = new Date().toISOString();
    const id = randomUUID();
    expect(
      validateProject({
        id,
        name: '测试项目',
        description: null,
        revision: 1,
        workspaceId: 'local-workspace',
        status: 'active',
        templateId: 'blank',
        templateVersion: 1,
        projectType: 'blank',
        layers: [],
        config: {},
        directoryName: `project-${id}`,
        createdAt: now,
        updatedAt: now,
        lastOpenedAt: now,
        archivedAt: null,
        restoredFromBackupId: null
      })
    ).toBe(true);
  });

  it('拒绝缺少字段的项目对象', () => {
    expect(
      validateProject({
        id: randomUUID(),
        name: '测试项目',
        revision: 1,
        workspaceId: 'local-workspace',
        status: 'active',
        createdAt: new Date().toISOString()
      })
    ).toBe(false);
  });

  it('校验项目 ID 路径参数', () => {
    expect(validateParams({ projectId: randomUUID() })).toBe(true);
    expect(validateParams({ projectId: 'not-a-uuid' })).toBe(false);
  });
});

describe('T0 共享契约：分页与事件游标', () => {
  const ajv = createAjv();
  const validateList = ajv.compile(projectListQuerySchema);
  const validateEvents = ajv.compile(projectEventsQuerySchema);

  it('分页参数应用默认值', () => {
    const query: Record<string, unknown> = {};
    expect(validateList(query)).toBe(true);
    expect(query.limit).toBe(50);
  });

  it('拒绝越界分页', () => {
    expect(validateList({ limit: 0 })).toBe(false);
    expect(validateList({ limit: 201 })).toBe(false);
  });

  it('事件游标默认从 0 开始并拒绝负数', () => {
    const query: Record<string, unknown> = {};
    expect(validateEvents(query)).toBe(true);
    expect(query.after).toBe(0);
    expect(query.limit).toBe(100);
    expect(validateEvents({ after: -1 })).toBe(false);
    expect(validateEvents({ after: 1.5 })).toBe(false);
  });
});

describe('T0 共享契约：时间表示', () => {
  it('只接受毫秒精度的 UTC 时间', () => {
    expect(isIsoUtcDateTime('2026-12-11T12:00:00.000Z')).toBe(true);
    expect(isIsoUtcDateTime('2026-12-11T12:00:00Z')).toBe(false);
    expect(isIsoUtcDateTime('2026-12-11T20:00:00.000+08:00')).toBe(false);
    expect(isIsoUtcDateTime('2026-02-30T00:00:00.000Z')).toBe(false);
  });
});
