// plugin.test.mjs — the DSH plugin's pure half: default paths anchored at the repo (the plugin
// lives one directory deeper than the rest of the repo, so every ".." is off by one if it drifts),
// config overrides, the ledger reader and the status summary. `apply()` needs a cordis ctx and is
// exercised live (plugin_manager + cordis_inspect Tool.listTools), not here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig, readLedger, summarize } from '../plugin/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('plugin: the default ledger path is <repo>/ledger/runs.tsv and the file exists (L011)', () => {
  const cfg = resolveConfig();
  assert.equal(cfg.ledgerPath, path.join(ROOT, 'ledger', 'runs.tsv'));
  assert.equal(cfg.controlUrl, 'http://127.0.0.1:1237');
  assert.ok(fs.existsSync(cfg.ledgerPath), `default ledger path missing on disk: ${cfg.ledgerPath}`);
  // the one ".." that build-bar.sh and the plugin both rely on: plugin/ -> <repo>
  assert.ok(fs.existsSync(path.join(ROOT, 'plugin', 'icon.svg')), 'bin/build-bar.sh icons the bar app from plugin/icon.svg');
});

test('plugin: explicit config wins and a trailing slash on controlUrl is dropped', () => {
  const cfg = resolveConfig({ controlUrl: 'http://127.0.0.1:9999/', ledgerPath: '/tmp/lls-ledger.tsv' });
  assert.equal(cfg.controlUrl, 'http://127.0.0.1:9999');
  assert.equal(cfg.ledgerPath, '/tmp/lls-ledger.tsv');
});

test('plugin: readLedger returns the header keys per row, and an empty shape for a missing file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lls-plugin-'));
  try {
    const f = path.join(dir, 'runs.tsv');
    assert.deepEqual(readLedger(f), { path: f, head: [], rows: [] });
    fs.writeFileSync(f, 'ts\tname\tverdict\n2026-01-01\tx\tPASS\n');
    const led = readLedger(f);
    assert.deepEqual(led.head, ['ts', 'name', 'verdict']);
    assert.deepEqual(led.rows, [{ ts: '2026-01-01', name: 'x', verdict: 'PASS' }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plugin: summarize reports an unreachable daemon, an empty registry and per-model state', () => {
  assert.match(summarize(null), /not reachable/);
  assert.match(summarize({ state: 'ready', workers: {} }), /no models in the registry/);
  const s = summarize({
    state: 'ready', default: 'a', active: 'a', conf: { listenPort: 1235 },
    workers: { a: { alias: 'a', state: 'ready', rssMB: 1024, pid: 7, upSec: 120, inFlight: 0, tg: 50, model: { enabled: false } },
               b: { alias: 'b', state: 'unloaded', model: {} } },
  });
  assert.match(s, /local llm server ready/);
  assert.match(s, /● a ready · 1\.0 GB · pid 7 · up 2 min/);
  assert.match(s, /\(disabled\)/);
  assert.match(s, /○ b RAM released/);
  assert.match(s, /port 1235/);
});
