import type { FastifyInstance } from 'fastify';
import { failure } from './envelope.js';

/**
 * API 未匹配路由返回 JSON 错误；非 API 的 GET/HEAD 在前端构建存在时回退 index.html。
 * 未构建前端时明确返回 404 JSON，而不是伪造页面。
 */
export function registerNotFoundHandler(
  app: FastifyInstance,
  options: { webAvailable: boolean }
): void {
  app.setNotFoundHandler((request, reply) => {
    const isApi = request.url.startsWith('/api/');
    if (!isApi && options.webAvailable && (request.method === 'GET' || request.method === 'HEAD')) {
      return reply.type('text/html').sendFile('index.html');
    }
    return reply.status(404).send(
      failure({
        code: 'ROUTE_NOT_FOUND',
        message: isApi ? '接口不存在' : '页面不存在',
        traceId: request.id,
        retryable: false
      })
    );
  });
}
