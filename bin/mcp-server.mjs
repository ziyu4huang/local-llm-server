#!/usr/bin/env node
// mcp-server.mjs — the local llm server as MCP tools (JSON-RPC 2.0 over stdio, newline-delimited).
// Any harness (DSH, ZCode, Claude Code, Codex) can then drive the server and its tuning loop
// with the same vocabulary the CLI uses. No dependencies.
//
//   node bin/mcp-server.mjs                 (configure your client with this command)
//   env LLAMA_SRVD_CONTROL=http://127.0.0.1:1237   LLAMA_SRVD_LEDGER=<repo>/ledger/runs.tsv
//
// Tools: llama_status, llama_models, llama_load, llama_unload, llama_start, llama_stop,
//        llama_pin, llama_config, llama_reload, llama_events, llama_ledger, llama_runtime, llama_bench
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CTL = (process.env.LLAMA_SRVD_CONTROL || 'http://127.0.0.1:1237').replace(/\/$/, '');
const LEDGER = process.env.LLAMA_SRVD_LEDGER || path.join(ROOT, 'ledger', 'runs.tsv');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

async function api(p, method = 'GET', body, timeoutMs = 900_000) {
  const r = await fetch(`${CTL}${p}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: body === undefined ? {} : { 'content-type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!r.ok) throw new Error(`${method} ${p} -> ${r.status} ${JSON.stringify(data).slice(0, 400)}`);
  return data;
}
function ledger() {
  if (!fs.existsSync(LEDGER)) return 'no ledger rows yet';
  const [head, ...rows] = fs.readFileSync(LEDGER, 'utf8').trim().split('\n').map((l) => l.split('\t'));
  return [head.join('\t'), ...rows.map((r) => head.map((k, i) => r[i] ?? '').join('\t'))].join('\n');
}
function bench(args) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [path.join(ROOT, 'bench', 'bench.mjs'), ...args], { cwd: ROOT });
    let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
    c.on('error', reject); c.on('exit', (code) => resolve(`${out}\n(exit ${code})`));
  });
}

const S = (description) => ({ type: 'string', description });
const MODEL = S('registry alias (see llama_models); defaults to the registry default');
const TOOLS = [
  { name: 'llama_status', description: 'Live state of the local llm server: daemon state, hold/pinned, every model (state, RAM, tok/s, idle policy, flags, port) and runtimes. Call this before dispatching work to a local model: a cold start is ~3–6 s and requests to a stopped server get 503.', inputSchema: { type: 'object', properties: { model: S('only this model (alias)') }, additionalProperties: false }, run: (a) => api(a.model ? `/status?model=${encodeURIComponent(a.model)}` : '/status') },
  { name: 'llama_models', description: 'The model registry with live state (alias, name, class, state, runtime, ctx, invalid reasons).', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, run: () => api('/models') },
  { name: 'llama_load', description: 'Load a model now (wakes llama-server for it; evicts the idle primary if the residency cap requires). Takes ~3–6 s warm, up to 2 min cold.', inputSchema: { type: 'object', properties: { model: MODEL }, required: ['model'], additionalProperties: false }, run: (a) => api('/load', 'POST', { model: a.model }) },
  { name: 'llama_unload', description: 'Unload one model and release its memory (does not stop the daemon; other models keep serving).', inputSchema: { type: 'object', properties: { model: MODEL }, required: ['model'], additionalProperties: false }, run: (a) => api('/unload', 'POST', { model: a.model }) },
  { name: 'llama_start', description: 'Clear a manual stop (hold) and load a model (default: the registry default).', inputSchema: { type: 'object', properties: { model: MODEL }, additionalProperties: false }, run: (a) => api('/start', 'POST', a.model ? { model: a.model } : {}) },
  { name: 'llama_stop', description: 'Unload every model and hold: requests get 503 until llama_start. Use when the GPU/RAM is needed elsewhere.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, run: () => api('/stop', 'POST', {}) },
  { name: 'llama_pin', description: 'Pin = never idle-unload (true) or back to the idle policy (false).', inputSchema: { type: 'object', properties: { pinned: { type: 'boolean' } }, required: ['pinned'], additionalProperties: false }, run: (a) => api('/pin', 'POST', { pinned: !!a.pinned }) },
  { name: 'llama_config', description: 'Change idle/residency policy (persisted): IDLE_MIN, IDLE_MIN_PRESSURED, MEM_FREE_PRESSURED_PCT, MAX_RESIDENT_PRIMARY, EVICT_WAIT_SEC, PRELOAD (none|sidecars|all|default), HOLD, PINNED.', inputSchema: { type: 'object', properties: Object.fromEntries(['IDLE_MIN', 'IDLE_MIN_PRESSURED', 'MEM_FREE_PRESSURED_PCT', 'MAX_RESIDENT_PRIMARY', 'EVICT_WAIT_SEC', 'PRELOAD', 'HOLD', 'PINNED'].map((k) => [k, { type: ['HOLD', 'PINNED'].includes(k) ? 'boolean' : 'string', description: k }])), additionalProperties: false }, run: (a) => api('/config', 'POST', a) },
  { name: 'llama_reload', description: 'Re-read server.conf + registry.toml and restart the loaded models (after editing the registry by hand).', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, run: () => api('/reload', 'POST', {}) },
  { name: 'llama_events', description: 'Recent daemon events (loads, stops, evictions, config changes, registry warnings).', inputSchema: { type: 'object', properties: { n: { type: 'integer', description: 'how many (default 40)' } }, additionalProperties: false }, run: (a) => api(`/events?n=${a.n ?? 40}`).then((l) => l.join('\n')) },
  { name: 'llama_ledger', description: 'The tuning ledger (TSV): every benchmark candidate with verdict and metrics. Read it before proposing a candidate — dead candidates are listed there.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, run: () => ledger() },
  { name: 'llama_runtime', description: 'Runtimes (brew / pinned llama.cpp builds) with their binaries, versions and minimum build numbers.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, run: async () => { const s = await api('/status'); return s.runtimes; } },
  { name: 'llama_bench', description: 'Run the gated benchmark loop. action=ledger (instant); action=run <name> [--flags ...] [--model <alias>] [--runtime <name>] (20–60 min; holds the production daemon — only in a bench window the user approved); action=gate <run.json>; action=promote <run.json> (PASS only; rewrites the model flags and reloads); action=baseline (run + record as the baseline for that model@runtime); action=canary (2 min regression check against the baseline).', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['ledger', 'run', 'gate', 'promote', 'baseline', 'canary'] }, args: { type: 'array', items: { type: 'string' }, description: 'arguments after the action, e.g. ["my-candidate","--flags","-fa on"]' } }, required: ['action'], additionalProperties: false }, run: (a) => bench([a.action, ...(a.args ?? [])]) },
];

const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (id === undefined) return;                                   // notification (e.g. initialized)
  try {
    if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'local-llm-server', version: pkg.version }, instructions: 'Local llm server control + tuning loop. Always llama_status before llama_bench; never promote without a PASS verdict; read llama_ledger before proposing a candidate.' } });
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema, annotations: { readOnlyHint: ['llama_status', 'llama_models', 'llama_events', 'llama_ledger', 'llama_runtime'].includes(name), destructiveHint: ['llama_stop', 'llama_unload'].includes(name), openWorldHint: false } })) } });
    if (method === 'tools/call') {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${params?.name}` } });
      try {
        const out = await tool.run(params?.arguments ?? {});
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 2) }] } });
      } catch (e) { return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String(e.message) }] } }); }
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } });
  } catch (e) { send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e.message) } }); }
});
process.on('SIGTERM', () => process.exit(0)); process.on('SIGINT', () => process.exit(0));
