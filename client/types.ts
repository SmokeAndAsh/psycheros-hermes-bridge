/**
 * Wire types for the Hermes API server — the psycheros-hermes-bridge client layer.
 *
 * Source of truth: the verified contract work committed in this repository
 * (executable fixtures live in tests/fixtures.ts). Pinned: Hermes 0.23.1
 * @ 3b4215785882; live-probed 2026-12-06.
 *
 * Rules:
 *  - Fields verified from source/docs/live probe get named types. Everything
 *    unverified stays `[key: string]: unknown` — extend from evidence, never guess.
 *  - This layer must stay pure TS: no Psycheros imports, no runtime deps.
 */

export const TERMINAL_RUN_STATUSES = [
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const;
export type TerminalRunStatus = (typeof TERMINAL_RUN_STATUSES)[number];

/**
 * Run lifecycle (api_server_runs.py:311-336, 459-490). `unknown` (authority mode)
 * is NON-terminal: later turns in the session wait until resolve-unknown settles it.
 */
export type RunStatus =
  | "queued"
  | "running"
  | "waiting_for_approval"
  | "stopping"
  | "unknown"
  | TerminalRunStatus;

export function isTerminalRunStatus(status: string): status is TerminalRunStatus {
  return (TERMINAL_RUN_STATUSES as readonly string[]).includes(status);
}

export interface RunUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  [key: string]: unknown;
}

export interface ServedRuntime {
  provider?: string;
  model?: string;
  route_source?: string;
  requested?: { provider?: string; model?: string };
  [key: string]: unknown;
}

export interface PendingControlPrompt {
  prompt_id?: string;
  kind?: string;
  [key: string]: unknown;
}

/** GET /v1/runs/{run_id} body (api_server_runs.py:311-336; authority projection
 * api_server_authority_runs.py:68-98). */
export interface RunStatusObject {
  object: "hermes.run";
  run_id: string;
  status: RunStatus;
  created_at?: number;
  updated_at?: number;
  /** Echoes what the request asked for; `runtime` names the pair that actually served. */
  model?: string;
  session_id?: string;
  output?: string;
  error?: string;
  usage?: RunUsage;
  runtime?: ServedRuntime;
  /** Undelivered steer text rides on terminal events/status for client replay. */
  pending_steer?: string;
  delivery_id?: string;
  shutdown_requested_at?: number;
  last_event?: string;
  /** Parked ONLY while status == "waiting_for_approval" (api_server_runs.py:323-324). */
  approval?: Record<string, unknown>;
  /** Authority mode: live controls snapshot (approval/clarify prompts). */
  pending_controls?: PendingControlPrompt[];
  admission_id?: string;
  execution_generation?: number;
  [key: string]: unknown;
}

/** 202 admission body (api_server_runs.py:549-555, 901) — the wire literal is
 * `"started"`, NOT `"queued"` (CORRECTION logged 2026-12-06); the run's own
 * lifecycle still starts queued -> running. */
export interface RunAdmissionBody {
  run_id: string;
  status: string;
  replayed: boolean;
}

/** Client-side admission view; adds the response headers the server echoes. */
export interface RunAdmission {
  runId: string;
  status: string;
  replayed: boolean;
  /** Echo of X-Hermes-Session-Key when one was declared (api_server_runs.py:549-555). */
  sessionKeyEcho?: string;
}

// ---------------------------------------------------------------------------
// Sessions (api_server.py:2574-2669)
// ---------------------------------------------------------------------------

export interface SessionRecord {
  id: string;
  title?: string | null;
  source?: string;
  model?: string | null;
  system_prompt?: string | null;
  started_at?: number;
  [key: string]: unknown; // _session_response projection only partially enumerated
}

export interface SessionResponse {
  object: "hermes.session";
  session: SessionRecord;
}

/** PATCH /api/sessions/{id} allows EXACTLY this set (400 unsupported_session_field
 * otherwise); the boolean flags must be REAL booleans (api_server.py:2662-2669). */
export interface SessionPatch {
  title?: string;
  end_reason?: string;
  pinned?: boolean;
  archived?: boolean;
  hidden?: boolean;
  unread?: boolean;
}

export interface SessionCreateRequest {
  /** Caller-chosen session id; invalid/unsafe/overlong -> 400 invalid_session_id;
   * an id conflict or retired-id fence -> 409 (api_server.py:2586-2592, 2637-2639). */
  id?: string;
  systemPrompt?: string | null;
  title?: string;
  source?: string;
  // NOTE (Phase 1): model/provider/model_options on session create flow through a
  // runtime-request normalizer whose wire shape is NOT yet verified from source.
  // Deferred until that contract is pinned; the default runtime serves then.
}

// ---------------------------------------------------------------------------
// Read surface: session list + transcript (pinned 2026-12-07 for Phase 3.5)
// ---------------------------------------------------------------------------

/** GET /api/sessions row — pinned: api_server.py:2440-2472 (_session_response
 * safe_keys; pinned/archived/hidden coerced to real booleans). Only verified
 * fields are named; the rest rides the loose index signature. */
export interface SessionRow {
  id: string;
  title?: string | null;
  source?: string;
  preview?: string | null;
  last_active?: string | number;
  message_count?: number;
  tool_call_count?: number;
  pinned?: boolean;
  archived?: boolean;
  hidden?: boolean;
  ended_at?: string | number | null;
  end_reason?: string | null;
  [key: string]: unknown;
}

/** GET /api/sessions body — pinned: api_server.py:2569-2571. */
export interface SessionListResponse {
  object: "list";
  data: SessionRow[];
  limit: number;
  offset: number;
  has_more: boolean;
}

/** GET /api/sessions/{id}/messages row — pinned: api_server.py:2474-2481
 * (_message_response safe_keys). `content` is a string OR a typed-part array
 * (server normalizes chat content); render defensively, never assume string. */
export interface MessageRow {
  id?: string;
  session_id?: string;
  role?: string;
  content?: unknown;
  timestamp?: string | number;
  tool_name?: string;
  display_kind?: string;
  [key: string]: unknown;
}

/** GET /api/sessions/{id}/messages body — pinned: api_server.py:2730-2763
 * (page <= 500; order oldest|latest, default page = latest 500; stale session
 * ids resolve to the compression-lineage tip server-side; ancestors included). */
export interface MessagesListResponse {
  object: "list";
  session_id: string;
  data: MessageRow[];
  pagination: { limit: number; offset: number; order: string; returned: number };
}

// ---------------------------------------------------------------------------
// /v1/runs SSE event catalog (api_server_runs.py:140-145, 1067-1192, 1256-1346)
// ---------------------------------------------------------------------------

export interface RunEventEnvelope {
  event: string;
  run_id: string;
  timestamp: number;
  /** Wire sequence number (also the SSE `id:` frame value); reconnect keys off this. */
  seq?: number;
}

export interface ToolStartedEvent extends RunEventEnvelope {
  event: "tool.started";
  tool: string;
  preview?: string;
  tool_call_id?: string;
}

export interface ToolCompletedEvent extends RunEventEnvelope {
  event: "tool.completed";
  tool: string;
  duration?: number;
  error?: boolean;
  /** Result preview: force-redacted BEFORE truncation, <=500 chars on the wire. */
  preview?: string;
  tool_call_id?: string;
}

export interface ReasoningAvailableEvent extends RunEventEnvelope {
  event: "reasoning.available";
  text?: string;
}

export interface MessageDeltaEvent extends RunEventEnvelope {
  event: "message.delta";
  delta?: string;
}

export interface MessageInterimEvent extends RunEventEnvelope {
  event: "message.interim";
  text?: string;
  already_streamed?: boolean;
}

export interface SubagentStartEvent extends RunEventEnvelope {
  event: "subagent.start";
  preview?: string;
  [key: string]: unknown;
}

export interface SubagentCompleteEvent extends RunEventEnvelope {
  event: "subagent.complete";
  child_session_id?: string;
  delegation_id?: string;
  status?: string;
  summary?: string;
  duration_seconds?: number;
  cost_usd?: number;
  [key: string]: unknown;
}

export interface ApprovalRequestEvent extends RunEventEnvelope {
  event: "approval.request";
  choices?: string[];
  // command/description arrive force-redacted (#48456) — treat as display data only.
  [key: string]: unknown;
}

export interface ApprovalRespondedEvent extends RunEventEnvelope {
  event: "approval.responded";
  choice?: string;
  request_id?: string;
  resolved?: number;
}

export interface RunQueuedEvent extends RunEventEnvelope {
  event: "run.queued";
  message?: string;
}

export interface RunSteeredEvent extends RunEventEnvelope {
  event: "run.steered";
  accepted?: boolean;
}

export interface TerminalRunEventFields {
  completed?: boolean;
  partial?: boolean;
  interrupted?: boolean;
  turn_exit_reason?: string;
  pending_steer?: string;
  error?: string;
  output?: string;
  usage?: RunUsage;
  runtime?: ServedRuntime;
}

export type TerminalRunEvent =
  | (RunEventEnvelope & { event: "run.completed" } & TerminalRunEventFields)
  | (RunEventEnvelope & { event: "run.failed" } & TerminalRunEventFields)
  | (RunEventEnvelope & { event: "run.cancelled" } & TerminalRunEventFields)
  | (RunEventEnvelope & { event: "run.interrupted" } & TerminalRunEventFields);

/** Emitted BEFORE the replayed backlog when the oldest retained seq > last_seq+1 —
 * the bridge must mark the transcript incomplete, never pretend history is whole. */
export interface ReplayTruncatedEvent extends RunEventEnvelope {
  event: "replay.truncated";
  oldest_retained_seq: number;
  requested_seq?: number;
}

export type RunEvent =
  | ToolStartedEvent
  | ToolCompletedEvent
  | ReasoningAvailableEvent
  | MessageDeltaEvent
  | MessageInterimEvent
  | SubagentStartEvent
  | SubagentCompleteEvent
  | ApprovalRequestEvent
  | ApprovalRespondedEvent
  | RunQueuedEvent
  | RunSteeredEvent
  | TerminalRunEvent
  | ReplayTruncatedEvent
  // Forward-compat catch-all: unknown event names pass through typed as envelope+extras.
  | (RunEventEnvelope & Record<string, unknown>);

export const TERMINAL_RUN_EVENTS = [
  "run.completed",
  "run.failed",
  "run.cancelled",
  "run.interrupted",
] as const;

export function isTerminalRunEvent(event: string | undefined): boolean {
  return !!event && (TERMINAL_RUN_EVENTS as readonly string[]).includes(event);
}

// ---------------------------------------------------------------------------
// /v1/capabilities (api_server.py:2352-2378; live-probed 2026-12-06)
// ---------------------------------------------------------------------------

export interface IdempotencyCapabilities {
  supported: boolean;
  durable: boolean;
  retention_seconds: number;
}

export interface Capabilities {
  object: string;
  platform: string;
  model: string;
  auth: { type: string; required: boolean };
  runtime: {
    mode: string;
    tool_execution: string;
    split_runtime: boolean;
    description: string;
  };
  features: {
    run_submission: boolean;
    run_unknown_resolution: boolean;
    runs_idempotency?: IdempotencyCapabilities;
    memory_write_api?: boolean;
    [key: string]: unknown;
  };
  endpoints: Record<string, { method: string; path: string }>;
}

/** Canonical session authority active (durable admissions + resolve-unknown live). */
export function canonicalAuthority(caps: Capabilities): boolean {
  return caps.features?.run_unknown_resolution === true;
}

/** Durable keyed-run ledger (only keyed runs survive a gateway restart). */
export function durableIdempotency(caps: Capabilities): boolean {
  return caps.features?.runs_idempotency?.durable === true;
}

/** /clarify is a registered route but is deliberately NOT advertised in the
 * capabilities endpoints map (absent from _CAPABILITY_ENDPOINTS,
 * api_server.py:61-81; confirmed live 2026-12-06). Rely on respondClarify()
 * only after a deliberate live probe; approval IS advertised (run_approval). */
export function clarifyAdvertised(caps: Capabilities): boolean {
  return caps.endpoints?.run_clarify !== undefined;
}
