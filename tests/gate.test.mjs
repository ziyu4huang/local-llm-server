// gate.test.mjs — the promotion rules as pure functions (no server involved).
import test from 'node:test';
import assert from 'node:assert/strict';
import { gate, confirmGate, median, verifyTolerance, MIN_REPS, isContaminated } from '../bench/bench.mjs';

// candidate: goal +9.8%, every guard within -2%..+10%, same quality and repetition
const MED = { tg256: 90, tg32k: 72, pp8k: 1300, pp32k: 1300, reuseMs: 460, par2: 110, rssMB: 50000 };
const BASE_MED = { tg256: 82, tg32k: 72, pp8k: 1320, pp32k: 1320, reuseMs: 450, par2: 108, rssMB: 49000 };
const run = (over = {}) => ({ name: 'cand', goal: 'tg256', modelAlias: 'm', runtime: 'brew', reps: 3, medians: { ...MED }, quality: { score: 28 / 30, n: 30 }, repetition: { dup: 0, lines: 50 }, ...over });
const base = (over = {}) => run({ name: 'base', medians: { ...BASE_MED }, ...over });
const withMed = (patch) => ({ ...run().medians, ...patch });

test('gate: PASS needs the goal gain and every guard inside tolerance', () => {
  const g = gate(run(), base());
  assert.equal(g.verdict, 'PASS');
  assert.equal(g.rows.find((r) => r.role === 'goal').metric, 'tg256');
  assert.ok(g.rows.every((r) => r.ok));
});

test('gate: a guard outside -2% is FAIL even when the goal is met', () => {
  const g = gate(run({ medians: withMed({ tg32k: 70 }) }), base());   // -2.8%
  assert.equal(g.verdict, 'FAIL');
  assert.equal(g.rows.find((r) => r.metric === 'tg32k').ok, false);
});

test('gate: a gain below the threshold is NEUTRAL, a quality drop is FAIL', () => {
  assert.equal(gate(run({ medians: withMed({ tg256: 84 }) }), base()).verdict, 'NEUTRAL');   // +2.4%
  assert.equal(gate(run({ quality: { score: 27 / 30, n: 30 } }), base()).verdict, 'FAIL');
  assert.equal(gate(run({ repetition: { dup: 2, lines: 50 } }), base()).verdict, 'FAIL');
  assert.equal(gate(run({ repetition: { dup: 1, lines: 50 } }), base()).verdict, 'PASS');  // +1 duplicate tolerated
});

test('gate: reuse guard (+10%) and the reuse goal', () => {
  assert.equal(gate(run({ medians: withMed({ reuseMs: 520 }) }), base()).verdict, 'FAIL');   // +15.5%
  assert.equal(gate(run({ medians: withMed({ reuseMs: 400 }), goal: 'reuse' }), base()).verdict, 'PASS'); // -11%
  assert.equal(gate(run({ medians: withMed({ reuseMs: 430 }), goal: 'reuse' }), base()).verdict, 'NEUTRAL'); // -4.4%
});

test('gate: the goal can be any speed metric or rss', () => {
  assert.equal(gate(run({ medians: withMed({ pp32k: 1400 }), goal: 'pp32k' }), base()).verdict, 'PASS'); // +6%
  assert.equal(gate(run({ medians: withMed({ rssMB: 44000 }), goal: 'rss' }), base()).verdict, 'PASS');   // -10%
});

test('gate: confirmation run must also pass', () => {
  const ok = gate(run(), base());
  assert.equal(confirmGate(ok, null).verdict, 'PASS');
  assert.equal(confirmGate(ok, gate(run(), base())).verdict, 'PASS');
  assert.equal(confirmGate(ok, gate(run({ medians: withMed({ tg256: 83 }) }), base())).verdict, 'NEUTRAL');   // second run inside noise
  assert.equal(confirmGate(ok, gate(run({ quality: { score: 1 / 30, n: 30 } }), base())).verdict, 'FAIL');
});

test('gate: fewer than MIN_REPS reps on either side is INVALID (never a verdict, never ledgered)', () => {
  assert.equal(MIN_REPS, 3);
  const thin = gate(run({ reps: 2 }), base());
  assert.equal(thin.verdict, 'INVALID'); assert.match(thin.reason, /reps < 3/);
  assert.equal(gate(run(), base({ reps: 1 })).verdict, 'INVALID', 'a thin baseline is not a reference either');
  assert.equal(gate(run({ reps: undefined }), base()).verdict, 'INVALID');
  assert.equal(confirmGate(thin, gate(run(), base())).verdict, 'INVALID');
  assert.equal(confirmGate(gate(run(), base()), thin).verdict, 'INVALID');
  assert.equal(gate(run({ reps: 5 }), base()).verdict, 'PASS', 'more reps is fine');
});

test('gate/verify: a run measured under load is INVALID on either side (the load sampler flagged reps)', () => {
  const busy = { busy: true, reasons: ['docker run', 'orbstack 113%'], samples: 20, maxOrb: 113, maxLoad1: 5.8 };
  const contaminated = (over = {}) => run({ load: { perRep: [null, busy, busy], busyReps: [2, 3], contaminated: true, cleanReps: [0] }, ...over });
  const g = gate(contaminated(), base());
  assert.equal(g.verdict, 'INVALID'); assert.match(g.reason, /candidate measured under load \(reps 2, 3: docker run\+orbstack 113%/);
  assert.equal(gate(run(), contaminated({ name: 'base' })).verdict, 'INVALID', 'a contaminated baseline is no reference');
  assert.match(gate(run(), contaminated({ name: 'base' })).reason, /the baseline measured under load/);
  assert.equal(gate(run(), base()).verdict, 'PASS', 'runs without a load record (pre-sampler) are still gateable');
  assert.equal(gate(run(), base()).clean.cand, null, 'and their clean-rep count is unknown, not zero');
  const clean = { busy: false, reasons: [], samples: 20, maxOrb: 0, maxLoad1: 1 };
  // 5 reps of which 3 clean and 2 busy: still a measurement (medians need >= 3 clean reps), busy reps on record
  const mostly = run({ cleanReps: [0, 1, 2], load: { perRep: [clean, clean, clean, busy, busy], busyReps: [4, 5], cleanReps: [0, 1, 2], contaminated: false } });
  assert.equal(MIN_REPS, 3);
  assert.equal(gate(mostly, base()).verdict, 'PASS');
  assert.equal(verifyTolerance(run(), mostly).verdict !== 'INVALID', true, 'a baseline with 3 clean of 5 reps is a reference');
  assert.equal(gate(run({ cleanReps: [0, 1], load: { perRep: [clean, clean, busy], busyReps: [3], cleanReps: [0, 1], contaminated: true } }), base()).verdict, 'INVALID', '2 clean reps is below the minimum');
  assert.equal(isContaminated([0, 1, 2]), false); assert.equal(isContaminated([0, 1]), true); assert.equal(isContaminated([]), true); assert.equal(isContaminated(undefined), true);
  assert.equal(gate(run({ cleanReps: [0, 1, 2], load: { perRep: [clean, clean, clean], busyReps: [], contaminated: false, cleanReps: [0, 1, 2] } }), base()).verdict, 'PASS');
  assert.equal(verifyTolerance(contaminated(), base()).verdict, 'INVALID');
  assert.equal(verifyTolerance(run(), contaminated({ name: 'base' })).verdict, 'INVALID');
});

test('median: odd/even counts and non-numbers', () => {
  assert.equal(median([3, 1, 2]), 2); assert.equal(median([4, 1, 2, 3]), 3); assert.equal(median(['x']), null); assert.equal(median([]), null);
});
