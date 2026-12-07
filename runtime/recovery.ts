/**
 * Runtime recovery policy — what becomes of a ledger entry after anything
 * disturbed it (a gateway restart, a lost response, a process death).
 *
 * Decisions (psycheros-hermes-bridge-notes.md design anchors):
 *  - entry WITH a run id: never resubmitted. Poll once and classify:
 *      terminal        -> settled (pending_steer surfaced for caller replay)
 *      queued/running  -> active (keep watching)
 *      unknown         -> operator-attention: the deliberate resolve-unknown
 *                         compare-and-set is an OPERATOR decision; the runtime
 *                         only surfaces the exact admission_id + generation.
 *      waiting_for_approval -> operator-attention: once/deny through the
 *                         operator-facing UI, never self-approved.
 *      404 (no record) -> operator-attention (a keyed run without a record is
 *                         an unknown state; never re-run it under a new key).
 *  - entry WITHOUT a run id (submitted, response lost): THE designed resubmit —
 *      same key, same payload. The server replays (202, Idempotency-Replayed:
 *      true, original run id) or conflicts (409). Attempts are counted in the
 *      ledger and capped; past the cap -> operator-attention. Transport
 *      failure during recovery -> needs-attention WITHOUT burning the attempt
 *      only if the request never left the wire -- the attempt counter exists
 *      to stop infinite loops, so it increments on ANY resubmission attempt.
 *
 * This module never resolves approvals, never acknowledges unknown runs, and
 * never approves its own work: it classifies and leaves the deliberate verbs
 * (respondApproval, resolveUnknown) to the operator path.
 */

import type { HermesApiClient, StartRunRequest } from "../client/client.ts";
import {
  isTerminalRunStatus,
  type RunStatusObject,
  type RunUsage,
  type ServedRuntime,
} from "../client/types.ts";
import { HermesApiError, HermesClientConfigError, HermesTransportError } from "../client/errors.ts";
import type { RunKeyLedger, RunKeyLedgerEntry } from "../client/ledger.ts";

export const DEFAULT_MAX_RESUBMITS = 3;

export type ReconcileOutcome = {
  key: string;
  kind:
    | "settled"
    | "active"
    | "unknown"
    | "approval-pending"
    | "transport-failure"
    | "unresolvable";
  /** True when this pass recovered the entry by resubmitting the SAME key + payload. */
  resubmitted?: boolean;
  /** Present for settled/active/unknown/approval-pending. */
  status?: RunStatusObject;
  /** Undelivered steer text from a terminal run — the caller replays it as the
   * NEXT user turn (design rule), never silently dropped. */
  pendingSteer?: string;
  /** For operator-attention classifications: the exact compare-and-set pair. */
  admissionId?: string;
  executionGeneration?: number;
  /** Operator-facing note; the runtime never acts on these alone. */
  note?: string;
};

export interface ReconcileOptions {
  maxResubmits?: number;
}

/** Reconcile every ledger entry with the server. Returns one outcome per key. */
export async function reconcileLedger(
  client: HermesApiClient,
  ledger: RunKeyLedger,
  opts: ReconcileOptions = {},
): Promise<ReconcileOutcome[]> {
  const maxResubmits = opts.maxResubmits ?? DEFAULT_MAX_RESUBMITS;
  const outcomes: ReconcileOutcome[] = [];
  for (const entry of await ledger.entries()) {
    outcomes.push(await reconcileEntry(client, ledger, entry, maxResubmits));
  }
  return outcomes;
}

async function reconcileEntry(
  client: HermesApiClient,
  ledger: RunKeyLedger,
  entry: RunKeyLedgerEntry,
  maxResubmits: number,
): Promise<ReconcileOutcome> {
  const key = entry.key;

  // No run id: the response may have been lost — one designed resubmit.
  if (entry.runId === undefined || entry.runId === null || entry.runId === "") {
    const attempts = entry.attempts ?? 0;
    if (attempts >= maxResubmits) {
      return {
        key,
        kind: "unresolvable",
        note: `resubmitted ${attempts}x without ever receiving an admission — stop; ` +
          `the server has idempotency evidence the client cannot reach for this key`,
      };
    }
    try {
      const request = requestFromLedgerEntry(entry);
      const admission = await client.startRun(request);
      await ledger.put({ ...entry, runId: admission.runId, attempts: attempts + 1 });
      if (!admission.replayed) {
        // A non-keyed-shaped replay should be impossible (same key + payload);
        // treat an unexpected fresh admission as an attention case, not silent work.
        return {
          key,
          kind: "unknown",
          status: undefined,
          note: "resubmission created a NEW admission under an existing key — investigate " +
            "before any further action (server evidence lost or key scope changed)",
        };
      }
      // Replay accepted: re-poll and classify through the with-run-id path; the
      // outcome carries resubmitted=true so the caller knows recovery happened.
      const classified = await classifyById(client, { ...entry, runId: admission.runId });
      return {
        ...classified,
        key,
        resubmitted: true,
        note: "response had been lost; recovered by resubmitting the SAME key + payload",
      };
    } catch (err) {
      if (err instanceof HermesTransportError || isTransient(err)) {
        const withAttempt = { ...entry, attempts: attempts + 1 };
        await ledger.put(withAttempt);
        return {
          key,
          kind: "transport-failure",
          note: `resubmit attempt ${attempts + 1}/${maxResubmits} lost in transport; ` +
            `the ledger retains the same key + payload — a later pass may resubmit`,
        };
      }
      return {
        key,
        kind: "unresolvable",
        note: `resubmit refused: ${describeError(err)}`,
      };
    }
  }

  return classifyById(client, entry);
}

async function classifyById(
  client: HermesApiClient,
  entry: RunKeyLedgerEntry,
): Promise<ReconcileOutcome> {
  const key = entry.key;
  let status: RunStatusObject;
  try {
    status = await client.getRun(entry.runId!);
  } catch (err) {
    if (err instanceof HermesApiError && err.status === 404) {
      return {
        key,
        kind: "unknown",
        note: `run ${entry.runId} has no record server-side — unknown state; deliberate ` +
          `operator decision required (never resubmit under a new key)`,
      };
    }
    if (err instanceof HermesTransportError || isTransient(err)) {
      return {
        key,
        kind: "transport-failure",
        note: `poll for ${entry.runId} hit a transient failure (${describeError(err)})`,
      };
    }
    return {
      key,
      kind: "unresolvable",
      note: `poll for ${entry.runId} refused: ${describeError(err)}`,
    };
  }
  return classifyStatus(key, status);
}

function classifyStatus(key: string, status: RunStatusObject): ReconcileOutcome {
  if (status.status === "unknown") {
    return {
      key,
      kind: "unknown",
      status,
      admissionId: status.admission_id,
      executionGeneration: status.execution_generation,
      note: "canonical admission lost its owner epoch — surface to the operator; " +
        "resolve-unknown is a deliberate compare-and-set with the exact pair",
    };
  }
  if (status.status === "waiting_for_approval") {
    return {
      key,
      kind: "approval-pending",
      status,
      note: "run parked on an approval — once/deny through the operator-facing UI " +
        "only; the entity never self-approves",
    };
  }
  if (isTerminalRunStatus(status.status)) {
    return {
      key,
      kind: "settled",
      status,
      pendingSteer: status.pending_steer,
    };
  }
  return { key, kind: "active", status };
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Rebuild a startRun request from the stored (snake_cased) body. Unknown or
 * malformed bodies never resubmit — fail-closed. */
export function requestFromLedgerEntry(entry: RunKeyLedgerEntry): StartRunRequest {
  const body = entry.body;
  if (typeof body !== "object" || body === null) {
    throw new HermesClientConfigError(
      `ledger entry ${entry.key} has no stored body — cannot resubmit safely`,
    );
  }
  const raw = body as Record<string, unknown>;
  if (typeof raw.input !== "string" || raw.input.trim() === "") {
    throw new HermesClientConfigError(
      `ledger entry ${entry.key} has no string input — cannot resubmit safely`,
    );
  }
  const request: StartRunRequest = {
    input: raw.input,
    idempotencyKey: entry.key,
  };
  if (typeof raw.session_id === "string") request.sessionId = raw.session_id;
  if (raw.instructions === null || typeof raw.instructions === "string") {
    request.instructions = raw.instructions as string | null;
  }
  if (typeof raw.previous_response_id === "string") {
    request.previousResponseId = raw.previous_response_id;
  }
  if (Array.isArray(raw.conversation_history)) {
    const history = raw.conversation_history.filter(
      (m): m is { role: string; content: string } => {
        if (typeof m !== "object" || m === null) return false;
        const rec = m as Record<string, unknown>;
        return typeof rec?.role === "string" && typeof rec?.content === "string";
      },
    );
    request.conversationHistory = history;
  }
  if (typeof raw.model === "string") request.model = raw.model;
  if (typeof raw.provider === "string") request.provider = raw.provider;
  if (typeof raw.model_options === "object" && raw.model_options !== null) {
    request.modelOptions = raw.model_options as Record<string, unknown>;
  }
  return request;
}

function isTransient(err: unknown): boolean {
  if (!(err instanceof HermesApiError)) return false;
  switch (err.retryClass) {
    case "transient":
      return true;
    default:
      // admission_queued: accepted and queued for the next owner — NOT a loss.
      // A poll (not a resubmit) is the correct next move; the attempt counter
      // must not advance past a state the server already holds.
      return false;
  }
}

function describeError(err: unknown): string {
  if (err instanceof HermesTransportError) {
    return `transport: ${err.message}`;
  }
  if (err instanceof HermesApiError) {
    return `http ${err.status}${err.code ? ` (${err.code})` : ""}: ${err.message}`;
  }
  return String(err);
}

// Re-exported for downstream consumers (barrel symmetry).
export type { RunStatusObject, RunUsage, ServedRuntime };
