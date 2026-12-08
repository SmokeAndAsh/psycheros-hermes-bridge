/**
 * Contract tests for the Psycheros plugin entrypoint — the host-flow
 * simulation: load the module, start() it with plugin services, and drive
 * the `hermes` tool exactly as the entity loop would. Stubs bind loopback
 * only; no Psycheros internals are imported (structural contracts are
 * pinned with source refs in psycheros.ts).
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import bridgePlugin from "../psycheros.ts";
import {
  chunked,
  commentFrame,
  LIVE_CAPABILITIES,
  MESSAGES_PAGE,
  RUN_202,
  RUN_COMPLETED_STATUS,
  SESSION_CREATE_201,
  SESSIONS_LIST,
  sseFrame,
  sseResponse,
} from "./fixtures.ts";

type Handler = (req: Request, body: unknown) => Response | Promise<Response>;

function startStub(handler: Handler): { url: string; close(): void } {
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1" }, async (req) => {
    const body = req.method === "POST" ? await req.json().catch(() => null) : null;
    return handler(req, body);
  });
  const port = (server.addr as Deno.NetAddr).port;
  return { url: `http://127.0.0.1:${port}`, close: () => server.shutdown() };
}

function tmpStatePath(): string {
  // NOTE: tests run with --allow-write=/tmp — the statePath must stay there.
  return Deno.makeTempDirSync({ dir: "/tmp" });
}

interface FakeServicesArgs {
  env?: Record<string, string>;
  statePath?: string;
}

function fakeServices(args: FakeServicesArgs = {}): {
  statePath: string;
  dataRoot: string;
  env: { get(name: string): string | undefined };
} {
  const env = args.env ?? {};
  return {
    statePath: args.statePath ?? tmpStatePath(),
    dataRoot: "/tmp",
    env: { get: (name: string) => env[name] },
  };
}

const EXEC_CTX = { toolCallId: "tc_1", conversationId: "conv-1" };

function configuredEnv(url: string): Record<string, string> {
  return {
    PSYCHEROS_PLUGIN_PSYCHEROS_HERMES_BRIDGE_BASE_URL: url,
    PSYCHEROS_PLUGIN_PSYCHEROS_HERMES_BRIDGE_API_KEY: "plugin-test-key",
  };
}

Deno.test("plugin: registers ONE first-person hermes tool and honest lifecycle hooks", () => {
  const module = bridgePlugin;
  assertEquals(module.tools.length, 1);
  const tool = module.tools[0] as {
    definition: {
      function: { name: string; description: string; parameters: Record<string, unknown> };
    };
  };
  assertEquals(tool.definition.function.name, "hermes");
  // First-person convention (design conversation, turn on Psycheros voice):
  // the description speaks as me, not as documentation about me.
  assert(tool.definition.function.description.startsWith("I "));
  const params = tool.definition.function.parameters as {
    properties: Record<string, { enum?: string[] }>;
    required: string[];
  };
  assertEquals(params.required, ["action"]);
  assert(Array.isArray(params.properties.action.enum));
  assertEquals(typeof module.start, "function");
  assertEquals(typeof module.stop, "function");
});

Deno.test("plugin: start action runs a keyed bridge run end-to-end (auth header rides every call)", async () => {
  let sawAuth = 0;
  let sawKeyHeader = 0;
  let sessionCreateBody: unknown = null;
  const stub = startStub((req, body) => {
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/v1/capabilities") {
      if (req.headers.get("Authorization")) sawAuth++;
      return Response.json(LIVE_CAPABILITIES);
    }
    if (req.method === "POST" && path === "/api/sessions") {
      if (req.headers.get("Authorization")) sawAuth++;
      sessionCreateBody = body;
      return Response.json(SESSION_CREATE_201, { status: 201 });
    }
    if (req.method === "POST" && path === "/v1/runs") {
      // The live smoke found the missing-bearer hole; these two assertions
      // keep the plugin's client honest forever.
      assert(req.headers.get("Authorization") !== null);
      assert(req.headers.get("Idempotency-Key") !== null);
      sawAuth++;
      sawKeyHeader++;
      return Response.json(RUN_202, { status: 202 });
    }
    if (path === "/v1/runs/run_aaaaaaaa/events") {
      const frames = commentFrame("open") +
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
        commentFrame("stream closed");
      return sseResponse(chunked(frames));
    }
    if (path === "/v1/runs/run_aaaaaaaa") {
      if (req.headers.get("Authorization")) sawAuth++;
      return Response.json(RUN_COMPLETED_STATUS);
    }
    return Response.json({ error: "unrouted" }, { status: 500 });
  });
  try {
    const statePath = tmpStatePath();
    const services = fakeServices({ env: configuredEnv(stub.url), statePath });
    await bridgePlugin.start(services as never);
    const [tool] = bridgePlugin.tools as Array<{
      execute: (
        args: Record<string, unknown>,
        ctx: typeof EXEC_CTX,
      ) => Promise<{ content: string; isError?: boolean }>;
    }>;
    const out = await tool.execute({ action: "start", task: "add 8 and 9" }, EXEC_CTX);
    assertStringIncludes(out.content, "status: completed");
    assertStringIncludes(out.content, "Done."); // RUN_COMPLETED_STATUS.output
    assertStringIncludes(out.content, "run_aaaaaaaa");

    // The bridge session the conversation got bound to is caller-shaped.
    assertStringIncludes(JSON.stringify(sessionCreateBody), "bridge-conv-1-");
    // ...and its title is per-conversation: titles are UNIQUE per profile
    // (hermes_state_titles.py:144-179), so a fixed title broke the second
    // conversation with 400 invalid_title. The discriminator in the title
    // IS the session id's tail hash (collision-safety property).
    const createdBody = sessionCreateBody as { session_id: string; title: string };
    assertStringIncludes(createdBody.title, "bridge working session (");
    assertEquals(
      createdBody.title,
      `bridge working session (${
        createdBody.session_id.slice(createdBody.session_id.lastIndexOf("-") + 1)
      })`,
    );

    // Durable state: the ledger reconciles the settled run after a restart cycle.
    const status = await tool.execute({ action: "status" }, EXEC_CTX);
    assertStringIncludes(status.content, "kind=settled");
    await bridgePlugin.stop();
    await bridgePlugin.start(services as never); // reopen: lock released, bindings restored
    const status2 = await tool.execute({ action: "status" }, EXEC_CTX);
    assertStringIncludes(status2.content, "kind=settled");

    assertEquals(sawKeyHeader, 1);
    assert(sawAuth >= 5); // capabilities + session + submit + events + poll(s)
  } finally {
    await bridgePlugin.stop();
    stub.close();
  }
});

Deno.test("plugin: a second conversation binds its OWN session with its OWN title (unique-title contract)", async () => {
  // Verified contract: session titles are UNIQUE per profile — a live second
  // holder refuses create with 400 invalid_title (hermes_state_titles.py:
  // 144-179, one rule shared by renames and API create; api_server.py:
  // 2625-2641 undoes the insert), and the id conflict settles BEFORE the
  // title check (api_server.py:2617). Titles therefore carry the same
  // conversation discriminator as the session id: the only reachable title
  // collision is also an id collision, absorbed by the 409-adopt path.
  const creates: Array<{ session_id: string; title: string }> = [];
  const stub = startStub((req, body) => {
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path === "/api/sessions") {
      creates.push((body ?? {}) as { session_id: string; title: string });
      return Response.json(SESSION_CREATE_201, { status: 201 });
    }
    if (req.method === "POST" && path === "/v1/runs") {
      return Response.json(RUN_202, { status: 202 });
    }
    if (path === "/v1/capabilities") return Response.json(LIVE_CAPABILITIES);
    if (path === "/v1/runs/run_aaaaaaaa/events") {
      const frames = commentFrame("open") +
        sseFrame(0, {
          event: "run.completed",
          run_id: "run_aaaaaaaa",
          timestamp: 2,
          seq: 0,
          completed: true,
        }) +
        commentFrame("stream closed");
      return sseResponse(chunked(frames));
    }
    if (path === "/v1/runs/run_aaaaaaaa") {
      return Response.json(RUN_COMPLETED_STATUS);
    }
    return Response.json({ error: "unrouted" }, { status: 500 });
  });
  try {
    await bridgePlugin.start(fakeServices({ env: configuredEnv(stub.url) }) as never);
    const [tool] = bridgePlugin.tools as Array<{
      execute: (
        args: Record<string, unknown>,
        ctx: { toolCallId: string; conversationId: string },
      ) => Promise<{ content: string; isError?: boolean }>;
    }>;
    const ctxA = { toolCallId: "tc_a", conversationId: "conv-alpha-3131" };
    const ctxB = { toolCallId: "tc_b", conversationId: "conv-beta-7373" };
    const a = await tool.execute({ action: "start", task: "one" }, ctxA);
    assertStringIncludes(a.content, "status: completed");
    const b = await tool.execute({ action: "start", task: "two" }, ctxB);
    assertStringIncludes(b.content, "status: completed");
    assertEquals(creates.length, 2);
    assertEquals(new Set(creates.map((c) => c.session_id)).size, 2);
    assertEquals(new Set(creates.map((c) => c.title)).size, 2);
    for (const c of creates) {
      assertEquals(
        c.title,
        `bridge working session (${c.session_id.slice(c.session_id.lastIndexOf("-") + 1)})`,
      );
    }
  } finally {
    await bridgePlugin.stop();
    stub.close();
  }
});

Deno.test("plugin: a second start refuses while one run watches (single-run semaphore)", async () => {
  // Server stub: submit answers at once; the events stream NEVER ends —
  // the bounded watch is what gives up, not the wire. (The module builds
  // its own client with real fetch; the seam here is the wire itself.)
  const neverEnding = () =>
    new Response(
      new ReadableStream<Uint8Array>({ start() {} }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  const stub = startStub((req) => {
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path === "/api/sessions") {
      return Response.json(SESSION_CREATE_201, { status: 201 });
    }
    if (req.method === "POST" && path === "/v1/runs") {
      return Response.json(RUN_202, { status: 202 });
    }
    if (path.endsWith("/events")) return neverEnding();
    return Response.json({ error: "unrouted" }, { status: 500 });
  });
  const statePath = tmpStatePath();
  const services = fakeServices({
    env: {
      ...configuredEnv(stub.url),
      PSYCHEROS_PLUGIN_PSYCHEROS_HERMES_BRIDGE_RUN_WAIT_MS: "600",
    },
    statePath,
  });
  await bridgePlugin.start(services as never);
  const [tool] = bridgePlugin.tools as Array<{
    execute: (
      args: Record<string, unknown>,
      ctx: typeof EXEC_CTX,
    ) => Promise<{ content: string; isError?: boolean }>;
  }>;
  try {
    const first = tool.execute({ action: "start", task: "long task" }, EXEC_CTX);
    await new Promise((r) => setTimeout(r, 30)); // let it mint + submit + start watching
    const second = tool.execute({ action: "start", task: "another" }, EXEC_CTX);
    assertEquals((await second).isError, undefined);
    assertStringIncludes((await second).content, "already in flight");
    assertStringIncludes((await second).content, "run_aaaaaaaa");
    assertStringIncludes((await first).content, "in flight");
    assertStringIncludes((await first).content, "watch"); // interim, not success
  } finally {
    await bridgePlugin.stop();
    try {
      Deno.removeSync(statePath, { recursive: true });
    } catch { /* tmp best-effort */ }
    stub.close();
  }
});

Deno.test("plugin: approval-parked and unknown runs surface to the OPERATOR, never self-decided", async () => {
  // Waiting-for-approval wire shape (api_server_runs.py:323-324 + authority
  // projection; a POST .../approval is the operator UI's job, not ours).
  let approvalPosts = 0;
  const stub = startStub((req) => {
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path.endsWith("/approval")) approvalPosts++;
    if (path === "/v1/runs/run_aaaaaaaa") {
      // waiting_for_approval: approval parked while the run waits
      return Response.json({
        object: "hermes.run",
        run_id: "run_aaaaaaaa",
        status: "waiting_for_approval",
        approval: { request_id: "req_77", choices: ["once", "deny"] },
      });
    }
    return Response.json({ error: "unrouted" }, { status: 500 });
  });
  try {
    await bridgePlugin.start(fakeServices({ env: configuredEnv(stub.url) }) as never);
    const [tool] = bridgePlugin.tools as Array<{
      execute: (
        args: Record<string, unknown>,
        ctx: typeof EXEC_CTX,
      ) => Promise<{ content: string; isError?: boolean }>;
    }>;
    const parked = await tool.execute({ action: "status", runId: "run_aaaaaaaa" }, EXEC_CTX);
    assertStringIncludes(parked.content, "waiting_for_approval");
    assertStringIncludes(parked.content, "req_77");
    assertStringIncludes(parked.content, "OPERATOR");
    assertEquals(approvalPosts, 0); // the tool NEVER self-approves
  } finally {
    await bridgePlugin.stop();
    stub.close();
  }

  // Unknown state (authority projection, api_server_authority_runs.py:68-98):
  // the tool reports the EXACT compare-and-set pair and refuses to act.
  let resolvePosts = 0;
  const stub2 = startStub((req) => {
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path.endsWith("/resolve-unknown")) resolvePosts++;
    if (path === "/v1/runs/run_lost") {
      return Response.json({
        object: "hermes.run",
        run_id: "run_lost",
        status: "unknown",
        admission_id: "adm_9",
        execution_generation: 3,
      });
    }
    return Response.json({ error: "unrouted" }, { status: 500 });
  });
  try {
    await bridgePlugin.start(fakeServices({ env: configuredEnv(stub2.url) }) as never);
    const [tool] = bridgePlugin.tools as Array<{
      execute: (
        args: Record<string, unknown>,
        ctx: { toolCallId: string; conversationId: string },
      ) => Promise<{ content: string; isError?: boolean }>;
    }>;
    const out = await tool.execute(
      { action: "status", runId: "run_lost" },
      { toolCallId: "tc_3", conversationId: "conv-1" },
    );
    assertStringIncludes(out.content, "adm_9");
    assertStringIncludes(out.content, "execution_generation=3");
    assertStringIncludes(out.content, "I do not resubmit");
    assertEquals(resolvePosts, 0); // deliberate operator compare-and-set only
  } finally {
    await bridgePlugin.stop();
    stub2.close();
  }
});

Deno.test("plugin: unconfigured bridges answer honestly instead of throwing", async () => {
  const services = fakeServices({ env: {} });
  await bridgePlugin.start(services as never);
  try {
    const [tool] = bridgePlugin.tools as Array<{
      execute: (
        args: Record<string, unknown>,
        ctx: typeof EXEC_CTX,
      ) => Promise<{ content: string; isError?: boolean }>;
    }>;
    const out = await tool.execute({ action: "start", task: "anything" }, EXEC_CTX);
    assertEquals(out.isError, undefined);
    assertStringIncludes(out.content, "isn't configured");
    assertStringIncludes(out.content, "my operator");
  } finally {
    await bridgePlugin.stop();
  }
});

Deno.test("plugin: list renders readable conversations; transcript windows them (read-only)", async () => {
  let sawListAuth = false;
  let sawMessagesAuth = false;
  const stub = startStub((req) => {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/api/sessions") {
      if (req.headers.get("Authorization")) sawListAuth = true;
      return Response.json(SESSIONS_LIST);
    }
    if (req.method === "GET" && url.pathname === "/api/sessions/sess_real/messages") {
      if (req.headers.get("Authorization")) sawMessagesAuth = true;
      assertEquals(url.searchParams.get("offset"), "0");
      assertEquals(url.searchParams.get("limit"), "2");
      assertEquals(url.searchParams.get("order"), "oldest");
      return Response.json(MESSAGES_PAGE);
    }
    return Response.json({ error: "unrouted" }, { status: 500 });
  });
  try {
    await bridgePlugin.start(fakeServices({ env: configuredEnv(stub.url) }) as never);
    const [tool] = bridgePlugin.tools as Array<{
      execute: (
        args: Record<string, unknown>,
        ctx: typeof EXEC_CTX,
      ) => Promise<{ content: string; isError?: boolean }>;
    }>;

    // list: readable rows, not a raw JSON dump
    const listed = await tool.execute({ action: "list" }, EXEC_CTX);
    assertStringIncludes(listed.content, "recent conversations");
    assertStringIncludes(listed.content, "- the real one [sess_real]");
    assertStringIncludes(listed.content, "pinned");
    assertStringIncludes(listed.content, "- bridge working session [sess_bridge]");
    assert(!listed.content.startsWith("{"));

    // transcript: windowed, indexed, with a next-window pointer
    const page = await tool.execute(
      { action: "transcript", sessionId: "sess_real", from: 0, count: 2 },
      EXEC_CTX,
    );
    assertStringIncludes(page.content, "resolved: sess_real");
    assertStringIncludes(page.content, "[0] user: are you awake?");
    assertStringIncludes(page.content, "[1] assistant: barely. coffee first.");
    assertStringIncludes(page.content, "next window: action=transcript sessionId=sess_real from=2");

    // both read calls rode the bearer
    assert(sawListAuth);
    assert(sawMessagesAuth);

    // no sessionId and no bound session: honest refusal — reading never CREATES
    const unbound = await tool.execute(
      { action: "transcript" },
      { toolCallId: "tc_9", conversationId: "conv-nowhere" },
    );
    assertEquals(unbound.isError, true);
    assertStringIncludes(unbound.content, "needs a sessionId");
  } finally {
    await bridgePlugin.stop();
    stub.close();
  }
});
