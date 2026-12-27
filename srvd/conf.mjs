// conf.mjs — daemon settings loader for ~/.config/llama-srvd/server.conf (KEY=VALUE).
// Models are NOT configured here any more: they live in registry.toml (see registry.mjs).
// The legacy MODEL/MMPROJ/ALIAS/CTX/PARALLEL/EXTRA_FLAGS keys are still read so an
// install that predates the registry keeps working (registryFromLegacy turns them into
// a one-model registry until a registry.toml is written).

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const HOME = os.homedir();
export const VERSION = '0.2.0';

export const DEFAULTS = {
  LISTEN_PORT: '1235',                 // public OpenAI-compatible port (DSH provider baseURL)
  UPSTREAM_PORT: '1236',               // first llama-server port; later models get the next free ones
  CONTROL_PORT: '1237',                // menu bar / plugin / CLI / MCP
  IDLE_MIN: '30',                      // unload after N min without a request (models with idle_min = -1)
  IDLE_MIN_PRESSURED: '5',             // same, while system free memory is below MEM_FREE_PRESSURED_PCT
  MEM_FREE_PRESSURED_PCT: '25',
  COLD_START_TIMEOUT_SEC: '600',
  PRELOAD: 'none',                     // none | sidecars | all | default   (what to load at daemon start)
  MAX_RESIDENT_PRIMARY: '1',           // how many class="primary" models may be loaded at once
  EVICT_WAIT_SEC: '120',               // wait this long for a busy primary to go idle before evicting it
  BODY_LIMIT_MB: '256',                // request bodies larger than this are refused (413)
  HOUSEKEEPING_SEC: '30',              // idle-unload sweep interval (tests shrink it)
  LOG_DIR: path.join(HOME, 'Library', 'Logs', 'llama-srvd'),
  // legacy single-model keys (only used when registry.toml does not exist)
  LLAMA_SERVER_BIN: '/opt/homebrew/bin/llama-server',
  MODEL: path.join(HOME, 'Models/local-llm-server/qwen4-35b-a3b/Qwen4-35B-A3B-Q4_K_M.gguf'),
  MMPROJ: path.join(HOME, 'Models/local-llm-server/qwen4-35b-a3b/mmproj-Qwen4-35B-A3B-BF16.gguf'),
  ALIAS: 'qwen4-gguf',
  CTX: '524288',
  PARALLEL: '2',
  EXTRA_FLAGS: '--jinja -fa on',
};
export const LEGACY_MODEL_KEYS = ['LLAMA_SERVER_BIN', 'MODEL', 'MMPROJ', 'ALIAS', 'CTX', 'PARALLEL', 'EXTRA_FLAGS'];
export const LIVE_CONFIG_KEYS = ['IDLE_MIN', 'IDLE_MIN_PRESSURED', 'MEM_FREE_PRESSURED_PCT', 'PRELOAD', 'MAX_RESIDENT_PRIMARY', 'EVICT_WAIT_SEC'];

export const NUMERIC_KEYS = ['LISTEN_PORT', 'UPSTREAM_PORT', 'CONTROL_PORT', 'IDLE_MIN', 'IDLE_MIN_PRESSURED', 'MEM_FREE_PRESSURED_PCT', 'COLD_START_TIMEOUT_SEC', 'MAX_RESIDENT_PRIMARY', 'EVICT_WAIT_SEC', 'BODY_LIMIT_MB', 'HOUSEKEEPING_SEC'];

export const confPath = () => process.env.SRVD_CONF || path.join(HOME, '.config', 'llama-srvd', 'server.conf');
const numeric = (v) => { const s = String(v).trim(); return s === '' ? NaN : Number(s); };   // Number('') is 0, an empty value is not a setting

// Every KEY can be overridden with env SRVD_<KEY> (used by the alt-port tests and the bench).
// Values may carry an inline comment after whitespace ("UPSTREAM_PORT=1236   # first model port").
export function loadConf(confPath_ = confPath()) {
  const c = { ...DEFAULTS };
  if (fs.existsSync(confPath_)) {
    for (const raw of fs.readFileSync(confPath_, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^([A-Z_]+)\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      let v = m[2].replace(/(^|\s)#.*$/, '').trim();
      if ((v.startsWith('"') && v.endsWith('"') && v.length > 1) || (v.startsWith("'") && v.endsWith("'") && v.length > 1)) v = v.slice(1, -1);
      v = v.replace(/^\$HOME(?=\/|$)/, HOME).replace(/^~(?=\/|$)/, HOME);
      c[m[1]] = v;
    }
  }
  for (const k of Object.keys(DEFAULTS)) if (process.env[`SRVD_${k}`] !== undefined) c[k] = process.env[`SRVD_${k}`];
  for (const k of NUMERIC_KEYS) if (!Number.isFinite(numeric(c[k]))) c[k] = DEFAULTS[k];   // a NaN port must never reach listen(); confWarnings() reports it
  return c;
}

/** Human-readable problems in a conf (a NaN port would otherwise surface as a hang or a cryptic listen error). */
export function confWarnings(c) {
  const w = [];
  for (const k of NUMERIC_KEYS) if (!Number.isFinite(numeric(c[k]))) w.push(`${k}="${c[k]}" is not a number (using ${DEFAULTS[k]})`);
  if (Number(c.UPSTREAM_PORT) === Number(c.LISTEN_PORT) || Number(c.UPSTREAM_PORT) === Number(c.CONTROL_PORT)) w.push('UPSTREAM_PORT equals LISTEN_PORT or CONTROL_PORT; model ports start after them');
  return w;
}

// Persist live keys (idle policy etc.) back into server.conf so a daemon restart keeps them.
export function writeConfKeys(file, changes) {
  let txt = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  for (const [k, v] of Object.entries(changes)) {
    const re = new RegExp(`^${k}=.*$`, 'm');
    txt = re.test(txt) ? txt.replace(re, `${k}=${v}`) : `${txt}${txt.endsWith('\n') || !txt ? '' : '\n'}${k}=${v}\n`;
  }
  fs.writeFileSync(file, txt);
}

export const num = (v, dflt = 0) => { const n = Number(v); return Number.isFinite(n) ? n : dflt; };
