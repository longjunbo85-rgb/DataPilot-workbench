import type {
  ApiErrorDetail,
  ApiFailure,
  ResponseMeta
} from '@datapilot/contracts';

const API_BASE = (import.meta.env.VITE_API_BASE ?? '/api/v1').replace(/\/$/, '');

export class ApiClientError extends Error {
  readonly code: string;
  readonly traceId: string;
  readonly retryable: boolean;
  readonly details: ApiErrorDetail[] | undefined;
  readonly httpStatus: number | undefined;

  constructor(
    code: string,
    message: string,
    options: {
      traceId?: string;
      retryable?: boolean;
      details?: ApiErrorDetail[];
      httpStatus?: number;
    } = {}
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.code = code;
    this.traceId = options.traceId ?? '—';
    this.retryable = options.retryable ?? false;
    this.details = options.details;
    this.httpStatus = options.httpStatus;
  }
}

export interface ApiResult<T> {
  data: T;
  meta: ResponseMeta;
}

interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export function apiUrl(path: string): string {
  return `${API_BASE}${path}`;
}

async function request<T>(
  path: string,
  init: RequestInit,
  options: RequestOptions = {}
): Promise<ApiResult<T>> {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 8000;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = (): void => {
    controller.abort();
  };
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const response = await fetch(`${API_BASE}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        ...(init.headers as Record<string, string> | undefined),
        ...(options.headers ?? {})
      },
      signal: controller.signal
    });

    const text = await response.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ApiClientError(
          'INVALID_RESPONSE',
          '服务返回了非 JSON 内容，请检查后端版本',
          { traceId: response.headers.get('x-request-id') ?? '—', httpStatus: response.status }
        );
      }
    }

    if (!response.ok) {
      const error = (parsed as ApiFailure | null)?.error;
      throw new ApiClientError(
        error?.code ?? 'HTTP_ERROR',
        error?.message ?? `请求失败（HTTP ${response.status}）`,
        {
          traceId: error?.traceId ?? response.headers.get('x-request-id') ?? '—',
          retryable: error?.retryable ?? response.status >= 500,
          details: error?.details,
          httpStatus: response.status
        }
      );
    }

    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      !('data' in parsed) ||
      !('meta' in parsed)
    ) {
      throw new ApiClientError('INVALID_RESPONSE', '响应结构不符合 DataPilot 契约', {
        traceId: response.headers.get('x-request-id') ?? '—',
        httpStatus: response.status
      });
    }

    return parsed as ApiResult<T>;
  } catch (error) {
    if (error instanceof ApiClientError) {
      throw error;
    }
    if (options.signal?.aborted && !timedOut) {
      throw new ApiClientError('REQUEST_ABORTED', '请求已取消', { traceId: '—' });
    }
    if (timedOut) {
      throw new ApiClientError('REQUEST_TIMEOUT', `请求超时（${timeoutMs} ms）`, {
        traceId: '—',
        retryable: true
      });
    }
    throw new ApiClientError(
      'NETWORK_ERROR',
      '无法连接本地服务，请确认后端已启动（默认 127.0.0.1:8787）',
      { traceId: '—', retryable: true }
    );
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export function apiGet<T>(path: string, options: RequestOptions = {}): Promise<ApiResult<T>> {
  return request<T>(path, { method: 'GET' }, options);
}

export function apiPost<T>(
  path: string,
  body: unknown,
  options: RequestOptions = {}
): Promise<ApiResult<T>> {
  return request<T>(
    path,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {})
    },
    options
  );
}

export function apiPatch<T>(
  path: string,
  body: unknown,
  options: RequestOptions = {}
): Promise<ApiResult<T>> {
  return request<T>(
    path,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {})
    },
    options
  );
}

export function apiDelete<T>(path: string, options: RequestOptions = {}): Promise<ApiResult<T> | null> {
  return request<T>(path, { method: 'DELETE' }, options).catch((error: unknown) => {
    if (error instanceof ApiClientError && error.httpStatus === 204) {
      return null;
    }
    throw error;
  });
}

/** 原始 ZIP 上传，用于备份预览与恢复。 */
export function apiUpload<T>(
  path: string,
  data: ArrayBuffer,
  options: RequestOptions = {}
): Promise<ApiResult<T>> {
  return request<T>(
    path,
    {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: data
    },
    { timeoutMs: 30000, ...options }
  );
}

/** CSV/XLSX 原始字节上传；文件名通过查询参数传递。 */
export function apiUploadBinary<T>(
  path: string,
  data: ArrayBuffer,
  contentType: string,
  options: RequestOptions = {}
): Promise<ApiResult<T>> {
  return request<T>(
    path,
    {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: data
    },
    { timeoutMs: 60000, ...options }
  );
}

export function toApiClientError(error: unknown): ApiClientError {
  if (error instanceof ApiClientError) {
    return error;
  }
  return new ApiClientError('UNKNOWN_ERROR', error instanceof Error ? error.message : String(error), {
    traceId: '—'
  });
}

export function isAborted(error: unknown): boolean {
  return error instanceof ApiClientError && error.code === 'REQUEST_ABORTED';
}
