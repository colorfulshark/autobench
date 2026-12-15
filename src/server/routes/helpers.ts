/** Shared request/response helpers for the HTTP routes. */

import { z } from 'zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { RequestValidationError, type FieldIssue } from '../middleware/errors.js';
import { RUN_ID_PATTERN } from '../../core/storage/store.js';

/** Parse a JSON body with Zod and convert failures into located field issues. */
export function parseBody<T extends z.ZodType>(schema: T, request: FastifyRequest): z.infer<T> {
  const result = schema.safeParse(request.body ?? {});
  if (result.success) return result.data;
  const issues: FieldIssue[] = result.error.issues.map((issue) => ({
    path: issue.path.map((part) => (typeof part === 'symbol' ? String(part) : part)),
    code: issue.code,
    message: issue.message,
  }));
  throw new RequestValidationError(issues);
}

export function parseQuery<T extends z.ZodType>(schema: T, request: FastifyRequest): z.infer<T> {
  const result = schema.safeParse(request.query ?? {});
  if (result.success) return result.data;
  const issues: FieldIssue[] = result.error.issues.map((issue) => ({
    path: issue.path.map((part) => (typeof part === 'symbol' ? String(part) : part)),
    code: issue.code,
    message: issue.message,
  }));
  throw new RequestValidationError(issues);
}

export const runIdSchema = z.string().regex(RUN_ID_PATTERN, 'invalid run id');
export const revisionSchema = z.string().regex(/^[0-9a-f]{64}$/, 'invalid revision');
export const optionalRevisionSchema = revisionSchema.nullable().optional();

export const pathBody = z.object({ path: z.string().min(1) });
export const savedBody = pathBody.extend({ revision: revisionSchema });
export const saveBody = pathBody.extend({ text: z.string(), revision: optionalRevisionSchema });
export const controlBody = z.object({ state_dir: z.string() });

export const documentBody = z.object({ text: z.string() });
export const renderBody = z.object({ document: z.record(z.string(), z.unknown()) });

/** Replace `undefined` with `null` in JSON payloads, matching FastAPI output. */
export function json<T>(value: T): string {
  return JSON.stringify(value);
}

export async function sendJson(
  reply: FastifyReply,
  value: unknown,
  statusCode = 200,
): Promise<void> {
  await reply
    .status(statusCode)
    .header('content-type', 'application/json; charset=utf-8')
    .send(json(value));
}
