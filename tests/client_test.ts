/**
 * Contract tests for the HermesApiClient — every assertion replays a shape
 * verified against installed Hermes 0.23.1 (source refs + live probe of
 * 2026-12-06 in tests/fixtures.ts). Stubs bind loopback only; the live
 * gateway is never touched. Design anchors under test are marked with the
 * contract they enforce.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  clarifyAdvertised,
  durableIdempotency,
  type FetchLike,
  HermesApiClient,
  HermesApiError,
  HermesClientConfigError,
  HermesTransportError,
  InMemoryRunKeyLedger,
  RecordingLedger,
  type SessionPatch,
  type StartRunRequest,
} from "../client/mod.ts";
import {
  chunked,
  commentFrame,
  errorEnvelope,
  LIVE_CAPABILITIES,
  RUN_202,
  RUN_202_REPLAY,
  RUN_COMPLETED_STATUS,
  SESSION_CREATE_201,
  sseFrame,
  sseResponse,
} from "./fixtures.ts";

type Handler = (req: Request) => Response | Promise<Response>;

function startStub(handler: Handler): { url: string; close(): void } {
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1" }, (req) => handler(req));
  const port = (server.addr as Deno.NetAddr).port;
  return { url: `http://127.0.0.1:${port}`, close: () => server.shutdown() };
}

Deno.test("startRun: mints a key, persists it in the ledger BEFORE submitting, stores the run id", async () => {
  const order: string[] = [];
  let keySeen: string | null = null;
  const bodies: unknown[] = [];
  const stub = await startStub(async (req) => {
    order.push("submit");
    keySeen = req.headers.get("Idempotency-Key");
    bodies.push(await req.json());
    return json(202, RUN_202, { "X-Hermes-Session-Key": "ws:demo" });
  });
  try {
    const ledger = new RecordingLedger();
    const client = new HermesApiClient({ baseUrl: stub.url, apiKey: "test-key-123", ledger });
    const admission = await client.startRun({ input: "write a haiku" });

    assertEquals(admission.runId, "run_aaaaaaaa");
    assertEquals(admission.status, "started"); // wire literal per runs.py:901
    assertEquals(admission.replayed, false);
    assertEquals(admission.sessionKeyEcho, "ws:demo");

    assertEquals(bodies, [{ input: "write a haiku" }]);
    // minted-only keys must be 1-255 visible ASCII (uuids qualify)
    assertStringAscii(keySeen);

    // Design anchor: key + payload persisted BEFORE the wire call.
    assertEquals(ledger.events[0], `put:${keySeen}`);
    assertEquals(order[0], "submit");

    // After the 202 admission, the ledger entry names the run.
    const entry = ledger.entry(keySeen!);
    assertEquals(entry?.runId, "run_aaaaaaaa");
    assertEquals(entry?.body, { input: "write a haiku" });
  } finally {
    stub.close();
  }
});

Deno.test("startRun: a transport loss is recovered by resubmitting the SAME key + payload (replay)", async () => {
  let calls = 0;
  const keysSeen: string[] = [];
  const bodies: unknown[] = [];
  // Scripted fetch: call 1 REJECTS the way a dropped connection does (fetch throws,
  // no response object exists at all) — that is the lost-response shape the
  // idempotency anchors exist for. Call 2 is the server's replay.
  const fetchImpl: FetchLike = (_url, init) => {
    calls++;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    keysSeen.push(headers["Idempotency-Key"]);
    bodies.push(JSON.parse(init?.body as string));
    if (calls === 1) throw new TypeError("fetch failed: connection terminated before a response");
    return new Response(JSON.stringify(RUN_202_REPLAY), {
      status: 202,
      headers: { "content-type": "application/json", "Idempotency-Replayed": "true" },
    });
  };
  const ledger = new InMemoryRunKeyLedger();
  const client = new HermesApiClient({ baseUrl: "http://stub", apiKey: "k", ledger, fetchImpl });
  const request: StartRunRequest = {
    input: "list files in the scratch dir",
    sessionId: "api_1765000000_c0ffee01",
    idempotencyKey: "bridge-step-0001",
  };
  await assertRejects(() => client.startRun(request), HermesTransportError);
  const admission = await client.startRun(request); // resubmit SAME request

  assertEquals(keysSeen, ["bridge-step-0001", "bridge-step-0001"]);
  assertEquals(bodies[0], bodies[1]);
  assertEquals(admission.replayed, true); // header + body agree
  assertEquals(admission.runId, "run_aaaaaaaa"); // the ORIGINAL run's id
  const entry = await ledger.get("bridge-step-0001");
  assertEquals(entry?.runId, "run_aaaaaaaa");
});

Deno.test("startRun: refuses binding a used key to a different payload — client-side 409 mirror", async () => {
  let submissions = 0;
  const stub = await startStub(() => {
    submissions++;
    return json(202, RUN_202);
  });
  try {
    const client = new HermesApiClient({ baseUrl: stub.url, apiKey: "k" });
    await client.startRun({ input: "task A", idempotencyKey: "k-once" });
    const err = await assertRejects(
      () => client.startRun({ input: "task B", idempotencyKey: "k-once" }),
      HermesApiError,
      "different payload",
    );
    assertEquals(err.status, 409);
    assertEquals(err.code, "idempotency_key_conflict");
    assertEquals(submissions, 1); // the misuse never reached the wire
  } finally {
    stub.close();
  }
});

Deno.test("startRun: validates Idempotency-Key charset client-side; unkeyed submissions are deliberate only", async () => {
  let submissions = 0;
  const keyHeaders: (string | null)[] = [];
  const stub = await startStub((req) => {
    submissions++;
    keyHeaders.push(req.headers.get("Idempotency-Key"));
    return json(202, RUN_202);
  });
  try {
    // invalid explicit key -> client guard, zero wire calls
    const client = new HermesApiClient({ baseUrl: stub.url, apiKey: "k" });
    await assertRejects(
      () => client.startRun({ input: "x", idempotencyKey: "bad\nkey" }),
      HermesClientConfigError,
    );
    assertEquals(submissions, 0);

    // deliberate unkeyed run: no Idempotency-Key header, no ledger writes
    const ledger = new RecordingLedger();
    const client2 = new HermesApiClient({ baseUrl: stub.url, apiKey: "k", ledger });
    await client2.startRun({ input: "x", unkeyed: true });
    assertEquals(keyHeaders[0], null);
    assertEquals(ledger.events, []);

    // ledger: null + no explicit key -> the anchor is unenforceable, refuse
    const client3 = new HermesApiClient({ baseUrl: stub.url, apiKey: "k", ledger: null });
    await assertRejects(() => client3.startRun({ input: "x" }), HermesClientConfigError);
    assertEquals(submissions, 1);
  } finally {
    stub.close();
  }
});

Deno.test("capabilities: cached discovery drives feature detection from the live-probed body", async () => {
  let capabilityCalls = 0;
  const stub = await startStub((req) => {
    const p = new URL(req.url).pathname;
    if (p === "/v1/capabilities") {
      capabilityCalls++;
      return json(200, LIVE_CAPABILITIES);
    }
    return json(404, errorEnvelope("not_found", "no such route"));
  });
  try {
    const client = new HermesApiClient({ baseUrl: stub.url, apiKey: "k" });
    const caps = await client.capabilities();
    assertEquals(caps.auth.required, true); // key configured -> bearer required
    assertEquals(await client.canonicalAuthority(), true); // authority mode ACTIVE
    assertEquals(clarifyAdvertised(caps), false); // registered-but-unadvertised, confirmed live
    assertEquals(durableIdempotency(caps), true);

    await client.capabilities();
    assertEquals(capabilityCalls, 1); // cache hit
    await client.capabilities(true);
    assertEquals(capabilityCalls, 2); // refresh really re-reads
  } finally {
    stub.close();
  }
});

Deno.test("sessions: createSession maps the verified wire shape; 409 and errors surface as typed codes", async () => {
  const bodies: unknown[] = [];
  let titleConflicts = 0;
  const stub = await startStub(async (req) => {
    const p = new URL(req.url).pathname;
    if (p === "/api/sessions" && req.method === "POST") {
      bodies.push(await req.json());
      if (titleConflicts > 0) return json(409, errorEnvelope("session_exists", "already there"));
      titleConflicts++;
      return json(201, SESSION_CREATE_201);
    }
    return json(404, errorEnvelope("not_found", "no such route"));
  });
  try {
    const client = new HermesApiClient({ baseUrl: stub.url, apiKey: "k" });
    const created = await client.createSession({
      id: "api_1765000000_c0ffee01",
      title: "bridge contract test",
      systemPrompt: null,
      source: "api_server",
    });
    assertEquals(created.session.id, SESSION_CREATE_201.session.id);
    assertEquals(bodies[0], {
      session_id: "api_1765000000_c0ffee01",
      system_prompt: null,
      title: "bridge contract test",
      source: "api_server",
    });

    const err = await assertRejects(
      () => client.createSession({ id: "api_1765000000_c0ffee01" }),
      HermesApiError,
      "session_exists",
    );
    assertEquals(err.status, 409);
    assertEquals(err.retryClass, "fatal"); // conflicts are reported, not retried
  } finally {
    stub.close();
  }
});

Deno.test("updateSession: sends exactly the allowed fields; rejects unknown fields and non-boolean flags client-side", async () => {
  const bodies: unknown[] = [];
  const stub = await startStub(async (req) => {
    bodies.push(await req.json());
    return json(200, SESSION_CREATE_201);
  });
  try {
    const client = new HermesApiClient({ baseUrl: stub.url, apiKey: "k" });
    await client.updateSession("api_1", { title: "tidied", archived: true, unread: false });
    assertEquals(bodies, [{ title: "tidied", archived: true, unread: false }]);

    await assertRejects(
      () => client.updateSession("api_1", { bogus: 1 } as unknown as SessionPatch),
      HermesClientConfigError,
      "bogus",
    );
    await assertRejects(
      () => client.updateSession("api_1", { pinned: "yes" as unknown as boolean }),
      HermesClientConfigError,
      "boolean",
    );
    assertEquals(bodies.length, 1); // guarded calls never reached the wire
  } finally {
    stub.close();
  }
});

Deno.test("errors: retry classes mirror the store_error_response contract", async () => {
  const stub = await startStub((req) => {
    const p = new URL(req.url).pathname;
    if (p.endsWith("/queued")) {
      return json(
        503,
        errorEnvelope("admission_queued", "accepted and queued for the next owner"),
        { "x-should-retry": "false" },
      );
    }
    if (p.endsWith("/busy")) {
      return json(503, errorEnvelope("storage_unavailable", "store is busy"), {
        "Retry-After": "1",
      });
    }
    return json(
      429,
      errorEnvelope("Too many concurrent runs (max 10)", "Too many concurrent runs (max 10)"),
    );
  });
  try {
    const client = new HermesApiClient({ baseUrl: stub.url, apiKey: "k" });
    const queued = await assertRejects(() => client.getRun("queued"), HermesApiError);
    assertEquals(queued.code, "admission_queued");
    assertEquals(queued.retryClass, "admission_queued"); // NOT transient
    assertEquals(queued.shouldRetryHeader, false);

    const busy = await assertRejects(() => client.getRun("busy"), HermesApiError);
    assertEquals(busy.code, "storage_unavailable");
    assertEquals(busy.retryClass, "transient"); // Retry-After present
    assertEquals(busy.retryAfterMs, 1000);

    const capped = await assertRejects(() => client.getRun("cap"), HermesApiError);
    assertEquals(capped.status, 429);
    assertEquals(capped.retryClass, "transient");
  } finally {
    stub.close();
  }
});

Deno.test("steer: sends {input}; 409 refusals surface as run_not_accepting_steer", async () => {
  const bodies: unknown[] = [];
  let refuseRequests = 0;
  const stub = await startStub(async (req) => {
    const p = new URL(req.url).pathname;
    if (p === "/v1/runs/run_ok/steer") {
      bodies.push(await req.json());
      return json(200, { object: "hermes.run.steer", run_id: "run_ok", accepted: true });
    }
    refuseRequests++;
    return json(
      409,
      errorEnvelope("run_not_accepting_steer", "Run is not currently accepting steer input: run_x"),
    );
  });
  try {
    const client = new HermesApiClient({ baseUrl: stub.url, apiKey: "k" });
    const steer = await client.steer("run_ok", "focus on the failing test");
    assertEquals(steer.accepted, true);
    assertEquals(bodies, [{ input: "focus on the failing test" }]);

    const err = await assertRejects(() => client.steer("run_x", "late"), HermesApiError);
    assertEquals(err.code, "run_not_accepting_steer");
    await assertRejects(() => client.steer("run_x", "   "), HermesClientConfigError);
    assertEquals(refuseRequests, 1); // the empty-text call never went out
  } finally {
    stub.close();
  }
});

Deno.test("run controls: approval / clarify / resolve-unknown send STRICT authority bodies", async () => {
  const bodies: unknown[] = [];
  const stub = await startStub(async (req) => {
    bodies.push(await req.json());
    return json(200, { run_id: "run_c", outcome: "interrupted" }); // loose receipt shapes
  });
  try {
    const client = new HermesApiClient({ baseUrl: stub.url, apiKey: "k" });
    await client.respondApproval("run_c", {
      requestId: "p1",
      executionGeneration: 3,
      choice: "once",
    });
    await client.respondClarify("run_c", {
      requestId: "p2",
      executionGeneration: 3,
      answer: "because",
    });
    await client.resolveUnknown("run_c", { admissionId: "adm_1", executionGeneration: 7 });

    assertEquals(bodies[0], { request_id: "p1", execution_generation: 3, choice: "once" });
    assertEquals(bodies[1], { request_id: "p2", execution_generation: 3, answer: "because" });
    assertEquals(bodies[2], { admission_id: "adm_1", execution_generation: 7 });

    await assertRejects(
      () =>
        client.respondApproval("run_c", {
          requestId: "p1",
          executionGeneration: 3.5,
          choice: "once",
        }),
      HermesClientConfigError,
      "integer",
    );
    await assertRejects(
      () =>
        client.resolveUnknown("run_c", {
          admissionId: "adm_1",
          executionGeneration: "7" as unknown as number,
        }),
      HermesClientConfigError,
      "integer",
    );
    assertEquals(bodies.length, 3); // misuses never reached the wire
  } finally {
    stub.close();
  }
});

Deno.test("awaitRun: streams to the terminal event, then reads the authoritative status poll", async () => {
  const stub = await startStub((req) => {
    const p = new URL(req.url).pathname;
    if (p.endsWith("/events")) {
      return sseResponse(chunked(
        commentFrame("open") +
          sseFrame(0, {
            event: "message.delta",
            run_id: "run_aaaaaaaa",
            timestamp: 1,
            seq: 0,
            delta: "hi",
          }) +
          sseFrame(1, {
            event: "run.completed",
            run_id: "run_aaaaaaaa",
            timestamp: 2,
            seq: 1,
            completed: true,
          }) +
          commentFrame("stream closed"),
      ));
    }
    return json(200, RUN_COMPLETED_STATUS);
  });
  try {
    const client = new HermesApiClient({ baseUrl: stub.url, apiKey: "k" });
    const events: string[] = [];
    const status = await client.awaitRun("run_aaaaaaaa", { onEvent: (e) => events.push(e.event) });
    assertEquals(events, ["message.delta", "run.completed"]);
    assertEquals(status, RUN_COMPLETED_STATUS);
  } finally {
    stub.close();
  }
});

Deno.test("every wire call carries the Authorization bearer header (the hole the live smoke found)", async () => {
  const seen: string[] = [];
  const stub = await startStub((req) => {
    seen.push(req.headers.get("Authorization") ?? "<absent>");
    if (req.method === "POST" && new URL(req.url).pathname === "/v1/runs") {
      return json(202, RUN_202);
    }
    return json(200, LIVE_CAPABILITIES);
  });
  try {
    const client = new HermesApiClient({
      baseUrl: stub.url,
      apiKey: "bridge-bearer-key",
      ledger: new RecordingLedger(),
    });
    await client.capabilities();
    await client.startRun({ input: "hello there" });
    assert(seen.length >= 2, "both calls must have been observed by the stub");
    // api_server.py:1427-1433: the server compares the FULL header bytes; a
    // missing header is as fatal as a wrong key. Auth rides EVERY call.
    assertEquals(seen, ["Bearer bridge-bearer-key", "Bearer bridge-bearer-key"]);
  } finally {
    stub.close();
  }
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** Minted keys must be 1-255 visible ASCII (codes 33..126) — the uuid mint satisfies it. */
function assertStringAscii(key: string | null): void {
  assert(key != null, "expected an Idempotency-Key header");
  assert(
    /^[!-~]{1,255}$/.test(key),
    `minted key must be 1-255 visible ASCII characters (got "${key}")`,
  );
}
