/**
 * Minimal SSE frame reader + the resumable /v1/runs/{id}/events stream.
 *
 * Contract (api_server.py:195-201, api_server_runs.py:1256-1346):
 *  - frame  = optional "id: N" line, optional "event: NAME" line, one
 *             "data: <json>" line, blank line.
 *  - comments ": open" (head flush), ": keepalive" (10s idle), ": stream closed"
 *    (sentinel at / after the terminal event).
 *  - every run event carries an integer seq == the SSE id. Reconnect sends
 *    Last-Event-ID; the server replays seq > last_seq; a truncated replay
 *    announces replay.truncated BEFORE the backlog.
 *  - a slow subscriber gets its connection closed (queue overflow): reconnect
 *    from the stored seq.
 */

import { isTerminalRunEvent, type RunEvent, TERMINAL_RUN_EVENTS } from "./types.ts";
import { HermesTransportError, toHermesApiError } from "./errors.ts";

export type SseFrame =
  | { kind: "comment"; text: string }
  | { kind: "frame"; id?: number; eventName?: string; data: unknown; rawData: string };

/** Test-friendly fetch shape: a synchronous canned response is a Response, a real
 * wire is a Promise — call sites always `await` the result either way. */
export type FetchLike = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Response | Promise<Response>;

function parseFrameBlock(block: string): SseFrame {
  let id: number | undefined;
  let eventName: string | undefined;
  let data = "";
  let foundData = false;
  let commentText: string | null = null;
  for (const rawLine of block.split(/\r?\n/)) {
    if (rawLine.startsWith(":")) {
      commentText = (commentText ?? "") + rawLine.slice(1).trim();
      continue;
    }
    if (!rawLine) continue;
    const colon = rawLine.indexOf(":");
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    const value = colon === -1 ? "" : rawLine.slice(colon + 1).replace(/^ /, "");
    if (field === "id") {
      const n = Number(value);
      if (Number.isFinite(n)) id = n;
    } else if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      foundData = true;
      data += (data ? "\n" : "") + value;
    }
    // "retry" and any unknown fields are deliberately ignored.
  }
  if (commentText !== null && !foundData) {
    return { kind: "comment", text: commentText };
  }
  if (!foundData) return { kind: "comment", text: "open" };
  let parsed: unknown = data;
  try {
    parsed = JSON.parse(data);
  } catch {
    // keep the raw string; run events are always JSON
  }
  return { kind: "frame", id, eventName, data: parsed, rawData: data };
}

export async function* readSseFrames(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep = buffer.indexOf("\n\n");
      while (sep !== -1) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        if (raw.trim()) yield parseFrameBlock(raw);
        sep = buffer.indexOf("\n\n");
      }
    }
    // tolerate a final frame without its trailing blank line
    if (buffer.trim()) yield parseFrameBlock(buffer);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // already cancelled/closed
    }
  }
}

export interface RunEventStreamOptions {
  fetchImpl: FetchLike;
  baseUrl: string;
  apiKey: string;
  runId: string;
  initialLastSeq?: number;
  /** Reconnect attempts when the connection ends WITHOUT a terminal event
   * (slow-subscriber close, gateway hiccup). Default 10. */
  maxReconnects?: number;
  backoffMs?: number;
  signal?: AbortSignal;
}

export class HermesRunEventStream {
  #lastSeq: number | null;
  readonly #options: RunEventStreamOptions;

  constructor(options: RunEventStreamOptions) {
    this.#options = options;
    this.#lastSeq = options.initialLastSeq ?? null; // null: no filter, deliver everything
  }

  get lastSeq(): number | null {
    return this.#lastSeq;
  }

  /**
   * Yields backlog + live events in order until a terminal run event (or a
   * ": stream closed" sentinel), reconnecting across premature closes.
   * Frames with seq <= lastSeq are skipped; replay.truncated is surfaced.
   * A refusal to connect (404 run gone, 401, ...) raises HermesApiError;
   * transport failures raise HermesTransportError — reported, not retried.
   */
  async *events(): AsyncGenerator<RunEvent> {
    const { runId, baseUrl, apiKey, fetchImpl, signal } = this.#options;
    const maxReconnects = this.#options.maxReconnects ?? 10;
    const firstBackoff = this.#options.backoffMs ?? 500;
    let reconnects = 0;
    try {
      while (true) {
        const url = `${baseUrl}/v1/runs/${encodeURIComponent(runId)}/events`;
        const headers: Record<string, string> = {
          Authorization: `Bearer ${apiKey}`,
          Accept: "text/event-stream",
        };
        if (this.#lastSeq !== null) headers["Last-Event-ID"] = String(this.#lastSeq);

        let response: Response;
        try {
          response = await fetchImpl(url, { headers, signal });
        } catch (err) {
          if (signal?.aborted) return;
          throw new HermesTransportError(
            `GET ${url} transport failure: ${String(err)}`,
            err,
          );
        }
        if (!response.ok || !response.body) {
          throw await toHermesApiError(response);
        }

        let terminal = false;
        let closedBySentinel = false;
        for await (const frame of readSseFrames(response.body)) {
          if (signal?.aborted) break;
          if (frame.kind === "comment") {
            if (frame.text === "stream closed") closedBySentinel = true;
            continue; // ": open" / ": keepalive" carry no data
          }
          const payload = frame.data;
          if (typeof payload !== "object" || payload === null) continue;
          const envelope = payload as Record<string, unknown>;
          if (typeof envelope.event !== "string") continue;
          // replay.truncated is an UNSEQUENCED control event (no id frame, no seq
          // payload): surface it verbatim — it never advances the seq cursor and
          // is never terminal. It tells the bridge the transcript is incomplete.
          if (envelope.event === "replay.truncated") {
            yield payload as RunEvent;
            continue;
          }
          const seq = typeof envelope.seq === "number"
            ? envelope.seq
            : frame.id !== undefined
            ? frame.id
            : undefined;
          if (seq === undefined) continue;
          if (this.#lastSeq !== null && seq <= this.#lastSeq) continue;
          this.#lastSeq = seq;
          yield payload as RunEvent;
          if (isTerminalRunEvent(envelope.event)) {
            terminal = true;
            break;
          }
        }
        try {
          await response.body.cancel();
        } catch {
          // stream already consumed/closed
        }
        if (terminal || closedBySentinel || signal?.aborted) return;

        reconnects += 1;
        if (reconnects > maxReconnects) {
          throw new HermesTransportError(
            `run event stream ended without a terminal event after ${maxReconnects} ` +
              `reconnects (lastSeq=${this.#lastSeq}); fall back to run status per contract`,
          );
        }
        const waitMs = firstBackoff * 2 ** (reconnects - 1);
        if (!(await sleep(waitMs, signal))) return;
      }
    } finally {
      // nothing persistent to release: connections are dropped per iteration
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve(false);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// Re-export for barrel symmetry.
export { TERMINAL_RUN_EVENTS };
