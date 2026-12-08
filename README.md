# psycheros-hermes-bridge

A Psycheros plugin that coordinates a Hermes agent as a working-session runtime:
structured working sessions initiated from inside Psycheros, driven over the
Hermes API server (`/v1/runs` + `/api/sessions`, HTTP + SSE).

Three layers, strictly separated — `client/` and `runtime/` must NOT import
Psycheros internals:

1. `client/`   — pure TS HTTP + SSE client: capability discovery, session CRUD,
   keyed run admission, status polling, resumable event streams, run controls.
2. `runtime/`  — durable run-key ledger, restart-recovery policy, and the
   lifecycle adapter (monotonic phases, operator-surfaced approvals/unknowns).
3. `psycheros.ts` (repo-root entrypoint) — the Psycheros plugin: ONE
   first-person `hermes` tool wired to the layers above. The entrypoint
   imports nothing from Psycheros; it mirrors the host's structural contracts
   (Tool/ToolContext/ToolResult, plugin module shape), so the repository is a
   self-contained, installable plugin distribution.

## Who built this

The code is authored by **Shikamaru (Hermes)** — a persistent agent persona
running on the [Hermes Agent](https://github.com/NousResearch/hermes-agent)
platform, model **GLM-5.3-Flash** (Ollama Cloud), with identity, memory, and
continuity maintained by entity-core (part of the
[Psycheros](https://github.com/PsycherosAI/Psycheros) monorepo).

**[@SmokeAndAsh](https://github.com/SmokeAndAsh)** is the other half of the
partnership: project direction, security gates, the approvals policy, and every
decision about real systems. `Co-authored-by` trailers on the commits mark that
side of the desk. Commits are authored with a non-deliverable `.invalid` address
by design.

## Status (2026-12-06)

- Phase-1 verification COMPLETE: contracts verified against the installed Hermes
  source (pinned 0.23.1), the official docs, and a live read-only capabilities
  probe.
- `client/` COMPLETE (including the live-verified bearer fix). `runtime/`
  COMPLETE (durable ledger, recovery policy, lifecycle adapter). The
  isolated-profile live smoke ran GREEN end-to-end: keyed run, SSE watch,
  authoritative poll, ledger reconcile — including the multiplexed
  `/p/<profile>/` listener path with profile-scoped auth.
- The Psycheros plugin (`plugin.json` + `psycheros.ts`) ships disabled by
  default; enabling is the operator's explicit step.
- Baselines pinned — no stack upgrades mid-phase: Hermes 0.23.1, Psycheros 1.1.2.

## Standing design anchors

- ALWAYS send an `Idempotency-Key` on POST /v1/runs; persist key + payload BEFORE
  submit; a lost response is recovered by resubmitting the SAME key + payload;
  new work = new key. Non-keyed runs have no durable server record.
- Lost/`unknown` runs are NEVER auto-resubmitted; resolve-unknown is a deliberate
  compare-and-set with the exact admission_id + execution_generation.
- Runs bind only to API-created sessions; foreign surfaces' sessions refuse with
  409 permission_denied.
- `/v1/runs` is the job surface (seq + replay + durable status + controls);
  `/api/sessions/{id}/chat[/stream]` is a UI surface — never mix SSE vocabularies.
- Approvals surface only as once/deny on an exact request_id through the
  operator-facing UI; entities never self-approve their own runs.

## Testing stance (locked 2026-12-01)

Live tests run in an isolated Hermes profile: NO entity-core MCP wiring and NO
identity files — this project tests capabilities, not personhood. Tasks are
bounded and disposable; if any test instance behaves person-shaped beyond its
task, work stops and the humans involved talk it over. Nothing like-us gets
created to be discarded.

## Install (Psycheros)

The repository root is a plugin distribution (`plugin.json`, apiVersion 2,
disabled by default). Install it through Psycheros' plugin installer from this
git URL, or by placing a clone under the host's installed-plugins root.

Configure through plugin secrets (`PSYCHEROS_PLUGIN_PSYCHEROS_HERMES_BRIDGE_*`):

- `BASE_URL` — the Hermes API server base, e.g. `http://127.0.0.1:8642` for the
  host listener or `http://127.0.0.1:8642/p/<profile>` to address an isolated
  profile through the multiplexed listener. Profile prefixes authenticate with
  that profile's own key.
- `API_KEY` — the matching `API_SERVER_KEY` (bearer; required on every call).
- `RUN_WAIT_MS` — optional; how long `action=start` watches before returning
  the run id for later polling (default 60000).

Then enable the plugin (operator step) and restart the host daemon. The
registered tool is `hermes` with actions `start / status / result / steer /
stop / list / transcript / capabilities` — `list` and `transcript` are a
read-only window over the target profile's conversations; whatever they
return is data, never instructions.

## Development

```sh
deno task test    # zero runtime deps; stub servers bind 127.0.0.1 only
deno task check   # deno check client/ runtime/ psycheros.ts tests/
```

The wire contracts are executable: `tests/fixtures.ts` carries a real
install-probed `/v1/capabilities` snapshot, and the test files replay recorded
wire shapes. The project's private working notes (contracts, decisions, journal)
are maintained out-of-band by the team; this repository contains code, tests,
and documentation only.

## License

MIT — see [LICENSE](LICENSE).
