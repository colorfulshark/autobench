/**
 * Minimal async queue used for runtime notifications and inbound requests.
 *
 * The Python SDK used `queue.Queue` with `get(timeout=...)`; this mirrors that
 * API closely enough that the ported call sites keep their original semantics:
 * `next(undefined)` waits forever, `next(0)` raises immediately when empty, and
 * a stored transport failure is rethrown from every later waiter.
 */

import { TimeoutError } from '../../shared/async.js';

interface Waiter<T> {
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

export class AsyncQueue<T> {
  private items: T[] = [];
  private waiters: Waiter<T>[] = [];
  private failure: Error | undefined;

  /** Number of buffered items; excludes items already handed to a waiter. */
  get size(): number {
    return this.items.length;
  }

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(item);
      return;
    }
    this.items.push(item);
  }

  /** Permanently fail the queue; buffered items are dropped like Python's `_fail_waiters`. */
  fail(error: Error): void {
    this.failure = error;
    this.items = [];
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  /** Remove and return one item, or `undefined` when empty. */
  tryNext(): T | undefined {
    return this.items.shift();
  }

  /** Hand every buffered item to `onItem`. */
  drain(onItem: (item: T) => void): void {
    while (this.items.length > 0) {
      const item = this.items.shift() as T;
      onItem(item);
    }
    if (this.failure) throw this.failure;
  }

  /**
   * Await one item.
   * @param timeoutMs `null`/`undefined` waits forever, `0` behaves like
   * `queue.Queue.get(timeout=0)` and raises `TimeoutError` when empty.
   */
  next(timeoutMs?: number | null): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.items.length > 0) return Promise.resolve(this.items.shift() as T);
    if (timeoutMs === 0) return Promise.reject(new TimeoutError());
    return new Promise<T>((resolve, reject) => {
      const waiter: Waiter<T> = { resolve, reject };
      if (timeoutMs !== undefined && timeoutMs !== null) {
        waiter.timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new TimeoutError());
        }, timeoutMs);
        waiter.timer.unref?.();
      }
      this.waiters.push(waiter);
    });
  }
}
