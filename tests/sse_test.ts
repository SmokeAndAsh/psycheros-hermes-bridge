/**
 * Contract tests for the resumable /v1/runs event stream (client/sse.ts).
 * Wire format + reconnect contract: api_server.py:195-201,
 * api_server_runs.py:1256-1346 (pinned Hermes 0.23.1). Stubs are pure
 * ReadableStreams — no network, no live gateway.
 */

import { assertEquals, assertRejects } from "@std/assert";
import { HermesRunEventStream, readSseFrames, type SseFrame } from "../client/sse.ts";
import { HermesTransportError } from "../client/errors.ts";
import type { RunEvent } from "../client/types.ts";
import { chunked, commentFrame, sseFrame, sseResponse } from "./fixtures.ts";

const RUN = "run_aaaaaaaa";

Deno.test("sse frames: id/data parsing with partial chunk boundaries; comments carry no data", async () => {
  const raw = commentFrame("open") +
    commentFrame("keepalive") +
    sseFrame(0, { event: "message.delta", run_id: RUN, timestamp: 1, seq: 0, delta: "hi" }) +
    sseFrame(1, { event: "tool.started", run_id: RUN, timestamp: 2, seq: 1, tool: "shell" }) +
    commentFrame("stream closed");

  const frames: SseFrame[] = [];
  for await (const frame of readSseFrames(sseResponse(chunked(raw, 5)).body!)) {
    frames.push(frame);
  }
  assertEquals(frames.length, 5); // open + keepalive comments, two event frames, closed
  assertEquals(frames[0], { kind: "comment", text: "open" });
  assertEquals(frames[1], { kind: "comment", text: "keepalive" });
  const event0 = frames[2] as Extract<SseFrame, { kind: "frame" }>;
  assertEquals(event0.id, 0);
  assertEquals((event0.data as { event: string }).event, "message.delta");
  assertEquals(frames[3].kind, "frame");
  assertEquals(frames[4], { kind: "comment", text: "stream closed" });
});

Deno.test("run events: ordered delivery, comments skipped, generator stops AT the terminal event", async () => {
  let fetchCalls = 0;
  const raw = commentFrame("open") +
    sseFrame(0, { event: "message.delta", run_id: RUN, timestamp: 1, seq: 0, delta: "hi" }) +
    sseFrame(1, { event: "tool.started", run_id: RUN, timestamp: 2, seq: 1, tool: "shell" }) +
    sseFrame(2, {
      event: "run.completed",
      run_id: RUN,
      timestamp: 3,
      seq: 2,
      completed: true,
      output: "bye",
    }) +
    sseFrame(99, { event: "message.delta", run_id: RUN, timestamp: 4, seq: 99, delta: "noise" }) +
    commentFrame("stream closed");
  const stream = new HermesRunEventStream({
    fetchImpl: () => {
      fetchCalls++;
      return sseResponse(chunked(raw));
    },
    baseUrl: "http://stub",
    apiKey: "k",
    runId: RUN,
  });

  const got: RunEvent[] = [];
  for await (const event of stream.events()) got.push(event);

  assertEquals(got.map((e) => e.event), ["message.delta", "tool.started", "run.completed"]);
  assertEquals(stream.lastSeq, 2); // the trailing unsequenced/noise frames never advance state
  assertEquals(fetchCalls, 1); // terminal (or sentinel) ends the stream without reconnecting
});

Deno.test("run events: reconnects from the stored seq, filters replayed frames, surfaces replay.truncated", async () => {
  let calls = 0;
  const seenLastEventIds: (string | undefined)[] = [];
  const stream = new HermesRunEventStream({
    fetchImpl: (_url, init) => {
      calls++;
      const lastEventId = (init?.headers as Record<string, string>)?.["Last-Event-ID"];
      if (calls === 1) {
        // first connect: deliver seq 0 and 1, then the connection dies WITHOUT
        // a terminal event (slow-subscriber close / gateway hiccup shape)
        return sseResponse(chunked(
          commentFrame("open") +
            sseFrame(0, {
              event: "message.delta",
              run_id: "run_r",
              timestamp: 1,
              seq: 0,
              delta: "a",
            }) +
            sseFrame(1, {
              event: "tool.started",
              run_id: "run_r",
              timestamp: 2,
              seq: 1,
              tool: "shell",
            }),
        ));
      }
      seenLastEventIds.push(lastEventId);
      // second connect: Last-Event-ID must be the last delivered seq ("1");
      // the backlog dups seq 0/1, announces truncation, then continues fresh.
      return sseResponse(chunked(
        commentFrame("open") +
          sseFrame(0, {
            event: "message.delta",
            run_id: "run_r",
            timestamp: 1,
            seq: 0,
            delta: "a",
          }) +
          sseFrame(1, {
            event: "tool.started",
            run_id: "run_r",
            timestamp: 2,
            seq: 1,
            tool: "shell",
          }) +
          'data: {"event":"replay.truncated","run_id":"run_r","timestamp":3,"oldest_retained_seq":9}\n\n' +
          sseFrame(9, {
            event: "message.delta",
            run_id: "run_r",
            timestamp: 4,
            seq: 9,
            delta: "resume",
          }) +
          sseFrame(10, {
            event: "run.completed",
            run_id: "run_r",
            timestamp: 5,
            seq: 10,
            completed: true,
          }) +
          commentFrame("stream closed"),
      ));
    },
    baseUrl: "http://stub",
    apiKey: "k",
    runId: "run_r",
  });

  const got: RunEvent[] = [];
  for await (const event of stream.events()) got.push(event);

  assertEquals(seenLastEventIds, ["1"]); // reconnect keyed on the stored seq
  assertEquals(got.map((e) => e.event), [
    "message.delta", // seq 0 (first connect)
    "tool.started", // seq 1
    "replay.truncated", // unsequenced control event surfaced, transcript marked incomplete
    "message.delta", // seq 9 (dups 0/1 filtered by the last_seq rule)
    "run.completed", // seq 10, terminal
  ]);
  assertEquals(stream.lastSeq, 10);
  assertEquals(calls, 2);
});

Deno.test("run events: bounded reconnects, then the transport error reports the fallback path", async () => {
  let calls = 0;
  const stream = new HermesRunEventStream({
    fetchImpl: () => {
      calls++;
      return sseResponse(chunked(commentFrame("open"))); // ends immediately, no terminal
    },
    baseUrl: "http://stub",
    apiKey: "k",
    runId: "run_z",
    maxReconnects: 2,
    backoffMs: 1,
  });

  const err = await assertRejects(async () => {
    for await (const _event of stream.events()) {
      // drain
    }
  }, HermesTransportError);
  assertEquals(err.message.includes("fall back to run status"), true);
  assertEquals(calls, 3); // initial connect + maxReconnects
});
