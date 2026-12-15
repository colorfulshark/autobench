/**
 * Shared wire and API types for the DeepSeek Harness SDK runtime protocol.
 *
 * The runtime is the official `dsh` CLI booted with the `sdk-preset` profile; it
 * speaks newline-delimited JSON-RPC 2.0 over stdio. These shapes mirror the
 * Python SDK (`deepseek_harness.models` / `deepseek_harness.client`) and the
 * runtime's own `@deepseek-ai/dsh-sdk-protocol` package, so both wire ends agree
 * on field names and optionality.
 */

export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

export type JsonRpcId = string | number;

export interface JsonRpcErrorPayload {
  code?: number;
  message?: string;
  data?: JsonValue;
}

/** One parsed JSON-RPC frame. A frame with `method` and `id` is a request, `id`
 * alone is a response, and `method` alone is a notification. */
export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: JsonValue;
  result?: JsonValue;
  error?: JsonRpcErrorPayload;
}

export interface Notification {
  method: string;
  payload: JsonObject;
}

export interface IncomingRequest {
  id: JsonRpcId;
  method: string;
  payload: JsonObject;
}

/** Server-to-host user-question request (`user-question/ask`). */
export interface UserQuestionItem {
  [key: string]: JsonValue;
}

export interface UserQuestionRequest {
  requestId: string;
  sessionId: string;
  questions: UserQuestionItem[];
}

export interface UserQuestionAnswerItem {
  id: string;
  selected: string[];
  custom?: string;
}

export interface UserQuestionAnswer {
  answers: UserQuestionAnswerItem[];
}

/** `approval/request` params, only sent when `approvalRequests` was enabled. */
export interface ApprovalRequestParams {
  sessionId: string;
  toolName: string;
  callId?: string;
  reason?: string;
}

export interface ApprovalRequestResult {
  outcome: 'allowed-once' | 'rejected' | 'cancelled';
}

/** A handler invoked on the runtime's reader path; resolve to answer or throw. */
export type UserQuestionHandler = (
  request: UserQuestionRequest,
  signal: AbortSignal,
) => Promise<UserQuestionAnswer>;

export type ApprovalHandler = (
  request: ApprovalRequestParams,
  signal: AbortSignal,
) => Promise<ApprovalRequestResult>;

export interface InitializeOptions {
  cwd: string;
  provider: string;
  model: string;
  reasoningEffort?: string | null;
  maxTokens?: number | null;
  approvalRequests?: boolean;
}

export interface InitializeResult {
  serverInfo?: {
    name?: string;
    version?: string;
  };
}

/** Successful handler result, optionally linked to a Session event. */
export interface CommandSuccessResult {
  kind: 'success';
  text?: string;
  sourceEventSeq?: number;
}

export interface CommandErrorResult {
  kind: 'error';
  text: string;
}

export type CommandResult = CommandSuccessResult | CommandErrorResult;

/** Settled native command result and the id pairing its lifecycle events. */
export interface CommandExecution {
  commandId: string;
  result: CommandResult;
}

/** Outcome of one input passed through `Session.run`. */
export interface RunResult {
  sessionId: string;
  /** Final assistant text, native state-only result text, or a failure diagnostic. */
  finalResponse: string;
  finishReason: string | null;
  events: JsonObject[];
  notifications: Notification[];
}

export interface AgentRunOptions {
  onNotification?: (notification: Notification) => void;
  timeZone?: string;
  /** Named session for `DeepSeekHarness.run`; ignored by bound sessions. */
  sessionId?: string;
}

/** A content block sent through the native input router. */
export type ContentBlock = JsonObject;

/**
 * Model settings shared with the controller store (`Settings` in store.py).
 * Field names stay snake_case to match the persisted JSON.
 */
export interface ModelSettings {
  base_url?: string;
  model: string;
  reasoning_effort?: 'off' | 'low' | 'high' | 'max' | null;
  api_key?: string;
  /** Extension over Python: route selection, defaulting to deepseek-official. */
  provider?: string;
  /** Extension over Python: output-token cap for SDK-created agents. */
  max_tokens?: number;
  /** Extension over Python: enable server-to-client approval requests. */
  approval_requests?: boolean;
}

export interface HarnessConfig {
  /** Explicit runtime binary; when omitted the resolver searches the environment. */
  dshBin?: string;
  profile?: string;
  patches?: string[];
  dshHome?: string;
  cwd?: string;
  env?: Record<string, string>;
  initializeTimeoutMs?: number;
  /** Per-request timeout; `null` waits indefinitely like the Python SDK default. */
  requestTimeoutMs?: number | null;
  shutdownTimeoutMs?: number | null;
  onUserQuestion?: UserQuestionHandler;
  onApprovalRequest?: ApprovalHandler;
}
