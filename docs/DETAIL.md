# llama-srvd — design in detail

This is the architecture document: what each piece guarantees, why the boundaries are where
they are, and what the benchmark loop has measured so far. Operational how-to lives in the
README; the loop contract for agents in AGENTS.md; the plan in ROADMAP-zh-TW.md.

## 1. Process model

```
launchd gui/<uid>/local.llama-srvd   KeepAlive, RunAtLoad        node srvd/srvd.mjs
├── public server   127.0.0.1:1235   srvd/router.mjs   HTTP reverse proxy + model routing
├── control server  127.0.0.1:1237   srvd/srvd.mjs     status / lifecycle / config / flags
└── workers (one per registry model) child llama-server on 127.0.0.1:<assigned port>
```

* **Why HTTP and not the old raw TCP pipe?** Routing needs the `model` field of the JSON body.
  The router buffers POST bodies (limit `BODY_LIMIT_MB`), extracts `model`, then pipes the request
  and the response — SSE streams pass through chunk by chunk (tested: three chunks arriving
  over ≥ 80 ms arrive as three reads). Requests that carry no model (GET `/props`, `/slots`,
  non-JSON bodies) go to the `?model=` alias or the registry default.
* **Why one process per model?** llama-server serves exactly one model; isolation gives each
  model its own flags, drafter, runtime binary, KV cache and log; a crash is one worker.
* **Ports** are assigned deterministically from `UPSTREAM_PORT` in registry order, skipping the
  public and control ports. Logs: `~/Library/Logs/llama-srvd/{daemon,server-<alias>}.log`.

## 2. Registry (`srvd/registry.mjs`, `srvd/toml.mjs`)

A dependency-free TOML-subset parser (tables, dotted headers, strings, ints, floats, bools,
arrays, inline tables; multi-line strings / dates / arrays-of-tables are hard errors with
file:line). `loadRegistry()` validates every block: a bad entry is **kept** with `.invalid`
reasons — `/v1/models` hides it, a request for it gets `500 model_invalid` quoting the reason,
`llama-srvd doctor` lists it — so a typo is visible instead of silently removing a model.

Schema (all keys in `config/registry.toml`): `name path mmproj sha256 runtime ctx parallel flags
class idle_min min_free_gb draft{type,path,n_max,p_min} enabled meta{…} aliases`.

Runtimes: `kind = "brew"` resolves `$SRVD_LLAMA_SERVER_BIN || /opt/homebrew/bin/llama-server`;
`kind = "path"` is an explicit binary (the pinned source build). `min_build` is enforced by
running `--version` once per binary (cached): a model that needs a newer llama.cpp fails loudly
(`requires >= 13468`) instead of loading with collapsed acceptance or a broken template.

Integrity: `sha256` is verified with a streaming hash before the first load of a session (cached
by path+size+mtime); mismatch → `model_checksum_mismatch`, no load.

Editing: `setModelFlagsText()` rewrites `flags = [...]` inside the named `[models.<alias>]` block
only (or inserts it under the header). The daemon is the single writer of production flags.

Legacy: without a registry file the daemon synthesises a one-model registry from the old
`MODEL/MMPROJ/ALIAS/CTX/PARALLEL/EXTRA_FLAGS` keys, so a pre-registry install keeps serving.

## 3. Lifecycle and guarantees (`srvd/srvd.mjs`)

| Guarantee | Mechanism |
|---|---|
| background life | launchd `KeepAlive`; `SIGTERM` stops every worker before exit (tested) |
| on-demand cold start | `ensureLoaded()`; the router holds the request while the worker loads; `coldStartSec` recorded (3 s warm page cache, ~6 s cold, `COLD_START_TIMEOUT_SEC` cap) |
| idle RAM release | per worker: `idle_min = -1` → `IDLE_MIN` (30) or `IDLE_MIN_PRESSURED` (5) when free memory < `MEM_FREE_PRESSURED_PCT` (25 %, sampled with `memory_pressure -Q`); `idle_min = 0` → never (sidecars); skipped while `inFlight > 0` or pinned |
| residency | `MAX_RESIDENT_PRIMARY` (1): loading a primary evicts the least-recently-active **idle** primary; if all are busy, wait up to `EVICT_WAIT_SEC` then `409 server_busy` naming them. Sidecars (`class = "sidecar"`) are exempt |
| manual stop | `POST /stop` → `hold = true`, all workers stopped; the router answers `503 server_stopped` without waking anything; `POST /start` clears it |
| preflight | file exists → runtime `min_build` → sha256 → `min_free_gb` (free = memFreePct × total) → residency; each failure is a typed error with an HTTP status (500/429/409) |
| reload | `POST /reload` re-reads both files, rebuilds workers (keeping running children), restarts the models that were loaded, **awaits** them, then answers with the new status |
| flags | `POST /flags {model, flags}` backs up the registry, rewrites the block, reloads — the path `bench promote` takes |

Daemon state = `ready` if any worker is ready, else `loading`, `stopping`, `unloaded`. `/status`
keeps the pre-registry top-level shape (state, pid, rssMB, tg, pp, …) describing the **active**
worker (last used loaded model, else default) so the menu bar and older clients keep working,
and adds `workers{alias: …}`, `models[]`, `runtimes{}`, `registryWarnings[]`, `schemaVersion: 1`.

## 4. Control surfaces

* **Control API** (`:1237`, [openapi.yaml](openapi.yaml)): `GET /status[?model=] /models /events /health`,
  `POST /start /stop /wake /load /unload /pin /reload /flags /config`.
* **Public port extras** (`:1235`): `GET /health` (daemon + per-model state, never wakes) and
  `GET /v1/models` synthesised from the registry with `x_state`, `x_class`, `x_ctx`, `x_name`.
* **CLI** `bin/llama-srvd` (node): the same calls, human tables, `--json`, plus `doctor` (node,
  daemon, launchd agent, config files, every model file/mmproj/draft, every runtime's version and
  min_build, CLI symlink) and `runtime` (resolved binaries + versions).
* **MCP** `bin/mcp-server.mjs`: JSON-RPC 2.0 over stdio, 13 tools, annotations
  (`readOnlyHint` / `destructiveHint`). `llama_bench` runs `bench.mjs` as a child process — its
  description states the bench window rule.
* **DSH plugin** `plugin/`: `llama_server` tool, `/llama-server` command, Fetch routes
  `/api/llama-server.status` (status+events+ledger) and `/api/llama-server.control`; browser half
  = panel (status cards for the active model, a **Models** tab with per-row Load/Unload, events,
  ledger), sidebar entry, footer pill.
* **Menu bar** `bar/main.swift`: unchanged contract (top-level status fields).

## 5. The gated loop (`bench/bench.mjs`)

Layers: T0 micro (`llama-bench`, cross-check only) · **T1 synthetic** (tg256, tg32k = decode at
~32K depth, pp8k, pp32k, reuseMs = prompt-eval time of a cached prefix, par2 = two parallel
streams) · **T3 quality** (30 exact-answer tasks, a 50-item repetition probe) · T4 canary
(tg256 ×3 + reuse ×3 against the baseline; regression if tg256 < −5 % or reuse > +50 %).

Fairness: **sustained steady state** — the GPU throttles ~15 % after ~2 min of load (measured: 100 -> ~85 tok/s
from 114 s, recovering after 150 s idle), so the bench pre-heats with 1024-token generations until the decode
rate plateaus (`isSteady`: ≥ 150 s and the last three within ±3 %) and gate/verify refuse a steady-vs-cold pair;
production daemon held (everything unloaded) for the run; deterministic seeded prompts;
temperature 0, thinking off; warm-up (128 tokens + 2K prefill — the first rep after load is ~25 %
slow); medians of **≥ 3 reps on both sides** (`MIN_REPS`; fewer is `INVALID` — not a verdict,
never ledgered); two independent runs with `--confirm` for promotion; the whole run happens behind
`bench/when-quiet.sh` (no `docker run`, OrbStack < 60 % CPU, load < 4, no download, three checks a
minute apart) because a busy desktop moves tok/s by more than the guards allow. The run itself also
samples the load every 2 s (docker run, download, OrbStack ≥ 60 % CPU, other processes' CPU ≥ 400 %, WindowServer
≥ 50 %; the bench server itself is excluded — its threads push the load average to ~4.2 on their own): busy reps are dropped
from the median and recorded in `load.perRep`; fewer than `MIN_REPS` clean reps makes the run `INVALID`.

Verdict (`gate()`, pure, unit-tested): PASS = goal ≥ +5 % **and** all guards (other speed metrics
≥ −2 %, reuse ≤ +10 %, quality ≥ baseline − tol, repetition dup ≤ baseline + 1); FAIL = a guard
violated; NEUTRAL = nothing violated, goal not reached. `promote` refuses anything but PASS and
refuses candidates that used `--extra` (those change structure — drafter/mmproj — and belong in
the registry after the same evidence).

The baseline is measured too: `verify-baseline` re-runs the baseline's exact config (flags, ctx,
np, draft, mmproj, reps — whatever the registry says today) and reports `CONSISTENT` or `DRIFT`
when any metric leaves ±8 % (reuse ±15 %, RSS ±5 %, quality −1 task) *in either direction* — a
baseline that is too slow flatters candidates, one that is too fast buries them; `--update`
re-records. `compare a b` puts any two results side by side (B+ / B− per metric, 2 % dead band):
for cross-model questions (qwen4 vs glimmer) it is a table, not a verdict.

Canary: `canary --schedule` installs the launchd job `local.llama-canary` (04:30); the canary
skips itself while any model has requests in flight or served one in the last 10 minutes, and a
`REGRESSION` becomes a row in `runs.tsv` plus `status.canary` (the daemon reads the tail of
`canary.tsv`), which the menu bar shows as ⚠️ for 48 h.

Ledger: `ledger/runs.tsv` (one row per candidate incl. NEUTRAL/FAIL so noise cannot bury or
promote an idea twice), `ledger/runs/*.json` (raw), `ledger/baseline/<alias>@<runtime>.json`,
`ledger/verify/*.json`, `ledger/canary.tsv`.

### Results so far (M5 Max 128 GB, Qwen4-35B-A3B Q4_K_M, llama.cpp 1.2.0 b13368)

> 2026-12-27 corrections to the early ledger: every pre-steady-state row mixes thermal states (the GPU
> throttles ~15 % after ~2 min; see §5), and the `no-mmproj` row is **invalid** — `parseOpts` lower-cased
> option keys, so `--no-mmproj` was ignored and that candidate ran *with* the mmproj (L026; fixed, tested).
> The steady-state baseline is the reference now: tg256 85.9 / pp32k 1370 / reuse 437 ms (verified CONSISTENT).

| candidate | verdict | evidence |
|---|---|---|
| `-fa on` | **PROMOTED** | tg256 70.4 → 82.1 (+16.5 %), pp +4 %, guards green; llama-bench +13 % at 262K depth |
| MTP `--spec-type draft-mtp` (depth 2/3/4, +ngram-mod) | FAIL | draft acceptance 20–40 %, mean len 1.8 → decode −15…20 % |
| `-b 2048 -ub 1024` | FAIL | pp32k +1 %, reuse +91 % (re-evaluates 1037 vs 525 tokens) |
| `--kv-unified --cache-ram 32768` | NEUTRAL* | nothing moved (*ledgered as FAIL by the old gate — fixed, see lessons L003) |
| drop `--mmproj` | FAIL | RSS identical (34,604 MB; lazily resident) |
| KV q8_0 | FAIL | 51 ± 7 vs 57 ± 1 t/s at depth |

Facts that shape the next round: decode falls with real KV depth (77.6 / 67.7 / 50.2 t/s at
0 / 64K / 262K) — agent sessions at 50–100K context decode ~60 t/s; single-shot timings drift
±8 % while OrbStack / other sessions run; Homebrew bottle ≈ local build for GPU-bound inference
(LTO/Accelerate/Metal 4 already in). Next candidates and why: [ROADMAP-zh-TW.md §2](ROADMAP-zh-TW.md).

## 6. What is deliberately not here

* No multi-tenant auth, TLS or remote bind — everything listens on 127.0.0.1.
* No KV-cache parking across sessions (WarmCtx-style) yet; `PARALLEL` slots per model only.
* No quality benchmark beyond the 30-task probe; a real agent-task set (tool-call JSON validity,
  code edits judged by tests) is planned in the roadmap §5.1 T3.
