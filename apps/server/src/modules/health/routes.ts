import type { FastifyInstance } from 'fastify';
import type { RuntimeContext } from '../../runtime.js';
import { success } from '../../http/envelope.js';
import { collectHealth } from './service.js';

export function registerHealthRoutes(app: FastifyInstance, ctx: RuntimeContext): void {
  app.get('/api/v1/health', async (request, reply) => {
    const result = collectHealth(ctx);
    return reply.status(result.httpStatus).send(success(result.health, request.id));
  });
}
