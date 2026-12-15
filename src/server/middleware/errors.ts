/**
 * HTTP error mapping shared by every route.
 *
 * The error envelope is unchanged from the FastAPI implementation:
 * `{"detail": "...", "errors": [{"path": [...], "code": "...", "message": "..."}]}`.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  AutoBenchError,
  ConfigFileConflict,
  ConfigurationFieldError,
  HistoryConflict,
  UnsafeArtifactPath,
} from '../../shared/errors.js';
import { YamlConfigError } from '../../core/config/yaml.js';
import { InvalidConfigPath } from '../services/config-files.js';
import { OperationConflict, OperationNotFound, ServerStopping } from '../services/operations.js';

export interface FieldIssue {
  path: Array<string | number>;
  code: string;
  message: string;
}

export interface ErrorBody {
  detail: string;
  errors: FieldIssue[];
}

export class RequestValidationError extends AutoBenchError {
  constructor(readonly issues: FieldIssue[]) {
    super(issues.map((issue) => issue.message).join('\n'));
  }
}

export class HttpError extends AutoBenchError {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

/** A missing file maps to 404, matching `FileNotFoundError` before. */
export class NotFoundError extends AutoBenchError {}

export function fieldErrors(error: unknown): FieldIssue[] {
  if (error instanceof ConfigurationFieldError) {
    return [
      {
        path: error.path,
        code: error.code,
        message: error.message,
        ...(error.line !== undefined ? { line: error.line } : {}),
        ...(error.column !== undefined ? { column: error.column } : {}),
      } as FieldIssue,
    ];
  }
  if (error instanceof YamlConfigError) {
    return [
      {
        path: [],
        code: 'yaml_syntax',
        message: 'YAML 格式错误',
        ...(error.line !== undefined ? { line: error.line } : {}),
        ...(error.column !== undefined ? { column: error.column } : {}),
      } as FieldIssue,
    ];
  }
  if (error instanceof RequestValidationError) return error.issues;
  return [{ path: [], code: 'configuration', message: errorMessage(error) }];
}

export function errorMessage(error: unknown): string {
  if (error instanceof YamlConfigError) {
    return error.line !== undefined && error.column !== undefined
      ? `YAML 格式错误：第 ${error.line} 行，第 ${error.column} 列`
      : 'YAML 格式错误';
  }
  if (error instanceof Error) return error.message;
  return '操作失败，请检查配置、本地文件和目标机器状态';
}

export function statusFor(error: unknown): number {
  if (error instanceof HttpError) return error.statusCode;
  if (error instanceof ConfigFileConflict || error instanceof HistoryConflict) return 409;
  if (error instanceof OperationConflict) return 409;
  if (error instanceof ServerStopping) return 503;
  if (error instanceof OperationNotFound) return 404;
  if (error instanceof NotFoundError) return 404;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return 404;
  if (code === 'EACCES' || code === 'EPERM') return 403;
  if (error instanceof UnsafeArtifactPath) return 403;
  if (error instanceof InvalidConfigPath) return 422;
  return 422;
}

export function errorBody(error: unknown, scrub: (value: unknown) => unknown): ErrorBody {
  const issues = fieldErrors(error).map((issue) => ({
    ...issue,
    message: scrub(issue.message) as string,
  }));
  return {
    detail: scrub(errorMessage(error)) as string,
    errors: issues,
  };
}

/** Fastify error handler installed once on the server. */
export function installErrorHandler(
  server: {
    setErrorHandler: (
      handler: (error: Error, request: FastifyRequest, reply: FastifyReply) => Promise<void>,
    ) => void;
  },
  scrub: (value: unknown) => unknown,
): void {
  server.setErrorHandler(async (error, _request, reply) => {
    const status = statusFor(error);
    const body = errorBody(error, scrub);
    await reply.status(status).send(body);
  });
}
