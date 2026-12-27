# llama-server speed-ups for Qwen4-35B-A3B on Apple M5 Max (128 GB) — research report

Date: 2026-12-27. Scope: research only (nothing installed/built/changed except this file).
Evidence tags used below: **[P]** = primary (llama.cpp/ggml docs, PRs, source, Homebrew formula, or read-only
inspection of this machine); **[L]** = community lab with published methodology/logs; **[B]** = blog / hearsay;
**[I]** = my inference from the above (flagged as hypothesis where unverified).

---

## 0. TL;DR

1. The GGUF you run already contains a **built-in MTP head** (`qwen4exp.nextn_predict_layers = 1`, tensors
   `blk.40.nextn.*`), and llama.cpp `--spec-type draft-mtp` is upstream since May 2026 and is in your build. It
   is the only candidate with measured decode gains for this exact model on an M5 Max (+28–30 % at 256K ctx,
   [L]; ~2x on a slow device [P]; +54 % for a 320B MoE with built-in MTP on an M5 Ultra [B]).
2. Your current command line uses **none** of: `-fa on`, KV quantization, larger `-ub`, speculative decoding,
   unified KV. `-np 2` passed explicitly *disables* the unified-KV default (it is only auto-enabled when `-np`
   is auto, [P] v1.2.0 source).
3. Prompt eval: raise `-ub` 512 → 1024 (→ 2048) with `-fa on` (+12–18 % prefill measured on another MoE,
   [B]); the M5 lab shows strong ubatch sensitivity for this model (ub512 ≈ 1.75K tok/s vs ub128 ≈ 1.0K).
4. Building locally will give ≈ 0 % for GPU-bound inference: the Homebrew bottle already has LTO, Apple CPU
   variants, and runtime-compiled Metal shaders with the Metal 4 tensor path that M5 needs. Build from source
   only to pick up newer master features.
5. MLX-based engines (oMLX) report ~2.4–2.7x prefill and ~1.3x decode vs llama.cpp for this model on an M5
   Max [L], but with their own 4-bit quant — re-validate quality before switching (see §6).

---

## 1. Baseline facts (read-only, this machine) [P]

| Item | Value | How observed |
|---|---|---|
| llama-server | `1.2.0 (build 13368, commit 7b923e60a)`, AppleClang 21.0.0, Homebrew **bottle** (`poured_from_bottle: true`, built 2026-12-26) | `--version`, `INSTALL_RECEIPT.json` |
| ggml | `1.3.0` bottle; Metal backend is a loadable `libggml-metal.so` (GGML_BACKEND_DL), linked to Metal.framework 383.1 | `otool`, `ls Cellar/ggml` |
| Bottle build flags | `-DGGML_LTO=ON -DGGML_BLAS=ON -DGGML_BACKEND_DL=ON -DGGML_NATIVE=OFF -DGGML_CPU_ALL_VARIANTS=ON`; Apple CPU variants shipped: `apple_m1`, `apple_m2_m3`, `apple_m4` (no `apple_m5`) | Homebrew `ggml.rb`, ggml `src/CMakeLists.txt` |
| Metal shaders | embedded **source**, compiled at runtime (no `.metallib` in the Cellar); source contains `<metal_tensor>` / `mpp::tensor_ops` kernels, `GGML_METAL_DEVICE_M5_MAX`, indexer-aware FA kernel `flash_attn_ext_vec_idx` | `strings libggml-metal.so` |
| SoC / RAM | Apple M5 Max, 128 GiB (131,072 MiB); `hw.ncpu 18` (6 "Super" + 12 "Performance" per sysctl) | `sysctl` |
| Metal working set | `MTL0: Apple M5 Max (110100 MiB, 110100 MiB free)` ≈ 84 % of RAM; `iogpu.wired_limit_mb = 0` (default) | `llama-server --list-devices`, `sysctl -a \| grep iogpu` |
| OS / toolchain | macOS 27.0.1, Xcode 72, clang 21.0.5.3.3; `clang -mcpu=help` accepts `apple-m1…apple-m6` incl. **`apple-m5`** | `sw_vers`, `clang -mcpu=help` |
| **Running server (pid 88636)** | `llama-server -m …/Qwen4-35B-A3B-Q4_K_M.gguf --mmproj …/mmproj-Qwen4-35B-A3B-BF16.gguf -a qwen4-gguf -c 524288 -np 2 --jinja --host 127.0.0.1 --port 1235` | `ps` |
| Implied defaults in use | `-fa auto`, KV `f16`, `-b 2048`, `-ub 512`, `--spec-type none`, `--load-mode auto` (mmap), `--lazy-mode auto`, `--cache-ram 8192`, **`--kv-unified` OFF** (explicit `-np`), `--cache-reuse 0`, `--slot-prompt-similarity 0.10` | `--help` + v1.2.0 `server.cpp` |
| Flags that no longer exist in this build | `--defrag-thold` (removed in v1.0.0, PR #30565), `--draft-max/--draft-min` (→ `--spec-draft-n-max/-min`), `--no-mmap/--mlock` (→ `--load-mode {auto,none,mmap,mlock,mmap+mlock,dio}`) | `--help` (0 hits for "defrag"), v1.0.0 notes |

Model geometry from the GGUF header/tensor table [P]:

| Field | Value | Consequence |
|---|---|---|
| `general.architecture` | `qwen4exp` (hybrid; same family as Qwen3.8-Flash-Next, "Qwen4" = PR #33626 on top of it) | hybrid recurrent + attention → recurrent-state checkpointing matters for spec decoding |
| blocks | 41 = 40 trunk + 1 MTP block; `full_attention_interval 4` → **10 full-attention layers**, 30 Gated-DeltaNet (recurrent) layers | KV cache is small: only 10 layers carry K/V |
| attention | 16 Q heads : 2 KV heads, head_dim 256; **sparse indexer** `indexer.top_k = 2048` (4 heads, key 128) | decode attention cost is ~bounded by top-k, not by context length |
| MoE | 256 experts, top-8, expert FF 512, shared expert 512 | verification batch of K draft tokens touches the *union* of experts → spec gains are structurally smaller than for dense models |
| MTP | `nextn_predict_layers = 1`; tensors `blk.40.nextn.{eh_proj,enorm,hnorm,hc_head_*}` | `--spec-type draft-mtp` needs **no extra download** |
| PLE / "engram" | `per_layer_token_embd.weight` Q5_0 dims `[128, 160,003,584]` = **13.1 GiB**; `ple.ngram_size 3`, 16 heads | `--lazy-mode auto` leaves it on disk (lazy rows) → SSD page-faults on first touch |
| sizes | file 33.6 GiB = experts 18.65 GiB + engram 13.1 GiB + ~1.9 GiB other; quant mix Q4_K ×468, Q6_K ×85, F32 ×335, BF16 ×22 | total GPU footprint today ≈ 34 + ~11 (KV f16, 512K tokens) + compute + mmproj ≈ 50 GiB ≪ 110 GiB |
| KV bytes/token | 2 × 10 layers × 2 heads × 256 × 2 B = **20 KiB** (f16) → 524,288 tokens ≈ 10 GiB; q8_0 ≈ 5.5 GiB | KV quantization saves memory, not decode time (sparse top-k attention) |

Roofline sanity check [I]: active matrix weights per token ≈ 8/256 × 18.65 GiB + shared expert + attention/SSM +
lm_head ≈ 1.5 GB. At 68 tok/s (≈15 ms/token) that is ≈100 GB/s effective — far below the ~550 GB/s class of the
M5 Max memory bus, so **decode is overhead-bound (kernel dispatch across 41 layers / 256 experts, syncs, PLE
lookups), not bandwidth-bound**. That is why batching more tokens per target forward (speculative decoding)
buys a disproportionate gain here, and why MLX engines with fused kernels run faster at equal bandwidth.

---

## 2. Ranked candidate optimizations

Gain estimates are for *this* setup (M5 Max, 50–100K-token agent prompts, `-np 2`, ~68 tok/s decode, ~1100 tok/s
prefill). "Quality" = risk to output correctness. All speculative modes in llama.cpp verify with the target
model, so they are lossless (greedy: identical tokens; sampling: rejection sampling preserves the distribution).

| # | Optimization | Expected gain | Conf. | Exact flags / command | Version req. | Quality risk | Src |
|---|---|---|---|---|---|---|---|
| 1 | **MTP speculative decoding using the model's own head** | decode **+25–60 %** single stream (M5 Max 36 GB lab, 256K ctx: 76–79 → 99–100 tok/s with Q3_K_XL/IQ4_XS "mtp d2"; PR data ≈2x on DGX Spark, 72 % acceptance at depth 3; M5 Ultra 320B MoE: 39.7 → 61 tok/s). Prefill −5–10 % (D2H embedding transfers per ubatch) — offset with #2. Caveat: the lab's llama.cpp MTP rows use Q3_K_XL/IQ4_XS while its no-drafter rows are IQ4_NL/Q4_K_S/Q4_K_M (no same-quant on/off pair), so +28–30 % is a cross-quant comparison; concurrency scaling *with* MTP was np1 100 → np2 150 tok/s aggregate. | **High** (head is in the file; upstream tested on "Qwen3.6 35BA3B", same `qwen4exp` family) | `--spec-type draft-mtp --spec-draft-n-max 3` (try 2 and 4; depth 3 is what a community preset uses for ≥2 concurrent requests). Keep `-fa on`. Verify: server log speculative params + response `timings` draft/accepted counts. | build ≥ 2026-05-16 (PR #22673 merged); **1.2.0 OK** (`--spec-type` lists `draft-mtp`) | None (lossless). Operational risks: a May-2026 report of 2x Metal memory with MTP (early PR head, 48 GB machine — irrelevant at 128 GB); one blog could not run MTP together with `--mmproj` (b11538) while the PR says MTP is vision-compatible → test both ways; multi-sequence MTP was "not fully optimized" in May, improved Aug 2026. | P, L, B |
| 2 | **Larger physical batch (`-ub`) with explicit `-fa on`** | prefill **+12–18 %** going 512 → 1024/2048 (M3 Ultra, MiniMax-M2.1 MoE, 50K input: 593 → 663 → 702 tok/s; ≥4096 regresses). This model shows strong ubatch sensitivity (M5 lab: ub512 ≈ 1750 tok/s vs ub128 1019 vs ub64 667). Halves the per-ubatch MTP overhead (#1). Decode unchanged. | Medium-High | `-fa on -b 2048 -ub 1024`, then try `-ub 2048` (stop if no gain; do not use ≥4096). | any (FA required for quantized KV and all draft-model spec types) | None. Memory: compute buffer grows (fine at 128 GB). Always pair `-ub ≥ 1024` with `-fa on` (see §4 regression note). | B, L, I |
| 3 | **Unified KV + host-memory prompt cache (agentic KV path)** | Situational but large: each avoided 50–100K-token re-prefill saves 45–90 s at 1100 tok/s. Mechanism: idle slot KV is swapped to a RAM prompt cache and hot-swapped back by prefix similarity; upstream fixed the slow restore path specifically for `--kv-unified --cache-idle-slots --parallel 2` tool-calling workloads (PR #27991, merged 2026-08-29, in your build). | Medium | Add `--kv-unified --cache-ram 32768` (defaults `--cache-idle-slots` on, `--ctx-checkpoints 32`). Drop `--mmproj` if the harness never sends images (PR #16391 noted mtmd/prompt-cache incompatibility at the time). | ≥ 2025-10 (PR #16391); non-contiguous restore fix ≥ 2026-08-29 | None. Behaviour change: `-c 524288` becomes a shared pool instead of 2 × 262144. | P |
| 4 | **KV cache q8_0** | Memory −5 GiB (≈10 → ≈5.5 GiB at 512K tokens); decode ≈ 0 (sparse top-2048 attention reads ≤40 MiB/token); halves KV bytes moved by the #3 cache swap. | High (memory) / Low (speed) | `-fa on --cache-type-k q8_0 --cache-type-v q8_0` | any (`f8_e4m3` FP8 KV also available since v1.0.0 — newer, less field data) | Negligible (q8_0 KV is the common community setting; not validated on this model — run a spot check). | P, B |
| 5 | **Drop `--mmproj` for a text-only harness** | Frees ~1–2 GiB GPU memory and removes the mtmd interplay risks with #1/#3. Enabling factor rather than a speed-up. | Medium | remove `--mmproj …` (or `--no-mmproj` when using `-hf`) | any | None (if no image inputs are ever sent) | P, B |
| 6 | **n-gram speculative decoding (no draft model)** | Variable: 0 % on novel text, up to ~2x on rewriting/summarizing/reasoning repetition (docs: "MoEs require long drafts"; pool shared across slots). Combine with MTP: `--spec-type draft-mtp,ngram-mod`. | Low-Medium | `--spec-default` (= `ngram-mod` with `--spec-ngram-mod-n-match 24 --spec-ngram-mod-n-min 48 --spec-ngram-mod-n-max 64`) | any | None (lossless) | P |
| 7 | **Keep the 13.1 GiB engram table resident** | Hypothesis: removes SSD page-faults from PLE lookups during first prefill after idle; steady-state likely already warm via page cache. Expect small. | Low | `--lazy-mode off --load-mode mmap+mlock` (costs +13 GiB locked RAM, slower startup) | any | None | P (flag semantics), I |
| 8 | **DFlash2 draft model** (Qwen4-specific drafter exists) | M5 lab: decode 83 tok/s vs MTP 100 → *MTP wins decode*; prefill faster than MTP (no verify pass). oMLX claims DFlash beats its MTP by up to 44 % in *their* engine. Needs a conversion/download step. | Low-Medium | `--spec-type draft-dflash2 -md Qwen4-35B-A3B-DFlash2.gguf --spec-draft-n-max 7 -fa on` (drafter GGUF must be built with `convert_hf_to_gguf.py RadixArk/Qwen4-35B-A3B-Dflash2 --target-model-dir <Qwen4-35B-A3B HF dir>`) | ≥ 2026-06-28 (PR #22105); dflash2 (#27816/#30663) in 1.2.0 | None (lossless) | P, L |
| 9 | `--cache-reuse N` (KV-shift reuse of middle chunks) | Rarely triggers (one operator measured 0 % reuse over a whole run); harmless. | Low | `--cache-reuse 256` | any | Exact by construction (KV shifted with positions) | P, B |
| 10 | Metal residency keep-alive | Hypothesis: default keeps GPU memory wired 3 min after the last graph; longer agent idle gaps may pay re-wiring on the next token. | Low | `GGML_METAL_RESIDENCY_KEEP_ALIVE_S=1800` (env) | this build has the env var | None | P (default), I |
| 11 | **Build llama.cpp locally for M5** | ≈ 0 % for GPU-bound inference vs the bottle (LTO already on; Metal shaders are identical runtime-compiled source; CPU variants already include `apple_m4` with SME). Only worth it to run master (b13726 vs your b13368) for `draft-mtp-adaptive` / pending `--slot-attach`. | High (that it is ≈0) | see §5 | — | None | P |
| 12 | `iogpu.wired_limit_mb` | **Not needed**: Metal already exposes 110,100 MiB and the server uses ≈50 GiB. Raising it shrinks pageable memory that backs the lazy engram table. | High | leave default | — | stability risk if raised | P, B |
| — | Not applicable / no-op here | `--defrag-thold` (removed v1.0.0), `--swa-full` (target has no SWA layers), `--draft-max/--draft-min` (removed), `--cont-batching` (already on), `--threads`/`--cpu-mask`/`--prio` (GPU-bound; CPU only tokenizes/samples), precompiled `.metallib` (disables M5 tensor ops), PGO (no upstream support). | — | — | — | — | P |

Candidate combined command for an A/B run (change one thing at a time when measuring; do **not** benchmark while
the live harness server holds the GPU):

```bash
/opt/homebrew/bin/llama-server \
  -m /Users/huangziyu/.lmstudio/models/lmstudio-community/Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-Q4_K_M.gguf \
  -a qwen4-gguf -c 524288 -np 2 --jinja --host 127.0.0.1 --port 1236 \
  -fa on --cache-type-k q8_0 --cache-type-v q8_0 \
  -b 2048 -ub 1024 \
  --spec-type draft-mtp --spec-draft-n-max 3 \
  --kv-unified --cache-ram 32768 \
  --lazy-mode off --load-mode mmap+mlock
  # add "--mmproj <file>" only if images are actually sent to the model
```

Measurement: use `tools/server/bench/speed-bench` (SPEED-Bench, upstream's client for baseline-vs-speculative
comparison) or replay 3–5 real harness turns with `--log-file`; read `timings.prompt_per_second`,
`predicted_per_second`, and the draft/accepted counts. Acceptance rate to expect for MTP: 0.7–0.85.

---

## 3. Speculative decoding feasibility verdict for Qwen4-35B-A3B

**Verdict: feasible and worth doing now — via the model's built-in MTP head (`--spec-type draft-mtp`). DFlash also
exists in llama.cpp (it is *not* LM Studio/MLX-only), and a Qwen4-35B-A3B DFlash2 drafter exists, but measured
data puts MTP ahead for decode on Metal.**

What this build offers [P] (`llama-server --help`, `docs/speculative.md`):
`--spec-type none,draft-simple,draft-eagle3,draft-mtp,draft-dflash,draft-dspark,draft-dflash2,draft-lilicorr,
ngram-simple,ngram-map-k,ngram-map-k4v,ngram-mod,ngram-cache` (default `none`; `--spec-default` = `ngram-mod`).
Draft knobs are `--spec-draft-n-max` (default 3), `--spec-draft-n-min`, `--spec-draft-p-min`, `--spec-draft-p-split`,
`--spec-draft-sampling {greedy,probabilistic}`; the old `--draft-max/--draft-min/--draft-n/--model-draft` short
forms are gone (`--spec-draft-model` / `-md` remains). On master (Dec 2026) `--spec-type` defaults to `auto`
(built-in drafter with measured settings for qwen35-with-MTP; `draft-mtp-adaptive` added) — not in 1.2.0, so you
must pass `--spec-type` explicitly.

| Method | Draft model exists for this target? | Evidence of speed-up | Notes |
|---|---|---|---|
| `draft-mtp` | **Yes — inside your GGUF** (`blk.40.nextn.*`) | PR #22673 [P]: Qwen3.6-27B/35B-A3B, DGX Spark: 7.0 → 16–21 tok/s (depth 2–3), acceptance 72–83 %; AIME2026 score matched the reference (quality check). M5 Max 36 GB lab [L]: +28–30 % decode at 256K ctx (cross-quant: no-drafter Q4 rows 76–79 vs MTP Q3_K_XL/IQ4_XS rows 99–100), −5–10 % prefill; with MTP, np1 100 → np2 150 tok/s aggregate. M5 Ultra GLM-5.3-Flash built-in MTP [B]: +54 %. | Hybrid target: rejection rollback uses recurrent-state checkpoints (#19493/#22227) — a rejected step can cost an extra target forward, which caps the gain vs dense models. Vision: PR says compatible; one blog disagrees (b11538). |
| `draft-dflash2` | Yes — community `RadixArk/Qwen4-35B-A3B-Dflash2` (395M params, 5 layers, block 8, taps target layers [20,24,28,32,36] + target lm_head; Apache-2.0) | M5 lab [L]: works in llama.cpp (`--spec-type draft-dflash2 -md …`), decode 83 vs MTP 100 tok/s, prefill 1706 vs 1585 tok/s (32K). PR #22105 [P]: 2.2–4x on dense Qwen3.6 (DGX Spark), but on the MoE gpt-oss-20b only 0.61–1.27x because verification activates the union of experts. | Needs a GGUF built from the HF drafter with `--target-model-dir` (the `loom-fun` GGUF follows "gufo" naming conventions; `ponzles/…-DFlash2-FP4-GGUF` carries `general.architecture = dflash`, i.e. llama.cpp's layout). Drafter must match the base weights (not abliterated variants). Requires `-fa on`. |
| `draft-simple` (small Qwen) | Tokenizer-compatible small models exist (Qwen3.5/3.6-0.8B share the ~248K vocab) | PR #22673 [P]: Qwen3.5-0.8B drafting for Qwen3.6-27B: 13–27 tok/s vs 16–21 for MTP; acceptance 0.63–0.79. | Lower acceptance than MTP; same MoE union-of-experts penalty; costs a separate model + KV. Not first choice. |
| `ngram-mod` / `ngram-*` | None needed | docs [P]: variable; "MoEs require long drafts"; shared hash pool across slots. | Lossless; free to try (`--spec-default`), may stack with MTP (`draft-mtp,ngram-mod`, "experimental, suitable for non-CUDA systems"). |

Operational cautions [P/I]: keep `-np 2` but expect MTP gains to shrink at high concurrency (per-stream rates in
the lab drop to ~60–66 tok/s at conc 4); watch the first request's memory line in the log for the historical
2x-allocation report; DFlash/DFlash2/DSpark/LiliCorr all require `-fa on`.

---

## 4. Long-context prompt-eval on Metal

- **What bounds prefill here**: 1100 tok/s at 50–100K tokens. Short-prompt prefill for this model on an M5 Max is
  ~1.6–1.8K tok/s at `-ub 512` [L], so long prompts already cost ~40 % extra (indexer + attention over 50–100K).
  MLX-class engines reach 4.1–4.6K tok/s [L], and a vendor paper (BaseRT) measures 1.9–2.2x over llama.cpp on
  Qwen3-30B-A3B prefill on an M5 Pro using Metal 4 tensor kernels [P-paper, vendor] — llama.cpp's Metal prefill
  leaves 2–4x on the table on M5 even with the tensor path enabled.
- **M5-specific Metal facts [P]**: PR #27461 (merged 2026-09-01, in your build) fixed `MTLCompileOptions` defaulting
  to an older Metal language version, which had disabled the Metal 4 tensor API ("Neural Accelerators") on every
  device → "prefill runs matmuls on general-purpose shader ALUs". The same PR clears `has_tensor` when shaders come
  from a **pre-compiled metallib** — so never use `GGML_METAL_EMBED_LIBRARY=OFF` builds or `xcrun metal`-prebuilt
  libraries on M5. Your install has embedded source (runtime compile) → tensor path available. A/B with
  `GGML_METAL_TENSOR_DISABLE=1` to measure its contribution. PR #28301 (Sep 2026) skipped the empty half of the
  MoE `mul_mm_id` token tile — already in your build.
- **What helps**: (1) `-ub 1024`/`2048` with `-fa on` (§2 #2); (2) avoiding re-prefill: the LCP slot selection you
  see (`--slot-prompt-similarity`, default 0.10) picks the slot with the longest common prefix; unified KV +
  `--cache-ram` host prompt cache + `--cache-idle-slots` extend this to idle slots and non-contiguous KV (PR
  #16391, #27991) [P]; `--cache-reuse` (PR #9866) handles middle-chunk reuse via KV shifting but rarely fires [B];
  pending PR #30970 (`--slot-attach`, open as of mid-Dec 2026) would let two slots share one prefix copy [P];
  (3) keeping slots warm: Metal residency sets keep memory wired for 3 min after the last graph
  (`GGML_METAL_RESIDENCY_KEEP_ALIVE_S`) [P]; (4) MTP costs 5–10 % prefill (D2H embedding transfer per ubatch) —
  larger `-ub` reduces the number of transfers [P/I].
- **Known regressions / correctness on Metal**: int32 overflow in `kernel_mul_mm` batched offsets at deep context
  (PR #28210, closed unmerged; threshold `n_head·ubatch·n_kv ≥ 2³¹` → with 16 heads: 262K tokens at `-ub 512`,
  **65K at `-ub 2048`** if KQ is materialized). Your installed ggml 1.3.0 shaders already contain the
  `(uint64_t) im*args.ne1*args.ne0` casts [P], and `-fa on` avoids the materialized KQ entirely — keep FA on.
  Metal MUL_MAT+ADD fusion bug (#30100, "probabilities collapse toward uniform") fixed Oct 2026, in your build;
  if outputs ever look degenerate, `GGML_METAL_FUSION_DISABLE=1` is the diagnostic. Metal OOM after the
  memory-pool removal (#16646, Oct 2025) was closed fixed. `--defrag-thold` no longer exists (v1.0.0).

---

## 5. Building locally for Apple Silicon (M5 Max)

Honest expectation: **≈0 % gain for GPU-bound inference** vs the Homebrew bottle [P/I]. The bottle is built with
`GGML_LTO=ON`, `GGML_BLAS=ON` (Accelerate), `GGML_NATIVE=OFF` + `GGML_CPU_ALL_VARIANTS=ON` (variants `apple_m1`,
`apple_m2_m3`, `apple_m4` = DOTPROD+MATMUL_INT8+NOSVE+SME, runtime-dispatched), and the Metal backend as a `.so`
with embedded shader source. Metal kernels are identical whatever host compiler flags you use. `-mcpu=apple-m5`
(clang 21 accepts it; also `apple-m6`) only affects the CPU backend, which does tokenization/sampling here.
Reasons to build anyway: run master for `draft-mtp-adaptive`/auto spec defaults, `--slot-attach` when it lands,
newest Metal kernels; or `-DGGML_CPU_KLEIDIAI=ON` (Arm KleidiAI CPU microkernels, runtime-dispatched).

Recommended command (per `docs/build.md`; Metal and Accelerate are on by default on macOS):

```bash
git clone https://github.com/ggml-org/llama.cpp && cd llama.cpp
cmake -B build -DCMAKE_BUILD_TYPE=Release \
  -DGGML_METAL=ON -DGGML_METAL_EMBED_LIBRARY=ON \
  -DGGML_NATIVE=ON -DGGML_LTO=ON -DGGML_BLAS=ON \
  -DGGML_CPU_KLEIDIAI=ON -DLLAMA_CURL=ON -DLLAMA_OPENSSL=OFF \
  -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF
cmake --build build --config Release -j 18
# binaries in build/bin/ ; run on a different port than the live server when benchmarking
```

Do **not**: set `GGML_METAL_EMBED_LIBRARY=OFF` (prebuilt metallib → tensor API off on M5, §4); bother with
`-march=` (unsupported spelling on clang; `-mcpu=` is the Apple knob and `GGML_NATIVE=ON` already resolves to
`native` = apple-m5 here); expect anything from PGO (no upstream support). `iogpu.wired_limit_mb`: leave at 0.

Metal env vars present in this build [P, `strings libggml-metal.so`]: `GGML_METAL_DEVICES`, `GGML_METAL_DEVICE_<M1…M5_ULTRA>`,
`GGML_METAL_TENSOR_ENABLE/DISABLE`, `GGML_METAL_HAS_TENSOR`, `GGML_METAL_FUSION_DISABLE`, `GGML_METAL_FUSION_DEBUG`,
`GGML_METAL_GRAPH_OPTIMIZE_DISABLE`, `GGML_METAL_SHARED_BUFFERS_ENABLE/DISABLE` (on by default under unified memory),
`GGML_METAL_NO_RESIDENCY`, `GGML_METAL_RESIDENCY_KEEP_ALIVE_S` (default 180 s), `GGML_METAL_BF16_DISABLE`,
`GGML_METAL_CONCURRENCY_DISABLE`, `GGML_METAL_EMBED_LIBRARY`, `GGML_METAL_FWHT_TG_*`. All are debug/diagnostic
toggles — defaults are the fast path on M5 Max.

---

## 6. Alternative runtimes worth a head-to-head (only those with MoE/Qwen4 Apple-Silicon numbers)

| Runtime | Numbers for this model class on Apple Silicon | Verdict |
|---|---|---|
| **oMLX** (jundot/omlx, MLX-based server) | M5 Max 36 GB lab, Qwen4-35B-A3B, 256K ctx [L]: decode 105–133 tok/s vs llama.cpp 76–100; prefill 3.9–4.6K tok/s vs 1.6–1.8K (≈2.4–2.7x); MTP gain 1.17–1.18x; 256K single request verified; conc-4 aggregate 264 tok/s. v0.8.6rc1 adds DFlash for Qwen4-35B-A3B ("up to 44 % faster than Lightning MTP", vendor note). | Fastest reported option, **but** it runs its own MLX 4-bit quants (`oq4e`/`oq3e`), not your Q4_K_M GGUF → output quality must be re-validated on harness tasks. Workspace knowledge base already records the LM Studio MLX 4-bit of this model scoring 0/6 on feedback fixes and requiring DFlash (K0017/K0015). Benchmark only after a quality gate. |
| **mlx-lm** (reference MLX engine) | BaseRT paper (M5 Pro, Qwen3-30B-A3B 4-bit) [P-paper]: decode 97.7 vs llama.cpp 96.7 tok/s (parity); a community M4 Max comparison calls MLX "weak at large context" [B]; vllm-mlx reports +21–87 % throughput vs llama.cpp on M4 Max [P-paper]. | No decode advantage over llama.cpp for this MoE; not worth switching for long-context agent work. |
| **BaseRT** (basecompute/baseRT) | Vendor paper arXiv 2607.19438 [P-paper, vendor]: Metal 4 tensor kernels for M5 Neural Accelerators; Qwen3-30B-A3B: decode 105.1 vs 96.7 (llama.cpp) tok/s; prefill 1.9–2.2x vs llama.cpp on the MoE, up to 6.4x on dense models. | Promising for prefill but vendor-measured; GGUF support/quality unverified here. Watch, don't adopt yet. |
| llama.cpp Vulkan (MoltenVK/KosmicKrisp) | Same operator's registry: 55.5 tok/s @128k Vulkan vs 84.8 tok/s @256k Metal on an M5 Max 128 GB with MTP [B]. | Metal is the right backend; skip Vulkan. |

---

## 7. Sources

Primary (llama.cpp / ggml / Homebrew docs, PRs, source):
1. llama.cpp `docs/speculative.md` — https://raw.githubusercontent.com/ggml-org/llama.cpp/master/docs/speculative.md
2. PR #22105 "[Speculative decoding] feat: add DFlash support" (merged 2026-06-28) — https://github.com/ggml-org/llama.cpp/pull/22105
3. PR #22673 "llama + spec: MTP Support" (merged 2026-05-16) — https://github.com/ggml-org/llama.cpp/pull/22673
4. PR #27461 "metal: enable Metal 4.0 tensor API on M5+/A19+" (merged 2026-09-01) — https://github.com/ggml-org/llama.cpp/pull/27461
5. PR #28210 "ggml-metal: fix int32 overflow in kernel_mul_mm batched dst offsets" (closed unmerged; casts present in installed ggml 1.3.0) — https://github.com/ggml-org/llama.cpp/pull/28210
6. PR #28301 "metal: skip the empty half of the mul_mm_id token tile" — https://github.com/ggml-org/llama.cpp/pull/28301
7. PR #16391 "server : host-memory prompt caching" (`--cache-ram`, merged 2025-10-09) — https://github.com/ggml-org/llama.cpp/pull/16391
8. PR #27991 "kv cache : optimize restoring non-contiguous cells" (agentic use, merged 2026-08-29) — https://github.com/ggml-org/llama.cpp/pull/27991
9. PR #30970 "server : share prompt prefix cells between slots (--slot-attach)" (open) — https://github.com/ggml-org/llama.cpp/pull/30970
10. PR #9866 "server : reuse context chunks" (`--cache-reuse`) — https://github.com/ggml-org/llama.cpp/pull/9866
11. PR #30100 "metal : fix MUL_MAT+ADD fusion …" — https://github.com/ggml-org/llama.cpp/pull/30100
12. Issue #16646 "Metal running out of memory after PR #15966" (closed) — https://github.com/ggml-org/llama.cpp/issues/16646
13. llama.cpp v1.0.0 release notes (`--defrag-thold` removed via #30565; FP8 KV #28392) — https://newreleases.io/project/github/ggml-org/llama.cpp/release/v1.0.0
14. llama.cpp `docs/build.md` — https://github.com/ggml-org/llama.cpp/blob/master/docs/build.md
15. llama.cpp v1.2.0 `tools/server/server.cpp` (`n_parallel` auto → `n_parallel = 4`, `kv_unified = true`) — https://github.com/ggml-org/llama.cpp/blob/v1.2.0/tools/server/server.cpp
16. ggml `ggml-metal-device.m` (env vars, residency sets, shared buffers, fusion) — https://github.com/ggml-org/llama.cpp/blob/master/ggml/src/ggml-metal/ggml-metal-device.m
17. ggml v1.3.0 `src/CMakeLists.txt` (Apple CPU variants) — https://github.com/ggml-org/ggml/blob/v1.3.0/src/CMakeLists.txt
18. Homebrew `ggml.rb` (bottle flags) — https://github.com/Homebrew/homebrew-core/blob/HEAD/Formula/g/ggml.rb
19. Homebrew `llama.cpp.rb` (v1.2.0, `LLAMA_USE_SYSTEM_GGML`) — https://github.com/Homebrew/homebrew-core/blob/HEAD/Formula/l/llama.cpp.rb
20. `mw00/project-maya` QWEN4MOE_PLAN (Qwen4 runs through `qwen4exp`, PR #33626) — https://github.com/mw00/project-maya/blob/51748ca0ee993e970e7dd15f06bbac624531e102/docs/QWEN4MOE_PLAN.md
21. `Niko1221/Strata` commit note on Qwen4-35B-A3B geometry (40 trunk + in-file MTP, 30 GDN + 10 QSA) — https://github.com/Niko1221/Strata/commit/89561aaaf16b3fc9f29d998e01a1172e8dcaab12
22. HF `RadixArk/Qwen4-35B-A3B-Dflash2` (drafter weights) — https://huggingface.co/RadixArk/Qwen4-35B-A3B-Dflash2
23. HF `loom-fun/Qwen4-35B-A3B-dflash2-GGUF` — https://huggingface.co/loom-fun/Qwen4-35B-A3B-dflash2-GGUF
24. HF `ponzles/Qwen4-35B-A3B-DFlash2-FP4-GGUF` (`general.architecture = dflash`) — https://huggingface.co/ponzles/Qwen4-35B-A3B-DFlash2-FP4-GGUF
25. oMLX v0.8.6rc1 release notes (DFlash for Qwen4-35B-A3B) — https://newreleases.io/project/github/jundot/omlx/release/v0.8.6rc1
26. arXiv 2607.19438 BaseRT (vendor paper, M5 Pro) — https://arxiv.org/abs/2607.19438
27. arXiv 2601.19139 "Native LLM and MLLM Inference at Scale on Apple Silicon" (vllm-mlx vs mlx-lm vs llama.cpp, M4 Max) — https://arxiv.org/html/2601.19139v1

Community labs / blogs (treat as anecdotal until reproduced):
28. `marcelotournier/qwen4-35b-unsloth` results/256k.md (M5 Max 36 GB: llama.cpp vs oMLX, Qwen4-35B-A3B) — https://github.com/marcelotournier/qwen4-35b-unsloth/blob/main/results/256k.md
29. Qiita: batch-size sweep 128–8192 (M3 Ultra, MiniMax-M2.1, 50K input) — https://qiita.com/HikoMSP/items/485288af31ff423cef9e
30. Medium: "Tuning llama.cpp on Apple Silicon" (7-flag recipe) — https://medium.com/@michael.hannecke/tuning-llama-cpp-on-apple-silicon-843f37a6c3dc
31. jvlewis.dev: GLM-5.3-Flash on M5 Ultra, built-in MTP 39.7 → 61 tok/s (page returned 403; content from search excerpt) — https://jvlewis.dev/glm-5-3-flash-320b-on-an-m5-ultra-mac-studio-with-llama-cpp-61-tok-s-262k-context-c184f21f6286
32. Zenn: Ollama / llama.cpp / MLX runtime comparison on M4 Max, Qwen3-30B-A3B — https://zenn.dev/taka4/articles/b19efeda95b2d8
33. `sybil-solutions/local-ai-registry` PR #716 (M5 Max 128 GB recipe: 84.8 tok/s @256k Metal with MTP) — https://github.com/sybil-solutions/local-ai-registry/pull/716
34. `ivanopcode/devnote-override-macos-metal-vram-cap` (`iogpu.wired_limit_mb`) — https://github.com/ivanopcode/devnote-override-macos-metal-vram-cap
35. Tencent Cloud: Qwen4 on Apple Silicon deployment notes (PLE lazy read, q4_0 KV, MTP depth 1 on 24 GB) — https://cloud.tencent.com.cn/developer/article/2807870

Local evidence (this machine, read-only): `llama-server --version/--help/--list-devices`, `INSTALL_RECEIPT.json`,
`strings /opt/homebrew/Cellar/ggml/1.3.0/libexec/libggml-metal.so`, `ps` (pid 88636), `sysctl`, GGUF header parse of
`Qwen4-35B-A3B-Q4_K_M.gguf`.

Not verified / open questions: whether `-fa auto` resolves to *on* for this arch in the live server (no log file
was reachable — force `-fa on` and check `print_info`); whether `--mmproj` disables the host prompt cache or MTP in
1.2.0; actual MTP acceptance for this harness's outputs; whether `--slot-attach` has merged by the time you build.
