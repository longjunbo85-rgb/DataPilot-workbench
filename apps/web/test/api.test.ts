import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiGet, ApiClientError } from '../src/lib/api';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': 'server-request-1' }
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('T0 前端 API 封装', () => {
  it('解析成功响应中的 data 与 meta', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          data: { status: 'ok' },
          meta: { requestId: 'req-1', serverTime: '2026-12-11T12:00:00.000Z' }
        })
      )
    );

    const result = await apiGet<{ status: string }>('/health');
    expect(result.data.status).toBe('ok');
    expect(result.meta.requestId).toBe('req-1');
  });

  it('把统一错误结构转换为 ApiClientError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() =>
        Promise.resolve(
          jsonResponse(
            {
              error: {
                code: 'PROJECT_NOT_FOUND',
                message: '项目不存在',
                traceId: 'trace-404',
                retryable: false,
                details: [{ path: 'projectId', message: 'not found' }]
              }
            },
            404
          )
        )
      )
    );

    await expect(apiGet('/projects/unknown')).rejects.toMatchObject({
      code: 'PROJECT_NOT_FOUND',
      message: '项目不存在',
      traceId: 'trace-404',
      httpStatus: 404
    });

    await expect(apiGet('/projects/unknown')).rejects.toBeInstanceOf(ApiClientError);
  });

  it('拒绝不符合契约的响应', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ ok: true })));
    await expect(apiGet('/health')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('拒绝非 JSON 响应', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('<html>not json</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        })
      )
    );
    await expect(apiGet('/health')).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('网络失败转换为可重试错误', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    await expect(apiGet('/health')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      retryable: true
    });
  });
});
