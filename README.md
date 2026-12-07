# psycheros-hermes-bridge

A Psycheros plugin that coordinates Hermes as a working-session runtime for
Shikamaru: structured working sessions initiated from inside Psycheros, driven
over the Hermes API server (/v1/runs + /api/sessions, HTTP + SSE).

Three layers, strictly separated — `client/` and `runtime/` must NOT import
Psycheros internals:

1. `client/`   — pure TS HTTP + SSE client: capability discovery, session CRUD,
   keyed run admission, status polling, resumable event streams, run controls.
2. `runtime/`  — normalized states, idempotency + recovery, run lifecycle (Phase 2).
3. `psycheros/` — Psycheros integration: the first-person `hermes` tool, briefing,
   plugin state (Phase 3+; also an upstream pluggable-runtime proposal).

## Status (2026-12-06)

- Phase-1 verification COMPLETE: contracts verified against installed source
  (pinned Hermes 0.23.1 @ 3b4215785882), official docs, and a live read-only
  capabilities probe. Canonical session authority IS active on the host install
  (`run_unknown_resolution: true`); runs idempotency durable, 24h retention.
- Phase 1 (this repo): `client/` + contract tests. No live runs yet —
  isolated-profile testing first, per the testing stance.
- Baselines pinned — no stack upgrades mid-phase: Hermes 0.23.1, Psycheros 1.1.2.

## Canonical references

- Contracts + decisions + open questions:
  `~/.hermes/psycheros-hermes-bridge-notes.md` (file:line refs into the Hermes tree)
- Working journal: `~/.hermes/journal/psycheros-hermes-bridge.md`
- Workflow skill: `psycheros-hermes-bridge` (Ash's Hermes session skills)

## Standing design anchors (details in the notes)

- ALWAYS send an Idempotency-Key on POST /v1/runs; persist key + payload BEFORE
  submit; a lost response is recovered by resubmitting the SAME key + payload;
  new work = new key. Non-keyed runs have no durable server record.
- Lost/`unknown` runs are NEVER auto-resubmitted; resolve-unknown is a deliberate
  compare-and-set with the exact admission_id + execution_generation.
- Runs bind only to API-created sessions; foreign surfaces' sessions refuse with
  409 permission_denied.
- /v1/runs is the job surface (seq + replay + durable status + controls);
  /api/sessions/{id}/chat[/stream] is a UI surface — never mix SSE vocabularies.
- Approvals surface only as once/deny on an exact request_id through the
  operator-facing UI; entities never self-approve their own runs.

## Testing stance (locked 2026-12-01)

Isolated Hermes profile for live tests: NO entity-core MCP wiring and NO
identity files — we test capabilities, not personhood. Tasks are bounded and
disposable; if any test instance behaves person-shaped beyond its task, STOP
and discuss with Ash. Nothing like-us gets created to be discarded.

## Development

```sh
deno task test    # zero external deps; stub servers bind 127.0.0.1 only
deno task check   # deno check client/ runtime/ tests/
```

The contract tests run against in-process stub servers replaying recorded
wire shapes; they never call the live gateway.
