#!/usr/bin/env node
// bench.mjs — fair, regression-protected A/B benchmark for the local llm server.
//
//   node bench.mjs run <name> [--model <alias>] [--runtime <name>] [--flags "<flags>"] [--extra "<args>"] [--reasoning-effort low|medium|high|xhigh] [--no-steady]
//                              [--no-draft] [--no-mmproj] [--ctx N] [--np N] [--reps 2] [--port 2246] [--goal tg256|pp32k|tg32k|reuse|rss]
//   node bench.mjs gate <run.json> [--base <baseline.json>] [--confirm <run2.json>] [--min-gain 0.05] [--max-regress 0.02] [--quality-tol 0]
//   node bench.mjs promote <run.json> [--confirm <run2.json>]        # gate -> POST /flags -> ledger -> advance baseline
//   node bench.mjs baseline <name> [...]                              # run, then record it as the baseline for model@runtime
//   node bench.mjs verify-baseline [<alias>@<runtime>] [--update] [--tol 0.08]   # re-measure the baseline's exact config; CONSISTENT or DRIFT
//   node bench.mjs compare <a> <b> [--md]                             # side by side: run.json | baseline path | <alias>@<runtime>
//   node bench.mjs canary [--model <alias>]                           # ~2 min regression check against the baseline (ledger/canary.tsv)
//   node bench.mjs canary --schedule [--hour 4 --minute 30] | --unschedule   # the daily launchd job (local.llama-canary)
//   node bench.mjs ledger [--md]
//
// Fairness contract (what makes two runs comparable):
//   * the production daemon is put on hold (all models unloaded) for the duration, so the bench
//     owns the GPU and RAM; it is released (HOLD=false) afterwards
//   * identical model file, deterministic seeded prompts (per metric + rep), temperature 0, thinking off
//   * measured in the GPU's SUSTAINED steady state (pre-heat until the decode rate plateaus; the GPU
//     throttles ~15 % after ~2 min of load, so a cold baseline vs a hot candidate is not a comparison);
//     --no-steady measures the cold state on purpose, and gate/verify refuse mixed states
//   * one warm-up request per instance, `--reps` repetitions per metric (default 3, the minimum
//     for a verdict: fewer reps is INVALID, never PASS/NEUTRAL/FAIL — K0087), medians are compared
//   * a candidate is promoted only if: goal metric gains >= --min-gain, no other speed metric
//     regresses more than --max-regress, the 30-task exact-answer quality probe does not drop
//     below baseline minus --quality-tol, the repetition probe does not get worse — and, when a
//     second independent run is given (--confirm), that run passes too. Everything is ledgered.
// Baselines live in ledger/baseline/<model>@<runtime>.json; every run in ledger/runs/; verify-baseline
// reports in ledger/verify/; the canary in ledger/canary.tsv (and a REGRESSION row in runs.tsv).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { loadConf, confPath } from '../srvd/conf.mjs';
import { loadRegistry, registryPath, serverArgsFor, resolveRuntime, flagSignature as _flagSignature } from '../srvd/registry.mjs';
export const flagSignature = _flagSignature;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEDGER_DIR = process.env.LLAMA_LEDGER_DIR || path.resolve(HERE, '../ledger');
const RUNS = path.join(LEDGER_DIR, 'runs');
const LEDGER = path.join(LEDGER_DIR, 'runs.tsv');
const CANARY = path.join(LEDGER_DIR, 'canary.tsv');
const BASELINE_DIR = path.join(LEDGER_DIR, 'baseline');
const VERIFY_DIR = path.join(LEDGER_DIR, 'verify');
const baselineFile = (alias, runtime) => path.join(BASELINE_DIR, `${alias}@${runtime}.json`);
export const MIN_REPS = 3;   // medians of >= 3 reps are the smallest unit a verdict is allowed to rest on
export const CANARY_LABEL = 'local.llama-canary';

// ---------- deterministic corpus ----------
const WORDS = ('system design logic signal clock reset register address data memory cache controller state machine ' +
  'verilog rtl synthesis place route timing closure constraint layout metal layer via wire pin port cell net ' +
  'the quick brown fox jumps over lazy dog while engineer measures power performance tradeoff between quality ' +
  'frequency voltage threshold margin corner slow fast typical mean variance sample distribution estimate test ' +
  'language model token embedding attention head layer norm expert mixture sparse activation quantization error ' +
  'apple silicon unified memory bandwidth latency throughput batch ubatch kernel shader compute graph buffer ' +
  'agent tool call reasoning trace step feedback verdict pass fail baseline regression candidate promote ledger').split(/\s+/).filter(Boolean);
function mulberry32(a) { return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function corpus(seed, nWords) {
  const r = mulberry32(seed); const out = [];
  for (let i = 0; i < nWords; i++) {
    const w = WORDS[Math.floor(r() * WORDS.length)];
    out.push(i % 12 === 11 ? w + '.' : w);
  }
  return out.join(' ');
}
const hash = (s) => { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; };

const TG_PROMPTS = [
  'Write a detailed technical essay about the design of a RISC-V instruction cache controller: organization, tags, valid bits, replacement, timing, and verification strategy. Be thorough.',
  'Explain in depth how a modern out-of-order processor core handles register renaming, issue queues, memory ordering and branch prediction, with concrete examples.',
];
const THINK_OFF = { chat_template_kwargs: { enable_thinking: false } };
// Models that cannot stop thinking (Glimmer: low/medium/high/xhigh only) need a reasoning_effort on the
// wire and a wider answer budget in the exact-answer probe (thinking tokens count against max_tokens).
let REQ = { think: THINK_OFF, qualityMax: 24, reasoningEffort: null };
export const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
export const requestShape = () => ({ think: REQ.think, qualityMax: REQ.qualityMax, reasoningEffort: REQ.reasoningEffort });
export function applyReasoningEffort(level) {
  if (level == null || level === '' || level === 'off') { REQ = { think: THINK_OFF, qualityMax: 24, reasoningEffort: null }; return REQ; }
  if (!REASONING_EFFORTS.includes(level)) throw new Error(`--reasoning-effort must be one of ${REASONING_EFFORTS.join('|')} (or off)`);
  REQ = { think: { reasoning_effort: level }, qualityMax: 200, reasoningEffort: level }; return REQ;
}

// ---------- http helpers ----------
function request(port, method, urlPath, body, timeoutMs = 600000) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, timeout: timeoutMs, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (res) => {
      let b = ''; res.setEncoding('utf8'); res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('timeout', () => { req.destroy(new Error(`timeout ${urlPath}`)); }); req.on('error', reject);
    if (data) req.write(data); req.end();
  });
}
async function chat(port, messages, extra = {}) {
  const r = await request(port, 'POST', '/v1/chat/completions', { model: 'bench', messages, temperature: 0, max_tokens: 32, ...REQ.think, ...extra });
  if (r.status !== 200) throw new Error(`chat ${r.status}: ${r.body.slice(0, 200)}`);
  return JSON.parse(r.body);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function control(port, method, p, body) { return request(port, method, p, body, 120000).catch(() => null); }
function rssMB(pid) { try { return Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)]).toString().trim()) / 1024); } catch { return 0; } }

// ---------- quality probe (exact answers, temperature 0, thinking off) ----------
export const QUALITY = [
  ['What is 17*23? Reply with the number only.', '391'],
  ['What is 128/8? Reply with the number only.', '16'],
  ['What is 238*47? Reply with the number only.', '11186'],
  ['What is 2^10? Reply with the number only.', '1024'],
  ['Reply with the single word: pineapple', 'pineapple'],
  ['Return this JSON object exactly, compact, no spaces, nothing else: {"a":1,"b":2}', '{"a":1,"b":2}'],
  ['How many letters are in the word strawberry? Number only.', '10'],
  ['What is the capital of Australia? One word.', 'canberra'],
  ['Sort these numbers ascending, comma-separated, no spaces: 5, 3, 9, 1', '1,3,5,9'],
  ["What does Python's len([1,2,3]) return? Number only.", '3'],
  ["Reverse the string 'abcdef' and reply with the result only.", 'fedcba'],
  ['What is 15% of 200? Number only.', '30'],
  ['Which is larger: 0.7 or 0.65? Reply with the number only.', '0.7'],
  ["Translate 'good morning' to French. One word.", 'bonjour'],
  ["Reply with the 5th word of: 'the quick brown fox jumps over the lazy dog'", 'jumps'],
  ['What is 9 squared? Number only.', '81'],
  ['Is 91 a prime number? Answer yes or no.', 'no'],
  ['What is the chemical symbol for gold? One word.', 'au'],
  ['How many days are in a leap year? Number only.', '366'],
  ["Write the CSS declaration to make text bold, as 'property: value', nothing else.", 'font-weight: bold'],
  ['What is the Unix epoch timestamp of 1970-01-01T00:00:00Z? Number only.', '0'],
  ['Convert 72 hours to days. Number only.', '3'],
  ['What is the next number in the sequence 2, 4, 8, 16? Number only.', '32'],
  ['Reply with exactly: backend-ok', 'backend-ok'],
  ["Which HTTP status code means 'Not Found'? Number only.", '404'],
  ['In IPv4, how many bits is an address? Number only.', '32'],
  ['What is the square root of 144? Number only.', '12'],
  ["Count the vowels in the word 'education'. Number only.", '5'],
  ['What is 1000 - 777? Number only.', '223'],
  ['Which planet is known as the Red Planet? One word.', 'mars'],
];
const norm = (s) => (s || '').toLowerCase().replace(/^answer:\s*/, '').replace(/[.`*"']/g, '').replace(/\s+/g, '').replace(/[。．]$/, '').trim();

// ---------- metrics ----------
async function tg(port, prompt, n, ignoreEos = true) {
  const t = Date.now();
  const d = await chat(port, [{ role: 'user', content: prompt }], { max_tokens: n, ignore_eos: ignoreEos });
  const tm = d.timings || {};
  return { tps: tm.predicted_per_second, n: tm.predicted_n, wallMs: Date.now() - t, text: d.choices?.[0]?.message?.content || '' };
}
async function pp(port, prompt) {
  const t = Date.now();
  const d = await chat(port, [{ role: 'user', content: prompt }], { max_tokens: 4 });
  const tm = d.timings || {};
  return { tps: tm.prompt_per_second, n: tm.prompt_n, promptMs: tm.prompt_ms, wallMs: Date.now() - t };
}
async function par2(port, seed) {
  const t = Date.now();
  const rs = await Promise.all([tg(port, TG_PROMPTS[seed % 2] + ' Focus on verification.', 128), tg(port, 'Explain how a write-back cache handles a dirty eviction and a simultaneous miss.', 128)]);
  return { agg: rs.reduce((s, r) => s + (r.tps || 0), 0), wallMs: Date.now() - t, each: rs.map((r) => r.tps) };
}
export async function quality(port) {
  const fails = [];
  for (const [q, a] of QUALITY) {
    const d = await chat(port, [{ role: 'user', content: q }], { max_tokens: REQ.qualityMax });
    const got = norm(d.choices?.[0]?.message?.content);
    const want = norm(a);
    const ok = want.includes(':') ? got.replace(/\s/g, '') === want : got === want;
    if (!ok) fails.push({ q, want: a, got: d.choices?.[0]?.message?.content });
  }
  return { score: (QUALITY.length - fails.length) / QUALITY.length, n: QUALITY.length, fails };
}
export async function repetition(port) {
  const d = await chat(port, [{ role: 'user', content: "List 50 different animals, one per line, numbered like '1. aardvark'. Never repeat an animal." }], { max_tokens: 420, ignore_eos: false });
  const lines = (d.choices?.[0]?.message?.content || '').split('\n').map((l) => l.replace(/^\s*\d+[.)]\s*/, '').trim().toLowerCase()).filter(Boolean);
  const counts = new Map(); let maxRun = 1, run = 1;
  for (let i = 0; i < lines.length; i++) { counts.set(lines[i], (counts.get(lines[i]) || 0) + 1); if (i && lines[i] === lines[i - 1]) maxRun = Math.max(maxRun, ++run); else run = 1; }
  const dup = [...counts.values()].filter((c) => c > 1).reduce((s, c) => s + c - 1, 0);
  return { lines: lines.length, dup, maxRun };
}
export const median = (a) => { const s = [...a].filter((x) => typeof x === 'number').sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };

// ---------- candidate resolution (registry + overrides) ----------
export function parseOpts(args, defaults) {
  const opt = { ...defaults }; const pos = [];
  const BOOL = new Set(['no-mmproj', 'keep-prod', 'no-draft', 'md', 'json', 'schedule', 'unschedule', 'force', 'update', 'allow-busy', 'no-steady']);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const k = a.slice(2);
    const key = k.replace(/-(\w)/g, (_, c) => c.toUpperCase());   // --reasoning-effort -> reasoningEffort (it was lower-cased: --no-mmproj/--no-draft/--reasoning-effort were silently ignored)
    if (BOOL.has(k)) opt[key] = true; else opt[key] = args[++i];
  }
  return { opt, pos };
}
export function resolveCandidate(opt) {
  const conf = loadConf();
  const reg = loadRegistry(registryPath(), { conf });
  const m = opt.model ? reg.models.find((x) => x.alias === opt.model) : reg.models.find((x) => x.alias === reg.default);
  if (!m) throw new Error(`model "${opt.model ?? reg.default}" not in registry ${registryPath()} (known: ${reg.models.map((x) => x.alias).join(', ')})`);
  if (m.invalid.length) throw new Error(`model ${m.alias} is invalid: ${m.invalid.join('; ')}`);
  const runtimeName = opt.runtime ?? m.runtime;
  const rt = reg.runtimes[runtimeName];
  if (!rt) throw new Error(`runtime "${runtimeName}" not in registry`);
  const mm = { ...m };
  if (opt.ctx) mm.ctx = String(opt.ctx);
  if (opt.np) mm.parallel = String(opt.np);
  const flags = opt.flags !== undefined && opt.flags !== null ? String(opt.flags).trim().split(/\s+/).filter(Boolean) : m.flags;
  const draft = opt.noDraft ? null : m.draft;
  const mmproj = opt.noMmproj ? '' : m.mmproj;
  return { conf, reg, model: m, mm, runtimeName, rt, flags, draft, mmproj, extra: String(opt.extra ?? '').trim() ? String(opt.extra).trim().split(/\s+/) : [] };
}
function candidateArgs(c, port) {
  const base = serverArgsFor(c.mm, { port, alias: 'bench', flags: c.flags, mmproj: c.mmproj, draft: c.draft });
  return [...base, ...c.extra];
}

// ---------- load guard (K0087): a run is only a measurement if nothing else was loading the machine ----------
// The quiet gate (when-quiet.sh) only sees the start; the other session's docker phases came up mid-run
// (tg256 95.9 -> 68.9 over five reps), so the run itself samples the load and marks busy reps.
export const BUSY = { orbstackCpu: 60, otherCpu: 400, windowServer: 50 };   // calibrated above an active DSH web GUI's floor (WindowServer ~30 %, other ~200 %)   // load1 is recorded but not judged: the bench server's own threads push it past 4
/** One cheap snapshot (~40 ms) of what moves tok/s on this desktop: a docker run, a model download, OrbStack CPU, the CPU of every other process (the bench server itself is excluded — its own threads push the load average past 4). */
/** CPU % of everything that is neither the bench server nor OrbStack (OrbStack has its own rule);
 *  macOS `ps` %cpu is a one-minute decaying average, i.e. sustained load — what perturbs tok/s. */
export function otherCpu(procs) {
  return Math.round(procs.filter((p) => !/llama-server|OrbStack Helper/.test(p.comm)).reduce((s, p) => s + (p.cpu || 0), 0));
}
export function parsePs(text) {
  return text.split('\n').slice(1).map((l) => { const m = l.trim().match(/^([\d.]+)\s+(.*)$/); return m ? { cpu: +m[1], comm: m[2].split('/').pop() } : null; }).filter(Boolean);
}
export function loadSnapshot() {
  const sh = (cmd, args) => { try { return spawnSync(cmd, args, { encoding: 'utf8', timeout: 2000 }).stdout || ''; } catch { return ''; } };
  const docker = sh('pgrep', ['-f', 'docker run']).trim() !== '';
  const download = sh('pgrep', ['-f', 'hf download|huggingface-cli download']).trim() !== '';
  const procs = parsePs(sh('ps', ['-Ao', 'pcpu,comm']));
  const orb = Math.round(procs.filter((p) => p.comm === 'OrbStack Helper').reduce((s, p) => s + p.cpu, 0));
  const other = otherCpu(procs);
  const win = Math.round(procs.filter((p) => p.comm === 'WindowServer').reduce((s, p) => s + p.cpu, 0));   // GUI compositing = GPU contention, invisible to CPU totals
  const load1 = os.loadavg()[0];
  return { ts: Date.now(), docker, download, orb, other, win, load1: +load1.toFixed(2), busy: docker || download || orb >= BUSY.orbstackCpu || other >= BUSY.otherCpu || win >= BUSY.windowServer };
}
export const isBusy = (s) => !!(s && (s.busy || s.docker || s.download || (s.orb ?? 0) >= BUSY.orbstackCpu || (s.other ?? 0) >= BUSY.otherCpu || (s.win ?? 0) >= BUSY.windowServer));
/** Fold a window of snapshots into one line: busy if any sample was busy, with the maxima and the reasons. */
export function aggregateLoad(samples) {
 const ss = samples.filter(Boolean);
 const reasons = new Set(); for (const s of ss.filter(isBusy)) { if (s.docker) reasons.add('docker run'); if (s.download) reasons.add('download'); if ((s.orb ?? 0) >= BUSY.orbstackCpu) reasons.add(`orbstack ${s.orb}%`); if ((s.other ?? 0) >= BUSY.otherCpu) reasons.add(`other cpu ${s.other}%`); if ((s.win ?? 0) >= BUSY.windowServer) reasons.add(`gui (WindowServer ${s.win}%)`); }
 return { samples: ss.length, busy: ss.some(isBusy), maxOrb: Math.max(0, ...ss.map((s) => s.orb ?? 0)), maxLoad1: Math.max(0, ...ss.map((s) => s.load1 ?? 0)), maxOther: Math.max(0, ...ss.map((s) => s.other ?? 0)), maxWin: Math.max(0, ...ss.map((s) => s.win ?? 0)), reasons: [...reasons] };
}
/** A run is contaminated when fewer than MIN_REPS reps were measured on a quiet machine (busy reps are dropped from the median). */
export const isContaminated = (cleanReps) => (cleanReps?.length ?? 0) < MIN_REPS;
export const fmtLoad = (a) => !a?.samples ? 'no samples' : a.busy ? `BUSY (${a.reasons.join(', ')})` : `clean (orb <=${a.maxOrb}%, other cpu <=${a.maxOther}%, load <=${a.maxLoad1})`;
/** Sample the load every 2 s while a measurement runs; `since(mark)` folds the samples after `mark`. */
function startLoadSampler() {
 const samples = []; let stop = false;
 const tick = () => { if (stop) return; samples.push(loadSnapshot()); setTimeout(tick, 2000); };
 tick();
 return { mark: () => samples.length, since: (m) => aggregateLoad(samples.slice(m)), stop: () => { stop = true; return samples; } };
}
/** Medians over the reps measured under load only; `all` when every rep was busy (the caller refuses the run). */
export function cleanMedians(m, keys) {
 const clean = m.load.map((l, i) => (l && !isBusy(l) ? i : -1)).filter((i) => i >= 0);
 const pick = (arr) => (clean.length ? clean.map((i) => arr[i]) : arr);
 const out = {}; for (const k of keys) out[k] = median(pick(m[k]));
 out.cleanReps = clean;
 return out;
}
// ---------- thermal steady state ----------
// This Mac throttles the GPU under sustained load with a ~2-minute time constant: ~100 tok/s for the first
// ~100 s, then a step to ~85, back to 100 after ~150 s idle (measured 2026-12-27, _builds/thermal-test.log).
// A candidate measured hot against a cold baseline file looks 12-18 % slower, and a --confirm run was
// always hotter than the first. So every measurement happens in the sustained steady state: pre-heat
// with 1024-token generations until the decode rate has plateaued, then measure.
export const STEADY = { minSec: 150, stableRel: 0.03, stableN: 3 };
/** Pure: is the pre-heat curve at the plateau? (>= minSec elapsed and the last stableN rates within ±stableRel of their median) */
export function isSteady(curve, o = STEADY) {
  if (curve.length < o.stableN) return false;
  const last = curve.slice(-o.stableN).map((c) => c.tg);
  const med = median(last);
  return curve.at(-1).t >= o.minSec * 1000 && last.every((x) => Math.abs(x - med) / med <= o.stableRel);
}
/** Sustained generations until the plateau (or maxSec); returns the curve [{t, tg}] and how long it took. */
async function preheat(port) {
  const t0 = Date.now(); const curve = [];
  while (Date.now() - t0 < 420000) {
    const r = await tg(port, 'Write a very long, detailed essay about the history of computing.', 1024);
    curve.push({ t: Date.now() - t0, tg: r.tps });
    if (isSteady(curve)) break;
  }
  return { curve, sec: +((Date.now() - t0) / 1000).toFixed(0), reached: isSteady(curve), firstTg: curve[0]?.tg ?? null, lastTg: curve.at(-1)?.tg ?? null };
}

// ---------- bench server lifecycle ----------
async function holdProduction(conf) {
  const ctl = Number(conf.CONTROL_PORT);
  const before = JSON.parse((await control(ctl, 'GET', '/status'))?.body || '{}');
  if (!before.state) return { ctl, held: false };
  await control(ctl, 'POST', '/stop');
  for (let i = 0; i < 120; i++) { const s = JSON.parse((await control(ctl, 'GET', '/status'))?.body || '{}'); if (s.state === 'unloaded') break; await sleep(1000); }
  console.log(`production daemon held (was ${before.state})`);
  return { ctl, held: true };
}
async function startBenchServer(c, port) {
  const { bin, info } = resolveRuntime(c.rt);
  const argv = candidateArgs(c, port);
  console.log(`${bin} ${argv.join(' ')}`);
  const t0 = Date.now();
  const child = spawn(bin, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((r) => child.on('exit', r));
  let ready = false;
  while (Date.now() - t0 < 900000) {
    if (child.exitCode !== null) break;
    const h = await request(port, 'GET', '/health', null, 2000).catch(() => null);
    if (h && h.status === 200) { ready = true; break; }
    await sleep(1000);
  }
  if (!ready) { const tail = out.split('\n').slice(-25).join('\n'); try { child.kill('SIGKILL'); } catch {} throw new Error(`bench server failed to start:\n${tail}`); }
  const loadSec = +((Date.now() - t0) / 1000).toFixed(1);
  await sleep(1500);
  const rss = rssMB(child.pid);
  const infoLines = out.split('\n').filter((l) => /flash_attn|n_ctx\s*=|n_ctx_per_seq|speculative|n_seq_max|kv_unified|cache type|type_k|type_v|mlock|lazy|draft/i.test(l)).map((l) => l.replace(/^.*?\b(I|W)\s+/, '')).slice(0, 14);
  console.log(`ready in ${loadSec}s, rss ${rss} MB (${info.version} build ${info.build ?? '?'})`);
  const stop = async () => { child.kill('SIGTERM'); await Promise.race([exited, sleep(15000)]); if (child.exitCode === null) child.kill('SIGKILL'); };
  return { child, bin, info, argv, out: () => out, loadSec, rss, infoLines, stop };
}
async function warmUp(port, name) {
  await tg(port, 'Warm up: describe a sunrise in two sentences.', 128, true); // shader compile + graph alloc + GPU ramp (first rep after load is otherwise ~25% slow)
  await pp(port, corpus(hash(`${name}:warm`), 2000) + '\n\nReply OK.');
}
async function measureFull(port, name, reps, sampler = null) {
  const m = { tg256: [], tg32k: [], pp8k: [], pp32k: [], reuseMs: [], reuseEvalN: [], par2: [], load: [] };
  for (let rep = 0; rep < reps; rep++) {
    const mark = sampler?.mark() ?? 0;
    m.tg256.push((await tg(port, TG_PROMPTS[rep % 2], 256)).tps);
    const p8 = corpus(hash(`${name}:pp8k:${rep}`), 6200);   // ~8K tokens
    const p32 = corpus(hash(`${name}:pp32k:${rep}`), 25000); // ~32K tokens
    const r8 = await pp(port, p8 + '\n\nReply with the single word OK.'); m.pp8k.push(r8.tps);
    const r32 = await pp(port, p32 + '\n\nReply with the single word OK.'); m.pp32k.push(r32.tps);
    const ru = await pp(port, p32 + '\n\nSecond question: what is 7+5? Reply with the number only.'); // prefix cached from the previous call
    m.reuseMs.push(ru.promptMs ?? ru.wallMs); m.reuseEvalN.push(ru.n);
    m.tg32k.push((await tg(port, p32 + '\n\nNow write a 250-word summary of the text above.', 256)).tps); // decode AT agent-like depth (llama-bench: tg falls 77 -> 50 t/s from depth 0 -> 262K)
    const p2 = await par2(port, rep); m.par2.push(p2.agg);
    const load = sampler ? sampler.since(mark) : null; m.load.push(load);
    console.log(`rep ${rep + 1}/${reps}: tg256 ${m.tg256.at(-1)?.toFixed(1)} tg32k ${m.tg32k.at(-1)?.toFixed(1)} pp8k ${m.pp8k.at(-1)?.toFixed(0)} pp32k ${m.pp32k.at(-1)?.toFixed(0)} reuse ${Math.round(m.reuseMs.at(-1))}ms (eval ${ru.n}) par2 ${p2.agg.toFixed(1)} tok/s${load ? `  ${load.busy ? `⚠ ${fmtLoad(load)}` : ''}` : ''}`);
  }
  const { cleanReps, ...medians } = cleanMedians(m, ['tg256', 'tg32k', 'pp8k', 'pp32k', 'reuseMs', 'reuseEvalN', 'par2']);
  return { raw: m, medians, cleanReps };
}
async function measureCanary(port, name, sampler = null) {
  await warmUp(port, name);
  const m = { tg256: [], reuseMs: [], load: [] };
  for (let rep = 0; rep < 3; rep++) {
    const mark = sampler?.mark() ?? 0;
    m.tg256.push((await tg(port, TG_PROMPTS[rep % 2], 256)).tps);
    const p32 = corpus(hash(`${name}:pp32k:${rep}`), 25000);
    await pp(port, p32 + '\n\nReply with the single word OK.');
    const ru = await pp(port, p32 + '\n\nSecond question: what is 7+5? Reply with the number only.');
    m.reuseMs.push(ru.promptMs ?? ru.wallMs);
    m.load.push(sampler ? sampler.since(mark) : null);
  }
  const { cleanReps, ...medians } = cleanMedians(m, ['tg256', 'reuseMs']);
  return { ...medians, raw: m, load: m.load, cleanReps };
}

// ---------- run / baseline ----------
/** Measure one candidate end to end (hold production, start a bench server, warm up, reps, quality,
 *  repetition, release production) and write ledger/runs/<ts>-<name>.json. Returns { file, result }. */
async function measureCandidate(c, { name, reps, goal = null, port = 2246, keepProd = false, reasoningEffort = null, steady = true }) {
  applyReasoningEffort(reasoningEffort);
  fs.mkdirSync(RUNS, { recursive: true }); fs.mkdirSync(BASELINE_DIR, { recursive: true }); fs.mkdirSync(VERIFY_DIR, { recursive: true });
  const wantSteady = steady !== false;
  const prod = keepProd ? { ctl: Number(c.conf.CONTROL_PORT), held: false } : await holdProduction(c.conf);
 const sampler = startLoadSampler();
  let srv;
  try {
    srv = await startBenchServer(c, port);
    const heat = wantSteady ? await preheat(port) : null;
    if (heat) console.log(`pre-heat: ${heat.firstTg?.toFixed(1)} -> ${heat.lastTg?.toFixed(1)} tok/s over ${heat.sec}s (${heat.reached ? 'plateau reached' : 'maxSec hit'}) — measuring in the sustained steady state`);
    await warmUp(port, name);
    const { raw, medians, cleanReps } = await measureFull(port, name, reps, sampler);
    const q = await quality(port); console.log(`quality ${q.score * q.n}/${q.n}`);
    const rep = await repetition(port); console.log(`repetition: ${rep.lines} lines, ${rep.dup} duplicates, max run ${rep.maxRun}`);
    const rssAfter = rssMB(srv.child.pid);
    const draftLine = srv.out().split('\n').findLast?.((l) => /draft acceptance|n_draft|acceptance/i.test(l)) ?? null;
    const perRep = raw.load ?? []; const busyReps = perRep.map((l, i) => (isBusy(l) ? i + 1 : 0)).filter(Boolean);
    const nClean = cleanReps?.length ?? 0;
    // Medians rest on >= MIN_REPS clean reps; busy reps are dropped from the median and stay on record.
    // A run with fewer clean reps than that is contaminated (INVALID on either side of gate/verify).
    const load = { perRep, busyReps, cleanReps: cleanReps ?? [], contaminated: isContaminated(cleanReps) };
    console.log(`load during run: ${busyReps.length ? `rep ${busyReps.join(', ')} measured under load (${perRep.filter((l) => isBusy(l)).map(fmtLoad).join('; ')}); medians use the ${nClean} clean rep(s)` : 'clean'} — ${load.contaminated ? `CONTAMINATED (< ${MIN_REPS} clean reps: not a verdict)` : `accepted (>= ${MIN_REPS} clean reps)`}`);
    const result = {
      name, ts: new Date().toISOString(), goal, modelAlias: c.mm.alias, runtime: c.runtimeName,
      signature: flagSignature(srv.argv), flags: c.flags.join(' '), extra: c.extra.join(' '), draft: c.draft, mmproj: !!c.mmproj, ctx: c.mm.ctx, np: c.mm.parallel,
      model: path.basename(c.mm.path), serverVersion: srv.info.version, serverBuild: srv.info.build, serverBin: srv.bin, reasoningEffort: REQ.reasoningEffort,
      steady: heat ? { reached: heat.reached, sec: heat.sec, firstTg: heat.firstTg, lastTg: heat.lastTg, curve: heat.curve } : null,
      loadSec: srv.loadSec, rssMB: srv.rss, rssAfterMB: rssAfter, info: srv.infoLines, reps: Number(reps), raw, medians, cleanReps: cleanReps ?? [], load, quality: q, repetition: rep, draftLine,
    };
    const file = path.join(RUNS, `${result.ts.replace(/[:.]/g, '-')}-${name}.json`);
    fs.writeFileSync(file, JSON.stringify(result, null, 2));
    console.log(`result -> ${file}`);
    console.log(JSON.stringify(result.medians));
    return { file, result };
  } finally {
  sampler.stop();
  await srv?.stop();
  if (prod.held) await control(prod.ctl, 'POST', '/config', { HOLD: false }); // back to auto-wake (unloaded until a request arrives)
}
}
function contaminatedReason(side, res) {
return res?.load?.contaminated ? `${side} measured under load (reps ${res.load.busyReps.join(', ')}: ${res.load.perRep.filter((l) => l?.busy).map((l) => l.reasons.join('+')).join('; ')})` : null;
}
async function cmdRun(args, { asBaseline = false } = {}) {
  const { opt, pos } = parseOpts(args, { reps: MIN_REPS, port: 2246, goal: null });
  const name = pos[0]; if (!name) throw new Error(`${asBaseline ? 'baseline' : 'run'} <name> required`);
  const c = resolveCandidate(opt);
  const { file, result } = await measureCandidate(c, { name, reps: opt.reps, goal: opt.goal, port: Number(opt.port), keepProd: opt.keepProd, reasoningEffort: opt.reasoningEffort ?? null, steady: !opt.noSteady });
  if (asBaseline) recordBaseline(result, file, { allowBusy: opt.allowBusy });
  return file;
}
function recordBaseline(res, file, { allowBusy = false } = {}) {
  if (res.load?.contaminated && !allowBusy) throw new Error(`refusing to record a contaminated run as the baseline (reps ${res.load.busyReps.join(', ')} measured under load) — rerun on a quiet machine, or pass --allow-busy to override knowingly`);
  const b = baselineFile(res.modelAlias, res.runtime);
  fs.copyFileSync(file, b);
  console.log(`baseline for ${res.modelAlias}@${res.runtime} is now this run: ${b}`);
}

// ---------- gate / promote / ledger ----------
export const SPEED = ['tg256', 'tg32k', 'pp8k', 'pp32k', 'par2'];  // higher is better (tg32k = decode at ~32K depth, the agent-realistic number)
export function gate(res, base, o = {}) {
  const minGain = o.minGain ?? 0.05, maxRegress = o.maxRegress ?? 0.02, qualityTol = o.qualityTol ?? 0;
  const goal = o.goal || res.goal || 'tg256';
  // Fewer than MIN_REPS reps on either side is not a verdict (medians of 2 numbers are noise): INVALID, never ledgered.
  const reps = { base: base.reps ?? null, cand: res.reps ?? null, ok: (res.reps ?? 0) >= MIN_REPS && (base.reps ?? 0) >= MIN_REPS };
  if (!reps.ok) return { verdict: 'INVALID', goal, rows: [], reps, reason: `reps < ${MIN_REPS} (candidate ${res.reps ?? '?'}, baseline ${base.reps ?? '?'}): rerun with --reps ${MIN_REPS} or more` };
  // A run measured under load (reps flagged by the load sampler) is not a measurement either — neither side may be one.
  const dirty = contaminatedReason('candidate', res) ?? contaminatedReason('the baseline', base);
  if (dirty) return { verdict: 'INVALID', goal, rows: [], reps, reason: `${dirty} — rerun on a quiet machine (bench/when-quiet.sh); the medians of a contaminated run are not a verdict` };
  if (!!res.steady !== !!base.steady) return { verdict: 'INVALID', goal, rows: [], reps, reason: `mixed thermal states (candidate ${res.steady ? 'steady' : 'cold'}, baseline ${base.steady ? 'steady' : 'cold'}): the GPU throttles ~15 % after ~2 min of sustained load — measure both in the same state` };
  const clean = { base: base.cleanReps?.length ?? null, cand: res.cleanReps?.length ?? null };
  // pass = no guard violated (the goal row is informational: a missed gain is NEUTRAL, not FAIL)
  const rows = []; let pass = true;
  for (const k of SPEED) {
    const a = base.medians[k], b = res.medians[k]; const d = a ? (b - a) / a : 0;
    const isGoal = k === goal; const ok = isGoal ? d >= minGain : d >= -maxRegress;
    if (!isGoal) pass &&= ok;
    rows.push({ metric: k, base: a, cand: b, delta: d, ok, role: isGoal ? 'goal' : 'guard' });
  }
  const ru = { base: base.medians.reuseMs, cand: res.medians.reuseMs, delta: base.medians.reuseMs ? (res.medians.reuseMs - base.medians.reuseMs) / base.medians.reuseMs : 0 };
  ru.ok = goal === 'reuse' ? ru.delta <= -minGain : ru.delta <= 0.10; if (goal !== 'reuse') pass &&= ru.ok;
  const qr = { base: base.quality.score, cand: res.quality.score, delta: res.quality.score - base.quality.score };
  qr.ok = qr.delta >= -qualityTol; pass &&= qr.ok;
  const rr = { base: base.repetition.dup, cand: res.repetition.dup }; rr.ok = rr.cand <= rr.base + 1; pass &&= rr.ok;
  const ms = { base: base.medians.rssMB, cand: res.medians.rssMB, delta: base.medians.rssMB ? (res.medians.rssMB - base.medians.rssMB) / base.medians.rssMB : 0 };
  ms.ok = goal === 'rss' ? ms.delta <= -Math.min(minGain, 0.03) : true;   // memory is a goal or neutral, never a guard
  const gained = rows.find((r) => r.role === 'goal')?.delta >= minGain || (goal === 'reuse' && ru.delta <= -minGain) || (goal === 'rss' && ms.delta <= -0.03);
  const verdict = !pass ? 'FAIL' : gained ? 'PASS' : 'NEUTRAL';
  return { verdict, goal, rows, reuse: ru, quality: qr, repetition: rr, memory: ms, reps, clean };
}
/** Two independent runs must both pass (noise control); returns the combined verdict + both gate results. */
export function confirmGate(g1, g2) {
  if (g1.verdict === 'INVALID' || g2?.verdict === 'INVALID') return { verdict: 'INVALID', confirmed: g2, reason: g1.reason ?? g2?.reason };
  if (!g2) return { verdict: g1.verdict, confirmed: null };
  const verdict = g1.verdict === 'PASS' && g2.verdict === 'PASS' ? 'PASS' : g1.verdict === 'FAIL' || g2.verdict === 'FAIL' ? 'FAIL' : 'NEUTRAL';
  return { verdict, confirmed: g2 };
}
function printGate(res, base, g, cg) {
  console.log(`candidate ${res.name} (${res.modelAlias}@${res.runtime})  vs  baseline ${base.name} (${base.modelAlias ?? '?'}@${base.runtime ?? 'brew'})  goal: ${g.goal}`);
  if (cg.verdict === 'INVALID') { console.log(`  ${cg.reason}`); console.log('VERDICT: INVALID (nothing ledgered)'); return; }
  for (const r of g.rows) console.log(`  ${r.ok ? 'ok ' : 'BAD'} ${r.metric.padEnd(7)} ${(r.role === 'goal' ? 'goal  ' : 'guard ')} ${r.base?.toFixed(1)} -> ${r.cand?.toFixed(1)}  (${(r.delta * 100).toFixed(1)}%)`);
  console.log(`  ${g.reuse.ok ? 'ok ' : 'BAD'} reuse   ms ${g.reuse.base?.toFixed(0)} -> ${g.reuse.cand?.toFixed(0)} (${(g.reuse.delta * 100).toFixed(1)}%)`);
  console.log(`  ${g.quality.ok ? 'ok ' : 'BAD'} quality ${(g.quality.base * base.quality.n).toFixed(0)}/${base.quality.n} -> ${(g.quality.cand * res.quality.n).toFixed(0)}/${res.quality.n}`);
  console.log(`  ${g.repetition.ok ? 'ok ' : 'BAD'} repetition dup ${g.repetition.base} -> ${g.repetition.cand}`);
  console.log(`  ${g.memory.ok ? 'ok ' : '   '} rss ${g.memory.base} -> ${g.memory.cand} MB (${(g.memory.delta * 100).toFixed(1)}%)`);
  console.log(`  reps ${g.reps?.cand ?? '?'} vs baseline ${g.reps?.base ?? '?'}  (clean reps ${g.clean?.cand ?? '?'} / ${g.clean?.base ?? '?'})`);
  if (cg.confirmed) console.log(`  confirmation run: ${cg.confirmed.verdict}`);
  console.log(`VERDICT: ${cg.verdict}`);
}
function gateOpts(args) {
  const o = {};
  for (const k of ['min-gain', 'max-regress', 'quality-tol', 'goal']) if (args.includes(`--${k}`)) { const v = args[args.indexOf(`--${k}`) + 1]; o[k.replace(/-(\w)/g, (_, c) => c)] = isNaN(+v) ? v : +v; }
  return o;
}
function defaultBaseline(res) { return baselineFile(res.modelAlias ?? 'qwen4-gguf', res.runtime ?? 'brew'); }
function ledgerRow(res, g, promoted, note) {
  if (!fs.existsSync(LEDGER)) fs.writeFileSync(LEDGER, 'ts\tname\tmodel\truntime\tgoal\tverdict\tpromoted\ttg256\tpp8k\tpp32k\treuse_ms\tpar2\tquality\trss_mb\tload_s\tnp\tmmproj\tflags\tnote\n');
  const f = (x) => x == null ? '' : (typeof x === 'number' ? (Number.isInteger(x) ? x : x.toFixed(1)) : x);
  const q = res.quality ? `${res.quality.score * res.quality.n}/${res.quality.n}` : '';
  fs.appendFileSync(LEDGER, [res.ts, res.name, res.modelAlias ?? '', res.runtime ?? '', g?.goal || res.goal || '', g?.verdict || '', promoted ? 'yes' : 'no', f(res.medians?.tg256), f(res.medians?.pp8k), f(res.medians?.pp32k), f(res.medians?.reuseMs), f(res.medians?.par2), q, f(res.medians?.rssMB), f(res.loadSec), res.np ?? '', res.mmproj ? 'yes' : 'no', (res.flags ?? '').replace(/\t/g, ' '), note || ''].join('\t') + '\n');
}
async function cmdGate(args) {
  const file = args[0]; if (!file) throw new Error('gate <run.json>');
  const res = normalizeResult(JSON.parse(fs.readFileSync(file, 'utf8')));
  const baseFile = args.includes('--base') ? args[args.indexOf('--base') + 1] : defaultBaseline(res);
  if (!fs.existsSync(baseFile)) throw new Error(`no baseline at ${baseFile} — run: node bench.mjs baseline <name> (same model@runtime)`);
  const base = JSON.parse(fs.readFileSync(baseFile, 'utf8'));
  const o = gateOpts(args);
  const g = gate(res, base, o);
  let g2 = null;
  if (args.includes('--confirm')) { const r2 = JSON.parse(fs.readFileSync(args[args.indexOf('--confirm') + 1], 'utf8')); g2 = gate(r2, base, o); }
  const cg = confirmGate(g, g2);
  printGate(res, base, g, cg);
  if (cg.verdict === 'INVALID') process.exit(2);
  if (!args.includes('--no-ledger')) ledgerRow(res, { ...g, verdict: cg.verdict }, false, o.note || (g2 ? `confirmed=${g2.verdict}` : ''));
  if (args.includes('--json')) console.log(JSON.stringify({ gate: g, confirm: g2, verdict: cg.verdict }));
  return cg;
}
async function cmdPromote(args) {
  const file = args[0]; const res = normalizeResult(JSON.parse(fs.readFileSync(file, 'utf8')));
  const baseFile = args.includes('--base') ? args[args.indexOf('--base') + 1] : defaultBaseline(res);
  const base = JSON.parse(fs.readFileSync(baseFile, 'utf8'));
  const o = gateOpts(args);
  const g = gate(res, base, o);
  let g2 = null;
  if (args.includes('--confirm')) { const r2 = JSON.parse(fs.readFileSync(args[args.indexOf('--confirm') + 1], 'utf8')); g2 = gate(r2, base, o); }
  const cg = confirmGate(g, g2);
  printGate(res, base, g, cg);
  if (cg.verdict === 'INVALID') { console.log('refusing to promote: INVALID'); process.exit(2); }
  if (res.extra) { ledgerRow(res, { ...g, verdict: 'FAIL' }, false, 'not promoted: --extra candidates need a registry change (draft/mmproj), promote by editing registry.toml + llama-srvd reload'); console.log('refusing to promote a candidate that used --extra'); process.exit(2); }
  if (cg.verdict !== 'PASS') { ledgerRow(res, { ...g, verdict: cg.verdict }, false, 'not promoted'); console.log(`refusing to promote: ${cg.verdict}`); process.exit(2); }
  const conf = loadConf(); const ctl = Number(conf.CONTROL_PORT);
  const r = await control(ctl, 'POST', '/flags', { model: res.modelAlias, flags: res.flags.split(/\s+/).filter(Boolean) });   // the daemon rewrites registry.toml and reloads that model
  const st = r ? JSON.parse(r.body) : {};
  if (!r || r.status !== 200) { ledgerRow(res, g, false, `promote failed: /flags ${r?.status}`); throw new Error(`/flags failed: ${r?.status} ${JSON.stringify(st).slice(0, 300)}`); }
  const w = st.workers?.[res.modelAlias] ?? {};
  ledgerRow(res, g, true, `promoted; reload -> ${w.state} in ${w.coldStartSec}s (backup ${path.basename(st.flagsChanged?.backup ?? '-')})`);
  console.log(`promoted: ${res.modelAlias} flags <- "${res.flags}"  reload -> ${w.state} (${w.coldStartSec}s, rss ${w.rssMB} MB)`);
  recordBaseline(res, file);
}
/** The daily canary must not interrupt real work: skip while any model has requests in flight or was
 *  active in the last `quietMin` minutes. Pure, so the rule is testable. */
export function canaryBusy(status, quietMin = 10) {
  if (!status || !status.workers) return { busy: false };
  const ws = Object.values(status.workers);
  const inflight = ws.find((w) => (w.inFlight ?? 0) > 0);
  if (inflight) return { busy: true, why: `${inflight.alias} has ${inflight.inFlight} request(s) in flight` };
  const recent = ws.find((w) => w.state === 'ready' && typeof w.idleMin === 'number' && w.idleMin < quietMin);
  if (recent) return { busy: true, why: `${recent.alias} served a request ${recent.idleMin.toFixed(1)} min ago (< ${quietMin})` };
  return { busy: false };
}
/** > 5 % slower decode or > 50 % slower cache reuse than the baseline is a REGRESSION (both directions of noise are covered by the 3-rep median). */
export function canaryVerdict(base, m) {
  const dTg = base.medians.tg256 ? (m.tg256 - base.medians.tg256) / base.medians.tg256 : 0;
  const dRe = base.medians.reuseMs ? (m.reuseMs - base.medians.reuseMs) / base.medians.reuseMs : 0;
  return { dTg, dRe, verdict: dTg < -0.05 || dRe > 0.5 ? 'REGRESSION' : 'ok' };
}
/** Canary decision from (clean-rep) medians: no clean rep at all is `busy` — inconclusive, neither ok nor an alarm. */
export function canaryDecision(base, m) {
  const busyReps = (m.load ?? []).map((l, i) => (isBusy(l) ? i + 1 : 0)).filter(Boolean);
  const { dTg, dRe, verdict: measured } = canaryVerdict(base, m);
  return { dTg, dRe, busyReps, verdict: (m.cleanReps?.length ?? 3) < 2 ? 'busy' : measured };   // fewer than 2 clean of 3: inconclusive
}
async function cmdCanary(args) {
  const { opt } = parseOpts(args, {});
  if (opt.schedule || opt.unschedule) return scheduleCanary(opt);
  const c = resolveCandidate({ ...opt, flags: undefined, extra: undefined, noDraft: undefined, noMmproj: undefined, ctx: undefined, np: undefined });   // exactly the production config
  const base = baselineFile(c.mm.alias, c.runtimeName);
  if (!fs.existsSync(base)) { console.log(`CANARY: no baseline for ${c.mm.alias}@${c.runtimeName} (${base}) — run: node bench.mjs baseline <name>`); return; }
  const b = JSON.parse(fs.readFileSync(base, 'utf8'));
  const ctl = Number(c.conf.CONTROL_PORT);
  if (!opt.force) {
    const st = JSON.parse((await control(ctl, 'GET', '/status').catch(() => null))?.body || 'null');
    const { busy, why } = canaryBusy(st);
    if (busy) { console.log(`CANARY: skipped (${why}) — use --force to run anyway`); return; }
  }
  applyReasoningEffort(b.reasoningEffort ?? null);   // the canary measures the baseline's exact request shape
  const port = 2246;
  const prod = await holdProduction(c.conf);
  let srv; let m; let rss; let build;
  const sampler = startLoadSampler();
  try {
    srv = await startBenchServer(c, port);
    if (b.steady) { const heat = await preheat(port); console.log(`pre-heat: ${heat.firstTg?.toFixed(1)} -> ${heat.lastTg?.toFixed(1)} tok/s over ${heat.sec}s (steady-state baseline)`); }
    m = await measureCanary(port, `canary-${c.mm.alias}`, sampler);
    rss = rssMB(srv.child.pid); build = srv.info.build;
  } finally {
    sampler.stop();
    await srv?.stop();
    if (prod.held) await control(prod.ctl, 'POST', '/config', { HOLD: false });
  }
  const { dTg, dRe, busyReps, verdict } = canaryDecision(b, m);
  console.log(`canary ${c.mm.alias}@${c.runtimeName}: tg256 ${b.medians.tg256?.toFixed(1)} -> ${m.tg256?.toFixed(1)} (${(dTg * 100).toFixed(1)}%)  reuse ${b.medians.reuseMs?.toFixed(0)} -> ${m.reuseMs?.toFixed(0)} ms (${(dRe * 100).toFixed(1)}%)  rss ${b.medians.rssMB} -> ${rss} MB  flags "${c.flags.join(' ')}"  build ${build}`);
  if (busyReps.length) console.log(`  load: rep ${busyReps.join(', ')} under load (${m.load.filter((l) => l?.busy).map(fmtLoad).join('; ')}); medians use ${m.cleanReps.length} clean rep(s)`);
  console.log(`CANARY: ${verdict}`);
  const ts = new Date().toISOString();
  if (!fs.existsSync(CANARY)) fs.writeFileSync(CANARY, 'ts\tmodel\truntime\ttg256\ttg256_base\treuse_ms\treuse_ms_base\trss_mb\tbuild\tflags\tverdict\tnote\n');
  fs.appendFileSync(CANARY, [ts, c.mm.alias, c.runtimeName, m.tg256?.toFixed(1), b.medians.tg256?.toFixed(1), m.reuseMs?.toFixed(0), b.medians.reuseMs?.toFixed(0), rss, build, c.flags.join(' '), verdict].join('\t') + (busyReps.length ? `\tbusy reps ${busyReps.join(',')}` : '') + '\n');
  if (verdict === 'REGRESSION') {
    ledgerRow({ ts, name: `canary-${c.mm.alias}`, modelAlias: c.mm.alias, runtime: c.runtimeName, medians: { tg256: m.tg256, reuseMs: m.reuseMs, rssMB: rss }, loadSec: null, np: c.mm.parallel, mmproj: !!c.mm.mmproj, flags: c.flags.join(' ') },
      { goal: 'canary', verdict: 'REGRESSION' }, false, `tg256 ${(dTg * 100).toFixed(1)}% / reuse ${(dRe * 100).toFixed(1)}% vs ${path.basename(base)} (build ${build})`);
    process.exit(1);
  }
}
/** Install / remove the daily launchd job (local.llama-canary) that runs `bench.mjs canary`. */
export function canaryPlist({ node, bench, hour, minute, logDir, ledgerDir }) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${CANARY_LABEL}</string>
  <key>ProgramArguments</key><array><string>${esc(node)}</string><string>${esc(bench)}</string><string>canary</string></array>
  <key>EnvironmentVariables</key><dict><key>LLAMA_LEDGER_DIR</key><string>${esc(ledgerDir)}</string><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer></dict>
  <key>RunAtLoad</key><false/>
  <key>StandardOutPath</key><string>${esc(logDir)}/canary.log</string>
  <key>StandardErrorPath</key><string>${esc(logDir)}/canary.log</string>
</dict></plist>
`;
}
function scheduleCanary(opt) {
  const uid = process.getuid();
  const agents = path.join(os.homedir(), 'Library', 'LaunchAgents');
  const plist = path.join(agents, `${CANARY_LABEL}.plist`);
  const target = `gui/${uid}/${CANARY_LABEL}`;
  spawnSync('launchctl', ['bootout', target], { stdio: 'ignore' });   // exit 3 when not loaded: that is the no-op we want
  if (opt.unschedule) { fs.rmSync(plist, { force: true }); console.log(`canary schedule removed (${target})`); return; }
  const hour = Number(opt.hour ?? 4), minute = Number(opt.minute ?? 30);
  if (!(hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59)) throw new Error('--hour 0..23 --minute 0..59');
  const node = execFileSync('which', ['node'], { encoding: 'utf8' }).trim() || process.execPath;
  const logDir = path.join(os.homedir(), 'Library', 'Logs', 'llama-srvd'); fs.mkdirSync(logDir, { recursive: true }); fs.mkdirSync(agents, { recursive: true });
  fs.writeFileSync(plist, canaryPlist({ node, bench: fileURLToPath(import.meta.url), hour, minute, logDir, ledgerDir: LEDGER_DIR }));
  execFileSync('launchctl', ['bootstrap', `gui/${uid}`, plist], { stdio: 'inherit' });
  console.log(`canary scheduled daily at ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} (${target}); log ${logDir}/canary.log; it skips itself while the daemon is busy`);
}
// ---------- verify-baseline / compare ----------
/** Compare a re-measurement of the baseline's own config against the baseline. Drift in EITHER direction
 *  is reported: a baseline that is too slow flatters candidates, one that is too fast buries them. */
export function verifyTolerance(base, run, tol = {}) {
  const t = { speed: 0.08, reuse: 0.15, rss: 0.05, qualityTasks: 1, ...tol };
  const reps = { base: base.reps ?? null, run: run.reps ?? null, ok: (run.reps ?? 0) >= MIN_REPS && (base.reps ?? 0) >= MIN_REPS };
  const dirty = contaminatedReason('the re-measurement', run) ?? contaminatedReason('the baseline', base);
  if (dirty) return { verdict: 'INVALID', tol: t, rows: [], reps, reason: dirty };
  if (!!run.steady !== !!base.steady) return { verdict: 'INVALID', tol: t, rows: [], reps, reason: `mixed thermal states (${run.steady ? 'steady' : 'cold'} vs ${base.steady ? 'steady' : 'cold'})` };
  const rows = SPEED.map((k) => { const a = base.medians[k], b = run.medians[k]; const d = a ? (b - a) / a : 0; return { metric: k, base: a, run: b, delta: d, ok: Math.abs(d) <= t.speed }; });
  const ru = (() => { const a = base.medians.reuseMs, b = run.medians.reuseMs; const d = a ? (b - a) / a : 0; return { base: a, run: b, delta: d, ok: Math.abs(d) <= t.reuse }; })();
  const q = { base: Math.round(base.quality.score * base.quality.n), run: Math.round(run.quality.score * run.quality.n), n: base.quality.n };
  q.ok = q.base - q.run <= t.qualityTasks;
  const ms = (() => { const a = base.rssMB, b = run.rssMB; const d = a ? (b - a) / a : 0; return { base: a, run: b, delta: d, ok: Math.abs(d) <= t.rss }; })();
  const verdict = !reps.ok ? 'INVALID' : rows.every((r) => r.ok) && ru.ok && q.ok && ms.ok ? 'CONSISTENT' : 'DRIFT';
  return { verdict, tol: t, rows, reuse: ru, quality: q, memory: ms, reps };
}
export function printVerify(base, run, v) {
  console.log(`verify ${run.modelAlias}@${run.runtime}: "${run.name}" (${run.ts})  vs  baseline "${base.name}" (${base.ts})  flags "${run.flags}"  build ${run.serverBuild}${run.serverBuild !== base.serverBuild ? ` (baseline ${base.serverBuild})` : ''}  thermal: ${run.steady ? `steady (pre-heat ${run.steady.sec}s)` : 'cold'} vs ${base.steady ? `steady (pre-heat ${base.steady.sec}s)` : 'cold'}`);
  if (v.verdict === 'INVALID') { console.log(`  ${v.reason}`); console.log('VERIFY: INVALID (nothing compared)'); return; }
  for (const r of v.rows) console.log(`  ${r.ok ? 'ok ' : 'DRIFT'} ${r.metric.padEnd(7)} ${r.base?.toFixed(1)} -> ${r.run?.toFixed(1)}  (${(r.delta * 100).toFixed(1)}%, tol ±${(v.tol.speed * 100).toFixed(0)}%)`);
  console.log(`  ${v.reuse.ok ? 'ok ' : 'DRIFT'} reuse   ${v.reuse.base?.toFixed(0)} -> ${v.reuse.run?.toFixed(0)} ms (${(v.reuse.delta * 100).toFixed(1)}%, tol ±${(v.tol.reuse * 100).toFixed(0)}%)`);
  console.log(`  ${v.quality.ok ? 'ok ' : 'DRIFT'} quality ${v.quality.base}/${v.quality.n} -> ${v.quality.run}/${v.quality.n}  (tol -${v.tol.qualityTasks})`);
  console.log(`  ${v.memory.ok ? 'ok ' : 'DRIFT'} rss     ${v.memory.base} -> ${v.memory.run} MB (${(v.memory.delta * 100).toFixed(1)}%, tol ±${(v.tol.rss * 100).toFixed(0)}%)`);
  console.log(`  reps ${v.reps.run ?? '?'} vs baseline ${v.reps.base ?? '?'}  (clean reps ${run.cleanReps?.length ?? '?'} / ${base.cleanReps?.length ?? '?'})`);
  console.log(`VERIFY: ${v.verdict}${v.verdict === 'DRIFT' ? ' (same machine? OrbStack/other sessions running? macOS/llama.cpp updated? — re-record with: node bench.mjs baseline <name>)' : ''}`);
}
/** `alias@runtime`, a baseline/run path, or a bare run name under ledger/runs (newest match). */
export function resolveRef(ref) {
  if (!ref) throw new Error('compare <a> <b>: both sides required');
  if (fs.existsSync(ref)) return ref;
  if (/^[\w.-]+@[\w.-]+$/.test(ref)) { const f = baselineFile(...ref.split('@')); if (fs.existsSync(f)) return f; throw new Error(`no baseline for ${ref} (${f})`); }
  const cands = fs.existsSync(RUNS) ? fs.readdirSync(RUNS).filter((f) => f.endsWith(`-${ref}.json`)).sort() : [];
  if (!cands.length) throw new Error(`no run named "${ref}" under ${RUNS} (and no such file)`);
  return path.join(RUNS, cands.at(-1));
}
const LOWER_BETTER = new Set(['reuseMs', 'rssMB', 'load_s']);
/** Side-by-side rows of two results (any models): [label, a, b, delta%, better]. Pure. */
export function compareResults(a, b) {
  const pct = (x, y) => (typeof x === 'number' && typeof y === 'number' && x ? (y - x) / x : null);
  const rows = [
    { label: 'model', a: `${a.modelAlias}@${a.runtime}`, b: `${b.modelAlias}@${b.runtime}` },
    { label: 'build', a: a.serverBuild ?? a.serverVersion ?? '?', b: b.serverBuild ?? b.serverVersion ?? '?' },
    { label: 'flags', a: a.flags, b: b.flags },
    { label: 'draft/mmproj', a: `${a.draft?.type ?? '-'} / ${a.mmproj ? 'yes' : 'no'}`, b: `${b.draft?.type ?? '-'} / ${b.mmproj ? 'yes' : 'no'}` },
  ];
  for (const k of [...SPEED, 'reuseMs']) rows.push({ label: k, a: a.medians[k], b: b.medians[k], delta: pct(a.medians[k], b.medians[k]), lower: LOWER_BETTER.has(k) });
  rows.push({ label: 'rss_mb', a: a.rssMB, b: b.rssMB, delta: pct(a.rssMB, b.rssMB), lower: true });   // rss is a top-level field, not a median
  rows.push({ label: 'load_s', a: a.loadSec, b: b.loadSec, delta: pct(a.loadSec, b.loadSec), lower: true });
  rows.push({ label: 'quality', a: `${Math.round(a.quality.score * a.quality.n)}/${a.quality.n}`, b: `${Math.round(b.quality.score * b.quality.n)}/${b.quality.n}` });
  rows.push({ label: 'repetition_dup', a: a.repetition.dup, b: b.repetition.dup, lower: true });
  rows.push({ label: 'reps', a: a.reps, b: b.reps });
  for (const r of rows) {
    if (r.delta == null) continue;
    const better = r.lower ? r.delta < 0 : r.delta > 0; const worse = r.lower ? r.delta > 0 : r.delta < 0;
    if (Math.abs(r.delta) < 0.02) r.verdict = '≈'; else if (better) r.verdict = 'B+'; else if (worse) r.verdict = 'B−'; else r.verdict = '';
  }
  return rows;
}
const fmt = (x) => (typeof x === 'number' ? (Number.isInteger(x) ? String(x) : x.toFixed(1)) : String(x ?? ''));
/** Runs recorded before the registry existed carry only the model file name: recover alias/runtime from
 *  the registry (by file name) so gate/compare/defaultBaseline still address the right baseline. */
export function normalizeResult(res, reg = null) {
  if (!res.modelAlias || !res.runtime) {
    try { reg ??= loadRegistry(registryPath(), { conf: loadConf() }); } catch { reg = { models: [] }; }
    const m = reg.models.find((x) => path.basename(x.path) === res.model || x.alias === res.modelAlias);
    res.modelAlias ??= m?.alias ?? 'qwen4-gguf'; res.runtime ??= m?.runtime ?? 'brew';
  }
  return res;
}
function cmdCompare(args) {
  const { opt, pos } = parseOpts(args, {});
  const A = normalizeResult(JSON.parse(fs.readFileSync(resolveRef(pos[0]), 'utf8')));
  const B = normalizeResult(JSON.parse(fs.readFileSync(resolveRef(pos[1]), 'utf8')));
  const rows = compareResults(A, B);
  console.log(`compare  A = "${A.name}" (${A.modelAlias}@${A.runtime}, ${A.ts})   B = "${B.name}" (${B.modelAlias}@${B.runtime}, ${B.ts})   delta = B vs A;  B+ = B better, B− = B worse`);
  const head = ['metric', 'A', 'B', 'delta', ''];
  const out = rows.map((r) => [r.label, fmt(r.a), fmt(r.b), r.delta == null ? '' : `${r.delta >= 0 ? '+' : ''}${(r.delta * 100).toFixed(1)}%`, r.verdict ?? '']);
  if (opt.md) { console.log(`| ${head.join(' | ')} |`); console.log(`|${head.map(() => '---').join('|')}|`); for (const r of out) console.log(`| ${r.join(' | ')} |`); }
  else for (const r of [head, ...out]) console.log(r.join('\t'));
  if (opt.json) console.log(JSON.stringify(rows));
}
async function cmdVerifyBaseline(args) {
  const { opt, pos } = parseOpts(args, {});
  const ref = pos[0] || `${opt.model ?? loadRegistry(registryPath(), { conf: loadConf() }).default}@${opt.runtime ?? 'brew'}`;
  if (!/^[\w.-]+@[\w.-]+$/.test(ref)) throw new Error(`verify-baseline [<alias>@<runtime>] (got "${ref}")`);
  const [alias, runtime] = ref.split('@');
  const baseFile = baselineFile(alias, runtime);
  if (!fs.existsSync(baseFile)) throw new Error(`no baseline for ${ref} (${baseFile}) — run: node bench.mjs baseline <name> --model ${alias} --runtime ${runtime}`);
  const base = JSON.parse(fs.readFileSync(baseFile, 'utf8'));
  // the baseline's exact configuration, whatever the registry says today
  const c = resolveCandidate({ model: alias, runtime, flags: base.flags, ctx: base.ctx, np: base.np, noDraft: !base.draft, noMmproj: !base.mmproj, extra: base.extra || '' });
  const { file, result } = await measureCandidate(c, { name: `verify-${alias}`, reps: base.reps ?? MIN_REPS, reasoningEffort: base.reasoningEffort ?? null });
  const v = verifyTolerance(base, result, opt.tol !== undefined ? { speed: +opt.tol, reuse: +opt.tol } : {});
  printVerify(base, result, v);
  fs.mkdirSync(VERIFY_DIR, { recursive: true });
  const vf = path.join(VERIFY_DIR, `${result.ts.replace(/[:.]/g, '-')}-${alias}@${runtime}.json`);
  fs.writeFileSync(vf, JSON.stringify({ ...result, verify: v, baseline: baseFile }, null, 2));
  console.log(`verify report -> ${vf}`);
  if (opt.update && v.verdict !== 'INVALID') { recordBaseline(result, file); console.log('baseline updated to this run (--update)'); }
  if (v.verdict !== 'CONSISTENT') process.exit(1);
}
function cmdLedger(args) {
  if (!fs.existsSync(LEDGER)) return console.log('(ledger empty)');
  const [head, ...rows] = fs.readFileSync(LEDGER, 'utf8').trim().split('\n').map((l) => l.split('\t'));
  if (args.includes('--md')) { console.log(`| ${head.join(' | ')} |`); console.log(`|${head.map(() => '---').join('|')}|`); for (const r of rows) console.log(`| ${r.join(' | ')} |`); }
  else console.log([head, ...rows].map((r) => r.join('\t')).join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'run') await cmdRun(rest);
    else if (cmd === 'baseline') await cmdRun(rest, { asBaseline: true });
    else if (cmd === 'verify-baseline') await cmdVerifyBaseline(rest);
    else if (cmd === 'compare') cmdCompare(rest);
    else if (cmd === 'gate') await cmdGate(rest);
    else if (cmd === 'promote') await cmdPromote(rest);
    else if (cmd === 'canary') await cmdCanary(rest);
    else if (cmd === 'ledger') cmdLedger(rest);
    else { console.error('usage: bench.mjs run|baseline|verify-baseline|compare|gate|promote|canary|ledger'); process.exit(2); }
  } catch (e) { console.error(e.stack || e); process.exit(1); }
}
