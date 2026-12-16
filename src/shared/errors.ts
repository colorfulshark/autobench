/**
 * Error hierarchy shared by the CLI, Web server and the Agent controller.
 *
 * Every user-facing failure must be representable without embedding credentials;
 * the transport layer is responsible for classifying low-level failures into
 * these types before they reach a log line or an HTTP response.
 */

export class AutoBenchError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** A configuration problem with a stable location for visual editors. */
export class ConfigurationFieldError extends AutoBenchError {
  constructor(
    message: string,
    readonly path: Array<string | number>,
    readonly code = 'configuration',
    readonly line?: number,
    readonly column?: number,
  ) {
    super(message);
  }
}

export class ConnectionLost extends AutoBenchError {}

/** The SSH transport did not become ready within the connection deadline. */
export class SshHandshakeTimeout extends ConnectionLost {}

export class AuthenticationFailed extends AutoBenchError {}

export class RemoteError extends AutoBenchError {}

/** The target check failed before any command or deployment on the test system. */
export class TargetMismatch extends RemoteError {
  constructor(readonly detail?: string) {
    super(`${detail ?? '当前系统与目标系统不匹配'}，请切换系统或启用自动重启`);
  }
}

export class UncertainSubmission extends AutoBenchError {}

export class Paused extends AutoBenchError {}

export class ChecksumError extends AutoBenchError {}

export class HistoryConflict extends AutoBenchError {}

export class UnsafeArtifactPath extends AutoBenchError {}

export class ConfigFileConflict extends AutoBenchError {}

/** Cancel-like signal that mirrors Python's asyncio.CancelledError semantics. */
export class Cancelled extends Error {
  constructor(message = 'cancelled') {
    super(message);
    this.name = 'Cancelled';
  }
}

export function isAutoBenchError(value: unknown): value is AutoBenchError {
  return value instanceof AutoBenchError;
}

export function errorMessage(value: unknown): string {
  if (value instanceof Error) return value.message;
  return String(value);
}

/**
 * Only report known transport causes, never raw peer or credential data.
 * The mapping mirrors the Python implementation so diagnostic text is stable.
 */
export function connectionReason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ETIMEDOUT' || (error instanceof Error && error.name === 'TimeoutError')) {
    return '超时';
  }
  if (code === 'ECONNREFUSED') return '连接被拒绝';
  if (code === 'ECONNRESET') return '连接被重置';
  if (code === 'EPIPE' || code === 'ECONNABORTED') return '连接中断';
  return '通信异常';
}
