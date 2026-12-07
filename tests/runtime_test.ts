/**
 * Runtime-layer contract tests: the durable ledger (persistence, reopen,
 * corruption fail-closed, advisory lock) and the recovery policy matrix
 * (what becomes of every ledger entry shape after a disturbance).
 * Stubs only; no network beyond 127.0.0.1, no live gateway, no live runs.
 */

import { assert, assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { FileRunKeyLedger } from "../runtime/ledger-file.ts";
import {
  DEFAULT_MAX_RESUBMITS,
  reconcileLedger,
  type ReconcileOutcome,
  requestFromLedgerEntry,
} from "../runtime/recovery.ts";
import {
  type FetchLike,
  HermesApiClient,
  HermesApiError,
  HermesClientConfigError,
  InMemoryRunKeyLedger,
} from "../client/mod.ts";
import type { RunStatusObject } from "../client/types.ts";
import { errorEnvelope, RUN_202_REPLAY } from "./fixtures.ts";

// ---------------------------------------------------------------------------
// durable ledger
// ---------------------------------------------------------------------------

Deno.test("FileRunKeyLedger: persists, survives reopen, and keeps 0600 permissions", async () => {
  const dir = Deno.makeTempDirSync({ dir: "/tmp" });
  const path = join(dir, "ledger.json");
  try {
    {
      using ledger = new FileRunKeyLedger(path);
      assertEquals(ledger.size, 0);
      await ledger.put({ key: "k1", fingerprint: "f1", body: { input: "x" } });
      await ledger.put({
        key: "k1",
        fingerprint: "f1",
        body: { input: "x" },
        runId: "run_after_admission",
      });
    }
    // reopen after "process death": entries survive, createdAt preserved
    const ledger2 = new FileRunKeyLedger(path);
    assertEquals(ledger2.size, 1);
    const entry = await ledger2.get("k1");
    assertEquals(entry?.runId, "run_after_admission");
    assert(entry?.createdAt !== undefined);
    const mode = Deno.statSync(path).mode! & 0o777;
    assertEquals(mode, 0o600); // mirrors the server ledger's writability discipline
    const entries = await ledger2.entries();
    assertEquals(entries.length, 1);
    ledger2[Symbol.dispose]();
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("FileRunKeyLedger: a corrupt file is refused, never silently reset", async () => {
  const dir = Deno.makeTempDirSync({ dir: "/tmp" });
  const path = join(dir, "ledger.json");
  try {
    await Deno.writeTextFile(path, "{ this is not a ledger ");
    const err = assertThrows(() => new FileRunKeyLedger(path), HermesApiError);
    assertEquals(err.code, "ledger_corrupt");
    // the corrupt file was not replaced
    assert((await Deno.readTextFile(path)).includes("not a ledger"));
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("FileRunKeyLedger: a second live holder is refused while the lock is held", () => {
  const dir = Deno.makeTempDirSync({ dir: "/tmp" });
  const path = join(dir, "ledger.json");
  try {
    using _ledger = new FileRunKeyLedger(path);
    const err = assertThrows(
      () => new FileRunKeyLedger(path),
      HermesClientConfigError,
      "locked",
    );
    assert(err.message.includes("locked by a live process"));
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// recovery policy matrix
// ---------------------------------------------------------------------------

const SETTLED_STATUS: RunStatusObject = {
  object: "hermes.run",
  run_id: "run_live_1",
  status: "completed",
  updated_at: 1,
  output: "done",
  pending_steer: "remember the scratch dir",
};

const ACTIVE_STATUS: RunStatusObject = {
  object: "hermes.run",
  run_id: "run_live_2",
  status: "running",
  updated_at: 2,
};

const UNKNOWN_STATUS: RunStatusObject = {
  object: "hermes.run",
  run_id: "run_live_3",
  status: "unknown",
  updated_at: 3,
  admission_id: "adm_77",
  execution_generation: 4,
};

const APPROVAL_STATUS: RunStatusObject = {
  object: "hermes.run",
  run_id: "run_live_4",
  status: "waiting_for_approval",
  updated_at: 4,
  approval: { request_id: "p1", choices: ["once", "deny"] },
};

/** Scripted client whose GET /v1/runs/{id} answers per run id; POST /v1/runs replays. */
function scriptedClient(routes: {
  statuses?: Record<string, RunStatusObject | "404" | "503">;
  postRuns?: "replay" | "transport";
}): HermesApiClient {
  const fetchImpl: FetchLike = (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (method === "POST" && url.pathname === "/v1/runs") {
      if (routes.postRuns === "transport") throw new TypeError("fetch failed");
      return new Response(JSON.stringify(RUN_202_REPLAY), {
        status: 202,
        headers: { "content-type": "application/json", "Idempotency-Replayed": "true" },
      });
    }
    if (method === "GET" && url.pathname.startsWith("/v1/runs/")) {
      const runId = url.pathname.split("/")[3] ?? "";
      const route = routes.statuses?.[runId];
      if (route === "404") {
        return new Response(
          JSON.stringify(errorEnvelope("run_not_found", `Run not found: ${runId}`)),
          {
            status: 404,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (route === "503") {
        return new Response(JSON.stringify(errorEnvelope("storage_unavailable", "store is busy")), {
          status: 503,
          headers: { "content-type": "application/json", "Retry-After": "1" },
        });
      }
      if (route == null) {
        return new Response(
          JSON.stringify(errorEnvelope("run_not_found", `Run not found: ${runId}`)),
          {
            status: 404,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response(JSON.stringify(route), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify(errorEnvelope("not_found", "no such route")), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  };
  return new HermesApiClient({ baseUrl: "http://stub", apiKey: "k", fetchImpl });
}

Deno.test("recovery: with-run-id entries classify without any resubmission", async () => {
  const ledger = new InMemoryRunKeyLedger();
  await ledger.put({
    key: "k-settled",
    fingerprint: "f",
    body: { input: "x" },
    runId: "run_live_1",
  });
  await ledger.put({
    key: "k-active",
    fingerprint: "f",
    body: { input: "x" },
    runId: "run_live_2",
  });
  await ledger.put({
    key: "k-unknown",
    fingerprint: "f",
    body: { input: "x" },
    runId: "run_live_3",
  });
  await ledger.put({
    key: "k-approval",
    fingerprint: "f",
    body: { input: "x" },
    runId: "run_live_4",
  });
  await ledger.put({ key: "k-gone", fingerprint: "f", body: { input: "x" }, runId: "run_missing" });
  await ledger.put({
    key: "k-busy",
    fingerprint: "f",
    body: { input: "x" },
    runId: "run_busy_503",
  });
  const statuses: Record<string, RunStatusObject | "404" | "503"> = {
    run_live_1: SETTLED_STATUS,
    run_live_2: ACTIVE_STATUS,
    run_live_3: UNKNOWN_STATUS,
    run_live_4: APPROVAL_STATUS,
    run_missing: "404",
    run_busy_503: "503",
  };
  const client = scriptedClient({ statuses });

  const outcomes = await reconcileLedger(client, ledger);
  const byKey = new Map(outcomes.map((o) => [o.key, o]));

  const settled = byKey.get("k-settled")!;
  assertEquals(settled.kind, "settled");
  assertEquals(settled.pendingSteer, "remember the scratch dir"); // caller replays it

  assertEquals(byKey.get("k-active")!.kind, "active");

  const unknown = byKey.get("k-unknown")!;
  assertEquals(unknown.kind, "unknown"); // deliberate resolve-unknown; no auto-anything
  assertEquals(unknown.admissionId, "adm_77");
  assertEquals(unknown.executionGeneration, 4);

  const approval = byKey.get("k-approval")!;
  assertEquals(approval.kind, "approval-pending"); // operator UI decides once/deny

  assertEquals(byKey.get("k-gone")!.kind, "unknown"); // keyed run w/o record == unknown state
  assertEquals(byKey.get("k-busy")!.kind, "transport-failure"); // reported, not retried here
});

Deno.test("recovery: lost-response entries resubmit the SAME key + payload exactly once per pass", async () => {
  const postBodies: unknown[] = [];
  const postKeys: string[] = [];
  let posts = 0;
  const fetchImpl: FetchLike = (input, init) => {
    const url = new URL(String(input));
    if ((init?.method ?? "GET") === "POST" && url.pathname === "/v1/runs") {
      posts++;
      postKeys.push((init!.headers as Record<string, string>)["Idempotency-Key"]);
      postBodies.push(JSON.parse(init!.body as string));
      return new Response(JSON.stringify(RUN_202_REPLAY), {
        status: 202,
        headers: { "content-type": "application/json", "Idempotency-Replayed": "true" },
      });
    }
    // replayed admission points at run_live_1: poll answers settled
    return new Response(JSON.stringify(SETTLED_STATUS), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const client = new HermesApiClient({ baseUrl: "http://stub", apiKey: "k", fetchImpl });
  const ledger = new InMemoryRunKeyLedger();
  const storedBody = { input: "list files", session_id: "api_bridge_1" };
  await ledger.put({ key: "bridge-step-42", fingerprint: "f", body: storedBody });

  const outcomes = await reconcileLedger(client, ledger);
  const outcome = outcomes[0] as ReconcileOutcome;
  assertEquals(outcome.resubmitted, true);
  assertEquals(outcome.kind, "settled"); // the resubmitted run's classification rides along
  assertEquals(outcome.status?.status, "completed");
  assertEquals(posts, 1);
  assertEquals(postKeys, ["bridge-step-42"]); // SAME key, never a new one
  assertEquals(postBodies[0], storedBody); // SAME payload, byte-for-byte semantics
  const entry = await ledger.get("bridge-step-42");
  assertEquals(entry?.runId, "run_aaaaaaaa"); // replay revealed the original run id
  assertEquals(entry?.attempts, 1); // attempt counted, capped later
});

Deno.test("recovery: attempt cap stops the resubmit loop; state stays operator-decidable", async () => {
  const client = scriptedClient({ postRuns: "transport" });
  const ledger = new InMemoryRunKeyLedger();
  await ledger.put({
    key: "k-losing",
    fingerprint: "f",
    body: { input: "x" },
    attempts: DEFAULT_MAX_RESUBMITS,
  });
  const outcomes = await reconcileLedger(client, ledger);
  assertEquals(outcomes[0].kind, "unresolvable");
  assertEquals(outcomes[0].note?.includes("stop"), true);

  // one attempt remains: the transport loss is recorded and the ledger updated
  const ledger2 = new InMemoryRunKeyLedger();
  await ledger2.put({ key: "k-oneleft", fingerprint: "f", body: { input: "x" }, attempts: 0 });
  const outcomes2 = await reconcileLedger(client, ledger2);
  assertEquals(outcomes2[0].kind, "transport-failure");
  const entry = await ledger2.get("k-oneleft");
  assertEquals(entry?.attempts, 1);
});

Deno.test("recovery: malformed stored bodies never resubmit (fail-closed)", () => {
  assertThrows(
    () => requestFromLedgerEntry({ key: "k-bad", fingerprint: "f", body: { not_input: true } }),
    HermesClientConfigError,
    "cannot resubmit safely",
  );
  assertThrows(
    () => requestFromLedgerEntry({ key: "k-null", fingerprint: "f", body: null }),
    HermesClientConfigError,
    "cannot resubmit safely",
  );
});

Deno.test("recovery: a stored body round-trips back into the exact request shape", () => {
  const request = requestFromLedgerEntry({
    key: "k-full",
    fingerprint: "f",
    body: {
      input: "write the report",
      session_id: "api_bridge_1",
      instructions: "be terse",
      previous_response_id: "resp_1",
      conversation_history: [{ role: "user", content: "earlier" }],
      model: "glm-5.3-flash",
      provider: "ollama",
      model_options: { reasoning_effort: "high" },
      unknown_future_field: "dropped",
    },
  });
  assertEquals(request.idempotencyKey, "k-full");
  assertEquals(request.input, "write the report");
  assertEquals(request.sessionId, "api_bridge_1");
  assertEquals(request.instructions, "be terse");
  assertEquals(request.previousResponseId, "resp_1");
  assertEquals(request.conversationHistory, [{ role: "user", content: "earlier" }]);
  assertEquals(request.model, "glm-5.3-flash");
  assertEquals(request.provider, "ollama");
  assertEquals(request.modelOptions, { reasoning_effort: "high" });
});
