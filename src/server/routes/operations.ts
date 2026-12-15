/** Background operation inspection and cancellation routes. */

import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';
import { OperationNotFound } from '../services/operations.js';
import { sendJson } from './helpers.js';

export function registerOperationsRoutes(server: FastifyInstance, context: AppContext): void {
  server.get('/api/operations', async (_request, reply) => {
    await sendJson(reply, context.operations.list());
  });

  server.get('/api/operations/:operationId', async (request, reply) => {
    const { operationId } = request.params as { operationId: string };
    const record = context.operations.get(operationId);
    if (!record) {
      throw new OperationNotFound('操作不存在；服务重启后请从运行记录恢复');
    }
    await sendJson(reply, record);
  });
}
