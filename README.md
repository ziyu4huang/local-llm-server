# local-llm-server

**An agent-native local LLM server for Apple Silicon (and any box llama.cpp runs on).**
A launchd-supervised llama.cpp fleet behind one OpenAI-compatible port: a model registry decides
what can run, requests route by their `model` field, models load on demand and give their memory
back when idle. You control it from the macOS menu bar, the DSH sidebar, a CLI, or MCP — and it
tunes itself through a gated benchmark loop that only promotes changes proven better than the
ledgered baseline.

```
DSH / agents / curl ──► :1235  router (srvd/router.mjs)      ──► :1236  llama-server  qwen4-gguf   (primary)
                                 │ model = "qwen4-gguf"         ──► :1238  llama-server  glimmer-15  (primary, evicts the idle one)
                                 │ model = "bge-m3"             ──► :1239  llama-server  bge-m3      (sidecar, never evicted)
menu bar · DSH plugin · CLI · MCP ──► :1237  control API (status/models/load/unload/pin/config/reload/flags/events)
```

## Why

* **Memory is the scarce resource.** A 35B MoE at Q4 is 37 GB resident. With idle unload (30 min,
  5 min under memory pressure), on-demand cold start (3 s warm / ~6 s cold) and manual stop, the
  model is there when a local agent needs it and gone when the GPU is needed elsewhere.
* **Models change; the plumbing shouldn't.** Adding Glimmer 1.5 or an embedding sidecar is a
  `[models.<alias>]` block in `registry.toml` — ports, routing, `/v1/models`, DSH providers and the
  UI all follow.
* **Speed claims need gates.** Flag candidates, runtime upgrades and quant changes are benchmarked
  against a ledgered baseline with guards on speed, cache reuse, quality and repetition; the
  production flags change only through `bench promote` (PASS required). A daily canary catches
  regressions from `brew upgrade`, macOS updates or thermal drift.
* **Agents should be able to operate it.** Every control is an HTTP call, an MCP tool and a CLI
  command; `AGENTS.md` is the loop contract any harness can read; the ledger is machine-readable.

## Quick start (macOS, Apple Silicon)

```bash
git clone https://github.com/ziyu4huang/local-llm-server.git && cd local-llm-server
brew install node llama.cpp                      # or: bin/bootstrap.sh --runtime (source build of the pinned commit)
bin/bootstrap.sh --selftest                      # launchd agent + CLI + config; one real request if weights are present
llama-srvd models                                # registry with live state
```

Put weights under `~/Models/local-llm-server/<model>/` (never in the repo), point the registry at
them, then `llama-srvd load <alias>` or just send a request. Default config ships with
`qwen4-gguf` (Qwen4-35B-A3B Q4_K_M, the model this server was built around) and disabled entries for
Muse Glimmer 1.5 30B and a bge-m3 embedding sidecar.

Point any OpenAI-compatible client at `http://127.0.0.1:1235/v1` and name the alias as `model`.

## Using it

| Surface | What |
|---|---|
| **Menu bar** 🧠 | state, RAM, tok/s; Load / Stop & release / Keep loaded / Wake automatically / idle timeout / Reload / logs / copy status JSON (`bin/build-bar.sh`) |
| **CLI** `llama-srvd` | `status` `models` `start` `stop` `wake` `load` `unload` `pin` `config` `reload` `flags` `events` `log` `runtime` `doctor` |
| **DSH plugin** `plugin/` | sidebar panel with the model registry (per-model load/unload, live RAM/tok-s, idle policy, events, ledger), footer status pill, agent tool `llama_server`, `/llama-server` command |
| **MCP** `node bin/mcp-server.mjs` | tools `llama_status` `llama_models` `llama_load` `llama_unload` `llama_start` `llama_stop` `llama_pin` `llama_config` `llama_reload` `llama_events` `llama_ledger` `llama_runtime` `llama_bench` |
| **HTTP** | control API on `:1237` ([docs/openapi.yaml](docs/openapi.yaml)); public `:1235` serves `/v1/*` (llama-server), plus `GET /health` and a registry-synthesised `GET /v1/models` |

### DSH plugin

Link `plugin/` into your DSH profile and add one provider per registry model, all pointing at the
same base URL — the alias travels in the request:

```yaml
providers:
  llamacpp:
    displayName: local llm server · qwen4-gguf
    api: openai-completions
    baseURL: http://127.0.0.1:1235/v1
    defaultContextWindow: 262144
    defaultMaxTokens: 16384
    reasoning: off
    models:
      - id: qwen4-gguf          # = registry alias
```

`models[].id` is what DSH sends as `model`, so a second entry (`glimmer-15-30b`) is all it takes to
expose another model. Install the bundle with DSH's plugin manager (`install_bundle <repo>/plugin`,
then `set_plugin include:llama-server`) — see `plugin/cordis.patch.yml`.

## Configuration

* `~/.config/llama-srvd/registry.toml` — models and runtimes ([config/registry.toml](config/registry.toml) is the documented default).
  Keys: `path`, `mmproj`, `sha256`, `runtime`, `ctx`, `parallel`, `flags`, `class` (`primary` | `sidecar`),
  `idle_min` (`-1` daemon default, `0` never), `min_free_gb`, `draft` (`mtp` / `dflash2` / …), `enabled`, `meta`.
  `sha256` is verified the first time a model loads after a daemon start (36 GB ≈ 19 s, then cached) —
  a mismatch refuses the load instead of serving the wrong weights.
* `~/.config/llama-srvd/server.conf` — ports, idle policy (`IDLE_MIN`, `IDLE_MIN_PRESSURED`,
  `MEM_FREE_PRESSURED_PCT`), residency (`MAX_RESIDENT_PRIMARY`, `EVICT_WAIT_SEC`), `PRELOAD`, limits.
* `runtime/llama.cpp.pin` + `bin/llama-runtime install` — a source-built llama.cpp for models newer
  than the last Homebrew release (the `pinned` runtime enforces `min_build`).

Both files are re-read by `llama-srvd reload`; a model's `flags` are written only by `llama-srvd flags`
(which is what `bench promote` calls).

## The tuning loop

```bash
bench/when-quiet.sh node bench/bench.mjs baseline prod --reps 5   # only on a quiet machine; once per model@runtime (ledger/baseline/<alias>@<runtime>.json)
bench/when-quiet.sh node bench/bench.mjs verify-baseline          # re-measure the baseline's exact config: CONSISTENT, or DRIFT (re-record)
node bench/bench.mjs run my-candidate --flags "--jinja -fa on -ub 512" --goal tg256
node bench/bench.mjs gate ledger/runs/<ts>-my-candidate.json --confirm ledger/runs/<ts2>-my-candidate.json
node bench/bench.mjs promote ledger/runs/<ts>-my-candidate.json --confirm ledger/runs/<ts2>-….json   # PASS only
node bench/bench.mjs compare qwen4-gguf@brew glimmer-15-30b@brew [--md]   # side by side, B+ / B− per metric (a table, not a verdict)
node bench/bench.mjs canary                   # ~2 min: tg256 + cache reuse vs baseline -> ledger/canary.tsv (+ a REGRESSION row in runs.tsv)
node bench/bench.mjs canary --schedule        # daily launchd job local.llama-canary at 04:30; skips itself while the daemon is busy
```

Rules (`bench/gate`): goal metric ≥ +5 %, every other speed metric ≥ −2 %, cache reuse ≤ +10 %,
quality probe not below baseline, repetition not worse, **≥ 3 reps on both sides** (fewer is
`INVALID`, never a verdict) — and a second independent run must pass too when given. The daemon is
held (all models unloaded) for the duration (released in a `finally`); nothing else touches the GPU.
Results: [ledger/runs.tsv](ledger/runs.tsv). Research and verdicts so far: [docs/DETAIL.md](docs/DETAIL.md),
[docs/research-speedups.md](docs/research-speedups.md), [docs/models/](docs/models/).
Reps measured under load (sampled every 2 s during the run) are dropped from the median; fewer than 3 clean reps is `INVALID`.
Everything is measured in the GPU's **sustained steady state** (pre-heat until decode plateaus — the GPU throttles ~15 %
after ~2 min of load, so a hot candidate vs a cold baseline file is not a comparison); `--no-steady` measures cold on purpose.
The baseline itself is re-checked with `verify-baseline` (drift in either direction → re-record); the
daily canary surfaces a silent slowdown as a ⚠️ in the menu bar (48 h) and a `REGRESSION` ledger row.

Current production baseline (M5 Max 128 GB, Qwen4-35B-A3B Q4_K_M, llama.cpp 1.2.0 b13368, `--jinja -fa on`):
tg256 **82.1 t/s**, tg32k 75.7 t/s, pp32k 1341 t/s, reuse 456 ms, quality 28/30, RSS 49.9 GB.
Decode falls with real KV depth (77 → 50 t/s from 0 → 262K ctx): shorter agent contexts beat any flag.

## Repository

```
srvd/        daemon: conf.mjs (settings) · toml.mjs + registry.mjs (models) · router.mjs (public port) · srvd.mjs
plugin/      DSH plugin (host + browser halves, cordis patch, locale)
bench/       bench.mjs — run / baseline / verify-baseline / compare / gate / promote / canary (--schedule) / ledger · when-quiet.sh
bin/         bootstrap.sh · install.sh · llama-srvd (CLI) · llama-runtime · mcp-server.mjs · build-bar.sh
bar/         llama-bar (Swift/AppKit menu bar app)
config/      server.conf.default · registry.toml · launchd plist template
runtime/     llama.cpp.pin
ledger/      runs.tsv (every candidate) · runs/*.json · baseline/*.json · canary.tsv
docs/        DETAIL.md (architecture) · ROADMAP-zh-TW.md (plan) · pitfalls.md · lessons.tsv · openapi.yaml · models/ · research
tests/       node:test suite with a fake llama-server (no weights needed) — `npm test`
```

Read [AGENTS.md](AGENTS.md) before changing anything: it is the loop contract (what agents may
edit, how a candidate becomes production, where every lesson is recorded).

## Status

Working, in daily use: daemon + routing + registry, menu bar, DSH plugin (v0.2.0, `models`/`load`/`unload`),
CLI, MCP server, bench gate + verify-baseline + compare + daily canary, 52 tests, CI. Models: qwen4-gguf (default) and
Muse Glimmer 1.5 30B (second opinion; text-only on the Homebrew runtime, thinks by default). **EDA-agent A/B on 8
taskpacks: qwen4 4/8 vs Glimmer 4/8** — equal correctness and wall time, Glimmer 4× fewer steps/tokens, qwen4 4× faster
per token ([docs/bench/eda-agent-ab.md](docs/bench/eda-agent-ab.md)). Plan and open items: [docs/ROADMAP-zh-TW.md](docs/ROADMAP-zh-TW.md).
