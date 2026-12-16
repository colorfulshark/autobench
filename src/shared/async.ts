import { Cancelled } from './errors.js';

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Cancelled());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Cancelled());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class TimeoutError extends Error {
  constructor(message = 'operation timed out') {
    super(message);
    this.name = 'TimeoutError';
  }
}

/** Run an async operation with a hard deadline; the caller keeps ownership of cancellation. */
export async function withTimeout<T>(
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return operation(new AbortController().signal);
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new TimeoutError());
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation(controller.signal), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Await a promise while treating an abort signal as cancellation. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Cancelled();
}

export interface RetryOptions {
  timeoutMs: number;
  /** Errors that are retried; anything else propagates immediately. */
  retry: (error: unknown) => boolean;
  /** Wrap the final error once the deadline expires. */
  onTimeout?: (error: unknown) => Error;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  random?: () => number;
}

/** Exponential backoff identical to the scheduler's reconnect loop. */
export async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  let delay = 1000;
  const random = options.random ?? Math.random;
  for (;;) {
    try {
      throwIfAborted(options.signal);
      return await operation();
    } catch (error) {
      if (options.signal?.aborted) throw new Cancelled();
      if (!options.retry(error)) throw error;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw options.onTimeout ? options.onTimeout(error) : error;
      }
      const jitter = 0.8 + random() * 0.4;
      const wait = Math.min(remaining, 30_000, delay * jitter);
      await sleep(wait, options.signal);
      delay = Math.min(delay * 2, 30_000);
    }
  }
}

/** Resolve once the operation settles, and cancel it when the signal aborts. */
export async function cancellable<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return operation(new AbortController().signal);
  throwIfAborted(signal);
  const controller = new AbortController();
  const onAbort = (): void => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await operation(controller.signal);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/** A minimal async mutex used for in-process critical sections only. */
export class AsyncLock {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}
