import type { FastifyError, FastifyInstance } from 'fastify';
import type { ApiErrorDetail, ErrorCode } from '@datapilot/contracts';
import { AppError } from '../errors.js';
import { failure } from './envelope.js';

interface ValidationIssue {
  instancePath?: string;
  keyword?: string;
  params?: Record<string, unknown>;
  message?: string;
}

function issueDetails(error: FastifyError): ApiErrorDetail[] {
  const issues = (error.validation ?? []) as ValidationIssue[];
  return issues.slice(0, 20).map((issue) => {
    const base = (issue.instancePath ?? '').replace(/^\//, '').replace(/\//g, '.');
    let path = base.length > 0 ? base : '$';
    if (issue.keyword === 'required') {
      const missing = issue.params?.['missingProperty'];
      if (typeof missing === 'string') {
        path = base.length > 0 ? `${base}.${missing}` : missing;
      }
    }
    if (issue.keyword === 'additionalProperties') {
      const extra = issue.params?.['additionalProperty'];
      if (typeof extra === 'string') {
        path = base.length > 0 ? `${base}.${extra}` : extra;
      }
    }
    return {
      path,
      message: issue.message ?? '参数不符合约束'
    };
  });
}

function isClientError(statusCode: number | undefined): boolean {
  return statusCode !== undefined && statusCode >= 400 && statusCode < 500;
}

/**
 * 统一错误响应：所有 4xx/5xx 都使用 { error: { code, message, traceId, retryable, details? } }。
 * 5xx 不向客户端泄露内部异常消息，只保留 traceId 供日志定位。
 */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof AppError) {
      request.log.warn(
        { code: error.code, statusCode: error.statusCode, url: request.url },
        'request rejected'
      );
      reply.status(error.statusCode).send(
        failure({
          code: error.code,
          message: error.message,
          traceId: request.id,
          retryable: error.retryable,
          ...(error.details ? { details: error.details } : {})
        })
      );
      return;
    }

    if (error.validation) {
      request.log.warn({ url: request.url, issues: error.validation.length }, 'validation failed');
      reply.status(400).send(
        failure({
          code: 'VALIDATION_FAILED',
          message: '请求参数校验失败',
          traceId: request.id,
          retryable: false,
          details: issueDetails(error)
        })
      );
      return;
    }

    if (
      error.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
      error.code === 'FST_ERR_CTP_EMPTY_JSON_BODY'
    ) {
      reply.status(400).send(
        failure({
          code: 'VALIDATION_FAILED',
          message: '请求体不是合法 JSON',
          traceId: request.id,
          retryable: false
        })
      );
      return;
    }

    if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE' || error.statusCode === 413) {
      reply.status(413).send(
        failure({
          code: 'VALIDATION_FAILED',
          message: '请求体超过当前接口允许的大小',
          traceId: request.id,
          retryable: false
        })
      );
      return;
    }

    if (error.statusCode === 403) {
      reply.status(403).send(
        failure({
          code: 'FORBIDDEN',
          message: '当前操作未被授权',
          traceId: request.id,
          retryable: false
        })
      );
      return;
    }

    const statusCode = error.statusCode ?? 500;
    const code: ErrorCode = isClientError(statusCode) ? 'VALIDATION_FAILED' : 'INTERNAL_ERROR';
    if (isClientError(statusCode)) {
      reply.status(statusCode).send(
        failure({
          code,
          message: error.message || '请求无法处理',
          traceId: request.id,
          retryable: false
        })
      );
      return;
    }

    request.log.error({ err: error, url: request.url }, 'unhandled request error');
    reply.status(500).send(
      failure({
        code: 'INTERNAL_ERROR',
        message: '服务器内部错误，请使用 traceId 查询运行日志',
        traceId: request.id,
        retryable: false
      })
    );
  });
}
