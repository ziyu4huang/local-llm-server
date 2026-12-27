// gate.test.mjs — the promotion rules as pure functions (no server involved).
import test from 'node:test';
import assert from 'node:assert/strict';
import { gate, confirmGate, median, MIN_REPS } from '../bench/bench.mjs';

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

test('median: odd/even counts and non-numbers', () => {
  assert.equal(median([3, 1, 2]), 2); assert.equal(median([4, 1, 2, 3]), 3); assert.equal(median(['x']), null); assert.equal(median([]), null);
});
