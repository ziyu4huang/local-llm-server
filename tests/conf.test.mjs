// conf.test.mjs — server.conf parsing (inline comments!), numeric fallbacks, the NaN port guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConf, confWarnings, DEFAULTS, writeConfKeys } from '../srvd/conf.mjs';
import { createDaemon } from '../srvd/srvd.mjs';

test('conf: inline comments after a value are stripped; quoted values and ~/$HOME expand', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lls-conf-'));
  const f = path.join(dir, 'server.conf');
  fs.writeFileSync(f, [
    '# full-line comment',
    'UPSTREAM_PORT=1236        # first model port',
    'LOG_DIR=$HOME/Logs/x # trailing',
    'PRELOAD="none"  # quoted',
    "IDLE_MIN='30'",
    'BAD=   # empty value',
    'FLAGS_A=--jinja -fa on',
    '',
  ].join('\n'));
  const c = loadConf(f);
  assert.equal(c.UPSTREAM_PORT, '1236');
  assert.equal(c.LOG_DIR, `${os.homedir()}/Logs/x`);
  assert.equal(c.PRELOAD, 'none');
  assert.equal(c.IDLE_MIN, '30');
  assert.equal(c.BAD, '');
  assert.equal(c.FLAGS_A, '--jinja -fa on');
});

test('conf: a non-numeric port never reaches listen() — it falls back and is reported', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lls-conf-'));
  const f = path.join(dir, 'server.conf');
  fs.writeFileSync(f, 'UPSTREAM_PORT=abc   # oops\nIDLE_MIN=\n');
  const c = loadConf(f);
  assert.equal(c.UPSTREAM_PORT, DEFAULTS.UPSTREAM_PORT);
  assert.equal(c.IDLE_MIN, DEFAULTS.IDLE_MIN);
  const w = confWarnings({ ...c, UPSTREAM_PORT: 'abc', IDLE_MIN: '' });
  assert.ok(w.some((x) => x.startsWith('UPSTREAM_PORT="abc"')), w.join('\n'));
  assert.ok(w.some((x) => x.startsWith('IDLE_MIN=""')), w.join('\n'));
  assert.deepEqual(confWarnings(c), []);
  // and if a NaN sneaks past loadConf anyway, the daemon fails fast with a clear error instead of
  // spinning in while (used.has(NaN)) (a Set stores NaN, so has(NaN) was true forever)
  const reg = { default: '', warnings: [], runtimes: {}, models: [{ alias: 'a', invalid: [], enabled: true, klass: 'primary', aliases: [], flags: [], meta: {} }, { alias: 'b', invalid: [], enabled: true, klass: 'primary', aliases: [], flags: [], meta: {} }] };
  assert.throws(() => createDaemon({ conf: { ...c, UPSTREAM_PORT: 'nope' }, registry: reg, log: () => {}, housekeeping: false }), /UPSTREAM_PORT="nope" is not a valid port/);
  const d = createDaemon({ conf: c, registry: reg, log: () => {}, housekeeping: false });
  assert.ok(d.workers.get('a').port > 0 && d.workers.get('b').port > 0, 'ports assigned for two models');
});

test('conf: writeConfKeys updates or appends keys without clobbering the rest', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lls-conf-'));
  const f = path.join(dir, 'server.conf');
  fs.writeFileSync(f, 'IDLE_MIN=30\n# comment\nLISTEN_PORT=1235\n');
  writeConfKeys(f, { IDLE_MIN: 7, PRELOAD: 'sidecars' });
  const txt = fs.readFileSync(f, 'utf8');
  assert.match(txt, /^IDLE_MIN=7$/m); assert.match(txt, /^# comment$/m); assert.match(txt, /^PRELOAD=sidecars$/m);
  assert.equal(loadConf(f).IDLE_MIN, '7');
});
