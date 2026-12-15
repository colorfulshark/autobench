/**
 * Newline-delimited JSON framing shared by the harness client and the MCP server.
 *
 * Both wire ends speak one JSON value per line. The reader is split from the
 * stream so the framing rules are unit-testable on their own: chunks may split a
 * line anywhere (including inside a multi-byte UTF-8 sequence), empty lines are
 * ignored, and a line that is not valid JSON is dropped rather than killing the
 * connection — exactly what the Python SDK does when it reads the runtime's
 * stdout (`except json.JSONDecodeError: continue`).
 */

import { LineTooLongError } from './errors.js';

/** Default cap for one peer line; the runtime's largest frames stay well below. */
export const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024;

export interface LineReaderOptions {
  maxLineBytes?: number;
  /** Invoked for every complete, non-blank line, in wire order. */
  onLine: (line: string) => void;
  /** Invoked when a line exceeds `maxLineBytes`; the partial line is discarded. */
  onOverflow?: (error: LineTooLongError) => void;
}

/**
 * Incremental line splitter over `string` chunks.
 *
 * The caller decodes bytes with a streaming decoder (so split UTF-8 sequences are
 * reassembled) and feeds decoded text here; the only responsibility left is
 * finding terminators and enforcing the size cap.
 */
export class LineReader {
  private buffer = '';
  private discarding = false;
  private readonly maxLineBytes: number;

  constructor(private readonly options: LineReaderOptions) {
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  }

  /** Feed one decoded chunk. */
  push(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (this.discarding) {
        // Tail of an over-long line: the overflow was already reported.
        this.discarding = false;
        continue;
      }
      if (line.length > this.maxLineBytes) {
        // A complete line can still be over the cap when one chunk holds both
        // the oversized payload and its terminator.
        this.options.onOverflow?.(
          new LineTooLongError(`peer line exceeds ${this.maxLineBytes} bytes`),
        );
        continue;
      }
      this.emit(line);
    }
    if (!this.discarding && this.buffer.length > this.maxLineBytes) {
      this.discarding = true;
      this.buffer = '';
      const error = new LineTooLongError(`peer line exceeds ${this.maxLineBytes} bytes`);
      this.options.onOverflow?.(error);
    }
  }

  /** Flush a trailing line without a terminator (peer closed the stream). */
  end(): void {
    if (this.buffer.length > 0 && !this.discarding) {
      this.emit(this.buffer);
    }
    this.buffer = '';
    this.discarding = false;
  }

  private emit(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    this.options.onLine(line);
  }
}

/** Parse one line into a JSON object; `undefined` for invalid or non-object JSON. */
export function parseJsonLine(line: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/** Serialize one JSON-RPC frame; always exactly one trailing newline. */
export function encodeJsonLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}
