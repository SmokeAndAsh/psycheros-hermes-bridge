/**
 * Recorded contract fixtures — every shape is anchored to evidence:
 *  - LIVE_CAPABILITIES: the actual GET /v1/capabilities body from the host
 *    install, probed post-restart 2026-12-06 (bearer; auth.required true,
 *    run_unknown_resolution true, durable idempotency, run_clarify ABSENT).
 *  - Session/run bodies: verified from api_server.py:2574-2669 and
 *    api_server_runs.py:549-555,311-336 (pinned Hermes 0.23.1).
 *  - SSE frames: constructed per the /v1/runs events wire format
 *    (api_server.py:195-201, api_server_runs.py:1256-1346).
 */

import type {
  MessagesListResponse,
  RunStatusObject,
  SessionListResponse,
} from "../client/types.ts";

export const LIVE_CAPABILITIES = {
  object: "hermes.api_server.capabilities",
  platform: "hermes-agent",
  model: "hermes-agent",
  auth: { type: "bearer", required: true },
  runtime: {
    mode: "server_agent",
    tool_execution: "server",
    split_runtime: false,
    description:
      "The API server creates a server-side Hermes AIAgent; tools execute on the API-server host unless a future explicit split-runtime mode is enabled.",
  },
  features: {
    chat_completions: true,
    chat_completions_streaming: true,
    responses_api: true,
    responses_streaming: true,
    run_submission: true,
    runs_idempotency: { supported: true, durable: true, retention_seconds: 86400 },
    run_status: true,
    run_events_sse: true,
    run_stop: true,
    run_steer: true,
    run_approval_response: true,
    tool_progress_events: true,
    approval_events: true,
    session_resources: true,
    model_options: true,
    session_chat: true,
    session_chat_streaming: true,
    session_fork: true,
    session_model_lock: true,
    reasoning_streaming: true,
    admin_config_rw: false,
    jobs_admin: false,
    memory_write_api: false,
    skills_api: true,
    audio_api: false,
    realtime_voice: false,
    session_continuity_header: "X-Hermes-Session-Id",
    session_key_header: "X-Hermes-Session-Key",
    run_unknown_resolution: true,
    cors: false,
  },
  endpoints: {
    health: { method: "GET", path: "/health" },
    health_detailed: { method: "GET", path: "/health/detailed" },
    models: { method: "GET", path: "/v1/models" },
    model_options: { method: "GET", path: "/api/model/options" },
    chat_completions: { method: "POST", path: "/v1/chat/completions" },
    responses: { method: "POST", path: "/v1/responses" },
    runs: { method: "POST", path: "/v1/runs" },
    run_status: { method: "GET", path: "/v1/runs/{run_id}" },
    run_events: { method: "GET", path: "/v1/runs/{run_id}/events" },
    run_approval: { method: "POST", path: "/v1/runs/{run_id}/approval" },
    run_steer: { method: "POST", path: "/v1/runs/{run_id}/steer" },
    run_unknown_resolution: { method: "POST", path: "/v1/runs/{run_id}/resolve-unknown" },
    run_stop: { method: "POST", path: "/v1/runs/{run_id}/stop" },
    skills: { method: "GET", path: "/v1/skills" },
    toolsets: { method: "GET", path: "/v1/toolsets" },
    sessions: { method: "GET", path: "/api/sessions" },
    session_create: { method: "POST", path: "/api/sessions" },
    session: { method: "GET", path: "/api/sessions/{session_id}" },
    session_update: { method: "PATCH", path: "/api/sessions/{session_id}" },
    session_delete: { method: "DELETE", path: "/api/sessions/{session_id}" },
    session_messages: { method: "GET", path: "/api/sessions/{session_id}/messages" },
    session_fork: { method: "POST", path: "/api/sessions/{session_id}/fork" },
    session_chat: { method: "POST", path: "/api/sessions/{session_id}/chat" },
    session_chat_stream: { method: "POST", path: "/api/sessions/{session_id}/chat/stream" },
    session_model_lock: { method: "POST", path: "/api/sessions/{session_id}/model" },
  },
} as const;

// POST /api/sessions 201 (api_server.py:2642) — projection shape from the
// created row (id, source, model, model_config, system_prompt, started_at, title).
export const SESSION_CREATE_201 = {
  object: "hermes.session",
  session: {
    id: "api_1765000000_c0ffee01",
    source: "api_server",
    model: null,
    system_prompt: null,
    started_at: 1765000000.25,
    title: "bridge contract test",
  },
};

// POST /v1/runs 202 literal (api_server_runs.py:901): status is "started".
export const RUN_202 = { run_id: "run_aaaaaaaa", status: "started", replayed: false };

// Replay of an exactly-retried run (202 + Idempotency-Replayed: true header):
// carries the ORIGINAL run's id and its CURRENT status.
export const RUN_202_REPLAY = { run_id: "run_aaaaaaaa", status: "completed", replayed: true };

// GET /v1/runs/{id} terminal snapshot (fields per runs.py:311-336). The type
// annotation IS the contract: this fixture must always satisfy the wire type.
export const RUN_COMPLETED_STATUS: RunStatusObject = {
  object: "hermes.run",
  run_id: "run_aaaaaaaa",
  status: "completed",
  created_at: 1765000100.0,
  updated_at: 1765000105.5,
  model: "hermes-agent",
  session_id: "api_1765000000_c0ffee01",
  output: "Done.",
  usage: {
    input_tokens: 10,
    output_tokens: 5,
    total_tokens: 15,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
  },
  runtime: { provider: "ollama", model: "glm-5.3-flash", route_source: "global" },
};

export function errorEnvelope(code?: string | null, message = "request failed"): unknown {
  return { error: { message, ...(code ? { code, type: "invalid_request_error" } : {}) } };
}

// ---------------------------------------------------------------------------
// SSE builders (wire format: api_server.py:195-201)
// ---------------------------------------------------------------------------

export function sseFrame(seq: number | null, payload: Record<string, unknown>): string {
  const idLine = seq === null ? "" : `id: ${seq}\n`;
  return idLine + `data: ${JSON.stringify(payload)}\n\n`;
}

export function commentFrame(text: string): string {
  return `: ${text}\n\n`;
}

/** Simulates a real wire: arbitrary byte boundaries across frames. */
export function chunked(body: string, size = 7): Uint8Array[] {
  const bytes = new TextEncoder().encode(body);
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.slice(i, i + size));
  return out;
}

export function sseResponse(chunks: Uint8Array[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

// ---------------------------------------------------------------------------
// Read-surface fixtures (pinned 2026-12-07): list rows + transcript page.
// The type annotations ARE the contracts — a drifting wire shape fails
// type-check here before it can reach the entity.
// ---------------------------------------------------------------------------

// GET /api/sessions body (api_server.py:2569-2571) — rows per
// _session_response (2440-2472: safe_keys; flags as real booleans).
export const SESSIONS_LIST: SessionListResponse = {
  object: "list",
  data: [
    {
      id: "sess_real",
      title: "the real one",
      source: "cli",
      preview: "we were talking about the bridge",
      last_active: "2026-12-07T03:40:25.195Z",
      message_count: 42,
      pinned: true,
      archived: false,
      hidden: false,
    },
    {
      id: "sess_bridge",
      title: "bridge working session",
      source: "api_server",
      preview: "91",
      last_active: "2026-12-07T03:35:02.189Z",
      message_count: 2,
      pinned: false,
      archived: false,
      hidden: false,
    },
  ],
  limit: 10,
  offset: 0,
  has_more: false,
};

// GET /api/sessions/{id}/messages body (api_server.py:2730-2763) — rows per
// _message_response (2474-2481); content is string-or-part-array on the wire.
export const MESSAGES_PAGE: MessagesListResponse = {
  object: "list",
  session_id: "sess_real",
  data: [
    {
      id: "m1",
      session_id: "sess_real",
      role: "user",
      content: "are you awake?",
      timestamp: "2026-12-07T10:00:00Z",
    },
    {
      id: "m2",
      session_id: "sess_real",
      role: "assistant",
      content: "barely. coffee first.",
      timestamp: "2026-12-07T10:00:04Z",
    },
  ],
  pagination: { limit: 2, offset: 0, order: "oldest", returned: 2 },
};
