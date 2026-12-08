/**
 * HermesApiClient — the HTTP client layer of the psycheros-hermes-bridge.
 *
 * MUST stay free of Psycheros internals (three-layer design; see README).
 * Contracts verified against the installed Hermes source (pinned Hermes 0.23.1
 * @ 3b4215785882) and live-probed 2026-12-06; executable contract fixtures
 * live in tests/fixtures.ts.
 *
 * Wire surface in this layer (verified contracts only):
 *   GET  /v1/capabilities                       discovery (cached)
 *   POST /api/sessions                          201 (conflict 409, fence or live row)
 *   GET  /api/sessions/{id}                     session object
 *   PATCH /api/sessions/{id}                    metadata-only (exact field set)
 *   DELETE /api/sessions/{id}                   remove
 *   GET  /api/sessions/{id}/messages            transcript (+compacted opt-in)
 *   POST /api/sessions/{id}/fork                branch per session-store lineage
 *   POST /v1/runs                               202 admission (Idempotency-Key REQUIRED by design)
 *   GET  /v1/runs/{id}                          status poll (404 if unknown/not owned)
 *   GET  /v1/runs/{id}/events                   resumable SSE (see sse.ts)
 *   POST /v1/runs/{id}/steer                    {input} (running only; 409 otherwise)
 *   POST /v1/runs/{id}/stop                     {"status":"stopping"} or terminal status
 *   POST /v1/runs/{id}/approval                 strict 3-key authority body
 *   POST /v1/runs/{id}/clarify                  strict 3-key (NOT advertised in capabilities!)
 *   POST /v1/runs/{id}/resolve-unknown          strict 2-key CAS receipt
 */

import {
  HermesApiError,
  HermesClientConfigError,
  HermesTransportError,
  toHermesApiError,
} from "./errors.ts";
import {
  fingerprintRunRequest,
  InMemoryRunKeyLedger,
  type RunKeyLedger,
  type RunKeyLedgerEntry,
} from "./ledger.ts";
import { type FetchLike, HermesRunEventStream } from "./sse.ts";
import {
  canonicalAuthority,
  type Capabilities,
  isTerminalRunEvent,
  type MessagesListResponse,
  type RunAdmission,
  type RunAdmissionBody,
  type RunEvent,
  type RunStatusObject,
  type SessionCreateRequest,
  type SessionListResponse,
  type SessionPatch,
  type SessionResponse,
} from "./types.ts";

export { canonicalAuthority, clarifyAdvertised, durableIdempotency } from "./types.ts";

const SESSION_PATCH_FIELD_SNAKE = new Set([
  "title",
  "end_reason",
  "pinned",
  "archived",
  "hidden",
  "unread",
]);
const SESSION_PATCH_BOOL_SNAKE = new Set(["pinned", "archived", "hidden", "unread"]);

/** Idempotency-Key wire rule: 1-255 VISIBLE ASCII characters (codes 33..126) —
 * api_server_runs.py:786-790; anything else is a 400 invalid_idempotency_key,
 * which this guards client-side so the ledger is never poisoned by a bad key. */
export function validateIdempotencyKey(key: string): string {
  if (key.length === 0 || key.length > 255) {
    throw new HermesClientConfigError(
      `Idempotency-Key must be 1-255 visible ASCII characters (got length ${key.length})`,
    );
  }
  for (const ch of key) {
    const code = ch.codePointAt(0)!;
    if (code < 33 || code > 126) {
      throw new HermesClientConfigError(
        `Idempotency-Key must be 1-255 visible ASCII characters (char code ${code} at offset 0x${
          code.toString(16)
        })`,
      );
    }
  }
  return key;
}

export interface HermesClientConfig {
  /** e.g. http://127.0.0.1:8642 */
  baseUrl: string;
  /** Bearer credential. Required by every Hermes API-server deployment, loopback included. */
  apiKey: string;
  fetchImpl?: FetchLike;
  /** Durable run-key ledger. When omitted the client uses an IN-MEMORY ledger
   * (fine for tests, insufficient for real runs — supply the runtime's durable
   * ledger in Phase 2). Pass `null` only for deliberately unkeyed runs. */
  ledger?: RunKeyLedger | null;
}

export interface StartRunRequest {
  /** Phase 1: string input. Structured/multimodal input is deferred until its
   * contract is pinned (server: 400 "Missing 'input' field" for empty). */
  input: string;
  /** Binds the run to an API-created session (foreign surfaces' sessions -> 409 permission_denied). */
  sessionId?: string;
  instructions?: string | null;
  previousResponseId?: string;
  conversationHistory?: Array<{ role: string; content: string }>;
  model?: string;
  provider?: string;
  modelOptions?: Record<string, unknown>;
  /** Explicit key — use when RUNTIME owns persistence. Omitted -> the client mints
   * one and records it in the configured ledger BEFORE submit. */
  idempotencyKey?: string;
  /** Deliberate durability discard — the design anchors forbid this for bridge
   * work; supported so tests can observe the raw difference. */
  unkeyed?: boolean;
}

export interface ListSessionsParams {
  limit?: number;
  offset?: number;
  source?: string;
}

/** GET /api/sessions/{id}/messages options — pinned from api_server.py:2730-2763:
 * limit <= 500 (omitted = the server's 500-message default page), offset >= 0,
 * order oldest|latest (omitted + no limit = latest page). Stale/compression-
 * rotated ids resolve to the lineage tip server-side; ancestors always on. */
export interface GetMessagesOptions {
  includeCompacted?: boolean;
  inlineImages?: boolean;
  limit?: number;
  offset?: number;
  order?: "oldest" | "latest";
}

export class HermesApiClient {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly #fetch: FetchLike;
  readonly #ledger: RunKeyLedger | null;
  #capabilities: Capabilities | null = null;

  constructor(config: HermesClientConfig) {
    if (!config.baseUrl) throw new HermesClientConfigError("baseUrl is required");
    if (!config.apiKey) {
      throw new HermesClientConfigError(
        "apiKey is required — bearer auth is required by every Hermes API-server deployment (loopback included)",
      );
    }
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.apiKey = config.apiKey;
    this.#fetch = config.fetchImpl ?? fetch;
    this.#ledger = config.ledger === undefined ? new InMemoryRunKeyLedger() : config.ledger;
  }

  /** Injected ledger accessor (tests assert against its recording). */
  get ledger(): RunKeyLedger | null {
    return this.#ledger;
  }

  #headers(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${this.apiKey}`, ...extra };
  }

  async #send(
    method: string,
    path: string,
    opts: { body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; headers: Headers; json: unknown }> {
    let response: Response;
    try {
      // EVERY wire call carries the bearer (profile key on /p/<profile>/ paths is
      // the server contract; an unauthenticated call 401s gateway_auth_failed).
      response = await this.#fetch(`${this.baseUrl}${path}`, {
        method,
        headers: this.#headers({
          ...(opts.body === undefined ? {} : { "Content-Type": "application/json" }),
          ...opts.headers,
        }),
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
    } catch (err) {
      throw new HermesTransportError(`${method} ${path} transport failure: ${String(err)}`, err);
    }
    if (!response.ok) throw await toHermesApiError(response);
    let json: unknown = null;
    if (response.status !== 204 && response.body !== null) {
      try {
        json = await response.json();
      } catch {
        // empty/non-JSON success body (DELETE answers vary) — treat as null
      }
    }
    return { status: response.status, headers: response.headers, json };
  }

  async #json<T>(
    method: string,
    path: string,
    opts?: { body?: unknown; headers?: Record<string, string> },
  ) {
    return (await this.#send(method, path, opts)).json as T;
  }

  // ---- discovery ------------------------------------------------------------

  /** GET /v1/capabilities — the FIRST call the bridge makes. Cached by default. */
  async capabilities(refresh = false): Promise<Capabilities> {
    if (this.#capabilities && !refresh) return this.#capabilities;
    this.#capabilities = await this.#json<Capabilities>("GET", "/v1/capabilities");
    return this.#capabilities;
  }

  cachedCapabilities(): Capabilities | null {
    return this.#capabilities;
  }

  async canonicalAuthority(): Promise<boolean> {
    return canonicalAuthority(await this.capabilities());
  }

  // ---- sessions (api_server.py:2574-2669) -----------------------------------

  async createSession(req: SessionCreateRequest = {}): Promise<SessionResponse> {
    const body: Record<string, unknown> = {};
    if (req.id !== undefined) body.session_id = req.id; // server accepts id | session_id
    if (req.systemPrompt !== undefined) body.system_prompt = req.systemPrompt;
    if (req.title !== undefined) body.title = req.title;
    if (req.source !== undefined) body.source = req.source;
    if (Object.keys(body).length === 0) {
      return await this.#json("POST", "/api/sessions", { body: {} });
    }
    return await this.#json<SessionResponse>("POST", "/api/sessions", { body });
  }

  /** Paginated session list — body pinned: api_server.py:2569-2571 (object/list
   * + data rows projected via _session_response:2440-2472). Hidden rows stay
   * hidden without an exact-title filter (api_server.py:2529-2533). */
  async listSessions(params: ListSessionsParams = {}): Promise<SessionListResponse> {
    const q = new URLSearchParams();
    if (params.limit !== undefined) q.set("limit", String(params.limit));
    if (params.offset !== undefined) q.set("offset", String(params.offset));
    if (params.source !== undefined) q.set("source", params.source);
    const qs = q.toString();
    return await this.#json("GET", `/api/sessions${qs ? `?${qs}` : ""}`);
  }

  async getSession(sessionId: string): Promise<SessionResponse> {
    return await this.#json<SessionResponse>(
      "GET",
      `/api/sessions/${encodeURIComponent(sessionId)}`,
    );
  }

  /** PATCH allows EXACTLY {title, end_reason, pinned, archived, hidden, unread};
   * the boolean flags must be real booleans (400 unsupported_session_field /
   * 400 otherwise). Guarded client-side: unknown fields throw, they never ride. */
  async updateSession(sessionId: string, patch: SessionPatch): Promise<SessionResponse> {
    const body: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      if (!SESSION_PATCH_FIELD_SNAKE.has(key)) {
        throw new HermesClientConfigError(
          `unsupported session patch field '${key}' (allowed: title, end_reason, pinned, archived, hidden, unread)`,
        );
      }
      if (SESSION_PATCH_BOOL_SNAKE.has(key) && typeof value !== "boolean") {
        throw new HermesClientConfigError(
          `session patch flag '${key}' must be a real boolean (server contract)`,
        );
      }
      body[key] = value;
    }
    return await this.#json<SessionResponse>(
      "PATCH",
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      { body },
    );
  }

  async deleteSession(sessionId: string): Promise<unknown> {
    return await this.#json("DELETE", `/api/sessions/${encodeURIComponent(sessionId)}`);
  }

  /** Session transcript page — body pinned: api_server.py:2730-2763. */
  async getMessages(
    sessionId: string,
    opts: GetMessagesOptions = {},
  ): Promise<MessagesListResponse> {
    const q = new URLSearchParams();
    if (opts.includeCompacted !== undefined) {
      q.set("include_compacted", opts.includeCompacted ? "true" : "false");
    }
    if (opts.inlineImages !== undefined) {
      q.set("inline_images", opts.inlineImages ? "true" : "false");
    }
    if (opts.limit !== undefined) q.set("limit", String(opts.limit));
    if (opts.offset !== undefined) q.set("offset", String(opts.offset));
    if (opts.order !== undefined) q.set("order", opts.order);
    const qs = q.toString();
    return await this.#json(
      "GET",
      `/api/sessions/${encodeURIComponent(sessionId)}/messages${qs ? `?${qs}` : ""}`,
    );
  }

  async forkSession(
    sessionId: string,
    opts: { title?: string } = {},
  ): Promise<Record<string, unknown>> {
    return await this.#json(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/fork`,
      { body: opts.title !== undefined ? { title: opts.title } : {} },
    );
  }

  // ---- runs (api_server_runs.py:768-901; idempotency ledger rules) ----------

  /**
   * POST /v1/runs with the design anchors enforced client-side:
   *  1. a key is ALWAYS present (minted + persisted in the ledger BEFORE submit,
   *     unless the caller supplies a pre-persisted one or `unkeyed`),
   *  2. a key is bound to EXACTLY one payload — reuse with a different payload
   *     throws idempotency_key_conflict CLIENT-side (server: same code, 409),
   *  3. the admitted run id is written back into the ledger entry.
   * Transport failures raise HermesTransportError: the runtime recovers by
   * resubmitting THIS SAME request (same key, same payload).
   */
  async startRun(req: StartRunRequest): Promise<RunAdmission> {
    if (typeof req.input !== "string" || req.input.trim() === "") {
      throw new HermesClientConfigError(
        "startRun.input must be a non-empty string (server: 400 Missing 'input' field)",
      );
    }
    const body: Record<string, unknown> = { input: req.input };
    if (req.sessionId !== undefined) body.session_id = req.sessionId;
    if (req.instructions !== undefined) body.instructions = req.instructions;
    if (req.previousResponseId !== undefined) body.previous_response_id = req.previousResponseId;
    if (req.conversationHistory !== undefined) body.conversation_history = req.conversationHistory;
    if (req.model !== undefined) body.model = req.model;
    if (req.provider !== undefined) body.provider = req.provider;
    if (req.modelOptions !== undefined) body.model_options = req.modelOptions;

    let key: string | null = null;
    if (req.unkeyed) {
      // deliberate: no Idempotency-Key header, no server-durable record
    } else if (req.idempotencyKey !== undefined) {
      key = validateIdempotencyKey(req.idempotencyKey);
      const fp = await fingerprintRunRequest(body);
      const existing = this.#ledger ? await this.#ledger.get(key) : null;
      if (existing) {
        if (existing.fingerprint !== fp) {
          throw new HermesApiError({
            status: 409,
            code: "idempotency_key_conflict",
            message:
              `local ledger: key "${key}" is already bound to a different payload — new work needs a new key`,
          });
        }
        // same key + same payload: fall through and submit; the server replays
        // (202 + Idempotency-Replayed: true) with the ORIGINAL run's id + status.
      }
      // No local entry: the caller owns this key's persistence (ledger: null is valid).
    } else {
      key = await this.#mintAndStore(body);
    }

    const headers: Record<string, string> = {};
    if (key !== null) headers["Idempotency-Key"] = key;

    const { json, headers: responseHeaders } = await this.#send("POST", "/v1/runs", {
      body,
      headers,
    });
    const admission = json as RunAdmissionBody;
    const replayedHeader = responseHeaders.get("Idempotency-Replayed") === "true";
    if (key !== null && this.#ledger) {
      const entry = await this.#ledger.get(key);
      const updated: RunKeyLedgerEntry = entry ?? {
        key,
        fingerprint: await fingerprintRunRequest(body),
        body,
        createdAt: new Date().toISOString(),
      };
      await this.#ledger.put({ ...updated, runId: admission.run_id });
    }
    const sessionKeyEcho = responseHeaders.get("X-Hermes-Session-Key") ?? undefined;
    return {
      runId: admission.run_id,
      status: admission.status,
      replayed: admission.replayed === true || replayedHeader,
      sessionKeyEcho,
    };
  }

  async #mintAndStore(body: unknown): Promise<string> {
    if (!this.#ledger) {
      throw new HermesClientConfigError(
        "startRun requires a ledger: the bridge ALWAYS keys runs and persists key + payload " +
          "BEFORE submit (non-keyed runs have no durable server record). Configure a durable " +
          "RunKeyLedger in the client config (Phase 2), or pass an explicit idempotencyKey you " +
          "manage, or unkeyed:true to discard recovery.",
      );
    }
    const key = crypto.randomUUID(); // visible ASCII by construction
    const fingerprint = await fingerprintRunRequest(body);
    const now = new Date().toISOString();
    await this.#ledger.put({ key, fingerprint, body, createdAt: now, updatedAt: now });
    return key;
  }

  async getRun(runId: string): Promise<RunStatusObject> {
    return await this.#json<RunStatusObject>("GET", `/v1/runs/${encodeURIComponent(runId)}`);
  }

  /** Resumable SSE over GET /v1/runs/{id}/events (see sse.ts for the reconnect
   * contract and options). */
  runEvents(
    runId: string,
    opts: {
      initialLastSeq?: number;
      maxReconnects?: number;
      backoffMs?: number;
      signal?: AbortSignal;
    } = {},
  ): AsyncGenerator<RunEvent> {
    const stream = new HermesRunEventStream({
      fetchImpl: this.#fetch,
      baseUrl: this.baseUrl,
      apiKey: this.apiKey,
      runId,
      initialLastSeq: opts.initialLastSeq,
      maxReconnects: opts.maxReconnects,
      backoffMs: opts.backoffMs,
      signal: opts.signal,
    });
    return stream.events();
  }

  /** Drive a run to its terminal event, then read the authoritative status poll
   * (the stream may not survive a gateway restart; the poll is the fallback).
   * Returns null when the stream ended without a terminal event AND the run
   * polled 404 (deleted/never admitted). */
  async awaitRun(
    runId: string,
    opts: {
      onEvent?: (event: RunEvent) => void;
      initialLastSeq?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<RunStatusObject | null> {
    let sawTerminal = false;
    for await (
      const event of this.runEvents(runId, {
        initialLastSeq: opts.initialLastSeq,
        signal: opts.signal,
      })
    ) {
      if (isTerminalRunEvent(event.event)) sawTerminal = true;
      opts.onEvent?.(event);
    }
    void sawTerminal; // observability only: the status poll is the authoritative close below
    try {
      return await this.getRun(runId);
    } catch (err) {
      if (err instanceof HermesApiError && err.status === 404) {
        return null; // no pollable record (e.g. non-keyed run swept) — status fallback hit its floor
      }
      throw err;
    }
  }

  // ---- run controls -----------------------------------------------------------

  /** POST .../steer with {input}; only while status == "running" (409
   * run_not_accepting_steer otherwise). Accepted == QUEUED at the next tool
   * boundary; if it never lands, it comes back as pending_steer on the terminal. */
  async steer(runId: string, text: string): Promise<{
    object: "hermes.run.steer";
    run_id: string;
    accepted: boolean;
  }> {
    if (typeof text !== "string" || text.trim() === "") {
      throw new HermesClientConfigError(
        "steer text must be a non-empty string (server: 400 invalid_steer_input)",
      );
    }
    return await this.#json("POST", `/v1/runs/${encodeURIComponent(runId)}/steer`, {
      body: { input: text },
    });
  }

  /** POST .../stop: {"run_id","status":"stopping"} while interrupting, or the
   * terminal status object when already settled. */
  async stopRun(runId: string): Promise<Record<string, unknown>> {
    return await this.#json("POST", `/v1/runs/${encodeURIComponent(runId)}/stop`, { body: {} });
  }

  /** Strict 3-key authority body {request_id, execution_generation, choice}.
   * BRIDGE POLICY: expose only once/deny on an exact request_id through the
   * operator-facing UI — never session/always, never resolve_all, and entities
   * never self-approve their own runs. The type stays honest to the wire; the
   * runtime layer enforces the policy. */
  async respondApproval(
    runId: string,
    params: {
      requestId: string;
      executionGeneration: number;
      choice: "once" | "session" | "always" | "deny";
    },
  ): Promise<Record<string, unknown>> {
    if (!Number.isInteger(params.executionGeneration)) {
      throw new HermesClientConfigError(
        "respondApproval requires the integer execution_generation of the CURRENT admission (strict authority contract)",
      );
    }
    return await this.#json("POST", `/v1/runs/${encodeURIComponent(runId)}/approval`, {
      body: {
        request_id: params.requestId,
        execution_generation: params.executionGeneration,
        choice: params.choice,
      },
    });
  }

  /** Strict 3-key {request_id, execution_generation, answer}. EXPERIMENTAL: the
   * endpoint EXISTS (api_server_runs.py:289) but is deliberately NOT advertised
   * in /v1/capabilities — probe live before relying on it. */
  async respondClarify(
    runId: string,
    params: { requestId: string; executionGeneration: number; answer: string },
  ): Promise<Record<string, unknown>> {
    if (!Number.isInteger(params.executionGeneration)) {
      throw new HermesClientConfigError(
        "respondClarify requires the integer execution_generation of the CURRENT admission",
      );
    }
    return await this.#json("POST", `/v1/runs/${encodeURIComponent(runId)}/clarify`, {
      body: {
        request_id: params.requestId,
        execution_generation: params.executionGeneration,
        answer: params.answer,
      },
    });
  }

  /** Strict 2-key CAS {admission_id, execution_generation} — acknowledge ONE lost
   * owner epoch. The store may replay the committed receipt on an exact retry
   * (200); stale generation / foreign admission -> 409. */
  async resolveUnknown(
    runId: string,
    params: { admissionId: string; executionGeneration: number },
  ): Promise<Record<string, unknown>> {
    if (!Number.isInteger(params.executionGeneration)) {
      throw new HermesClientConfigError(
        "resolveUnknown requires the integer execution_generation shown by run status",
      );
    }
    return await this.#json("POST", `/v1/runs/${encodeURIComponent(runId)}/resolve-unknown`, {
      body: {
        admission_id: params.admissionId,
        execution_generation: params.executionGeneration,
      },
    });
  }
}
