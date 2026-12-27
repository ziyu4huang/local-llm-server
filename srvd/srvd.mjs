#!/usr/bin/env node
// llama-srvd — supervisor + model-routing front for local llama-server instances.
//
//   DSH / clients ──► :1235 (public)   HTTP router: picks the model named in the request
//                                        └─► :1236..  one llama-server per loaded model
//   menu bar / plugin / CLI / MCP ─► :1237 (control)  GET /status /models /events /health
//                                        POST /start /stop /wake /load /unload /pin /reload /config /flags
//
// Guarantees the daemon exists for:
//   * background life: run under launchd (bin/install.sh), survives sessions and reboots
//   * idle RAM release: a model with no request for its idle threshold (IDLE_MIN, or
//     IDLE_MIN_PRESSURED when free memory is low; per-model idle_min = 0 = never) and nothing
//     in flight and not pinned is stopped and its tens of GB go back to the system
//   * on-demand cold start: the first request for an unloaded model is held open while it
//     loads, then piped through — the client never sees a refusal
//   * residency policy: at most MAX_RESIDENT_PRIMARY class="primary" models at once; a new
//     one evicts the least recently active idle primary (409 while all are busy)
//   * manual stop is honoured: POST /stop sets hold=true; requests then get a 503 instead of
//     waking anything, until POST /start clears the hold
//   * tuning loop: a model's flags live in registry.toml and change only through POST /flags
//     (bench promote) — never by hand-editing a running server's arguments
//
// Models: ~/.config/llama-srvd/registry.toml (see registry.mjs). Settings: server.conf (conf.mjs).
// No dependencies: node:http for both ports (SSE passes through byte-for-byte).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { loadConf, confPath, writeConfKeys, num, VERSION, confWarnings } from './conf.mjs';
import { loadRegistry, registryPath, resolveRuntime, serverArgsFor, verifySha, setModelFlagsText } from './registry.mjs';
import { createPublicServer } from './router.mjs';

const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
const HERE = path.dirname(fileURLToPath(import.meta.url));   // srvd/ -> <repo>/ledger is the default canary ledger location

function httpGetJson(port, urlPath, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout: timeoutMs }, (res) => {
      res.resume(); res.on('end', () => resolve({ status: res.statusCode }));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

export function createDaemon({ conf = loadConf(), registry = loadRegistry(registryPath(), { conf }), log = console.log, publicPort = null, controlPort = null, housekeeping = true } = {}) {
  const D = { conf, registry, hold: false, pinned: false, startedAt: Date.now(), memFreePct: null, events: [], lastActiveAlias: null, workers: new Map(), timers: [], publicServer: null, controlServer: null };
  const ev = (msg) => {
    const line = `${new Date().toISOString()} ${msg}`;
    D.events.push(line); if (D.events.length > 300) D.events.splice(0, D.events.length - 300);
    log(line);
  };
  D.ev = ev;

  // ---------- workers ----------
  function assignPorts() {
    const used = new Set([Number(publicPort ?? D.conf.LISTEN_PORT), Number(controlPort ?? D.conf.CONTROL_PORT)]);
    let p = Number(D.conf.UPSTREAM_PORT);
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`UPSTREAM_PORT="${D.conf.UPSTREAM_PORT}" is not a valid port`);
    for (const m of D.registry.models) {
      while (used.has(p)) p++;               // used never holds NaN (guarded above): Set stores NaN, and has(NaN) would loop forever
      m.port = p; used.add(p++);
    }
  }
  function buildWorkers() {
    assignPorts();
    const prev = D.workers; D.workers = new Map();
    for (const m of D.registry.models) {
      const old = prev.get(m.alias);
      const w = {
        alias: m.alias, model: m, port: m.port, state: 'unloaded', child: null, pid: 0, loading: null,
        startedAt: 0, loadedAt: 0, lastActivity: Date.now(), inFlight: 0, coldStartSec: null, loadError: null, lastError: null,
        unloadCount: 0, lastUnload: null, serverLog: path.join(D.conf.LOG_DIR, `server-${m.alias}.log`),
      };
      if (old && old.child) { Object.assign(w, { state: old.state, child: old.child, pid: old.pid, startedAt: old.startedAt, loadedAt: old.loadedAt, lastActivity: old.lastActivity, inFlight: old.inFlight, coldStartSec: old.coldStartSec, unloadCount: old.unloadCount, lastUnload: old.lastUnload, serverLog: old.serverLog }); w.child.on('exit', () => onExit(w)); }
      D.workers.set(m.alias, w);
    }
  }
  function onExit(w) {
    const child = w.child; w.child = null; w.pid = 0;
    if (w.state !== 'stopping') { w.state = 'unloaded'; w.loadError = `llama-server exited unexpectedly (code=${child?.exitCode} sig=${child?.signalCode})`; ev(`load: ${w.alias} ${w.loadError}`); }
  }

  const freeGb = () => ((D.memFreePct ?? 100) / 100) * os.totalmem() / 2 ** 30;
  function rssOf(pid) {
    if (!pid) return Promise.resolve(0);
    return new Promise((resolve) => execFile('ps', ['-o', 'rss=', '-p', String(pid)], (err, out) => resolve(err ? 0 : Math.round(Number(out.trim()) / 1024))));
  }
  function sampleMemory() {
    if (process.platform !== 'darwin') return;     // memory_pressure is macOS-only; elsewhere the pressure branch simply never applies
    execFile('memory_pressure', ['-Q'], (err, out) => { const m = /free percentage:\s*(\d+)%/.exec(out || ''); if (!err && m) D.memFreePct = Number(m[1]); });
  }

  function idleThresholdMin(w) {
    if (w.model.idleMin >= 0) return w.model.idleMin;
    return (D.memFreePct !== null && D.memFreePct < num(D.conf.MEM_FREE_PRESSURED_PCT, 25)) ? num(D.conf.IDLE_MIN_PRESSURED, 5) : num(D.conf.IDLE_MIN, 30);
  }

  async function admit(w) {
    if (w.model.klass !== 'primary') return;
    const cap = Math.max(1, num(D.conf.MAX_RESIDENT_PRIMARY, 1));
    const others = () => [...D.workers.values()].filter((o) => o !== w && o.model.klass === 'primary' && (o.state === 'ready' || o.state === 'loading'));
    const deadline = Date.now() + num(D.conf.EVICT_WAIT_SEC, 120) * 1000;
    while (others().length >= cap) {
      const idle = others().filter((o) => o.state === 'ready' && o.inFlight === 0 && !o.loading).sort((a, b) => a.lastActivity - b.lastActivity);
      if (idle.length) { ev(`evict: ${idle[0].alias} (least recently active) to make room for ${w.alias}`); await stop(idle[0], `evicted for ${w.alias}`); continue; }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw { status: 409, type: 'server_busy', message: `cannot load ${w.alias}: ${others().map((o) => o.alias).join(', ')} busy (requests in flight) and MAX_RESIDENT_PRIMARY=${cap}; retry later` };
      await waitMs(Math.min(1000, remaining));
    }
  }

  async function start(w, reason) {
    if (w.child || w.loading) return w.loading;
    w.loading = (async () => {
      if (!w.model.enabled || w.model.invalid.length) { w.lastError = { status: 500, type: 'model_invalid' }; w.loadError = `model ${w.alias} is not loadable: ${w.model.invalid.join('; ') || 'disabled'}`; return false; }
      w.state = 'loading'; w.loadError = null; w.lastError = null; w.startedAt = Date.now();
      const t = Date.now();
      ev(`load: begin ${w.alias} (${reason})`);
      try {
        if (!fs.existsSync(w.model.path)) throw { status: 500, type: 'model_file_missing', message: `model file not found: ${w.model.path}` };
        const { bin, info } = resolveRuntime(D.registry.runtimes[w.model.runtime]);
        if (w.model.sha256) {
          const s = await verifySha(w.model.path, w.model.sha256);
          if (!s.ok) throw { status: 500, type: 'model_checksum_mismatch', message: `${path.basename(w.model.path)} sha256 ${s.sha256} != registry ${w.model.sha256}` };
          ev(`load: ${w.alias} sha256 ok${s.cached ? ' (cached)' : ''}`);
        }
        if (w.model.minFreeGb > 0 && freeGb() < w.model.minFreeGb) throw { status: 429, type: 'insufficient_memory', message: `only ${freeGb().toFixed(0)} GB free; ${w.alias} needs >= ${w.model.minFreeGb} GB (min_free_gb)` };
        await admit(w);
        if (!fs.existsSync(D.conf.LOG_DIR)) fs.mkdirSync(D.conf.LOG_DIR, { recursive: true });
        const args = serverArgsFor(w.model, { port: w.port });
        const out = fs.createWriteStream(w.serverLog, { flags: 'a' });
        out.write(`\n==== llama-srvd start ${new Date().toISOString()} (${reason}) ====\n${bin} ${args.join(' ')}\n`);
        const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.pipe(out, { end: false }); child.stderr.pipe(out, { end: false });
        w.child = child; w.pid = child.pid;
        child.on('exit', () => onExit(w));
        const deadline = Date.now() + num(D.conf.COLD_START_TIMEOUT_SEC, 600) * 1000;
        while (Date.now() < deadline) {
          if (!w.child) break;
          const h = await httpGetJson(w.port, '/health');
          if (h && h.status === 200) {
            w.state = 'ready'; w.loadedAt = Date.now(); w.coldStartSec = +((Date.now() - t) / 1000).toFixed(1); w.lastActivity = Date.now();
            D.lastActiveAlias = w.alias;
            ev(`load: ${w.alias} ready in ${w.coldStartSec}s (pid ${w.pid}, port ${w.port}, ${info.version} b${info.build ?? '?'})`);
            return true;
          }
          await waitMs(1000);
        }
        const msg = `${w.alias} cold start timed out after ${D.conf.COLD_START_TIMEOUT_SEC}s`;
        await stop(w, msg); throw { status: 503, type: 'cold_start_timeout', message: msg };
      } catch (e) {
        w.state = 'unloaded'; w.loadError = e?.message || String(e); w.lastError = { status: e?.status ?? 503, type: e?.type || 'load_failed', message: w.loadError };
        ev(`load: ${w.alias} failed: ${w.loadError}`);
        if (w.child) await stop(w, 'load failed');
        return false;
      }
    })();
    try { return await w.loading; } finally { w.loading = null; }
  }

  async function stop(w, reason) {
    const child = w.child;
    if (!child) { w.state = 'unloaded'; return; }
    w.state = 'stopping';
    const rssMB = await rssOf(w.pid); const t = Date.now();
    ev(`stop: begin ${w.alias} (${reason}, rss ${rssMB} MB)`);
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 15000);
      child.once('exit', () => { clearTimeout(killTimer); resolve(); });
      try { child.kill('SIGTERM'); } catch { clearTimeout(killTimer); resolve(); }
    });
    w.child = null; w.pid = 0; w.state = 'unloaded'; w.unloadCount += 1;
    w.lastUnload = { reason, at: new Date().toISOString(), secs: +((Date.now() - t) / 1000).toFixed(1), rssMB };
    ev(`stop: ${w.alias} done in ${w.lastUnload.secs}s`);
  }

  async function ensureLoaded(alias, reason) {
    const w = D.workers.get(alias);
    if (!w) throw { status: 404, type: 'model_not_found', message: `unknown model ${alias}` };
    while (w.state === 'stopping') await waitMs(250);
    if (w.state === 'ready') return w;
    const ok = await start(w, reason);
    if (!ok || w.state !== 'ready') throw w.lastError || { status: 503, type: 'server_unavailable', message: w.loadError || `${alias} not ready` };
    return w;
  }

  async function stopAll(reason) { for (const w of D.workers.values()) if (w.child || w.loading) await stop(w, reason); }

  // ---------- status ----------
  function lastSpeeds(w) {
    try {
      const fd = fs.openSync(w.serverLog, 'r'); const size = fs.fstatSync(fd).size; const len = Math.min(size, 16384);
      const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, size - len); fs.closeSync(fd);
      const tail = buf.toString('utf8'); let tg = null, pp = null, ctx = null, m;
      const reTg = /eval time = [^\n]*?, *([\d.]+) tokens per second/g; while ((m = reTg.exec(tail))) tg = Number(m[1]);
      const rePp = /prompt eval time = [^\n]*?, *([\d.]+) tokens per second/g; while ((m = rePp.exec(tail))) pp = Number(m[1]);
      const reCtx = /n_tokens = (\d+)/g; while ((m = reCtx.exec(tail))) ctx = Number(m[1]);
      return { tg, pp, lastCtxTokens: ctx };
    } catch { return { tg: null, pp: null, lastCtxTokens: null }; }
  }
  async function workerStatus(w) {
    const idleMin = (Date.now() - w.lastActivity) / 60_000;
    const m = w.model;
    return {
      alias: w.alias, state: w.state, port: w.port, pid: w.pid, rssMB: w.state === 'ready' ? await rssOf(w.pid) : 0,
      serverLog: w.serverLog,
      coldStartSec: w.coldStartSec, loadedAt: w.loadedAt || null, upSec: w.loadedAt ? Math.round((Date.now() - w.loadedAt) / 1000) : 0,
      inFlight: w.inFlight, idleMin: +idleMin.toFixed(1), idleThresholdMin: idleThresholdMin(w), idleMinSetting: m.idleMin >= 0 ? m.idleMin : num(D.conf.IDLE_MIN, 30),
      unloadCount: w.unloadCount, lastUnload: w.lastUnload, loadError: w.loadError, ...lastSpeeds(w),
      model: { name: m.name, path: m.path, mmproj: m.mmproj || null, sha256: m.sha256 || null, runtime: m.runtime, class: m.klass, ctx: m.ctx, parallel: m.parallel, flags: m.flags, draft: m.draft, enabled: m.enabled, invalid: m.invalid, meta: m.meta },
    };
  }
  const daemonState = () => {
    const ws = [...D.workers.values()];
    if (ws.some((w) => w.state === 'ready')) return 'ready';
    if (ws.some((w) => w.state === 'loading')) return 'loading';
    if (ws.some((w) => w.state === 'stopping')) return 'stopping';
    return 'unloaded';
  };
  const activeAlias = () => {
    const la = D.lastActiveAlias && D.workers.get(D.lastActiveAlias);
    if (la && la.state === 'ready') return la.alias;
    const ready = [...D.workers.values()].find((w) => w.state === 'ready');
    if (ready) return ready.alias;
    return la?.alias || D.registry.default;
  };
  const stateOf = (alias) => { const w = D.workers.get(alias); return !w ? 'unknown' : !w.model.enabled ? 'disabled' : w.model.invalid.length ? 'invalid' : w.state; };
  // The last canary verdict (ledger/canary.tsv, written by bench.mjs canary) so the menu bar and the
  // sidebar can show a regression without reading the ledger themselves. Cached by mtime.
  const CANARY_TSV = process.env.LLAMA_LEDGER_DIR ? path.join(process.env.LLAMA_LEDGER_DIR, 'canary.tsv') : path.resolve(HERE, '..', 'ledger', 'canary.tsv');
  let canaryCache = { mtimeMs: -1, row: null };
  function canaryStatus() {
    try {
      const st = fs.statSync(CANARY_TSV);
      if (st.mtimeMs !== canaryCache.mtimeMs) {
        const lines = fs.readFileSync(CANARY_TSV, 'utf8').trim().split('\n');
        const head = lines[0].split('\t'); const last = lines.at(-1).split('\t');
        canaryCache = { mtimeMs: st.mtimeMs, row: lines.length > 1 ? Object.fromEntries(head.map((k, i) => [k, last[i] ?? ''])) : null };
      }
      const r = canaryCache.row; if (!r) return null;
      return { ...r, tg256: +r.tg256 || null, tg256Base: +r.tg256_base || null, reuseMs: +r.reuse_ms || null, reuseMsBase: +r.reuse_ms_base || null, ageH: +((Date.now() - Date.parse(r.ts)) / 3600e3).toFixed(1) };
    } catch { return null; }
  }
  async function status() {
    const workers = {};
    for (const w of D.workers.values()) workers[w.alias] = await workerStatus(w);
    const act = workers[activeAlias()] || null;
    const { model: _m, ...top } = act || {};
    const actModel = D.registry.models.find((m) => m.alias === (act?.alias ?? D.registry.default));
    const runtimes = {}; for (const [k, r] of Object.entries(D.registry.runtimes)) runtimes[k] = { kind: r.kind, path: r.path, minBuild: r.minBuild };
    return {
      version: VERSION, schemaVersion: 1,
      state: daemonState(), hold: D.hold, pinned: D.pinned,
      default: D.registry.default, active: activeAlias(),
      ...top,
      memFreePct: D.memFreePct,
      models: D.registry.models.map((m) => ({ alias: m.alias, name: m.name, class: m.klass, enabled: m.enabled, state: stateOf(m.alias), runtime: m.runtime, ctx: Number(m.ctx), invalid: m.invalid, port: m.port, draft: m.draft?.type ?? null })),
      workers, runtimes, registryWarnings: D.registry.warnings,
      canary: canaryStatus(),
      conf: {
        // compat keys for the menu bar app (bar/main.swift Conf): the active model's identity and knobs
        alias: act?.alias ?? D.registry.default, serverLog: act?.serverLog ?? path.join(D.conf.LOG_DIR, `server-${D.registry.default}.log`), extraFlags: (actModel?.flags ?? []).join(' '), ctx: String(actModel?.ctx ?? ''),
        idleMin: num(D.conf.IDLE_MIN, 30), idleMinPressured: num(D.conf.IDLE_MIN_PRESSURED, 5), memFreePressuredPct: num(D.conf.MEM_FREE_PRESSURED_PCT, 25),
        maxResidentPrimary: num(D.conf.MAX_RESIDENT_PRIMARY, 1), evictWaitSec: num(D.conf.EVICT_WAIT_SEC, 120), preload: D.conf.PRELOAD, coldStartTimeoutSec: num(D.conf.COLD_START_TIMEOUT_SEC, 600),
        listenPort: Number(publicPort ?? D.conf.LISTEN_PORT), controlPort: Number(controlPort ?? D.conf.CONTROL_PORT), upstreamPort: Number(D.conf.UPSTREAM_PORT),
        confPath: confPath(), registryPath: D.registry.file || registryPath(), registrySource: D.registry.source, logDir: D.conf.LOG_DIR,
      },
      daemonUpSec: Math.round((Date.now() - D.startedAt) / 1000),
    };
  }

  // ---------- config changes ----------
  async function applyConfig(body) {
    const changed = {};
    for (const k of ['IDLE_MIN', 'IDLE_MIN_PRESSURED', 'MEM_FREE_PRESSURED_PCT', 'PRELOAD', 'MAX_RESIDENT_PRIMARY', 'EVICT_WAIT_SEC']) {
      if (k in body) { const v = String(body[k]); if (k !== 'PRELOAD' && !Number.isFinite(Number(v))) continue; D.conf[k] = v; changed[k] = v; }
    }
    if ('PINNED' in body) { D.pinned = !!body.PINNED; changed.PINNED = D.pinned; }
    if ('HOLD' in body) { D.hold = !!body.HOLD; changed.HOLD = D.hold; }
    const persist = Object.fromEntries(Object.entries(changed).filter(([k]) => !['PINNED', 'HOLD'].includes(k)));
    if (Object.keys(persist).length && fs.existsSync(confPath())) writeConfKeys(confPath(), persist);
    ev(`config: ${JSON.stringify(changed)}`);
    return changed;
  }
  async function reload() {
    const loaded = [...D.workers.values()].filter((w) => w.child || w.loading).map((w) => w.alias);
    await stopAll('reload');
    D.conf = loadConf(); for (const w of confWarnings(D.conf)) ev(`conf: ${w}`); D.registry = loadRegistry(registryPath(), { conf: D.conf });
    for (const w of D.registry.warnings) ev(`registry: ${w}`);
    buildWorkers();
    ev(`reload: conf + registry re-read (${D.registry.models.length} models; restarting ${loaded.join(', ') || 'nothing'})`);
    await Promise.all(loaded.map((a) => { const w = D.workers.get(a); return w && w.model.enabled && !w.model.invalid.length ? start(w, 'reload') : null; }));
  }
  async function setFlags(body) {
    const alias = String(body?.model ?? D.registry.default);
    const flags = Array.isArray(body?.flags) ? body.flags.map(String) : String(body?.flags ?? '').trim().split(/\s+/).filter(Boolean);
    const file = registryPath();
    if (!fs.existsSync(file)) throw Object.assign(new Error(`registry not found at ${file}; write one before changing flags`), { status: 400 });
    const txt = fs.readFileSync(file, 'utf8');
    const backup = `${file}.bak.${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(file, backup);
    fs.writeFileSync(file, setModelFlagsText(txt, alias, flags));
    ev(`flags: ${alias} <- "${flags.join(' ')}" (backup ${path.basename(backup)})`);
    await reload();
    return { alias, flags, backup };
  }
  function preload() {
    const mode = String(D.conf.PRELOAD || 'none');
    const pick = mode === 'all' ? (m) => m.enabled && !m.invalid.length : mode === 'sidecars' ? (m) => m.enabled && !m.invalid.length && m.klass === 'sidecar' : mode === 'default' ? (m) => m.alias === D.registry.default && m.enabled && !m.invalid.length : () => false;
    const cap = D.conf.MAX_RESIDENT_PRIMARY; if (mode === 'all') D.conf.MAX_RESIDENT_PRIMARY = '999';
    (async () => { for (const m of D.registry.models) if (pick(m)) await start(D.workers.get(m.alias), `preload (${mode})`); D.conf.MAX_RESIDENT_PRIMARY = cap; })();
  }

  // ---------- servers ----------
  function readBody(req) { return new Promise((resolve) => { let b = ''; req.on('data', (d) => { b += d; if (b.length > 65536) req.destroy(); }); req.on('end', () => resolve(b)); }); }
  async function listen() {
    fs.mkdirSync(D.conf.LOG_DIR, { recursive: true });
    for (const w of confWarnings(D.conf)) ev(`conf: ${w}`);   // e.g. a non-numeric port (value fell back to the default)
    buildWorkers();
    for (const w of D.registry.warnings) ev(`registry: ${w}`);
    D.publicServer = createPublicServer({
      registry: () => D.registry, resolve: (name) => { const m = D.registry.models.find((x) => x.alias === name) || D.registry.models.find((x) => x.aliases.includes(name)) || null; return m ? D.workers.get(m.alias) : null; },
      aliases: () => D.registry.models.filter((m) => m.enabled && !m.invalid.length).map((m) => m.alias),
      stateOf, daemonState, isHeld: () => D.hold, ensureLoaded, bodyLimitMb: () => num(D.conf.BODY_LIMIT_MB, 256), controlPort: () => Number(controlPort ?? D.conf.CONTROL_PORT),
    }, { log: (m) => { D.events.push(`${new Date().toISOString()} ${m}`); if (D.events.length > 300) D.events.splice(0, D.events.length - 300); } });
    D.controlServer = http.createServer(async (req, res) => {
      const send = (code, obj) => { const body = JSON.stringify(obj, null, 2); if (res.headersSent) { res.destroy(); return; } res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) }); res.end(body); };
      const url = new URL(req.url, 'http://x');
      const json = async () => { const b = await readBody(req); try { return JSON.parse(b || '{}'); } catch { return {}; } };
      try {
        if (req.method === 'GET' && url.pathname === '/status') { const a = url.searchParams.get('model'); const s = await status(); return send(200, a && s.workers[a] ? s.workers[a] : s); }
        if (req.method === 'GET' && url.pathname === '/models') return send(200, (await status()).models);
        if (req.method === 'GET' && url.pathname === '/events') return send(200, D.events.slice(-Number(url.searchParams.get('n') || 50)));
        if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true, state: daemonState(), version: VERSION });
        if (req.method === 'POST' && url.pathname === '/start') { D.hold = false; const b = await json(); await ensureLoaded(b.model || D.registry.default, 'manual-start'); return send(200, await status()); }
        if (req.method === 'POST' && url.pathname === '/stop') { D.hold = true; await stopAll('manual-stop'); return send(200, await status()); }
        if (req.method === 'POST' && url.pathname === '/wake') { const b = await json(); await ensureLoaded(b.model || D.registry.default, 'wake'); return send(200, await status()); }
        if (req.method === 'POST' && url.pathname === '/load') { const b = await json(); if (!b.model) return send(400, { error: 'body must name a model: {"model":"<alias>"}' }); await ensureLoaded(String(b.model), 'manual-load'); return send(200, await status()); }
        if (req.method === 'POST' && url.pathname === '/unload') { const b = await json(); const w = D.workers.get(String(b.model || '')); if (!w) return send(404, { error: `unknown model ${b.model}` }); await stop(w, 'manual-unload'); return send(200, await status()); }
        if (req.method === 'POST' && url.pathname === '/pin') { const b = await json(); D.pinned = b.pinned === undefined ? true : !!b.pinned; ev(`pin: ${D.pinned}`); return send(200, await status()); }
        if (req.method === 'POST' && url.pathname === '/reload') { await reload(); return send(200, await status()); }
        if (req.method === 'POST' && url.pathname === '/flags') { const r = await setFlags(await json()); const s = await status(); return send(200, { ...s, flagsChanged: r }); }
        if (req.method === 'POST' && url.pathname === '/config') { await applyConfig(await json()); return send(200, await status()); }
        send(404, { error: 'unknown route' });
      } catch (e) { send(e?.status && e?.status < 500 ? e.status : 500, { error: e?.message || String(e), type: e?.type }); }
    });
    await new Promise((resolve, reject) => { D.publicServer.once('error', reject); D.publicServer.listen(Number(publicPort ?? D.conf.LISTEN_PORT), '127.0.0.1', resolve); });
    await new Promise((resolve, reject) => { D.controlServer.once('error', reject); D.controlServer.listen(Number(controlPort ?? D.conf.CONTROL_PORT), '127.0.0.1', resolve); });
    ev(`llama-srvd ${VERSION} up: public 127.0.0.1:${publicPort ?? D.conf.LISTEN_PORT} control 127.0.0.1:${controlPort ?? D.conf.CONTROL_PORT} (conf ${confPath()}, ${D.registry.models.length} model(s), default ${D.registry.default || '-'})`);
    if (housekeeping) {
      D.timers.push(setInterval(sampleMemory, 60_000)); sampleMemory();
      D.timers.push(setInterval(() => {
        for (const w of D.workers.values()) {
          if (w.state !== 'ready' || D.pinned || w.inFlight > 0) continue;
          const thr = idleThresholdMin(w); if (thr === 0) continue;
          const idle = (Date.now() - w.lastActivity) / 60_000;
          if (idle >= thr) stop(w, `idle ${idle.toFixed(1)} min, mem free ${D.memFreePct ?? '?'}%`).catch(() => {});
        }
      }, Math.max(1, num(D.conf.HOUSEKEEPING_SEC, 30)) * 1000));
    }
  }
  async function shutdown() {
    for (const t of D.timers) clearInterval(t);
    await stopAll('daemon-shutdown').catch(() => {});
    await Promise.all([D.publicServer, D.controlServer].map((s) => s && new Promise((r) => s.close(() => r()))));
  }

  buildWorkers();
  return { D, ev, status, listen, shutdown, reload, ensureLoaded, start, stop, applyConfig, setFlags, preload, stateOf, daemonState, isHeld: () => D.hold, registry: () => D.registry, conf: () => D.conf, workers: D.workers };
}

async function main() {
  const conf = loadConf();
  fs.mkdirSync(conf.LOG_DIR, { recursive: true });
  const d = createDaemon({ conf });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, async () => { d.ev(`daemon: ${sig}`); await d.shutdown(); process.exit(0); });
  await d.listen();
  d.preload();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.stack || e); process.exit(1); });
