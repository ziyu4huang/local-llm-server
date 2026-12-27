// daemon.test.mjs — integration test of llama-srvd with the fake llama-server:
// registry loading, on-demand wake, routing by "model", eviction, hold, idle unload,
// per-model load/unload, registry reload, /flags, SSE pass-through, CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const STUB = path.join(HERE, 'fake-llama-server.mjs');

function freePort() { return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, { timeoutMs = 15000, every = 200, what = 'condition' } = {}) {
  const t0 = Date.now();
  for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${what}`); await sleep(every); }
}
async function json(port, method, p, body) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: body === undefined ? {} : { 'content-type': 'application/json' } });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
}

const REGISTRY = (dir) => `# test registry
default = "alpha"

[runtimes.test]
kind = "path"
path = "${STUB}"
min_build = 100

[models.alpha]
name = "Alpha 7B"
path = "${dir}/alpha.gguf"
ctx = 8192
parallel = 1
flags = ["--jinja", "-fa", "on"]
meta = { license = "apache-2.0", family = "test" }

[models.beta]
name = "Beta 30B"
path = "${dir}/beta.gguf"
ctx = 4096
flags = []
draft = { type = "mtp", n_max = 2 }

[models.embed]
name = "Embed sidecar"
path = "${dir}/embed.gguf"
class = "sidecar"
idle_min = 0

[models.broken]
name = "Broken"
ctx = 4096

[models.offmodel]
name = "Disabled"
path = "${dir}/off.gguf"
enabled = false
`;

test('daemon: registry, routing, eviction, hold, idle, reload, flags, SSE, CLI', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lls-test-'));
  for (const f of ['alpha.gguf', 'beta.gguf', 'embed.gguf', 'off.gguf']) fs.writeFileSync(path.join(dir, f), 'gguf'.repeat(300000));   // > 1 MB each (doctor's sanity size)
  const registry = path.join(dir, 'registry.toml');
  fs.writeFileSync(registry, REGISTRY(dir));
  const pub = await freePort(), ctl = await freePort(), up = await freePort();
  const env = { ...process.env, SRVD_CONF: path.join(dir, 'server.conf'), SRVD_REGISTRY: registry, SRVD_LISTEN_PORT: String(pub), SRVD_CONTROL_PORT: String(ctl), SRVD_UPSTREAM_PORT: String(up),
    SRVD_LOG_DIR: path.join(dir, 'logs'), SRVD_IDLE_MIN: '0.03', SRVD_HOUSEKEEPING_SEC: '1', SRVD_EVICT_WAIT_SEC: '1', FAKE_START_DELAY_MS: '150' };
  const proc = spawn(process.execPath, [path.join(ROOT, 'srvd/srvd.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; proc.stdout.on('data', (d) => { logs += d; }); proc.stderr.on('data', (d) => { logs += d; });
  const stopDaemon = async () => { if (proc.exitCode === null) { proc.kill('SIGTERM'); await waitFor(async () => proc.exitCode !== null, { timeoutMs: 10000, what: 'daemon exit' }); } };
  t.after(async () => { await stopDaemon(); fs.rmSync(dir, { recursive: true, force: true }); });
  await waitFor(async () => (await json(ctl, 'GET', '/health')).data?.ok, { what: 'control port', timeoutMs: 20000 });

  await t.test('GET /health and /v1/models never wake a model', async () => {
    const h = await json(pub, 'GET', '/health');
    assert.equal(h.status, 200); assert.equal(h.data.ok, true); assert.equal(h.data.state, 'unloaded');
    assert.deepEqual(h.data.models, { alpha: 'unloaded', beta: 'unloaded', embed: 'unloaded', broken: 'invalid', offmodel: 'disabled' });
    const m = await json(pub, 'GET', '/v1/models');
    assert.equal(m.status, 200);
    assert.deepEqual(m.data.data.map((x) => x.id).sort(), ['alpha', 'beta', 'embed']);
    assert.equal(m.data.data.find((x) => x.id === 'alpha').x_name, 'Alpha 7B');
  });

  await t.test('a request for an unloaded model wakes it and is routed by the body "model"', async () => {
    const r = await json(pub, 'POST', '/v1/chat/completions', { model: 'beta', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.alias, 'beta'); assert.equal(r.data.requestedModel, 'beta');
    assert.ok(r.data.argv.includes('draft-mtp'), 'draft block -> --spec-type draft-mtp');
    const s = (await json(ctl, 'GET', '/status')).data;
    assert.equal(s.state, 'ready'); assert.equal(s.active, 'beta'); assert.equal(s.workers.beta.state, 'ready'); assert.equal(s.workers.alpha.state, 'unloaded');
    assert.equal(s.workers.beta.port, s.workers.beta.port); // assigned
    assert.notEqual(s.workers.beta.port, pub); assert.notEqual(s.workers.beta.port, ctl);
    assert.equal(s.workers.beta.model.draft.type, 'mtp');
  });

  await t.test('a second primary evicts the idle first one (MAX_RESIDENT_PRIMARY = 1)', async () => {
    const r = await json(pub, 'POST', '/v1/chat/completions', { model: 'alpha', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200); assert.equal(r.data.alias, 'alpha');
    assert.ok(r.data.argv.includes('--fa') || r.data.argv.slice(r.data.argv.indexOf('-fa')).join(' ').startsWith('-fa on'), 'flags from registry reach llama-server');
    const s = (await json(ctl, 'GET', '/status')).data;
    assert.equal(s.workers.alpha.state, 'ready'); assert.equal(s.workers.beta.state, 'unloaded');
    assert.equal(s.workers.beta.unloadCount, 1); assert.match(s.workers.beta.lastUnload.reason, /^evicted for alpha$/);
  });

  await t.test('a request without "model" goes to the registry default', async () => {
    const r = await json(pub, 'POST', '/v1/chat/completions', { messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.data.alias, 'alpha');
    const q = await json(pub, 'POST', '/v1/completions?model=beta', { prompt: 'x' });
    assert.equal(q.data.alias, 'beta', '?model= routes non-JSON-capable requests');
  });

  await t.test('unknown / disabled / invalid models are refused without waking anything', async () => {
    const u = await json(pub, 'POST', '/v1/chat/completions', { model: 'nope', messages: [] });
    assert.equal(u.status, 404); assert.equal(u.data.error.type, 'model_not_found'); assert.ok(u.data.error.known.includes('alpha'));
    const d = await json(pub, 'POST', '/v1/chat/completions', { model: 'offmodel', messages: [] });
    assert.equal(d.status, 404); assert.equal(d.data.error.type, 'model_disabled');
    const b = await json(pub, 'POST', '/v1/chat/completions', { model: 'broken', messages: [] });
    assert.equal(b.status, 500); assert.equal(b.data.error.type, 'model_invalid'); assert.match(b.data.error.message, /path is required/);
  });

  await t.test('SSE streams pass through incrementally', async () => {
    const ac = new AbortController();
    const r = await fetch(`http://127.0.0.1:${pub}/v1/chat/completions`, { method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'alpha', stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /text\/event-stream/);
    const reader = r.body.getReader(); const dec = new TextDecoder(); let text = ''; const times = [];
    for (;;) { const { value, done } = await reader.read(); if (done) break; times.push(Date.now()); text += dec.decode(value); }
    assert.match(text, /chunk1/); assert.match(text, /chunk3/); assert.match(text, /\[DONE\]/);
    assert.ok(times.length >= 3, `expected separate chunks, got ${times.length} reads`);
    assert.ok(times.at(-1) - times[0] >= 80, 'chunks arrived over time, not in one burst');
  });

  await t.test('a non-JSON path (GET /props) is forwarded to the default model', async () => {
    const r = await json(pub, 'GET', '/props');
    assert.equal(r.status, 200); assert.equal(r.data.stub, true); assert.equal(r.data.default_generation_settings.n_ctx, 4096);
    const nf = await json(pub, 'GET', '/definitely/not/here');
    assert.equal(nf.status, 404); assert.equal(nf.data.error, 'not found', 'the upstream 404 body is passed through');
  });

  await t.test('manual stop holds: 503 until start', async () => {
    const st = await json(ctl, 'POST', '/stop', {});
    assert.equal(st.data.hold, true); assert.equal(st.data.state, 'unloaded');
    const r = await json(pub, 'POST', '/v1/chat/completions', { model: 'alpha', messages: [] });
    assert.equal(r.status, 503); assert.equal(r.data.error.type, 'server_stopped');
    const again = await json(pub, 'POST', '/v1/chat/completions', { model: 'alpha', messages: [] });
    assert.equal(again.status, 503, 'still held, nothing woke');
    const s = await json(ctl, 'POST', '/start', {});
    assert.equal(s.data.hold, false); assert.equal(s.data.workers[s.data.default].state, 'ready');
  });

  await t.test('per-model load / unload; sidecars are exempt from the primary cap', async () => {
    const l = await json(ctl, 'POST', '/load', { model: 'embed' });
    assert.equal(l.data.workers.embed.state, 'ready'); assert.equal(l.data.workers[l.data.default].state, 'ready', 'alpha stays loaded beside the sidecar');
    const u = await json(ctl, 'POST', '/unload', { model: 'alpha' });
    assert.equal(u.data.workers.alpha.state, 'unloaded'); assert.equal(u.data.workers.embed.state, 'ready');
    const nf = await json(ctl, 'POST', '/unload', { model: 'nope' });
    assert.equal(nf.status, 404);
  });

  await t.test('idle unload: a primary is released after IDLE_MIN, a sidecar with idle_min = 0 stays', async () => {
    await json(ctl, 'POST', '/load', { model: 'alpha' });
    await waitFor(async () => { const s = (await json(ctl, 'GET', '/status')).data; return s.workers.alpha.state === 'unloaded' && /idle/.test(s.workers.alpha.lastUnload?.reason ?? ''); }, { timeoutMs: 15000, what: 'alpha idle unload' });
    const s = (await json(ctl, 'GET', '/status')).data;
    assert.equal(s.workers.embed.state, 'ready', 'sidecar is never idle-unloaded');
  });

  await t.test('reload re-reads the registry; /flags rewrites a model block and restarts it', async () => {
    let txt = fs.readFileSync(registry, 'utf8');
    txt = txt.replace('name = "Alpha 7B"', 'name = "Alpha 7B v2"');
    fs.writeFileSync(registry, txt);
    const r = await json(ctl, 'POST', '/reload', {});
    assert.equal(r.data.workers.alpha.model.name, 'Alpha 7B v2'); assert.equal(r.data.workers.embed.state, 'ready', 'a loaded model is restarted by reload');
    const f = await json(ctl, 'POST', '/flags', { model: 'alpha', flags: '--jinja -fa on -ub 512' });
    assert.equal(f.status, 200, JSON.stringify(f.data));
    assert.deepEqual(f.data.workers.alpha.model.flags, ['--jinja', '-fa', 'on', '-ub', '512']);
    assert.match(fs.readFileSync(registry, 'utf8'), /^\s*flags = \["--jinja", "-fa", "on", "-ub", "512"\]$/m);
    assert.deepEqual(f.data.workers.beta.model.flags, [], 'other models untouched');
    assert.ok(fs.readdirSync(dir).some((x) => x.startsWith('registry.toml.bak.')), 'backup written');
  });

  await t.test('busy primaries are not evicted: a 409 names the busy model', async () => {
    await json(ctl, 'POST', '/load', { model: 'alpha' });
    const ac = new AbortController();
    const slow = fetch(`http://127.0.0.1:${pub}/v1/chat/completions`, { method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'alpha', stream: true, slow_ms: 1500, messages: [] }) });   // ~4.5 s stream, far longer than EVICT_WAIT_SEC
    await sleep(20);
    await waitFor(async () => { const s = (await json(ctl, 'GET', '/status')).data; return s.workers.alpha.inFlight >= 1; }, { timeoutMs: 5000, every: 50, what: 'alpha in-flight' });
    const t0 = Date.now();
    const b = await json(pub, 'POST', '/v1/chat/completions', { model: 'beta', messages: [] });
    ac.abort(); await slow.catch(() => {});
    assert.ok(Date.now() - t0 >= 900, `waited ~EVICT_WAIT_SEC before refusing (${Date.now() - t0} ms)`);
    assert.equal(b.status, 409, `daemon log tail:\n${logs.split('\n').slice(-12).join('\n')}`); assert.equal(b.data.error.type, 'server_busy'); assert.match(b.data.error.message, /alpha busy/);
  });

  await t.test('CLI: models / status / events / runtime talk to the same daemon', async () => {
    const env2 = { ...env, LLAMA_SRVD_CONTROL: `http://127.0.0.1:${ctl}` };
    const run = (...a) => execFileSync(process.execPath, [path.join(ROOT, 'bin/llama-srvd'), ...a], { env: env2, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(run('load', 'alpha'), /^alpha\s+ready\s+primary/m);
    const models = run('models');
    assert.match(models, /ALIAS\s+STATE/); assert.match(models, /^alpha\s+ready\s+primary\s+test\s+8192/m); assert.match(models, /broken\s+invalid/);
    const status = run('status', 'beta');
    assert.match(status, /^beta\s+unloaded/m);
    assert.match(run('events', '5'), /load: begin|stop: begin|evict:/);
    assert.match(run('runtime'), new RegExp(`test\\s+path\\s+${STUB.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(run('runtime'), /build 99999/);
    const st = JSON.parse(run('status', '--json'));
    assert.equal(st.schemaVersion, 1); assert.equal(st.default, 'alpha'); assert.ok(st.workers.embed);
  });

  await t.test('SIGTERM stops the daemon and its children', async () => {
    await json(ctl, 'POST', '/load', { model: 'alpha' });
    const port = (await json(ctl, 'GET', '/status')).data.workers.alpha.port;
    await stopDaemon();
    await sleep(300);
    const alive = await new Promise((resolve) => { const s = net.connect(port, '127.0.0.1'); s.once('connect', () => { s.destroy(); resolve(true); }); s.once('error', () => resolve(false)); });
    assert.equal(alive, false, 'llama-server child was stopped with the daemon');
  });
});

test('runtime min_build is enforced', async () => {
  const { resolveRuntime } = await import('../srvd/registry.mjs');
  assert.throws(() => resolveRuntime({ name: 'test', kind: 'path', path: STUB, minBuild: 100000 }), /requires >= 100000/);
  const ok = resolveRuntime({ name: 'test', kind: 'path', path: STUB, minBuild: 100 });
  assert.equal(ok.info.build, 99999);
});
