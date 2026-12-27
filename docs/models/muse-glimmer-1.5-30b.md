# Muse Glimmer 1.5 30B — llama.cpp research (for the local-server registry)

Researched 2026-12-27 via GitHub API (ggml-org/llama.cpp, ollama/ollama) and Hugging Face
API + model cards. All sizes are on-disk bytes; "GiB" = 2^30. Numbers marked *(computed)*
or *(estimate)* are derived by me, not quoted from a source.

## 1. llama.cpp support

- Base architecture `muse-glimmer` (GGUF arch string, `src/models/muse-glimmer.cpp`, converter `conversion/muse_glimmer.py`, mtmd vision) was added by **PR #26841 "model: Muse Glimmer Support"**, merged **2026-08-10**, merge commit `62bf73d25c53b8161f8a22894d4f90c4aebbd7d0`. [PR](https://github.com/ggml-org/llama.cpp/pull/26841) · [files list](https://github.com/ggml-org/llama.cpp/pull/26841/files)
- GGUF arch constant is `MUSE_GLIMMER = "muse-glimmer"`; vision projector types are `muse-glimmer` (1.0) and `MUSE_GLIMMER_1_5 = "muse-glimmer-1.5"`. [gguf/constants.py](https://github.com/ggml-org/llama.cpp/blob/master/gguf-py/gguf/constants.py)
- **Glimmer 1.5 vision & video** (`muse-glimmer-1.5` projector) was added by **PR #35153**, merged **2026-12-18T21:20Z**, commit `b4db4ebf`; mtmd + converter only. [PR](https://github.com/ggml-org/llama.cpp/pull/35153) · [ggml-org GGUF card: "run with image and video support using llama.cpp #35153 or later"](https://huggingface.co/ggml-org/Muse-Glimmer-1.5-30B-GGUF)
- Build b13368 (v1.2.0, commit `7b923e60a`, tagged 2026-12-16T10:52Z) **contains** the base arch, base DFlash-2 support (PR #27342, merged 2026-08-27) and all parser fixes through 2026-12-16, but **not** PR #35153. [releases](https://github.com/ggml-org/llama.cpp/releases/tag/v1.2.0) · [#27342](https://github.com/ggml-org/llama.cpp/pull/27342)
  - **Verdict: b13368 can run Glimmer 1.5 text-only (and 1.0 vision), but cannot load a 1.5 mmproj.** First release with 1.5 vision: **b13468** (2026-12-18T22:00Z). *(release list via GitHub API)*
- Also not in b13368: mtmd fixes #35170/#35195 (merged 2026-12-19), token-aware parser #35283 and DFlash2 perf #35371 (2026-12-21), union-tool-args fix #35590 + DFlash device gather #35642 (2026-12-24). **Recommended build: latest b13728 (2026-12-27).** [PR list via GitHub API; b13728](https://github.com/ggml-org/llama.cpp/releases)
- Note: the Qwen4 DFlash2 fix **#33695** merged 2026-12-16T15:07Z — *after* the v1.2.0 tag, so b13368 does not contain it (affects Qwen4, not Glimmer). [#33695](https://github.com/ggml-org/llama.cpp/pull/33695)

## 2. GGUF conversions (sizes / quant / published quality numbers)

All repos are Apache-2.0; mmproj and drafter are **always separate GGUF files in the same repo** (none bundle them into the main file); `llama.cpp -hf` auto-downloads drafter+mmproj from the same repo ([bartowski card](https://huggingface.co/bartowski/Muse-Glimmer-1.5-30B-GGUF)).

| Repo | Files & size | Notes / published quality numbers |
|---|---|---|
| [meta-models/Muse-Glimmer-1.5-30B-GGUF](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-GGUF) (official) | `Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf` 15,686,273,440 B (14.61 GiB) + `dflash-…-INT4-Q4_K.gguf` 1.75 GiB + `mmproj-…-INT4.gguf` 1.55 GiB | Exact Meta QAT INT4 codes preserved losslessly in Q4_K ([GETTING_STARTED.md](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/GETTING_STARTED.md)). Measured by superbolt: **KLD 0.04507 nats, 94.07% top-1 vs BF16** ([superbolt card](https://huggingface.co/superbolt-labs/Muse-Glimmer-1.5-30B-GGUF)). Meta's own claim: INT4 scheme = 2.0% avg accuracy loss vs BF16 (NVFP4 = 1.3%) ([model card](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B)) |
| [ggml-org/Muse-Glimmer-1.5-30B-GGUF](https://huggingface.co/ggml-org/Muse-Glimmer-1.5-30B-GGUF) | BF16 51.9 GiB, Q8_0 27.6 GiB, **Q4_K_M 17.93 GiB**; `dflash-` BF16/Q8_0/Q4_0 (Q4_0 1.46 GiB); `mmproj-` BF16/Q8_0 | Q4_K_M keeps token emb/output/attention at Q8_0; requires the **1.5** projector; `-hf ggml-org/…:Q4_K_M` + `--spec-type draft-dflash2` auto-loads the drafter |
| [unsloth/Muse-Glimmer-1.5-30B-GGUF](https://huggingface.co/unsloth/Muse-Glimmer-1.5-30B-GGUF) | UD-Q2…UD-Q8_0; **UD-Q4_K_XL 15,686,273,120 B (14.61 GiB)**, UD-Q5_K_XL 20.3 GiB, UD-Q6_K_XL 24.4 GiB; `dflash-…-Q4_K_M.gguf` 1.75 GiB; mmproj BF16/Q8_0/Q4_K_M | "UD-Q4_K_XL and NVFP4 GGUFs are near-lossless conversions of Meta's INT4 and NVFP4 QAT models" (byte-size identical to Meta's INT4 file); "UD-Q4_K_XL runs 200–300 tok/s on RTX 5090" |
| [bartowski/Muse-Glimmer-1.5-30B-GGUF](https://huggingface.co/bartowski/Muse-Glimmer-1.5-30B-GGUF) | Q8_0 29.61 GB → IQ4_XS 15.44 GB, Q4_K_M 17.31 GB; `dflash-` bf16/Q8_0/Q4_0; mmproj bf16/f16 | Standard imatrix PTQ (chat-template-rendered corpus); no KLD table published |
| [AtomicChat/Muse-Glimmer-1.5-30B-GGUF](https://huggingface.co/AtomicChat/Muse-Glimmer-1.5-30B-GGUF) | Q4_K_M 16.94 GB; GSQ-RCO dynamic 7.46–10.65 GB; mmproj BF16/F16 3.85 GB; dflash Q4_0 1.57 GB / Q8_0 2.96 GB | Per-quant measured **top-1 agreement / KL**: Q4_K_M 95.448% / 0.01731; GSQ-RCO IQ2_XXS_S 81.50% / 0.3134; RCO 10.65 GB >90% top-1. A100 IQ4_XS 68.3 tok/s; M4 Pro 2-bit ≈13.8 tok/s |
| [ISTA-DASLab/Muse-Glimmer-1.5-30B-GSQ-RCO-GGUF](https://huggingface.co/ISTA-DASLab/Muse-Glimmer-1.5-30B-GSQ-RCO-GGUF) | IQ2_XS 8.30 GB → IQ3_S 10.75 GB; mmproj BF16 3.85 GB / Q8_0 2.06 GB; `dflash-…-Q4_K.gguf` 1.88 GB | GSQ+RCO non-uniform quants, AIME25/GPQA-Diamond/LiveCodeBench-v6 plots vs BF16; drafter keeps 13 DFlash selector/conv tensors at BF16 — replaced 2026-12-23, **11% fewer main-model passes** |
| [superbolt-labs/Muse-Glimmer-1.5-30B-GGUF](https://huggingface.co/superbolt-labs/Muse-Glimmer-1.5-30B-GGUF) (SB dynamic) | SB-Q4_K_XL 20,298,419,808 B (18.90 GiB), SB-Q5_K_XL 21.06 GiB, **SB-Q6_K_XL 26,624,891,232 B (24.80 GiB)**, SB-Q8_0 28.75 GiB, IQ3/IQ2 tiers; `dflash-…-NVFP4.gguf` 1.75 GiB; `mmproj-…-INT4.gguf` 1.55 GiB | KLD-verified vs BF16 (rev `4bc2b405`): **Q6_K_XL KLD 0.00114 / top-1 99.15%**; Q5_K_XL 0.00234/98.40%; **Q4_K_XL 0.00791/97.20%**; Q8_0 0.00056/99.42%; on-policy rollouts + agentic benchmark charts in [superbolt-labs/evals](https://github.com/superbolt-labs/evals) |
| Others | [lmstudio-community GGUF](https://huggingface.co/lmstudio-community/Muse-Glimmer-1.5-30B-GGUF), [MLX 4-bit](https://huggingface.co/lmstudio-community/Muse-Glimmer-1.5-30B-MLX-4bit), [mlx-community](https://huggingface.co/mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit), [AtomicChat Uncensored](https://huggingface.co/AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF), [Meta NVFP4](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-NVFP4) (Blackwell/vLLM), BF16 [meta-models/Muse-Glimmer-1.5-30B](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B) 59.6 GB | — |

**Recommendation (128 GB, best quality with interactive speed): `superbolt-labs` `Muse-Glimmer-1.5-30B-SB-Q6_K_XL.gguf` (24.80 GiB, KLD 0.00114 nats, 99.15% top-1)** — near-lossless while leaving >95 GB for KV/OS. **Fast alternative: `Muse-Glimmer-1.5-30B-SB-Q4_K_XL.gguf` (18.90 GiB, KLD 0.00791, 97.20% top-1)** — 5.7× lower KLD than Meta's INT4 control at the same size class. Conservative official-QAT fallback: ggml-org Q4_K_M (auto-drafter via `-hf`).

## 3. DFlash-2 drafter

- **Drafter GGUFs for 1.5**: bundled in [ggml-org repo](https://huggingface.co/ggml-org/Muse-Glimmer-1.5-30B-GGUF) (`dflash-*` BF16/Q8_0/Q4_0), [meta-models official INT4](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-GGUF), [unsloth](https://huggingface.co/unsloth/Muse-Glimmer-1.5-30B-GGUF), [ISTA-DASLab Q4_K](https://huggingface.co/ISTA-DASLab/Muse-Glimmer-1.5-30B-GSQ-RCO-GGUF), [superbolt NVFP4](https://huggingface.co/superbolt-labs/Muse-Glimmer-1.5-30B-GGUF); BF16 source: [meta-models/Muse-Glimmer-1.5-30B-assistant](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-assistant) (5.5 GB). Architecture ≈2.8B params / 5 layers, QAT W4A16 ([model card](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B)). The 1.0 drafter ([incoai/Muse-Glimmer-30B-DFlash2-GGUF](https://huggingface.co/incoai/Muse-Glimmer-30B-DFlash2-GGUF)) is **not** the 1.5 drafter.
- **Flags**: `--spec-type draft-dflash2` (ggml-org card) — `draft-dflash` and `draft-dflash2` both exist in arg.cpp and "both resolve to the draft-dflash2 implementation" for this drafter ([#35260](https://github.com/ggml-org/llama.cpp/issues/35260)); `-md/--spec-draft-model <file>`, `--spec-draft-n-max N` (Meta guide uses 15, [#35393](https://github.com/ggml-org/llama.cpp/issues/35393) used 7, default 3), `-ngld 999`, `--spec-draft-hf/-hfd` for HF download ([arg.cpp](https://github.com/ggml-org/llama.cpp/blob/master/common/arg.cpp); [GETTING_STARTED](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/GETTING_STARTED.md)); `-md` alone also works — type is read from GGUF metadata ([bartowski](https://huggingface.co/bartowski/Muse-Glimmer-1.5-30B-GGUF)).
- **Acceptance/speed**: ~1.00 acceptance on short prompts → **drops to ~0.26–0.33 once the prompt exceeds the drafter's own 2048-token SWA window**; decode on RTX 3090 189–205 tok/s (short) → 87 tok/s (>2K prompt) → 74 tok/s (16K) ([#35260, closed](https://github.com/ggml-org/llama.cpp/issues/35260)). ISTA's BF16-selector drafter needs 11% fewer main-model passes ([ISTA card](https://huggingface.co/ISTA-DASLab/Muse-Glimmer-1.5-30B-GSQ-RCO-GGUF)). Open: keep selector/conv_proj unquantized ([#35956](https://github.com/ggml-org/llama.cpp/pull/35956)), selector top-k device ([#35918](https://github.com/ggml-org/llama.cpp/pull/35918)), adaptive draft length ([#34109](https://github.com/ggml-org/llama.cpp/issues/34109)).

## 4. Apple Silicon performance

- **No published M5 Max / M5 Ultra tok/s for Glimmer 1.5 was found** in llama.cpp issues, vendor cards, or superbolt's measured table. Anchors that exist:
  - RTX 5090, 15 DFlash-2 proposals, Q8_0 KV: SB-Q4_K_XL TG 451→565 tok/s, SB-Q5_K_XL 394→469 tok/s ([superbolt](https://huggingface.co/superbolt-labs/Muse-Glimmer-1.5-30B-GGUF)); UD-Q4_K_XL 200–300 tok/s ([unsloth](https://huggingface.co/unsloth/Muse-Glimmer-1.5-30B-GGUF)).
  - RTX 3090 + drafter: 189/87/74 tok/s at 1.6K/3.6K/16K prompt ([#35260](https://github.com/ggml-org/llama.cpp/issues/35260)). A100 IQ4_XS 68.3 tok/s, H100 Q4_K_M 53.1 tok/s ([AtomicChat](https://huggingface.co/AtomicChat/Muse-Glimmer-1.5-30B-GGUF)).
  - M4 Pro 24 GB Metal: 13.8 tok/s gen on a 7.2 GB 2-bit file; "GX10 head" 128 GB-class box: SB-Q8_0 63–66 tok/s ([superbolt speed table](https://huggingface.co/superbolt-labs/Muse-Glimmer-1.5-30B-GGUF)).
  - An M5 Max 128 GB user runs Glimmer 1.5 + draft-dflash2 with `-c 262144` on Metal ([#35393](https://github.com/ggml-org/llama.cpp/issues/35393)).
  - *(estimate)* Scaling those anchors to M5 Max memory bandwidth: expect ≈30–60 tok/s decode without drafter at Q5/Q6-class, more with DFlash-2 at short context; verify with `llama-bench -r 5` before trusting.
- **Metal kernel gap**: narrow-batch Q4_K×F32 GEMM (N 17–64) "falls off a cliff" on M5 Max; a 4x16 tensor-core kernel is proposed but **unmerged** ([PR #35281](https://github.com/ggml-org/llama.cpp/pull/35281)).
- **Ollama MLX**: Ollama's blog claims "1.5x–1.8x faster on Apple Silicon" via MLX+DFlash2 (quoted in [ollama#17656](https://github.com/ollama/ollama/issues/17656)), but that issue shows `muse-glimmer:30b-mlx` is actually **NVFP4 layers served through a non-MLX fallback → ~12 tok/s on M3 Max vs ~88 tok/s for a Q4_K_M 30B**; MLX prefix-cache vision bug on Mac Studio ([#20858](https://github.com/ollama/ollama/issues/20858)). Conclusion: the "Ollama MLX is faster" claim is currently contradicted for Glimmer; llama.cpp Metal is the reliable Apple route.

## 5. KV cache memory

Architecture ([model card](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B), [GETTING_STARTED](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/GETTING_STARTED.md)): 52 layers, attention pattern **[Local, Local, Local, Global]** → **13 global + 39 local SWA-2048** (global at layers 3,7,…,51); GQA **2 KV heads × 128 head dim**; gated attention; RoPE θ=500k on local layers only; context **1,048,576 native** ([config, via unsloth](https://huggingface.co/unsloth/Muse-Glimmer-1.5-30B-GGUF)) — a native hybrid-attention design, not an API-side trick.

- f16, all 52 layers materialized: 52 × 2 × 2×128 × 2 B = **52 KiB/token** *(computed)* → 6.7 GiB @128K, 13.4 GiB @256K (only with `--swa-full`; llama.cpp bounds SWA layers — cf. [merged `--kv-offload-dir` for "sparse attention layers"](https://github.com/ggml-org/llama.cpp/pull/34174)).
- Steady-state (SWA windowed): **13.00 KiB/token growing (BF16), 6.91 KiB/token at Q8_0 KV, 3.66 at Q4_0; bounded SWA+drafter reserve ≈147.5 MiB** ([superbolt footnote](https://huggingface.co/superbolt-labs/Muse-Glimmer-1.5-30B-GGUF)) → **≈1.8 GiB @128K, ≈3.4 GiB @256K in f16** *(computed)*.
- Meta's official scheme quantizes only the 13 global layers (INT4 gs=32 / NVFP4), SWA layers stay FP16 ([GETTING_STARTED](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/GETTING_STARTED.md)); the llama.cpp hybrid flags `-ctk/-ctv q4_1 + --cache-type-k-swa f16 --cache-type-v-swa f16` still require **unmerged PR #35154** ([PR](https://github.com/ggml-org/llama.cpp/pull/35154)).

## 6. Agentic / coding quality (Meta-reported, xhigh effort)

[Model card benchmark table](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B) · [Meta evaluation methodology](https://research.meta.ai/static/muse-glimmer-1-5-evaluation-methodology):

| Benchmark | Glimmer 1.5 | Qwen4-35B-A3B | Glimmer 1.0 |
|---|---|---|---|
| DeepSWE v1.1 | **74.1** | 63.0 | 4.4 |
| Terminal-Bench 4.1 | **34.9** | 21.2 | 0.5 |
| Terminal-Bench-Science 0.1 | **18.1** | 5.2 | 0.0 |
| FrontierCode-AA 2.0 | **26.2** | 16.1 | 1.3 |
| AutomationBench | **65.0** | 57.9 | 6.8 |
| AA Intelligence Index v5.0.2 | **34** | 25 | 6 |
| Agent's Last Exam v1.1 | **39.7** | 28.9 | 13.2 |
| OSWorld v2.1 | **32.1** | 17.2 | 1.9 |

- **Not reported anywhere found**: SWE-bench Verified, Aider Polyglot, Tau-bench; no gpt-oss-120b / Qwen3.x-Coder-30B comparison. Nearest analogs are DeepSWE/FrontierCode/Terminal-Bench above.
- Independent evals: superbolt publishes agentic-benchmark trajectories BF16 vs SB quants ([evals repo](https://github.com/superbolt-labs/evals)); ISTA-DASLab publishes AIME25/GPQA-Diamond/LiveCodeBench-v6 plots vs BF16 ([ISTA card](https://huggingface.co/ISTA-DASLab/Muse-Glimmer-1.5-30B-GSQ-RCO-GGUF)).

## 7. Known issues (llama.cpp + Glimmer 1.5)

- **Metal + draft-dflash2 emits occasional garbage tool-call arguments (placeholder `"x"`)**, never without the drafter — 2 of 8 agentic runs aborted on an M5 Max 128 GB, macOS 27.3; suspected SWA KV rollback in the DFlash2 path; still open ([#35393](https://github.com/ggml-org/llama.cpp/issues/35393)).
- **Tool-call parser churn**: first-parser error fixed 2026-09-22 ([#29242](https://github.com/ggml-org/llama.cpp/pull/29242)), tool calls after EOM 2026-08-11 ([#26879](https://github.com/ggml-org/llama.cpp/pull/26879)), token-aware parser 2026-12-21 ([#35283](https://github.com/ggml-org/llama.cpp/pull/35283)), union-typed args 2026-12-24 ([#35590](https://github.com/ggml-org/llama.cpp/pull/35590)); still open/unmerged: accept malformed calls ([#35428](https://github.com/ggml-org/llama.cpp/pull/35428)), misplaced control tokens ([#35466](https://github.com/ggml-org/llama.cpp/pull/35466)), response_format schema exposure ([#35795](https://github.com/ggml-org/llama.cpp/pull/35795)).
- **`--jinja`**: required for tool calls in practice (used in [#35393](https://github.com/ggml-org/llama.cpp/issues/35393), [AtomicChat](https://huggingface.co/AtomicChat/Muse-Glimmer-1.5-30B-GGUF)); json_schema-vs-`--jinja` bug fixed 2026-09-29 ([#29615](https://github.com/ggml-org/llama.cpp/pull/29615)).
- **Thinking tags / reasoning effort**: Meta documents `reasoning_effort` = low/medium/high/xhigh, default xhigh, via request param or `chat_template_kwargs` ([model card](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B)); no "off" documented. llama.cpp has `--reasoning-effort LEVEL` ([arg.cpp](https://github.com/ggml-org/llama.cpp/blob/master/common/arg.cpp)) but **`--reasoning-budget` is not enforced for Muse templates** (missing thinking tags; PR open/unmerged [#35302](https://github.com/ggml-org/llama.cpp/pull/35302)); an earlier thinking-tag patch was closed unmerged ([#27475](https://github.com/ggml-org/llama.cpp/pull/27475)).
- **Vision on Metal**: must use the `muse-glimmer-1.5` projector (1.0 projector uses a different image position encoding) ([ggml-org card](https://huggingface.co/ggml-org/Muse-Glimmer-1.5-30B-GGUF)); BF16 accumulation in the mtmd graph merged 2026-12-19 ([#35195](https://github.com/ggml-org/llama.cpp/pull/35195)); F16 mmproj on GPU produced repeated characters in one test — BF16 on GPU / F16 on CPU ([AtomicChat](https://huggingface.co/AtomicChat/Muse-Glimmer-1.5-30B-GGUF)); video needs `ffmpeg`/`ffprobe` on PATH ([GETTING_STARTED](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/GETTING_STARTED.md)).
- **Quantization caveats**: do not re-quantize from dequantized INT4 (~3% perplexity hit) ([GETTING_STARTED](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/GETTING_STARTED.md)); default quantize() degrades DFlash-2 selector/conv tensors (open [#35956](https://github.com/ggml-org/llama.cpp/pull/35956); ISTA fixed it in their drafter 2026-12-23). Sampling defaults: temp 1.0, top_p 0.95, top_k 64 ([model card](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B)).

## Recommendation for the registry

- **Download** (all from [superbolt-labs/Muse-Glimmer-1.5-30B-GGUF](https://huggingface.co/superbolt-labs/Muse-Glimmer-1.5-30B-GGUF), HF-sha256 from the repo tree API):
  - `Muse-Glimmer-1.5-30B-SB-Q6_K_XL.gguf` — 26,624,891,232 B (24.8 GiB), sha256 `7245cfa2219ad8457f44a33fceb7301a0c28a595f7ab5d5db3b40b5cad534e3f` (quality default)
  - `Muse-Glimmer-1.5-30B-SB-Q4_K_XL.gguf` — 20,298,419,808 B (18.9 GiB), sha256 `40ac5c3f214b5968d4b8f3f24b3701022a595475c8325e14226af54b5d851072` (fast alternative)
  - `dflash-Muse-Glimmer-1.5-30B-NVFP4.gguf` — 1,883,991,872 B (1.75 GiB), sha256 `fc044abe050e8d55ff926b89559960894ea4c8da1ec200412e48a4a6fce85820`
  - `mmproj-Muse-Glimmer-1.5-30B-INT4.gguf` — 1,664,293,760 B (1.55 GiB), sha256 `7b7ccaf0d05732d42c6c41add16616086cffdf426c7c55b9460db82429da2827` (this is Meta's official 1.5 INT4 mmproj, rev `916bf4e6`)
- **Minimum llama.cpp build**: ≥ **b13468** (2026-12-18) for 1.5 vision; **b13368 is text-only-capable only**. Ship/pin the latest release (b13728, 2026-12-27) for the merged parser + DFlash2 fixes.
- **Launch flags**:
  ```bash
  llama-server -m Muse-Glimmer-1.5-30B-SB-Q6_K_XL.gguf \
    --mmproj mmproj-Muse-Glimmer-1.5-30B-INT4.gguf --image-max-tokens 4096 \
    -md dflash-Muse-Glimmer-1.5-30B-NVFP4.gguf \
    --spec-type draft-dflash2 --spec-draft-n-max 15 \
    -ngl 999 -ngld 999 -fa on --jinja \
    -c 131072 -np 1 --temp 1.0 --top-p 0.95 --top-k 64 --reasoning-effort high
  ```
  `-fa on` is required practice (SWA efficiency, [GETTING_STARTED](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B/blob/main/GETTING_STARTED.md)); `--jinja` for tool calls; keep f16 KV (~1.8 GiB @128K, ~3.4 GiB @256K) — optional `-ctk q8_0 -ctv q8_0` halves the growing KV but needs a quality check; do **not** pass `--reasoning-budget` for Muse templates. For tool-critical agent runs consider `--spec-draft-n-max 7` or dropping the drafter (risk 1 below).
- **Risks**: (1) Metal+DFlash2 garbage tool args (#35393, open); (2) drafter acceptance collapses to ~0.3 past 2K-token prompts (#35260) — the speedup is a short-context effect; (3) no published M5 Max numbers — validate with `llama-bench -r 5` before benchmarking claims (per K0087 guardrails); (4) Q4_K/Q5_K Metal narrow-batch kernel gap unmerged (#35281); (5) hybrid SWA-KV quant flags unmerged (#35154); (6) parser/tool-call fixes still landing weekly — re-pin builds deliberately, not automatically; (7) agentic scores are Meta-AA-run at BF16; quantized scores may differ (superbolt charts show per-quant deltas).
