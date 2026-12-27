// @local/llama-server — Host half of the DSH plugin for the local llm server (repo: local-llm-server).
//
//   llama_server tool   status | models | start | stop | wake | load | unload | pin | config | reload | ledger | events
//   /llama-server       the status summary as a human command
//   /api/llama-server.status    GET  -> { status, events, ledger, controlUrl }   (the sidebar page reads this)
//   /api/llama-server.control   POST { action, model?, ...args } -> { status }  (the page's buttons)
//
// Everything here talks to the llama-srvd control port (default http://127.0.0.1:1237); the
// daemon owns the real state. The page, the tool and the command share one code path, so they
// can never disagree about what the server is doing.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const inject = ['tools']

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LEDGER_DEFAULT = path.resolve(HERE, '../ledger/runs.tsv')   // <repo>/plugin -> <repo>/ledger

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** HEAD keeps the status and headers but sends no body (the Fetch-route contract). */
async function forMethod(request, response) {
  if (request.method === 'GET') return response
  await response.body?.cancel()
  return new Response(null, { status: response.status, headers: response.headers })
}

export function resolveConfig(config = {}) {
  return {
    controlUrl: String(config.controlUrl ?? 'http://127.0.0.1:1237').replace(/\/$/, ''),
    ledgerPath: String(config.ledgerPath ?? LEDGER_DEFAULT),
  }
}

export function readLedger(file) {
  if (!fs.existsSync(file)) return { path: file, head: [], rows: [] }
  const [head, ...rows] = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => l.split('\t'))
  return { path: file, head: head ?? [], rows: rows.map(r => Object.fromEntries(head.map((k, i) => [k, r[i] ?? '']))) }
}

const round1 = (x) => (typeof x === 'number' ? x.toFixed(1) : String(x ?? '-'))

export function summarize(s) {
  if (!s || !s.state) return 'llama-srvd is not reachable (is the launchd agent local.llama-srvd running? bin/install.sh in the local-llm-server repo)'
  const gb = (mb) => `${(mb / 1024).toFixed(1)} GB`
  const lines = [`local llm server ${s.state}${s.hold && s.state !== 'ready' ? ' (stopped by you; requests get 503 until start)' : ''}${s.pinned ? ' · keep loaded' : ''} · default ${s.default ?? '-'} · active ${s.active ?? '-'}`]
  const workers = Object.values(s.workers ?? {})
  if (!workers.length) lines.push('  (no models in the registry)')
  for (const w of workers) {
    const m = w.model ?? {}
    const flag = m.enabled === false ? ' (disabled)' : m.invalid?.length ? ` (invalid: ${m.invalid.join('; ')})` : ''
    if (w.state === 'ready') lines.push(`  ● ${w.alias} ready · ${gb(w.rssMB)} · pid ${w.pid} · up ${Math.floor((w.upSec ?? 0) / 60)} min · in-flight ${w.inFlight} · gen ${w.tg ? `${w.tg.toFixed(0)} tok/s` : '-'} · prompt ${w.pp ? `${w.pp.toFixed(0)} tok/s` : '-'} · last ctx ${w.lastCtxTokens ?? '-'}${w.pinned || s.pinned ? ' 📌' : ''}${flag}`)
    else if (w.state === 'loading') lines.push(`  ⏳ ${w.alias} loading…${flag}`)
    else lines.push(`  ○ ${w.alias} RAM released · wakes on the next request${w.hold || s.hold ? ' (held)' : ''}${w.loadError ? ` · ⚠️ ${w.loadError}` : ''}${flag}`)
    lines.push(`      ${m.name ?? ''} · ${m.runtime ?? ''} · ctx ${m.ctx ?? '-'} · np ${m.parallel ?? '-'} · ${m.klass ?? 'primary'} · idle ${w.idleMin ?? '-'}/${w.idleThresholdMin} min · flags: ${(m.flags ?? []).join(' ') || '-'}${m.draft ? ` · draft ${m.draft.type}` : ''}`)
  }
  lines.push(`  idle setting ${s.conf?.idleMin} min (pressured ${s.conf?.idleMinPressured} min below ${s.conf?.memFreePressuredPct}% free) · mem free ${s.memFreePct ?? '?'}% · max resident primaries ${s.conf?.maxResidentPrimary} · public port ${s.conf?.listenPort} (baseURL http://127.0.0.1:${s.conf?.listenPort}/v1)`)
  for (const w of s.registryWarnings ?? []) lines.push(`  ⚠ registry: ${w}`)
  return lines.join('\n')
}

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)

  async function ctl(p, method = 'GET', body) {
    const r = await fetch(`${cfg.controlUrl}${p}`, { method, body: body ? JSON.stringify(body) : undefined, headers: body ? { 'content-type': 'application/json' } : {}, signal: AbortSignal.timeout(900_000) })
    const text = await r.text()
    let data
    try { data = JSON.parse(text) } catch { data = { raw: text } }
    return { ok: r.ok, status: r.status, data }
  }

  async function control({ action, ...args } = {}) {
    switch (action) {
      case 'start': return ctl('/start', 'POST', args.model ? { model: args.model } : {})
      case 'stop': return ctl('/stop', 'POST', {})
      case 'wake': return ctl('/wake', 'POST', args.model ? { model: args.model } : {})
      case 'load': return ctl('/load', 'POST', { model: args.model })
      case 'unload': return ctl('/unload', 'POST', { model: args.model })
      case 'reload': return ctl('/reload', 'POST', {})
      case 'pin': return ctl('/pin', 'POST', { pinned: args.pinned === undefined ? true : !!args.pinned })
      case 'auto': return ctl('/config', 'POST', { HOLD: args.hold === undefined ? false : !!args.hold })
      case 'config': return ctl('/config', 'POST', args)
      default: return { ok: false, status: 400, data: { error: `unknown action ${String(action ?? '')}` } }
    }
  }

  async function snapshot() {
    const [status, events] = await Promise.all([ctl('/status'), ctl('/events?n=30')])
    return { status: status.ok ? status.data : null, events: events.ok ? events.data : [], ledger: readLedger(cfg.ledgerPath), controlUrl: cfg.controlUrl }
  }

  // ---- agent tool
  ctx.effect(() => ctx.tools.register({
    name: 'llama_server',
    host: 'independent',
    description:
      'Control and inspect the local llm server (llama-srvd: a launchd-supervised llama.cpp backend with a model registry; requests route by the "model" field, default model qwen4-gguf). status = every model with state/RAM/tok/s/idle policy/flags; models = the registry; start/stop/wake/load/unload; pin against idle unload; config = idle & residency policy; reload after editing ~/.config/llama-srvd/registry.toml; ledger = every benchmark candidate with its verdict; events = daemon log. Use status before dispatching to a local route (cold start ~3–6 s) and stop to release tens of GB when the GPU is needed elsewhere.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['status', 'models', 'start', 'stop', 'wake', 'load', 'unload', 'pin', 'config', 'reload', 'ledger', 'events'], description: 'status = daemon + per-model state; models = registry with live state; start = clear a manual stop and load (default model or `model`); stop = unload all and hold (503 until start); wake = load without changing the hold; load/unload = one model (`model`); pin = toggle keep-loaded; config = idle/residency policy (idleMin, pinned, hold); reload = re-read server.conf + registry.toml and restart loaded models; ledger = the tuning ledger rows; events = daemon events.' },
        model: { type: 'string', description: 'Registry alias for start/wake/load/unload/status (e.g. qwen4-gguf).' },
        pinned: { type: 'boolean', description: 'With action=pin/config: true = never idle-unload, false = normal idle policy.' },
        hold: { type: 'boolean', description: 'With action=config: true = do not wake on requests (manual stop), false = wake automatically.' },
        idleMin: { type: 'number', description: 'With action=config: minutes without a request before a model is unloaded (e.g. 5, 30, 120).' },
      },
    },
    isConcurrencySafe: () => true,
    timeoutMs: 900_000,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'text'],
        properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      const action = String(args?.action ?? 'status')
      if (action === 'ledger') {
        const l = readLedger(cfg.ledgerPath)
        if (l.rows.length === 0) return { ok: true, text: `no ledger rows yet (${l.path})` }
        return { ok: true, text: [l.head.join('\t'), ...l.rows.map(r => l.head.map(k => r[k]).join('\t'))].join('\n') }
      }
      if (action === 'events') {
        const e = await ctl('/events?n=40')
        return { ok: e.ok, text: e.ok ? (e.data ?? []).join('\n') : `daemon unreachable at ${cfg.controlUrl}` }
      }
      if (action === 'models') {
        const r = await ctl('/models')
        if (!r.ok) return { ok: false, text: `daemon unreachable at ${cfg.controlUrl}` }
        const rows = (r.data ?? []).map(m => `${m.alias.padEnd(22)} ${String(m.state).padEnd(9)} ${String(m.class).padEnd(8)} ${String(m.runtime).padEnd(8)} ctx ${String(m.ctx).padEnd(8)} ${m.name}${m.invalid?.length ? `  ⚠ ${m.invalid.join('; ')}` : ''}`)
        return { ok: true, text: ['alias                   state     class    runtime  ctx            name', ...rows].join('\n') }
      }
      if (action !== 'status') {
        const r = await control({ action, ...args })
        if (!r.ok) return { ok: false, text: `control ${action} failed: ${r.status} ${JSON.stringify(r.data).slice(0, 300)}` }
        return { ok: true, text: `${action}${args.model ? ` ${args.model}` : ''} -> ${summarize(r.data)}` }
      }
      const s = args.model ? await ctl(`/status?model=${encodeURIComponent(args.model)}`) : await ctl('/status')
      if (!s.ok) return { ok: false, text: `llama-srvd unreachable at ${cfg.controlUrl} (launchd agent local.llama-srvd; install with bin/install.sh in the local-llm-server repo)` }
      return { ok: true, text: args.model ? summarize({ ...s.data, workers: { [args.model]: s.data }, state: s.data.state }) : summarize(s.data) }
    },
  }))

  // ---- human command
  const commands = ctx.get('commands')
  if (commands && typeof commands.register === 'function') {
    ctx.effect(() => commands.register({
      name: 'llama-server',
      description: 'Show the local llm server status (models, RAM, speeds, idle policy, flags)',
      handler: async () => {
        try {
          const s = await ctl('/status')
          return { kind: s.ok ? 'success' : 'error', text: s.ok ? summarize(s.data) : `llama-srvd unreachable at ${cfg.controlUrl}` }
        } catch (error) {
          return { kind: 'error', text: `llama-server status failed: ${String(error?.message ?? error)}` }
        }
      },
    }))
  }

  // ---- Fetch routes for the page
  const connection = ctx.get('connection')
  if (connection?.fetch && typeof connection.fetch.register === 'function') {
    const routes = [
      {
        path: '/api/llama-server.status',
        methods: ['GET', 'HEAD'],
        requestBody: 'buffered',
        fetch: async request => {
          try { return await forMethod(request, json(await snapshot())) }
          catch (error) { return await forMethod(request, json({ error: String(error?.message ?? error) }, 500)) }
        },
      },
      {
        path: '/api/llama-server.control',
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async request => {
          try {
            let body = {}
            try { body = JSON.parse((await request.text()) || '{}') } catch { body = {} }
            const r = await control(body)
            if (!r.ok) return json({ error: `control ${body?.action} failed: ${r.status}`, detail: r.data }, r.status)
            const snap = await snapshot()
            return json({ ...snap, status: snap.status ?? r.data })
          } catch (error) { return json({ error: String(error?.message ?? error) }, 500) }
        },
      },
    ]
    for (const route of routes) {
      ctx.effect(() => {
        const dispose = connection.fetch.register(route)
        return () => Promise.resolve(dispose()).catch(() => {})
      })
    }
  }
}
