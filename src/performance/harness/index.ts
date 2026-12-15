/**
 * Public surface of the DeepSeek Harness adapter.
 *
 * `controller.ts` imports from here; the individual modules stay importable for
 * tests that need to exercise one piece (profile rendering, line framing).
 */

export { HarnessClient, NotificationSubscription, isCommandExecution } from './client.js';
export type { NotificationFilter } from './client.js';
export {
  HarnessError,
  JsonRpcError,
  LineTooLongError,
  SdkProtocolError,
  TransportClosedError,
} from './errors.js';
export { DeepSeekHarness, HarnessSession } from './harness.js';
export type { DeepSeekHarnessOptions } from './harness.js';
export { DEFAULT_MAX_LINE_BYTES, LineReader, encodeJsonLine, parseJsonLine } from './line.js';
export {
  API_KEY_REQUIRED,
  DEPENDENCY_ERROR,
  MCP_RULES,
  MAX_TOKENS_ERROR,
  MODEL_ERRORS,
  MODEL_REQUEST_ERROR,
  PROGRESS_RULES,
  RETRY_POLICY,
  RULES,
  SESSION_START_ERROR,
  UNFINISHED_ERROR,
} from './messages.js';
export { defaultMcpArgs, mcpEntry } from './launcher.js';
export { PROBE_PREFIX, profile, profileRows, profileText } from './profile.js';
export type { McpClientOptions, ProfileOptions, ProfileRow } from './profile.js';
export { available, runtimePath, runtimeVersion } from './runtime.js';
export type { RuntimeSearchOptions } from './runtime.js';
export {
  completedCommand,
  finalResponse,
  finishReason,
  responseText,
  RunActivity,
} from './result.js';
export { ASK_TIMEOUT_MS, ask, openSession, runText, session, withSession } from './session.js';
export type { QuestionAnswer, SessionHandle, SessionOptions, SessionQuestion } from './session.js';
export { PrivateSocketServer } from './socket.js';
export type { ControllerDispatcher } from './socket.js';
export type * from './types.js';
