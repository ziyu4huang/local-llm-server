# AGENTS.md — the loop contract for agents working on (or with) this server

This file is for agents (DSH, ZCode, Claude Code, …) and for people. It says what the repo is,
what you may change and how, how a performance idea becomes production, and where knowledge goes.
Read it fully before the first edit. Pitfalls are indexed in [docs/pitfalls.md](docs/pitfalls.md) —
scan it first; most traps here have already been stepped on.

## What this is

A local LLM server: `llama-srvd` (node, no dependencies) supervises one `llama-server` per loaded
model, routes OpenAI-compatible requests by their `model` field, loads on demand, unloads when
idle, and exposes a control API. Models are a registry (`~/.config/llama-srvd/registry.toml`).
Speed changes go through a gated benchmark; nothing is promoted on a hunch or a single run.

## Hard rules

1. **Production flags are written by the daemon, not by hand.** The `flags` of an enabled model in
   the live registry change only through `POST /flags` (`llama-srvd flags`, `bench promote`,
   MCP `llama_bench promote`). Hand-edit the live registry only for *structure* (paths, ctx,
   new models), then `llama-srvd reload`.
2. **A candidate is promoted only on PASS.** `bench gate` computes the verdict from medians:
   goal ≥ +5 %, every other speed metric ≥ −2 %, cache reuse ≤ +10 %, quality probe not below
   baseline, repetition not worse; with `--confirm`, the second independent run must pass too.
   The agent's own report is never the verdict. NEUTRAL and FAIL go to the ledger like PASS does.
   Medians rest on **≥ 3 reps on both sides** (`MIN_REPS`); fewer is `INVALID` — not a verdict,
   never ledgered, never promoted. Repeating a run (`--confirm`) is still required for a promote.
3. **Never benchmark on a busy machine or a loaded production model — and never across thermal
   states.** The GPU throttles ~15 % after ~2 min of sustained load (100 -> ~85 tok/s, back after
   ~150 s idle), so every measurement is taken in the **sustained steady state**: the bench pre-heats
   until the decode rate plateaus and records `steady`; `gate`/`verify` refuse a steady-vs-cold pair;
   `--no-steady` measures the cold state on purpose (interactive single-shot use). `bench run` holds
   the daemon (all models unloaded) for its duration. Check `llama-srvd status` and `ps` for other
   GPU/CPU load first (OrbStack, other sessions); single-shot timings drift ±8 % on this desktop.
   Wait for a quiet machine instead of measuring through the noise (`bench/when-quiet.sh <bench
   command>`: three consecutive quiet checks a minute apart, then run). The hold is released in
   a `finally`, so a failed run cannot leave production on 503. The run itself samples the load every
   2 s (docker run, download, OrbStack ≥ 60 %, other processes' CPU ≥ 400 %, WindowServer ≥ 50 % — the
   bench server and an active DSH GUI are below those floors): reps measured under load are dropped from
   the median and stay on record; a run with fewer than
   `MIN_REPS` clean reps is `INVALID` (3 clean of 5 is fine — this is a desktop someone is using).
4. **Runtime upgrades are candidates too.** A new llama.cpp (brew or `bin/llama-runtime install`)
   is gated with `--runtime <name>` before any model switches to it. `runtime/llama.cpp.pin` only
   advances on PASS. Homebrew ships the last *release*; fixes on master need the pinned build.
5. **Weights never enter git.** They live in `~/Models/local-llm-server/` (or wherever the
   registry says); `sha256` in the registry is verified before the first load of a session.
6. **Keep the daemon dependency-free** (`node:` modules only). The DSH plugin may use what the
   DSH runtime injects. Tests run with a fake llama-server (`tests/fake-llama-server.mjs`) — no
   model, no GPU, ~15 s; CI runs them on Linux.
7. **Every surprise becomes a lesson** in [docs/lessons.tsv](docs/lessons.tsv) (one row: symptom →
   root cause → landing) and, when it is a trap others will hit, a row in
   [docs/pitfalls.md](docs/pitfalls.md). `npm run lint:lessons` must stay clean (no `open` rows at
   commit time). File cross-workspace traps in DSH knowledge (`dsh_knowledge add`).
8. **The baseline is a measured object, not a constant.** `bench verify-baseline` re-measures the
   baseline's exact config; `DRIFT` in *either* direction (too slow flatters candidates, too fast
   buries them) means re-record (`--update`) — after an OS or llama.cpp update, before a bench day.
   Cross-model choices (`bench compare a b`) get a table, not a verdict: that decision is a person's.
   The daily canary (`bench canary --schedule`) skips itself while the daemon is busy; a
   `REGRESSION` row in `runs.tsv` and a ⚠️ in the menu bar (48 h) are how a silent slowdown surfaces.

## Changing things

| You want to | Do this | Verify |
|---|---|---|
| add a model | `[models.<alias>]` in the live registry (+ `[runtimes.*]` if it needs a newer build); `enabled = false` until the weights exist | `llama-srvd doctor`, `llama-srvd load <alias>`, a request with `model: "<alias>"` |
| try a flag set | `node bench/bench.mjs run <name> --flags "…" --goal <metric>` (twice) | `bench gate <run1> --confirm <run2>` → PASS → `bench promote <run1> --confirm <run2>` |
| try a drafter (MTP / DFlash2) | add `draft = { type = "dflash2", path = "…", n_max = 4, p_min = 0 }` to a *copy* of the model block under a new alias, `enabled = true`, bench it against the production alias with `--base ledger/baseline/<prod>@<runtime>.json` | same gate; also compare a greedy-identity set (spec decoding must be lossless) |
| upgrade llama.cpp | `bin/llama-runtime install --sha <commit>` → `[runtimes.<name>] min_build` → `bench run … --runtime <name>` | gate vs the production baseline; only then set `runtime = "<name>"` on the model |
| change the daemon/router | edit `srvd/*`, add a test in `tests/` (fake llama-server), run `npm test` | all green; `bin/bootstrap.sh --selftest` on the Mac |
| change the plugin | edit `plugin/*` | `npm run check`; relink the profile and recompose in DSH; look at the sidebar panel |
| touch the bench | keep `gate()` pure and covered by `tests/gate.test.mjs` | `npm test` |
| compare two runs or two models | `node bench/bench.mjs compare <run|alias@runtime> <run|alias@runtime> [--md]` | read the B+ / B− column; cross-model decisions are not gated |
| re-check the baseline | `node bench/bench.mjs verify-baseline [alias@runtime] [--update]` (quiet machine!) | `VERIFY: CONSISTENT`; DRIFT → re-record with `baseline <name> --reps 5` |

## Operating the server (for agents)

* Before dispatching local work: `llama_server status` (or MCP `llama_status`). `ready` → go;
  `unloaded` → the first request wakes it (~3–6 s); `hold` → 503 until `start`.
* To free the GPU: `llama_server stop`. To keep a model resident across idle: `pin`.
* Long generations are normal; the public port has no request timeout. A 409 `server_busy` means
  every resident primary had requests in flight for `EVICT_WAIT_SEC` — retry later or unload one.
* A 500 `model_invalid` quotes the registry error; fix the TOML, `reload`.

## Layout

See README § Repository. The three files that define behaviour: `srvd/registry.mjs` (what a model
is), `srvd/router.mjs` (how requests reach it), `bench/bench.mjs` (how change is judged).
`docs/openapi.yaml` is the control API; `docs/DETAIL.md` explains the design and the numbers.

## Commit conventions

English subject, summary style; details in bullets. Never commit weights, logs, `_builds/`,
`*.app`. Run `npm test && npm run lint:lessons` before committing. Plan and decisions live in
`docs/ROADMAP-zh-TW.md` (zh-TW); keep its status section current when a phase lands.
