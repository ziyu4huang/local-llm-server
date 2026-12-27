// router.mjs — the public OpenAI-compatible port: an HTTP reverse proxy that picks the model.
//
//   client ──► :1235  POST /v1/chat/completions {"model": "<alias>", ...}
//                      ├─ alias named in the body (or ?model=, or the registry default)
//                      ├─ wake that model on demand (hold the request while it loads)
//                      └─ pipe the request / response (SSE streams byte-for-byte) to its llama-server
//
// Routes served here (never wake anything): GET /health, GET /v1/models (synthesised from the
// registry, with each model's live state). Everything else goes to a model.

import http from 'node:http';

const HOP_REQ = ['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const HOP_RES = ['connection', 'keep-alive', 'transfer-encoding'];

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj, null, 2);
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
const error = (type, message, extra = {}) => ({ error: { type, message, ...extra } });

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (d) => { size += d.length; if (size > limitBytes) { reject(Object.assign(new Error('request body too large'), { status: 413 })); req.destroy(); return; } chunks.push(d); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * deps:
 *   registry()        -> the current registry ({ default, models })
 *   resolve(alias)    -> worker for an alias/name, or null
 *   aliases()         -> routable alias list
 *   stateOf(alias)    -> 'unloaded' | 'loading' | 'ready' | 'stopping' | 'invalid' | 'disabled'
 *   daemonState()     -> daemon-level state string
 *   isHeld()          -> manual stop in effect?
 *   ensureLoaded(alias, reason) -> Promise<worker>   (throws { status, type, message } when it cannot)
 */
export function createPublicServer(deps, { log = () => {} } = {}) {
  const limit = () => Number(deps.bodyLimitMb() ?? 256) * 1024 * 1024;

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/health') {
      const models = Object.fromEntries(deps.registry().models.map((m) => [m.alias, deps.stateOf(m.alias)]));
      return sendJson(res, 200, { ok: true, state: deps.daemonState(), hold: deps.isHeld(), models });
    }
    if ((req.method === 'GET') && url.pathname === '/v1/models') {
      const list = deps.registry().models.filter((m) => m.enabled && !m.invalid.length);
      return sendJson(res, 200, { object: 'list', data: list.map((m) => ({ id: m.alias, object: 'model', created: 0, owned_by: 'local-llm-server', x_name: m.name, x_class: m.klass, x_state: deps.stateOf(m.alias), x_ctx: Number(m.ctx) })) });
    }

    let alias = null, body = null;
    if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
      body = await readBody(req, limit());
      if (/json/i.test(String(req.headers['content-type'] || '')) && body.length) {
        try { const j = JSON.parse(body.toString('utf8')); if (typeof j?.model === 'string' && j.model) alias = j.model; } catch { /* not JSON: route by ?model= or default */ }
      }
    }
    if (!alias) alias = url.searchParams.get('model') || deps.registry().default;
    const w = deps.resolve(alias);
    if (!w) {
      const known = deps.aliases();
      return sendJson(res, 404, error('model_not_found', `unknown model "${alias}"; known: ${known.join(', ') || '(none)'}`, { known }));
    }
    const m = w.model;
    if (!m.enabled) return sendJson(res, 404, error('model_disabled', `model "${alias}" is disabled in registry.toml (enabled = false)`));
    if (m.invalid.length) return sendJson(res, 500, error('model_invalid', `model "${alias}" is misconfigured in registry.toml: ${m.invalid.join('; ')}`));
    if (deps.isHeld()) {
      return sendJson(res, 503, error('server_stopped', `local llm server was stopped manually; requests get 503 until POST http://127.0.0.1:${deps.controlPort()}/start`));
    }
    try {
      await deps.ensureLoaded(w.alias, `request ${req.method} ${url.pathname}`);
    } catch (e) {
      const status = e?.status ?? 503;
      return sendJson(res, status, error(e?.type || 'server_unavailable', e?.message || String(e)));
    }
    if (w.state !== 'ready') return sendJson(res, 503, error('server_unavailable', w.loadError || `model "${alias}" is not ready (${w.state})`));
    await pipe(req, res, w, body);
  }

  function pipe(req, res, w, body) {
    return new Promise((resolve) => {
      w.inFlight += 1; w.lastActivity = Date.now();
      let done = false;
      const finish = () => { if (done) return; done = true; w.inFlight = Math.max(0, w.inFlight - 1); w.lastActivity = Date.now(); resolve(); };
      const headers = { ...req.headers, host: `127.0.0.1:${w.port}` };
      for (const h of HOP_REQ) delete headers[h];
      if (body) headers['content-length'] = String(body.length);
      const started = Date.now();
      const up = http.request({ host: '127.0.0.1', port: w.port, method: req.method, path: req.url, headers }, (ur) => {
        const rh = { ...ur.headers }; for (const h of HOP_RES) delete rh[h];
        if (!res.headersSent) res.writeHead(ur.statusCode, rh); else res.destroy();
        ur.pipe(res);
        ur.on('end', finish); ur.on('close', finish); ur.on('error', finish);
      });
      up.on('error', (e) => {
        log(`proxy: ${w.alias} ${req.method} ${req.url.split('?')[0]} -> ${e.message}`);
        if (!res.headersSent) sendJson(res, 502, error('upstream_error', `model "${w.alias}" did not answer: ${e.message}`)); else res.destroy();
        finish();
      });
      res.on('close', () => { if (!res.writableEnded) up.destroy(); finish(); });
      if (body) up.end(body); else req.pipe(up);
      res.on('finish', () => { log(`proxy: ${w.alias} ${req.method} ${req.url.split('?')[0]} ${res.statusCode} ${Date.now() - started} ms`); });
    });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (e?.status === 413) return sendJson(res, 413, error('payload_too_large', e.message));
      log(`router: ${req.method} ${req.url} -> ${e?.stack || e}`);
      sendJson(res, 500, error('router_error', String(e?.message || e)));
    });
  });
  server.requestTimeout = 0;     // long generations; the client's socket decides
  server.headersTimeout = 60_000;
  return server;
}
