/**
 * Typed errors for the Hermes API surface.
 *
 * Error envelope contract: {error: {message, type?, code?}}. Retry semantics
 * mirror gateway.platforms.api_server_authority_runs.store_error_response
 * (api_server_authority_runs.py:15-34): 503 storage_unavailable/runtime_draining/
 * chain_moved carry Retry-After (retryable); the admission_queued 503 carries
 * x-should-retry: false (NOT retryable; the run was already accepted there or
 * is queued for the next owner). The runtime layer owns retry POLICY; this
 * module only reports the facts the server gave us.
 */

export type RetryClass = "transient" | "admission_queued" | "fatal";

export class HermesApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly retryAfterMs: number | null;
  readonly shouldRetryHeader: boolean | null;
  readonly body: unknown;

  constructor(opts: {
    status: number;
    message: string;
    code?: string | null;
    retryAfterMs?: number | null;
    shouldRetryHeader?: boolean | null;
    body?: unknown;
  }) {
    super(`Hermes API ${opts.status}${opts.code ? ` (${opts.code})` : ""}: ${opts.message}`);
    this.name = "HermesApiError";
    this.status = opts.status;
    this.code = opts.code ?? null;
    this.retryAfterMs = opts.retryAfterMs ?? null;
    this.shouldRetryHeader = opts.shouldRetryHeader ?? null;
    this.body = opts.body;
  }

  get retryClass(): RetryClass {
    if (this.status === 429) return "transient";
    if (this.status === 503) {
      return this.code === "admission_queued" ? "admission_queued" : "transient";
    }
    return "fatal";
  }
}

/** Misconfiguration or contract misuse caught CLIENT-side, before any wire I/O. */
export class HermesClientConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HermesClientConfigError";
  }
}

/** Fetch-level failure (connection refused, reset mid-response, abort, timeout).
 * Distinct from HermesApiError so the runtime can apply the idempotency rule:
 * a lost response is recovered by resubmitting the SAME key + SAME payload. */
export class HermesTransportError extends Error {
  constructor(message: string, override readonly cause?: unknown) {
    super(message);
    this.name = "HermesTransportError";
  }
}

export async function toHermesApiError(response: Response): Promise<HermesApiError> {
  let body: unknown = null;
  let message = response.statusText || "request failed";
  let code: string | null = null;
  try {
    body = await response.json();
    const envelope = (body as { error?: { message?: string; code?: string } }) ?? {};
    if (envelope?.error?.message) message = envelope.error.message;
    if (envelope?.error?.code) code = envelope.error.code;
  } catch {
    // non-JSON error body — keep the statusText
  }
  const retryAfterRaw = response.headers.get("Retry-After");
  let retryAfterMs: number | null = null;
  if (retryAfterRaw != null) {
    const seconds = Number(retryAfterRaw);
    if (Number.isFinite(seconds) && seconds >= 0) retryAfterMs = seconds * 1000;
  }
  const xsr = response.headers.get("x-should-retry");
  const shouldRetryHeader = xsr == null ? null : xsr === "true";
  return new HermesApiError({
    status: response.status,
    message,
    code,
    retryAfterMs,
    shouldRetryHeader,
    body,
  });
}
