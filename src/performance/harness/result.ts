/**
 * Extract a run's outcome from the runtime notification stream.
 *
 * Ported from `deepseek_harness/api.py` (`_RunActivity`, `final_response`,
 * `finish_reason`) plus `harness.py:response_text`. The rules matter because the
 * controller treats an empty or unfinished run as a failure:
 *
 * - a prompt run starts at its inbox receipt (`agent/inbox/spliced` containing
 *   the queued message id) and ends at the next whole-agent idle;
 * - a command run starts at its `command/run` event and completes on the
 *   `session.query.completed` notification that matches the command id;
 * - only root-session events feed `finalResponse`/`finishReason`; notifications
 *   from subagent sessions are observed but never become the reply.
 */

import { SdkProtocolError } from './errors.js';
import { MAX_TOKENS_ERROR, MODEL_ERRORS, UNFINISHED_ERROR } from './messages.js';
import type { CommandExecution, JsonObject, Notification, RunResult } from './types.js';

/** Last assistant text in a run's root events (never reasoning or tool input). */
export function finalResponse(events: JsonObject[]): string {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || event.type !== 'assistant/message') continue;
    const data = event.data;
    if (!isObject(data)) continue;
    const message = data.message;
    const owner = isObject(message) ? message : data;
    const content = owner.content;
    if (!Array.isArray(content)) continue;
    const parts: string[] = [];
    for (const block of content) {
      if (isObject(block) && block.type === 'text') {
        parts.push(typeof block.text === 'string' ? block.text : '');
      }
    }
    return parts.join('');
  }
  return '';
}

/** Kind of the last turn ending, or `null` when the run recorded no turn. */
export function finishReason(events: JsonObject[]): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || event.type !== 'turn/end') continue;
    const data = event.data;
    const reason = isObject(data) ? data.reason : undefined;
    const kind = isObject(reason) ? reason.kind : undefined;
    if (typeof kind !== 'string') {
      throw new SdkProtocolError('turn/end event requires a string data.reason.kind');
    }
    return kind;
  }
  return null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInboxReceipt(notification: Notification, sessionId: string, messageId: string): boolean {
  if (notification.method !== 'session.event' || notification.payload.sessionId !== sessionId) {
    return false;
  }
  const event = notification.payload.event;
  if (!isObject(event) || event.type !== 'agent/inbox/spliced') return false;
  const data = event.data;
  const inserted = isObject(data) ? data.inserted : undefined;
  return (
    Array.isArray(inserted) &&
    inserted.some((message) => isObject(message) && message.id === messageId)
  );
}

function isCommandEvent(
  notification: Notification,
  sessionId: string,
  commandId: string,
  eventType: string,
): boolean {
  if (notification.method !== 'session.event' || notification.payload.sessionId !== sessionId) {
    return false;
  }
  const event = notification.payload.event;
  if (!isObject(event) || event.type !== eventType) return false;
  const data = event.data;
  return isObject(data) && data.commandId === commandId;
}

/**
 * Collect one input's root events and session-tree notifications from admission.
 *
 * `record` returns false for notifications that belong to an earlier input or to
 * an unrelated session, so the caller can keep reading.
 */
export class RunActivity {
  readonly events: JsonObject[] = [];
  readonly notifications: Notification[] = [];
  commandDone = false;
  private received = false;

  constructor(
    readonly sessionId: string,
    private readonly receiptKind: 'prompt' | 'command',
    private readonly receiptId: string,
  ) {}

  /** Record one notification; returns whether it belongs to this run. */
  record(
    notification: Notification,
    onNotification?: (notification: Notification) => void,
  ): boolean {
    if (notification.method === 'session.query.completed') return false;
    if (!this.received) {
      if (this.receiptKind === 'prompt') {
        if (!isInboxReceipt(notification, this.sessionId, this.receiptId)) return false;
      } else if (!isCommandEvent(notification, this.sessionId, this.receiptId, 'command/run')) {
        return false;
      }
      this.received = true;
    }
    const event =
      notification.method === 'session.event' && notification.payload.sessionId === this.sessionId
        ? notification.payload.event
        : undefined;
    if (
      this.receiptKind === 'command' &&
      isObject(event) &&
      event.type === 'command/done' &&
      isObject(event.data) &&
      event.data.commandId === this.receiptId
    ) {
      this.commandDone = true;
    }
    this.notifications.push(notification);
    onNotification?.(notification);
    if (isObject(event)) this.events.push(event as JsonObject);
    return true;
  }

  /** Build the run result; `completed` carries the native command outcome. */
  result(completed?: { finalResponse: string; finishReason: string }): RunResult {
    if (completed && !this.commandDone) {
      throw new SdkProtocolError('Command completion is missing matching lifecycle events');
    }
    return {
      sessionId: this.sessionId,
      finalResponse: completed ? completed.finalResponse : finalResponse(this.events),
      finishReason: completed ? completed.finishReason : finishReason(this.events),
      events: this.events,
      notifications: this.notifications,
    };
  }
}

/**
 * Map a completed run to user-facing text, mirroring `harness.py:response_text`.
 *
 * Provider messages can embed request data, so error text always comes from the
 * known `MODEL_ERRORS` table; an unrecognized code falls through to the generic
 * "not finished" message instead of leaking wire content.
 */
export function responseText(result: RunResult): string {
  if (result.finishReason === 'completed') {
    if (!result.finalResponse) throw new Error(MODEL_ERRORS.EMPTY_RESPONSE);
    return result.finalResponse;
  }
  if (result.finishReason === 'max-tokens') throw new Error(MAX_TOKENS_ERROR);
  if (result.finishReason === 'error') {
    for (let index = result.events.length - 1; index >= 0; index -= 1) {
      const event = result.events[index];
      if (!event || event.type !== 'turn/end') continue;
      const data = event.data;
      const reason = isObject(data) ? data.reason : undefined;
      const error = isObject(reason) ? reason.error : undefined;
      const code = isObject(error) ? error.code : undefined;
      if (typeof code === 'string' && Object.hasOwn(MODEL_ERRORS, code)) {
        throw new Error(MODEL_ERRORS[code]);
      }
      break;
    }
  }
  throw new Error(UNFINISHED_ERROR);
}

/** Validate a `session.query.completed` payload for a native command run. */
export function completedCommand(
  notification: Notification,
  sessionId: string,
  execution: CommandExecution,
): { finalResponse: string; finishReason: string } | undefined {
  if (notification.method !== 'session.query.completed') return undefined;
  const payload = notification.payload;
  if (payload.sessionId !== sessionId) return undefined;
  if (typeof payload.commandId !== 'string' || !payload.commandId) {
    throw new SdkProtocolError('Invalid session.query.completed command identity');
  }
  if (payload.commandId !== execution.commandId) return undefined;
  if (
    typeof payload.finalResponse !== 'string' ||
    typeof payload.finishReason !== 'string' ||
    !payload.finishReason
  ) {
    throw new SdkProtocolError('Invalid session.query.completed result');
  }
  return { finalResponse: payload.finalResponse, finishReason: payload.finishReason };
}
