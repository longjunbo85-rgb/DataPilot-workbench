import type { FastifyInstance } from 'fastify';
import type { RuntimeContext } from '../../runtime.js';
import { success } from '../../http/envelope.js';
import { collectSystemInfo } from './service.js';

export function registerSystemRoutes(app: FastifyInstance, ctx: RuntimeContext): void {
  app.get('/api/v1/system/info', async (request) => {
    return success(collectSystemInfo(ctx), request.id);
  });
}
