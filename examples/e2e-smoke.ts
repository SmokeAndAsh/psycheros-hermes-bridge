/**
 * e2e-smoke — Phase 2's final test: ONE keyed end-to-end run against an
 * ISOLATED Hermes profile (no entity-core wiring, no identity files),
 * reached through the host's multiplexed listener at /p/<profile>/.
 *
 * Source-verified seams this exercises (2026-12-06):
 *  - /p/<profile>/ prefix middleware: fail-closed 404 on unknown profiles,
 *    the whole handler scoped to the profile's runtime home
 *    (api_server.py:1534-1549, _profile_runtime_scope:1524).
 *  - Profile-scoped auth: the profile's OWN API_SERVER_KEY, never the host's
 *    (api_server.py:1389-1435); the profile .env is re-read per call
 *    (agent/secret_scope.py:322-331).
 *  - The full client path: capabilities -> session create -> keyed run
 *    (ledger persisted BEFORE submit) -> watchRun (SSE + authoritative poll)
 *    -> a 404-refusal check -> reconcileLedger.
 *
 * Environment (values are read ONLY here, never printed):
 *   HERMES_BASE_URL  e.g. http://127.0.0.1:8642/p/bridge-smoke
 *   HERMES_API_KEY   the profile-scoped API_SERVER_KEY
 *   SMOKE_LEDGER     path for the FileRunKeyLedger (default /tmp/…)
 *   SMOKE_SESSION_ID optional caller-chosen session id
 */

import { HermesApiClient } from "../client/client.ts";
import { HermesApiError } from "../client/errors.ts";
import type { BridgeRunView } from "../runtime/lifecycle.ts";
import { watchRun } from "../runtime/lifecycle.ts";
import { FileRunKeyLedger } from "../runtime/ledger-file.ts";
import { reconcileLedger } from "../runtime/recovery.ts";

const baseUrl = Deno.env.get("HERMES_BASE_URL") ?? "";
const apiKey = Deno.env.get("HERMES_API_KEY") ?? "";
if (!baseUrl || !apiKey) {
  console.error("HERMES_BASE_URL and HERMES_API_KEY must be set in the environment");
  Deno.exit(2);
}
const ledgerPath = Deno.env.get("SMOKE_LEDGER") ?? "/tmp/bridge-smoke-ledger.json";
const sessionId = Deno.env.get("SMOKE_SESSION_ID") ?? `smoke-${crypto.randomUUID().slice(0, 8)}`;

const ledger = new FileRunKeyLedger(ledgerPath);
const client = new HermesApiClient({ baseUrl, apiKey, ledger });

let green = true;

console.log("[1] GET /v1/capabilities (profile prefix)");
const caps = await client.capabilities();
console.log("  auth:", JSON.stringify(caps.auth));
console.log("  features.runs_idempotency:", JSON.stringify(caps.features.runs_idempotency));
console.log("  features.run_unknown_resolution:", caps.features.run_unknown_resolution);

console.log("[2] POST /api/sessions", sessionId);
const session = await client.createSession({ id: sessionId, title: "bridge smoke" });
console.log("  object:", session.object, "| session.id:", session.session.id);

console.log("[3] POST /v1/runs (keyed, ledger persisted BEFORE submit)");
const admission = await client.startRun({
  sessionId,
  input: "What is 7 times 6? Reply with only the number.",
});
console.log(
  "  run_id:",
  admission.runId,
  "| status:",
  admission.status,
  "| replayed:",
  admission.replayed,
);

console.log("[4] watchRun: SSE events -> authoritative poll");
let view: BridgeRunView | undefined;
let lastPhase = "";
for await (const snap of watchRun(client, admission.runId)) {
  view = snap;
  if (snap.phase !== lastPhase) {
    lastPhase = snap.phase;
    console.log(
      `  phase -> ${snap.phase} (seq ${snap.lastSeq ?? "-"}${
        snap.lastTool ? `, tool ${snap.lastTool}` : ""
      })`,
    );
  }
}
const result = view?.result;
console.log(
  "  settled:",
  JSON.stringify({
    completed: result?.completed,
    partial: result?.partial,
    output: result?.output,
    turnExitReason: result?.turnExitReason,
    usage: result?.usage,
    runtime: result?.runtime,
  }),
);
if (view?.phase !== "settled" || result?.completed !== true || result.output === undefined) {
  green = false;
  console.log("  NOT GREEN: expected a settled, completed run with output");
}

console.log("[5] negative poll: a bogus run_id must 404 (no optimistic nulls)");
try {
  await client.getRun("run_definitely_not_a_real_id_12345");
  console.log("  UNEXPECTED: a record came back for a bogus id");
  green = false;
} catch (err) {
  if (err instanceof HermesApiError && err.status === 404) {
    console.log("  ok: 404 for a bogus id, as pinned");
  } else {
    throw err;
  }
}

console.log("[6] reconcileLedger over the durable ledger");
const outcomes = await reconcileLedger(client, ledger);
for (const o of outcomes) {
  console.log(
    `  key=${o.key.slice(0, 8)}… kind=${o.kind}${o.resubmitted ? " (resubmitted)" : ""} status=${
      o.status?.status ?? "-"
    }`,
  );
}
if (!outcomes.every((o) => o.kind === "settled")) {
  green = false;
  console.log("  NOT GREEN: ledger did not reconcile to settled");
}

console.log(green ? "SMOKE: GREEN" : "SMOKE: RED (details above)");
Deno.exit(green ? 0 : 1);
