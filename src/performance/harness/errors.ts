/** User-facing errors raised by the dsh client. */

import { AutoBenchError } from '../../shared/errors.js';

/** Base class for harness adapter failures. */
export class HarnessError extends AutoBenchError {}

/** The runtime subprocess exited or closed stdout. */
export class TransportClosedError extends HarnessError {}

/** The runtime sent data outside the SDK protocol. */
export class SdkProtocolError extends HarnessError {}

/** A JSON-RPC error response from the runtime. */
export class JsonRpcError extends HarnessError {
  constructor(
    readonly code: number | undefined,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

/** A peer line exceeded the protocol limit before its terminator arrived. */
export class LineTooLongError extends HarnessError {}
