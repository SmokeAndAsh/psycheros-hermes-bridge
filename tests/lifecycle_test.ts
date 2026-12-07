/**
 * Contract tests for the run lifecycle adapter (runtime/lifecycle.ts):
 * phase monotonicity, the operator-facing projections, the pending_steer
 * replay duty, and watchRun's stream-then-poll flow. Stubs only — no live
 * gateway, no live runs. These tests enforce the design anchors:
 * nothing auto-resolves, nothing auto-approves, and undelivered steer
 * text never silently vanishes.
 */

import { assert, assertEquals } from "@std/assert";
import {
  applyEvent,
  type BridgePhase,
  type BridgeRunView,
  mergeStatus,
  steerReplayOf,
  watchRun,
} from "../runtime/lifecycle.ts";
import { type FetchLike, HermesApiClient } from "../client/mod.ts";
import type { RunEvent, RunStatusObject } from "../client/types.ts";
import { errorEnvelope, sseFrame } from "./fixtures.ts";

const VIEW = (phase: BridgePhase): BridgeRunView => ({ runId: "run_x", phase }) as BridgeRunView;

Deno.test("phases only move forward; a late tool event never downgrades approval", () => {
  const view = VIEW("submitted");
  applyEvent(view, ev("message.delta", { run_id: "run_x", timestamp: 1, seq: 0, delta: "h" }));
  assertEquals(view.phase, "working");
  applyEvent(
    view,
    ev("approval.request", {
      run_id: "run_x",
      timestamp: 2,
      seq: 1,
      request_id: "p1",
      choices: ["once", "deny"],
    }),
  );
  assertEquals(view.phase, "waiting-for-approval");
  assertEquals(view.approval?.request_id, "p1");
  // a straggler tool event arrives after the approval parked: informational only
  applyEvent(view, ev("tool.started", { run_id: "run_x", timestamp: 3, seq: 2, tool: "shell" }));
  assertEquals(view.phase, "waiting-for-approval");
  assertEquals(view.lastTool, "shell");
});

Deno.test("terminal events settle the view with the full result incl. pending_steer", () => {
  const view = VIEW("working");
  applyEvent(view, ev("message.delta", { run_id: "run_x", timestamp: 1, seq: 0, delta: "h" }));
  applyEvent(
    view,
    ev("run.completed", {
      run_id: "run_x",
      timestamp: 2,
      seq: 1,
      completed: true,
      output: "done",
      pending_steer: "also check the config file",
      usage: { input_tokens: 3, output_tokens: 2 },
    }),
  );
  assertEquals(view.phase, "settled");
  assertEquals(view.result?.output, "done");
  assertEquals(view.result?.completed, true);
  assertEquals(view.result?.pendingSteer, "also check the config file");
  assertEquals(steerReplayOf(view), "also check the config file");
});

Deno.test("replay.truncated marks the transcript incomplete; it is never pretended whole", () => {
  const view = VIEW("submitted");
  applyEvent(
    view,
    ev("replay.truncated", {
      run_id: "run_x",
      timestamp: 1,
      oldest_retained_seq: 9,
      requested_seq: 3,
    }),
  );
  assertEquals(view.transcriptIncomplete, true);
  assert(view.note?.includes("incomplete"));
  assertEquals(steerReplayOf(view), null);
});

Deno.test("status projections: unknown / approval / terminal / running", () => {
  const unknown = VIEW("working");
  mergeStatus(unknown, {
    object: "hermes.run",
    run_id: "run_x",
    status: "unknown",
    admission_id: "adm_9",
    execution_generation: 12,
  } as RunStatusObject);
  assertEquals(unknown.phase, "unknown-state");
  assertEquals(unknown.admissionId, "adm_9");
  assertEquals(unknown.executionGeneration, 12);
  // the adapter never acknowledges: the pair is FOR the operator
  assert(unknown.note?.includes("operator"));

  const approval = VIEW("submitted");
  mergeStatus(approval, {
    object: "hermes.run",
    run_id: "run_x",
    status: "waiting_for_approval",
    approval: { request_id: "p7", choices: ["once", "deny"] },
  } as RunStatusObject);
  assertEquals(approval.phase, "waiting-for-approval");
  assertEquals(approval.approval?.request_id, "p7");

  const settled = VIEW("submitted");
  mergeStatus(settled, {
    object: "hermes.run",
    run_id: "run_x",
    status: "completed",
    output: "final",
    pending_steer: "one more thing",
  } as RunStatusObject);
  assertEquals(settled.phase, "settled");
  assertEquals(settled.result?.output, "final");
  assertEquals(settled.result?.completed, true);
  assertEquals(settled.result?.pendingSteer, "one more thing");
  assert(settled.note?.includes("REPLAY DUTY"));

  const running = VIEW("submitted");
  mergeStatus(running, {
    object: "hermes.run",
    run_id: "run_x",
    status: "running",
  } as RunStatusObject);
  assertEquals(running.phase, "working");
});

Deno.test("watchRun: streams events, then closes with the authoritative status poll", async () => {
  // Stream: tool activity, an approval that gets answered, a terminal event
  // carrying pending_steer; then the status poll confirms output.
  const fetchImpl: FetchLike = (input) => {
    const url = new URL(String(input));
    const p = url.pathname;
    if (p.endsWith("/events")) {
      const body = sseFrame(0, {
        event: "tool.started",
        run_id: "run_w",
        timestamp: 1,
        seq: 0,
        tool: "shell",
      }) +
        sseFrame(1, {
          event: "message.delta",
          run_id: "run_w",
          timestamp: 2,
          seq: 1,
          delta: "hi",
        }) +
        sseFrame(2, {
          event: "run.completed",
          run_id: "run_w",
          timestamp: 3,
          seq: 2,
          completed: true,
          output: "done",
          pending_steer: "and then",
        }) +
        ": stream closed\n\n";
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            for (let i = 0; i < body.length; i += 9) {
              c.enqueue(new TextEncoder().encode(body.slice(i, i + 9)));
            }
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }
    // authoritative poll after the stream
    return new Response(
      JSON.stringify({
        object: "hermes.run",
        run_id: "run_w",
        status: "completed",
        output: "done (from poll)",
        usage: { total_tokens: 5 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const client = new HermesApiClient({ baseUrl: "http://stub", apiKey: "k", fetchImpl });

  const phases: BridgePhase[] = [];
  let final: BridgeRunView | null = null;
  for await (const view of watchRun(client, "run_w")) {
    phases.push(view.phase);
    final = view;
  }
  assertEquals(phases, ["working", "working", "settled", "settled"]);
  assertEquals(final?.lastSeq, 2);
  assertEquals(final?.lastTool, "shell");
  assertEquals(final?.result?.output, "done (from poll)"); // poll is authoritative
  assertEquals(final?.result?.pendingSteer, "and then"); // replay duty preserved
  assertEquals(steerReplayOf(final!), "and then");
});

Deno.test("watchRun: a 404 poll surfaces as an unknown-state view, never an assumption", async () => {
  const fetchImpl: FetchLike = (input) => {
    const p = new URL(String(input)).pathname;
    if (p.endsWith("/events")) {
      return new Response(": stream closed\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify(errorEnvelope("run_not_found", "Run not found: run_gone")), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };
  const client = new HermesApiClient({ baseUrl: "http://stub", apiKey: "k", fetchImpl });
  let seen: BridgeRunView | null = null;
  for await (const view of watchRun(client, "run_gone")) seen = view;
  assertEquals(seen?.phase, "unknown-state");
  assert(seen?.note?.includes("never resubmit"));
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** Build one raw /v1/runs event: envelope + fields, exactly as the wire carries it. */
function ev(name: string, rest: Record<string, unknown>): RunEvent {
  return { event: name, ...rest } as unknown as RunEvent;
}
