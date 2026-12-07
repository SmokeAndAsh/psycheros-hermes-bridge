/**
 * The bridge's own idempotency ledger — the client half of POST /v1/runs recovery.
 *
 * Design anchors (locked 2026-12-01/06; full rationale in the project docs):
 *  - ALWAYS key a run; persist key + payload BEFORE submit.
 *  - A lost response is recovered by resubmitting the SAME key + SAME payload;
 *    new work = new key.
 *  - A run whose key replays with a terminal status stays terminal — the ledger
 *    entry must not be reused for different work (the server answers
 *    409 idempotency_key_conflict; the client mirrors that check via the
 *    fingerprint so misuse dies before any wire I/O).
 *
 * Phase 1 ships the interface + an in-memory implementation (tests); the runtime
 * adapter (Phase 2) supplies the durable implementation (file/SQLite-backed).
 * The ledger stores fingerprints + public request bodies only — never bearer
 * credentials (mirrors the server's own storage rule).
 */

// The RunKeyLedger interface is ASYNC BY DESIGN: Phase 2's durable implementation
// (file/SQLite-backed) must keep exactly this shape, and every call site awaits
// it uniformly. The in-memory implementations below are deliberately not
// micro-optimized into sync methods.
// deno-lint-ignore-file require-await

export interface RunKeyLedgerEntry {
  key: string;
  fingerprint: string;
  /** Exact request body (already snake_cased) — resubmissions reuse this verbatim. */
  body: unknown;
  /** X-Hermes-Session-Key when the (future) runtime scopes memory; part of the fingerprint. */
  sessionKey?: string;
  runId?: string;
  /** Resubmissions performed for the lost-response case (recovery policy caps these). */
  attempts?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface RunKeyLedger {
  get(key: string): Promise<RunKeyLedgerEntry | null>;
  put(entry: RunKeyLedgerEntry): Promise<void>;
  /** Every stored entry (recovery iterates the ledger). */
  entries(): Promise<RunKeyLedgerEntry[]>;
}

/** Deterministic serializer: keys sorted, `undefined` values omitted, arrays in
 * order. Two submissions hash equal iff they are the same request for our purposes
 * (self-consistent mirror of the server's fingerprint idea, not its exact bytes). */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return "[" + value.map(stableStringify).join(",") + "]";
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return "{" + entries.map(([k, v]) => JSON.stringify(k) + ":" + stableStringify(v)).join(",") +
    "}";
}

export async function fingerprintRunRequest(body: unknown, sessionKey?: string): Promise<string> {
  const canonical = stableStringify({ body: body ?? null, session_key: sessionKey ?? "" });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** In-memory implementation — for unit tests and transient use only. It does not
 * survive process death, which is exactly when the ledger matters. */
export class InMemoryRunKeyLedger implements RunKeyLedger {
  #byKey = new Map<string, RunKeyLedgerEntry>();
  #order: string[] = [];

  async get(key: string): Promise<RunKeyLedgerEntry | null> {
    return this.#byKey.get(key) ?? null;
  }

  async put(entry: RunKeyLedgerEntry): Promise<void> {
    if (!this.#byKey.has(entry.key)) this.#order.push(entry.key);
    const previous = this.#byKey.get(entry.key);
    this.#byKey.set(entry.key, {
      ...entry,
      createdAt: entry.createdAt ?? previous?.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
  }

  get size(): number {
    return this.#byKey.size;
  }

  keysInOrder(): string[] {
    return [...this.#order];
  }

  entries(): Promise<RunKeyLedgerEntry[]> {
    return Promise.resolve(this.#order.map((k) => this.#byKey.get(k)!));
  }
}

/** Recording spy wrapping a ledger — records ordered get/put activity for tests. */
export class RecordingLedger implements RunKeyLedger {
  readonly events: string[] = [];
  readonly #inner: RunKeyLedger;
  #entriesByKey = new Map<string, RunKeyLedgerEntry>();

  constructor(inner: RunKeyLedger = new InMemoryRunKeyLedger()) {
    this.#inner = inner;
  }

  async get(key: string): Promise<RunKeyLedgerEntry | null> {
    this.events.push(`get:${key}`);
    return this.#inner.get(key);
  }

  async put(entry: RunKeyLedgerEntry): Promise<void> {
    this.events.push(`put:${entry.key}`);
    this.#entriesByKey.set(entry.key, entry);
    await this.#inner.put(entry);
  }

  async entries(): Promise<RunKeyLedgerEntry[]> {
    this.events.push("entries");
    return await this.#inner.entries();
  }

  entry(key: string): RunKeyLedgerEntry | null {
    // Last put()d shape wins for inspection.
    return this.#entriesByKey.get(key) ?? null;
  }
}
