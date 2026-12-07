/**
 * The run lifecycle adapter — normalizes raw /v1/runs machinery into the
 * small set of bridge phases a Psycheros tool can render, and enforces the
 * rules that must hold no matter who calls it.
 *
 * Phase rules:
 *  - phases only move FORWARD (submitted < working < waiting-for-approval <
 *    unknown-state < settled): a late tool event can never downgrade an
 *    operator-facing phase, and a settled result is the terminal truth.
 *  - pending_steer is NEVER dropped: a settled run that carries it demands a
 *    NEXT USER TURN replay (steerReplayOf).
 *  - replay.truncated sets transcriptIncomplete: a view must never pretend
 *    a run's history is whole.
 *  - unknown-state surfaces the exact admission_id + execution_generation
 *    for a deliberate operator resolve-unknown; this adapter never resolves.
 *  - approval-pending runs surface the parked approval; operators resolve
 *    once/deny through their own UI. This adapter never approves.
 */

import type { HermesApiClient } from "../client/client.ts";
import {
  isTerminalRunEvent,
  isTerminalRunStatus,
  type PendingControlPrompt,
  type RunEvent,
  type RunStatusObject,
  type RunUsage,
  type ServedRuntime,
} from "../client/types.ts";
import type { HermesApiError } from "../client/errors.ts";

export type BridgePhase =
  /** run id held, no activity seen yet */
  | "submitted"
  /** queued/running/stopping, possibly with tool activity */
  | "working"
  /** operator resolves once/deny through the operator-facing UI */
  | "waiting-for-approval"
  /** operator attention: deliberate resolve-unknown required */
  | "unknown-state"
  /** terminal; result + replay duties available */
  | "settled";

export interface BridgeRunResult {
  output?: string;
  usage?: RunUsage;
  runtime?: ServedRuntime;
  /** Undelivered steer text — the caller replays it as the NEXT user turn. */
  pendingSteer?: string;
  completed?: boolean;
  partial?: boolean;
  interrupted?: boolean;
  turnExitReason?: string;
  error?: string;
}

export interface BridgeRunView {
  runId: string;
  phase: BridgePhase;
  /** Last observed wire sequence number; reconnects key off this. */
  lastSeq?: number;
  /** True when the event replay skipped history (never pretend it's whole). */
  transcriptIncomplete?: boolean;
  /** Most recent tool observed (event stream only; informational). */
  lastTool?: string;
  /** Raw status snapshot when one has been merged (poll or terminal event). */
  status?: RunStatusObject;
  /** Present once settled. */
  result?: BridgeRunResult;
  /** unknown-state: the exact compare-and-set pair for the operator. */
  admissionId?: string;
  executionGeneration?: number;
  /** waiting-for-approval: the parked approval event/status data. */
  approval?: Record<string, unknown>;
  /** Operator-facing notes; surfaced, never acted on automatically. */
  note?: string;
}

const PHASE_ORDER: Record<BridgePhase, number> = {
  submitted: 0,
  working: 1,
  "waiting-for-approval": 2,
  "unknown-state": 3,
  settled: 4,
};

/** Phases only move forward; a returned phase always wins over the current one. */
function forwardTo(current: BridgePhase, next: BridgePhase): BridgePhase {
  return PHASE_ORDER[next] > PHASE_ORDER[current] ? next : current;
}

/** Apply one raw /v1/runs event to a rolling view (mutates; see watchRun). */
export function applyEvent(view: BridgeRunView, event: RunEvent): void {
  const ev = event as RunEvent & Record<string, unknown>;
  switch (ev.event) {
    case "replay.truncated":
      view.transcriptIncomplete = true;
      view.note = "truncated replay: oldest retained seq exceeded the requested seq — " +
        "the transcript is incomplete by design";
      return;
    case "approval.request":
      view.phase = forwardTo(view.phase, "waiting-for-approval");
      view.approval = event as unknown as Record<string, unknown>;
      return;
    case "tool.started":
    case "tool.completed":
      view.lastTool = typeof ev.tool === "string" ? ev.tool : view.lastTool;
      view.phase = forwardTo(view.phase, "working");
      return;
    case "message.delta":
    case "message.interim":
      view.phase = forwardTo(view.phase, "working");
      return;
    default:
      if (isTerminalRunEvent(ev.event)) {
        view.phase = forwardTo(view.phase, "settled");
        const result: BridgeRunResult = {
          ...(ev.completed !== undefined ? { completed: Boolean(ev.completed) } : {}),
          ...(ev.partial !== undefined ? { partial: Boolean(ev.partial) } : {}),
          ...(ev.interrupted !== undefined ? { interrupted: Boolean(ev.interrupted) } : {}),
          ...(typeof ev.turn_exit_reason === "string"
            ? { turnExitReason: ev.turn_exit_reason }
            : {}),
          ...(typeof ev.pending_steer === "string" ? { pendingSteer: ev.pending_steer } : {}),
          ...(typeof ev.output === "string" ? { output: ev.output } : {}),
          ...(ev.usage !== undefined ? { usage: ev.usage as RunUsage } : {}),
          ...(ev.runtime !== undefined ? { runtime: ev.runtime as ServedRuntime } : {}),
          ...(typeof ev.error === "string" ? { error: ev.error } : {}),
        };
        view.result = result;
      }
      // everything else passes through untyped; the view stays honest
  }
}

/** Merge a polled status into the view (GET /v1/runs/{id} is authoritative
 * whenever it exists — the stream may not survive a gateway restart). */
export function mergeStatus(view: BridgeRunView, status: RunStatusObject): void {
  view.status = status;
  switch (status.status) {
    case "unknown":
      view.phase = forwardTo(view.phase, "unknown-state");
      view.admissionId = status.admission_id;
      view.executionGeneration = status.execution_generation;
      view.note = "canonical admission lost its owner epoch — operator decides; " +
        "resolve-unknown is a deliberate compare-and-set";
      return;
    case "waiting_for_approval": {
      view.phase = forwardTo(view.phase, "waiting-for-approval");
      if (status.approval) view.approval = status.approval;
      const controls = status.pending_controls;
      if (controls && view.approval === undefined && controls.length > 0) {
        view.approval = controls.find(
          (p: PendingControlPrompt) => p.kind === "approval",
        ) as unknown as Record<string, unknown>;
      }
      return;
    }
    case "queued":
    case "running":
    case "stopping":
      view.phase = forwardTo(view.phase, "working");
      return;
    default:
      // terminal statuses
      if (isTerminalRunStatus(status.status)) {
        view.phase = forwardTo(view.phase, "settled");
        view.result = {
          ...(view.result ?? {}),
          ...(status.output !== undefined ? { output: status.output } : {}),
          ...(status.usage !== undefined ? { usage: status.usage } : {}),
          ...(status.runtime !== undefined ? { runtime: status.runtime } : {}),
          ...(status.pending_steer !== undefined ? { pendingSteer: status.pending_steer } : {}),
          ...(status.error !== undefined ? { error: status.error } : {}),
          completed: status.status === "completed",
          interrupted: status.status === "cancelled" || status.status === "interrupted",
        };
        // A poll's pending_steer is a REPLAY DUTY, not a done-flag.
        if (view.result.pendingSteer) {
          view.note =
            "terminal run carries pending_steer — REPLAY DUTY: send it as the NEXT user turn";
        }
      }
  }
}

/** The replay duty for a settled run: undelivered steer text becomes the NEXT
 * user turn. Returns null when there is nothing to replay. The caller owns
 * the turn decision; the adapter just refuses to let the text vanish. */
export function steerReplayOf(view: BridgeRunView): string | null {
  const text = view.result?.pendingSteer;
  return typeof text === "string" && text.length > 0 ? text : null;
}

export interface WatchRunOptions {
  initialLastSeq?: number;
  signal?: AbortSignal;
}

/** Observe one run end-to-end through its SSE stream, then close with the
 * authoritative status poll. Yields a snapshot whenever anything changes.
 * A 404 poll (run never recorded / retention swept) surfaces as an
 * unknown-state view — fail-closed, never an assumption of success. */
export async function* watchRun(
  client: HermesApiClient,
  runId: string,
  opts: WatchRunOptions = {},
): AsyncGenerator<BridgeRunView> {
  const view: BridgeRunView = { runId, phase: "submitted" };
  const emit = (): BridgeRunView => {
    view.lastSeq = lastSeq;
    return { ...view, result: view.result ? { ...view.result } : undefined };
  };
  let lastSeq = opts.initialLastSeq;
  for await (
    const event of client.runEvents(runId, {
      initialLastSeq: lastSeq,
      signal: opts.signal,
    })
  ) {
    if (typeof event.seq === "number") lastSeq = event.seq;
    applyEvent(view, event);
    yield emit();
  }
  try {
    mergeStatus(view, await client.getRun(runId));
    yield emit();
  } catch (err) {
    if (err instanceof Error && (err as HermesApiError).status === 404) {
      view.phase = forwardTo(view.phase, "unknown-state");
      view.note = "the run has no server-side record at poll time — unknown state; " +
        "operator decision required (never resubmit under a new key)";
      yield emit();
      return;
    }
    throw err;
  }
}
