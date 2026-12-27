// baseline.test.mjs — the self-develop-loop baseline tools as pure functions: verify tolerance,
// side-by-side compare, the canary's busy rule and verdict, the launchd plist, legacy-run
// normalisation and reference resolution (no server involved; the ledger dir is a temp dir).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LEDGER = fs.mkdtempSync(path.join(os.tmpdir(), 'lls-baseline-'));
process.env.LLAMA_LEDGER_DIR = LEDGER;
const B = await import('../bench/bench.mjs');
const { gate, verifyTolerance, compareResults, canaryBusy, parseOpts, canaryVerdict, canaryDecision, canaryPlist, normalizeResult, resolveRef, MIN_REPS, isBusy, aggregateLoad, fmtLoad, cleanMedians, otherCpu, parsePs, isSteady, STEADY } = B;

const MED = { tg256: 82, tg32k: 72, pp8k: 1320, pp32k: 1341, reuseMs: 450, par2: 108, rssMB: 50000 };
const res = (over = {}) => ({ name: 'r', ts: '2026-12-27T00:00:00.000Z', modelAlias: 'qwen4-gguf', runtime: 'brew', serverBuild: 'b13368', serverVersion: 1, flags: '--jinja -fa on', draft: null, mmproj: true, reps: 3, loadSec: 3.2, rssMB: MED.rssMB, medians: { ...MED }, quality: { score: 28 / 30, n: 30 }, repetition: { dup: 0, lines: 50 }, ...over });
const withMed = (patch) => ({ ...MED, ...patch });

test('verify: the baseline re-measured within tolerance is CONSISTENT; drift in either direction is DRIFT', () => {
  assert.equal(verifyTolerance(res(), res({ name: 'again', medians: withMed({ tg256: 85, reuseMs: 470, rssMB: 51000 }) })).verdict, 'CONSISTENT');
  assert.equal(verifyTolerance(res(), res({ medians: withMed({ tg256: 75 }) })).verdict, 'DRIFT');        // -8.5% slower
  assert.equal(verifyTolerance(res(), res({ medians: withMed({ tg256: 90 }) })).verdict, 'DRIFT');     // +9.8% faster: the baseline is stale too
  assert.equal(verifyTolerance(res(), res({ medians: withMed({ reuseMs: 560 }) })).verdict, 'DRIFT');  // +24%
  assert.equal(verifyTolerance(res(), res({ quality: { score: 26 / 30, n: 30 } })).verdict, 'DRIFT'); // -2 tasks (tol 1)
  assert.equal(verifyTolerance(res(), res({ quality: { score: 27 / 30, n: 30 } })).verdict, 'CONSISTENT');
  assert.equal(verifyTolerance(res(), res({ reps: 2 })).verdict, 'INVALID');
  assert.equal(verifyTolerance(res(), res({ medians: withMed({ tg256: 75 }) }), { speed: 0.12 }).verdict, 'CONSISTENT', 'tolerance is a parameter');
});

test('compare: B vs A deltas with direction (lower is better for reuse/rss/load) and a 2% dead band', () => {
  const rows = compareResults(res({ name: 'A' }), res({ name: 'B', modelAlias: 'glimmer-15-30b', medians: withMed({ tg256: 90, reuseMs: 500 }), rssMB: 40000, loadSec: 20 }));
  const r = Object.fromEntries(rows.map((x) => [x.label, x]));
  assert.equal(r.model.a, 'qwen4-gguf@brew'); assert.equal(r.model.b, 'glimmer-15-30b@brew');
  assert.equal(r.tg256.verdict, 'B+'); assert.equal(r.tg256.delta.toFixed(3), '0.098');
  assert.equal(r.reuseMs.verdict, 'B−', 'slower cache reuse is worse'); assert.equal(r.rss_mb.verdict, 'B+', 'less memory is better');
  assert.equal(r.load_s.verdict, 'B−');
  assert.equal(rows.find((x) => x.label === 'pp8k').verdict, '≈');
  assert.equal(r.quality.a, '28/30');
});

test('canary: skips while a model has requests in flight or served one in the last 10 minutes', () => {
  assert.deepEqual(canaryBusy(null), { busy: false }, 'daemon unreachable is not "busy" (holdProduction handles it)');
  const w = (alias, state, inFlight, idleMin) => ({ [alias]: { alias, state, inFlight, idleMin } });
  assert.equal(canaryBusy({ workers: w('q', 'ready', 1, 30) }).busy, true);
  assert.equal(canaryBusy({ workers: w('q', 'ready', 0, 3.5) }).busy, true);
  assert.match(canaryBusy({ workers: w('q', 'ready', 0, 3.5) }).why, /3\.5 min ago/);
  assert.equal(canaryBusy({ workers: w('q', 'ready', 0, 45) }).busy, false);
  assert.equal(canaryBusy({ workers: w('q', 'unloaded', 0, 0) }).busy, false, 'an idle-released model is not activity');
  assert.equal(canaryBusy({ workers: w('q', 'ready', 0, 3.5) }, 2).busy, false, 'the quiet window is a parameter');
});

test('canary: > 5% slower decode or > 50% slower reuse is a REGRESSION', () => {
  const base = res();
  assert.equal(canaryVerdict(base, { tg256: 80, reuseMs: 500 }).verdict, 'ok');
  assert.equal(canaryVerdict(base, { tg256: 77.5, reuseMs: 450 }).verdict, 'REGRESSION');   // -5.5%
  assert.equal(canaryVerdict(base, { tg256: 82, reuseMs: 700 }).verdict, 'REGRESSION');    // +55%
  assert.equal(canaryVerdict(base, { tg256: 90, reuseMs: 300 }).verdict, 'ok');
});

test('load guard: what counts as busy, how a window is folded, and that only clean reps feed the medians', () => {
  const snap = (o) => ({ docker: false, download: false, orb: 0, other: 0, load1: 1, busy: false, ...o });
  assert.equal(isBusy(snap()), false);
  assert.equal(isBusy(snap({ docker: true })), true, 'a docker run is busy even before its CPU shows');
  assert.equal(isBusy(snap({ download: true })), true);
  assert.equal(isBusy(snap({ orb: 60 })), true); assert.equal(isBusy(snap({ orb: 59 })), false);
  assert.equal(isBusy(snap({ other: 400 })), true, 'four cores of other processes'); assert.equal(isBusy(snap({ other: 399 })), false);
  assert.equal(isBusy(snap({ load1: 9 })), false, 'the load average is recorded, never judged: the bench server itself pushes it past 4');
  assert.equal(isBusy(snap({ win: 50 })), true, 'heavy GUI compositing is GPU contention'); assert.equal(isBusy(snap({ win: 30 })), false, 'the DSH web GUI alone sits at ~30 %');
  assert.equal(isBusy(null), false);
  // the per-process view: the bench server and OrbStack never count toward "other" (OrbStack has its own rule)
  const procs = B.parsePs('%CPU COMM\n  12.5 /Applications/OrbStack.app/X/OrbStack Helper\n 400.0 /opt/homebrew/bin/llama-server\n 150.2 /path/to/clang\n   3.1 /System/App/Safari\n garbled line');
  assert.deepEqual(procs.map((p) => p.comm), ['OrbStack Helper', 'llama-server', 'clang', 'Safari']);
  assert.equal(B.otherCpu(procs), 153, 'clang + Safari only');
  assert.equal(B.otherCpu([]), 0);
  const a = aggregateLoad([snap(), snap({ docker: true, orb: 113, other: 420, win: 55, load1: 5.8 }), snap({ orb: 30 })]);
  assert.equal(a.samples, 3); assert.equal(a.busy, true); assert.equal(a.maxOrb, 113); assert.equal(a.maxOther, 420); assert.equal(a.maxLoad1, 5.8);
  assert.deepEqual(a.reasons, ['docker run', 'orbstack 113%', 'other cpu 420%', 'gui (WindowServer 55%)']);
  assert.equal(aggregateLoad([]).busy, false); assert.equal(aggregateLoad([null, undefined]).samples, 0);
  assert.match(fmtLoad(a), /^BUSY \(docker run, orbstack 113%, other cpu 420%, gui \(WindowServer 55%\)\)$/);
  assert.match(fmtLoad(aggregateLoad([snap()])), /^clean \(orb <=0%, other cpu <=0%, load <=1\)$/);
  assert.equal(fmtLoad(null), 'no samples');
  // five reps, 1-3 clean, 4-5 measured under load: medians come from the clean reps only
  const m = { tg256: [95.9, 91.3, 95.0, 86.0, 68.9], load: [snap(), snap(), snap(), snap({ docker: true }), snap({ docker: true, load1: 5 })] };
  const { cleanReps, tg256 } = cleanMedians(m, ['tg256']);
  assert.deepEqual(cleanReps, [0, 1, 2]); assert.equal(tg256, 95.0, 'median of the three clean reps, not 91.3 of all five');
  const allBusy = cleanMedians({ tg256: [50, 60], load: [snap({ docker: true }), snap({ docker: true })] }, ['tg256']);
  assert.deepEqual(allBusy.cleanReps, []); assert.equal(allBusy.tg256, 60, 'every rep busy: the raw median is kept for the record, the run itself is refused');
});

test('canary decision: with no clean rep the verdict is busy (inconclusive), never an alarm', () => {
  const base = res();
  const busy = { busy: true, reasons: ['docker run'] };
  assert.equal(canaryDecision(base, { tg256: 80, reuseMs: 450, load: [null, null, null], cleanReps: [0, 1, 2] }).verdict, 'ok');
  assert.equal(canaryDecision(base, { tg256: 77, reuseMs: 450, load: [busy, busy, busy], cleanReps: [] }).verdict, 'busy');
  assert.deepEqual(canaryDecision(base, { tg256: 77, reuseMs: 450, load: [busy, busy, busy], cleanReps: [] }).busyReps, [1, 2, 3]);
  assert.equal(canaryDecision(base, { tg256: 77, reuseMs: 450, load: [busy, null, null], cleanReps: [1, 2] }).verdict, 'REGRESSION', 'a clean-rep median that is slow is still an alarm');
  assert.equal(canaryDecision(base, { tg256: 80, reuseMs: 450, load: [null, null, null], cleanReps: [0, 1, 2] }).verdict, 'ok');
});

test('canary plist: label, calendar time, paths, escaping, no RunAtLoad', () => {
  const xml = canaryPlist({ node: '/opt/homebrew/bin/node', bench: '/Users/x/local-llm-server/bench/bench.mjs', hour: 4, minute: 30, logDir: '/Users/x/Library/Logs/llama-srvd', ledgerDir: '/Users/x/local-llm-server/ledger' });
  assert.match(xml, /<string>local\.llama-canary<\/string>/);
  assert.match(xml, /<key>Hour<\/key><integer>4<\/integer><key>Minute<\/key><integer>30<\/integer>/);
  assert.match(xml, /<string>canary<\/string>/);
  assert.match(xml, /<key>RunAtLoad<\/key><false\/>/);
  assert.match(xml, /LLAMA_LEDGER_DIR/);
  const esc = canaryPlist({ node: '/a&b<c>', bench: 'x', hour: 0, minute: 0, logDir: '/l', ledgerDir: '/d' });
  assert.match(esc, /\/a&amp;b&lt;c&gt;/);
});

test('normalizeResult: pre-registry runs recover alias/runtime from the registry by model file name', () => {
  const reg = { models: [{ alias: 'qwen4-gguf', runtime: 'brew', path: '~/Models/x/Qwen4-35B-A3B-Q4_K_M.gguf' }] };
  const r = normalizeResult({ name: 'old', model: 'Qwen4-35B-A3B-Q4_K_M.gguf', reps: 3 }, reg);
  assert.equal(r.modelAlias, 'qwen4-gguf'); assert.equal(r.runtime, 'brew');
  const unk = normalizeResult({ name: 'old', model: 'mystery.gguf' }, { models: [] });
  assert.equal(unk.modelAlias, 'qwen4-gguf', 'the historical default, as defaultBaseline always assumed');
  const keep = normalizeResult({ modelAlias: 'glimmer-15-30b', runtime: 'pinned', model: 'x.gguf' }, reg);
  assert.equal(keep.modelAlias, 'glimmer-15-30b'); assert.equal(keep.runtime, 'pinned', 'explicit values are kept');
});

test('resolveRef: files, alias@runtime baselines, bare run names (newest wins)', () => {
  fs.mkdirSync(path.join(LEDGER, 'runs'), { recursive: true }); fs.mkdirSync(path.join(LEDGER, 'baseline'), { recursive: true });
  fs.writeFileSync(path.join(LEDGER, 'runs', '2026-01-01T00-00-00-000Z-cand.json'), '{}');
  fs.writeFileSync(path.join(LEDGER, 'runs', '2026-01-02T00-00-00-000Z-cand.json'), '{}');
  fs.writeFileSync(path.join(LEDGER, 'baseline', 'qwen4-gguf@brew.json'), '{}');
  assert.equal(resolveRef('cand'), path.join(LEDGER, 'runs', '2026-01-02T00-00-00-000Z-cand.json'));
  assert.equal(resolveRef('qwen4-gguf@brew'), path.join(LEDGER, 'baseline', 'qwen4-gguf@brew.json'));
  const abs = path.join(LEDGER, 'runs', '2026-01-01T00-00-00-000Z-cand.json');
  assert.equal(resolveRef(abs), abs);
  assert.throws(() => resolveRef('nope@nowhere'), /no baseline/);
  assert.throws(() => resolveRef('never-ran'), /no run named/);
  assert.throws(() => resolveRef(undefined), /both sides/);
  fs.rmSync(LEDGER, { recursive: true, force: true });
});

test('reasoning effort: thinking models get a wire-level effort and a wider answer budget; off restores thinking-off kwargs', () => {
  const A = B.applyReasoningEffort, shape = B.requestShape;
  A(null); assert.deepEqual(shape().think, { chat_template_kwargs: { enable_thinking: false } }); assert.equal(shape().qualityMax, 24); assert.equal(shape().reasoningEffort, null);
  A('low'); assert.deepEqual(shape().think, { reasoning_effort: 'low' }); assert.equal(shape().qualityMax, 200); assert.equal(shape().reasoningEffort, 'low');
  assert.throws(() => A('none'), /must be one of/); assert.throws(() => A('minimal'), /must be one of/);
  A('off'); assert.equal(shape().reasoningEffort, null); assert.deepEqual(shape().think, { chat_template_kwargs: { enable_thinking: false } });
  for (const l of B.REASONING_EFFORTS) { A(l); assert.equal(shape().reasoningEffort, l); }
  A(null);
});

test('steady state: the plateau needs minSec of pre-heat AND a stable tail; gate/verify refuse mixed thermal states', () => {
  const c = (t, tg) => ({ t, tg });
  assert.equal(isSteady([]), false);
  // stable from the start but too early: not steady (the GPU throttles only after ~2 min)
  assert.equal(isSteady([c(10000, 100), c(25000, 100), c(40000, 100)]), false, 'under minSec');
  // 150 s+ with a stable tail at the throttled plateau
  assert.equal(isSteady([c(10000, 100), c(25000, 100), c(40000, 99), c(155000, 86), c(170000, 85), c(185000, 86)]), true);
  // still falling: 100 -> 87 -> 82 is not a plateau
  assert.equal(isSteady([c(10000, 100), c(25000, 100), c(40000, 99), c(155000, 100), c(170000, 87), c(185000, 82)]), false);
  // a stricter tolerance is a parameter
  assert.equal(isSteady([c(155000, 86), c(170000, 85), c(185000, 86)], { ...STEADY, stableRel: 0.005 }), false);
  // mixed thermal states are INVALID on either side (legacy runs without `steady` count as cold)
  const base = () => res({ name: 'base' });
  const steadyRun = (over = {}) => res({ steady: { reached: true, sec: 190, firstTg: 100.4, lastTg: 85.1, curve: [] }, ...over });
  assert.equal(gate(steadyRun(), base()).verdict, 'INVALID');
  assert.match(gate(steadyRun(), base()).reason, /mixed thermal states \(candidate steady, baseline cold\)/);
  assert.equal(gate(res(), steadyRun({ name: 'base' })).verdict, 'INVALID');
  assert.equal(verifyTolerance(steadyRun(), base()).verdict, 'INVALID');
  assert.equal(gate(steadyRun(), steadyRun({ name: 'base' })).verdict, 'NEUTRAL', 'both steady: comparable (a verdict, no gain)');
});

test('parseOpts: kebab-case options map to camelCase keys for both value and boolean options (they were silently lower-cased)', () => {
  const { opt, pos } = parseOpts(['base-x', '--model', 'm', '--reps', '5', '--reasoning-effort', 'low', '--no-mmproj', '--no-steady', '--allow-busy', '--port', '2246'], { reps: 3, port: 2246, goal: null });
  assert.deepEqual(pos, ['base-x']);
  assert.equal(opt.model, 'm'); assert.equal(opt.reps, '5'); assert.equal(opt.reasoningEffort, 'low'); assert.equal(opt.port, '2246');
  assert.equal(opt.noMmproj, true); assert.equal(opt.noSteady, true); assert.equal(opt.allowBusy, true);
  assert.equal('reasoningeffort' in opt, false); assert.equal('nommproj' in opt, false);
});
