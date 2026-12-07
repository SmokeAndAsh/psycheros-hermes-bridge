// deno-lint-ignore-file require-await

/**
 * The durable run-key ledger — JSON file, written atomically (tmp + rename,
 * 0600 perms, mirroring the server's own ledger-writability discipline).
 *
 * Fail-closed rules:
 *  - a MISSING file is a fresh ledger (fine);
 *  - a CORRUPT file is never silently reset — the runtime refuses to start the
 *    ledger and reports: a reset ledger would mint new keys for work whose
 *    outcome is already unknown, which is exactly the failure the anchors forbid.
 *
 * Concurrency: single-writer per path via an O_EXCL lockfile whose FRESHNESS is
 * the liveness proof — a lockfile younger than LOCK_STALE_MS is a live holder
 * (refuse with a clear error); an older one is reclaimable (a holder died).
 * The holder pid is recorded as a diagnostic. This keeps the lock portable
 * (no /proc dependency) and race-safe within the refresh horizon.
 */

import type { RunKeyLedger, RunKeyLedgerEntry } from "../client/ledger.ts";
import { HermesApiError, HermesClientConfigError } from "../client/errors.ts";

const FILE_VERSION = 1;

/** A lockfile older than this is assumed to belong to a dead holder. */
export const LOCK_STALE_MS = 30_000;

interface LedgerFileShape {
  version: number;
  entries: Record<string, RunKeyLedgerEntry>;
}

export class FileRunKeyLedger implements RunKeyLedger {
  readonly path: string;
  #file: LedgerFileShape;
  #lockPath: string;
  #lockFd: Deno.FsFile | null = null;

  constructor(path: string) {
    this.path = path;
    this.#lockPath = `${path}.lock`;
    this.#acquireLock();
    this.#file = this.#load();
  }

  /** Advisory lock: O_EXCL lockfile whose freshness proves liveness. */
  #acquireLock(): void {
    try {
      Deno.mkdirSync(parentDir(this.path), { recursive: true });
    } catch {
      // parent exists or is not creatable — the load will surface it
    }
    while (true) {
      try {
        this.#lockFd = Deno.openSync(this.#lockPath, {
          createNew: true,
          write: true,
          mode: 0o600,
        });
        // The pid is an ownership diagnostic; freshness is the proof.
        this.#lockFd.writeSync(new TextEncoder().encode(String(Deno.pid)));
        return;
      } catch (err) {
        if (!(err instanceof Deno.errors.AlreadyExists)) {
          throw new HermesApiError({
            status: 500,
            message: `RunKeyLedger: cannot create lock ${this.#lockPath}: ${String(err)}`,
          });
        }
      }
      // lockfile exists: fresh = live holder; stale = a dead holder's remnant.
      let ageMs: number;
      try {
        const stat = Deno.statSync(this.#lockPath);
        ageMs = Date.now() - (stat.mtime?.getTime() ?? 0);
      } catch {
        ageMs = Number.POSITIVE_INFINITY; // unreadable remnant: reclaim
      }
      if (ageMs < LOCK_STALE_MS) {
        let holderPid = 0;
        try {
          holderPid = parseInt(
            new TextDecoder().decode(Deno.readFileSync(this.#lockPath)).trim(),
            10,
          );
        } catch {
          holderPid = 0;
        }
        throw new HermesClientConfigError(
          `RunKeyLedger: ${this.path} is locked by a live process` +
            (holderPid > 0 ? ` (pid ${holderPid})` : ""),
        );
      }
      try {
        Deno.removeSync(this.#lockPath);
      } catch {
        // vanished already; loop will retry
      }
    }
  }

  #load(): LedgerFileShape {
    let bytes: Uint8Array;
    try {
      bytes = Deno.readFileSync(this.path);
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) {
        return { version: FILE_VERSION, entries: {} };
      }
      throw new HermesApiError({
        status: 500,
        message: `RunKeyLedger: cannot read ${this.path}: ${String(err)}`,
      });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new HermesApiError({
        status: 500,
        code: "ledger_corrupt",
        message: `RunKeyLedger: ${this.path} is corrupt — refusing to start (a reset would mint ` +
          `new keys for work of unknown outcome; move the file aside and investigate)`,
      });
    }
    const shape = parsed as LedgerFileShape;
    if (typeof shape !== "object" || shape === null || typeof shape.entries !== "object") {
      throw new HermesApiError({
        status: 500,
        code: "ledger_corrupt",
        message: `RunKeyLedger: ${this.path} is not a ledger file — refusing to start`,
      });
    }
    return { version: shape.version ?? 0, entries: shape.entries ?? {} };
  }

  async get(key: string): Promise<RunKeyLedgerEntry | null> {
    return this.#file.entries[key] ?? null;
  }

  async put(entry: RunKeyLedgerEntry): Promise<void> {
    const previous = this.#file.entries[entry.key];
    // Last put()d shape wins, except createdAt which is the key's birthday.
    this.#file.entries[entry.key] = {
      ...entry,
      createdAt: entry.createdAt ?? previous?.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.#flush();
  }

  /** Persist atomically: write tmp (0600), then rename over the target — a crash
   * between the two leaves the previous ledger intact. */
  #flush(): void {
    const tmpPath = `${this.path}.tmp`;
    const payload = JSON.stringify(this.#file, null, 2) + "\n";
    let fd: Deno.FsFile;
    try {
      fd = Deno.openSync(tmpPath, { create: true, write: true, truncate: true, mode: 0o600 });
    } catch (err) {
      throw new HermesApiError({
        status: 500,
        message: `RunKeyLedger: cannot write ${tmpPath}: ${String(err)}`,
      });
    }
    try {
      fd.writeSync(new TextEncoder().encode(payload));
    } finally {
      fd.close();
    }
    Deno.renameSync(tmpPath, this.path);
  }

  get size(): number {
    return Object.keys(this.#file.entries).length;
  }

  entries(): Promise<RunKeyLedgerEntry[]> {
    return Promise.resolve(Object.values(this.#file.entries));
  }

  [Symbol.dispose](): void {
    if (this.#lockFd !== null) {
      this.#lockFd.close();
      this.#lockFd = null;
      try {
        Deno.removeSync(this.#lockPath);
      } catch {
        // lock already gone
      }
    }
  }
}

function parentDir(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "." : path.slice(0, idx);
}
