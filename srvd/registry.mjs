// registry.mjs — the model registry: one [models.<alias>] block per servable model, plus the
// runtimes they can run on. ~/.config/llama-srvd/registry.toml (SRVD_REGISTRY overrides).
//
// Adding a model = adding a block. The daemon assigns it an upstream port, the router sends
// requests whose "model" field names it there (waking it on demand), and /v1/models lists it.
//
//   default = "qwen4-gguf"
//
//   [runtimes.brew]            kind = "brew" | "path";  brew = $SRVD_LLAMA_SERVER_BIN or /opt/homebrew/bin/llama-server
//   kind = "brew"
//   min_build = 0              refuse a binary whose `--version` build number is lower
//
//   [models.qwen4-gguf]
//   name     = "Qwen4-35B-A3B Q4_K_M"           shown by /v1/models and the UIs
//   path     = "~/Models/local-llm-server/.../model.gguf"
//   mmproj   = "~/Models/.../mmproj.gguf"        optional (vision)
//   sha256   = "..."                            optional; verified before the first load of a session
//   runtime  = "brew"
//   ctx      = 524288        parallel = 2
//   flags    = ["--jinja", "-fa", "on"]         extra llama-server flags (bench promote writes this)
//   class    = "primary"                        primary (≤ MAX_RESIDENT_PRIMARY at once) | sidecar (never evicted)
//   idle_min = -1                              -1 = daemon IDLE_MIN, 0 = never unload, N = minutes
//   min_free_gb = 0                            refuse to load with less free memory than this
//   draft    = { type = "dflash2", path = "...", n_max = 4, p_min = 0 }   optional speculative drafter
//   enabled  = true                            false = listed but not routable / loadable
//   meta     = { license = "apache-2.0", source = "https://...", family = "qwen4", params = "35B-A3B" }

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { parse, quoteArray } from './toml.mjs';

export const DRAFT_TYPES = new Set(['mtp', 'dflash', 'dflash2', 'dspark', 'eagle3', 'lilicorr', 'ngram-simple', 'ngram-map-k', 'ngram-map-k4v', 'ngram-mod', 'ngram-cache', 'simple']);
export const MODEL_KEYS = new Set(['name', 'path', 'mmproj', 'sha256', 'runtime', 'ctx', 'parallel', 'flags', 'class', 'idle_min', 'min_free_gb', 'draft', 'enabled', 'meta', 'aliases']);
export const RUNTIME_KEYS = new Set(['kind', 'path', 'min_build']);
export const CLASSES = new Set(['primary', 'sidecar']);

export const registryPath = () => process.env.SRVD_REGISTRY || path.join(os.homedir(), '.config', 'llama-srvd', 'registry.toml');
export const expand = (p) => (p == null ? p : String(p).replace(/^\$HOME(?=\/|$)/, os.homedir()).replace(/^~(?=\/|$)/, os.homedir()));

/** Build a one-model registry from the legacy server.conf keys (pre-registry installs). */
export function registryFromLegacy(conf) {
  const flags = String(conf.EXTRA_FLAGS || '').trim().split(/\s+/).filter(Boolean);
  return {
    default: conf.ALIAS || 'default', source: 'legacy', warnings: ['registry.toml not found: using the legacy MODEL/ALIAS/EXTRA_FLAGS keys from server.conf'],
    runtimes: { brew: { name: 'brew', kind: 'brew', path: conf.LLAMA_SERVER_BIN || '/opt/homebrew/bin/llama-server', minBuild: 0 } },
    models: [{ alias: conf.ALIAS || 'default', name: path.basename(conf.MODEL || 'model'), path: conf.MODEL || '', mmproj: conf.MMPROJ || '', sha256: '', runtime: 'brew', ctx: String(conf.CTX || '8192'), parallel: String(conf.PARALLEL || '1'), flags, klass: 'primary', idleMin: -1, minFreeGb: 0, draft: null, enabled: !!conf.MODEL, meta: {}, aliases: [] }],
  };
}

/** Parse + validate the registry. Bad entries are kept with `.invalid` set (so /models shows what to fix). */
export function loadRegistry(file = registryPath(), { conf = {} } = {}) {
  if (!fs.existsSync(file)) return registryFromLegacy(conf);
  const raw = parse(fs.readFileSync(file, 'utf8'), { file: path.basename(file) });
  const warnings = [];
  const reg = { file, source: 'file', default: '', warnings, runtimes: {}, models: [] };

  const warnUnknown = (obj, allowed, where) => { for (const k of Object.keys(obj)) if (!allowed.has(k)) warnings.push(`${where}: unknown key "${k}"`); };
  for (const [name, r] of Object.entries(raw.runtimes ?? {})) {
    if (typeof r !== 'object' || Array.isArray(r)) { warnings.push(`runtimes.${name}: not a table`); continue; }
    warnUnknown(r, RUNTIME_KEYS, `runtimes.${name}`);
    const kind = r.kind ?? 'path';
    reg.runtimes[name] = {
      name, kind,
      path: kind === 'brew' ? (process.env.SRVD_LLAMA_SERVER_BIN || r.path || '/opt/homebrew/bin/llama-server') : expand(r.path || ''),
      minBuild: Number(r.min_build ?? 0),
    };
    if (!['brew', 'path'].includes(kind)) warnings.push(`runtimes.${name}: kind must be brew|path, got ${kind}`);
    if (kind === 'path' && !r.path) warnings.push(`runtimes.${name}: kind=path needs a path`);
  }
  if (!Object.keys(reg.runtimes).length) reg.runtimes.brew = { name: 'brew', kind: 'brew', path: process.env.SRVD_LLAMA_SERVER_BIN || '/opt/homebrew/bin/llama-server', minBuild: 0 };

  const modelsRaw = raw.models ?? {};
  for (const [alias, m] of Object.entries(modelsRaw)) {
    const invalid = [];
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(alias)) invalid.push(`alias "${alias}" must match [A-Za-z0-9][A-Za-z0-9._-]*`);
    if (typeof m !== 'object' || Array.isArray(m)) { reg.models.push({ alias, name: alias, invalid: ['not a table'], enabled: false, flags: [], meta: {} }); continue; }
    warnUnknown(m, MODEL_KEYS, `models.${alias}`);
    const entry = {
      alias, name: String(m.name ?? alias), path: expand(m.path ?? ''), mmproj: expand(m.mmproj ?? '') || '', sha256: String(m.sha256 ?? '').toLowerCase(),
      runtime: String(m.runtime ?? Object.keys(reg.runtimes)[0]), ctx: String(m.ctx ?? '8192'), parallel: String(m.parallel ?? '1'),
      flags: Array.isArray(m.flags) ? m.flags.map(String) : (typeof m.flags === 'string' ? m.flags.trim().split(/\s+/).filter(Boolean) : []),
      klass: String(m.class ?? 'primary'), idleMin: Number(m.idle_min ?? -1), minFreeGb: Number(m.min_free_gb ?? 0),
      draft: null, enabled: m.enabled === undefined ? true : !!m.enabled, meta: (m.meta && typeof m.meta === 'object' && !Array.isArray(m.meta)) ? m.meta : {},
      aliases: Array.isArray(m.aliases) ? m.aliases.map(String) : [], invalid,
    };
    if (!m.path) invalid.push('path is required');
    if (m.mmproj !== undefined && typeof m.mmproj !== 'string') invalid.push('mmproj must be a string');
    if (!/^\d+$/.test(entry.ctx) || Number(entry.ctx) < 128) invalid.push(`ctx must be an integer >= 128 (got ${entry.ctx})`);
    if (!/^\d+$/.test(entry.parallel) || Number(entry.parallel) < 1) invalid.push(`parallel must be >= 1 (got ${entry.parallel})`);
    if (!CLASSES.has(entry.klass)) invalid.push(`class must be primary|sidecar (got ${entry.klass})`);
    if (!Number.isFinite(entry.idleMin) || entry.idleMin < -1) invalid.push(`idle_min must be -1, 0 or positive minutes (got ${m.idle_min})`);
    if (!Number.isFinite(entry.minFreeGb) || entry.minFreeGb < 0) invalid.push(`min_free_gb must be >= 0 (got ${m.min_free_gb})`);
    if (entry.sha256 && !/^[0-9a-f]{64}$/.test(entry.sha256)) invalid.push('sha256 must be 64 hex digits');
    if (!reg.runtimes[entry.runtime]) invalid.push(`runtime "${entry.runtime}" is not defined in [runtimes.*]`);
    if (m.draft !== undefined) {
      const d = m.draft;
      if (typeof d !== 'object' || Array.isArray(d) || !DRAFT_TYPES.has(String(d.type))) invalid.push(`draft.type must be one of ${[...DRAFT_TYPES].join('|')}`);
      else {
        entry.draft = { type: String(d.type), path: d.path ? expand(String(d.path)) : '', nMax: d.n_max === undefined ? null : Number(d.n_max), pMin: d.p_min === undefined ? null : Number(d.p_min) };
        if (entry.draft.nMax !== null && !(Number.isInteger(entry.draft.nMax) && entry.draft.nMax >= 1)) invalid.push('draft.n_max must be a positive integer');
        if (entry.draft.pMin !== null && !(entry.draft.pMin >= 0 && entry.draft.pMin <= 1)) invalid.push('draft.p_min must be within [0,1]');
      }
    }
    reg.models.push(entry);
  }
  const aliases = new Set(reg.models.map((m) => m.alias));
  for (const m of reg.models) for (const a of m.aliases) if (aliases.has(a)) m.invalid.push(`alias "${a}" is already another model`);
  reg.default = String(raw.default ?? reg.models.find((m) => !m.invalid.length && m.enabled)?.alias ?? '');
  if (reg.default && !aliases.has(reg.default)) warnings.push(`default "${reg.default}" is not a model in the registry`);
  return reg;
}

export function lookup(reg, name) {
  if (!name) return null;
  const n = String(name);
  return reg.models.find((m) => m.alias === n) || reg.models.find((m) => m.aliases.includes(n)) || reg.models.find((m) => m.alias.toLowerCase() === n.toLowerCase()) || null;
}

export const flagSignature = (args) => { const i = args.indexOf('-np'); return args.slice(i + 2).join(' '); };

/** llama-server argv for a model entry (the daemon and the bench spawn exactly this). */
export function serverArgsFor(m, { port, alias = m.alias, flags = m.flags, mmproj = m.mmproj, draft = m.draft } = {}) {
  const args = ['--host', '127.0.0.1', '--port', String(port), '-m', m.path, '-a', alias, '-c', String(m.ctx), '-np', String(m.parallel), ...flags];
  if (draft) {
    if (draft.path) args.push('-md', draft.path);
    args.push('--spec-type', `draft-${draft.type}`);
    if (draft.nMax != null) args.push('--spec-draft-n-max', String(draft.nMax));
    if (draft.pMin != null) args.push('--draft-p-min', String(draft.pMin));
  }
  if (mmproj) args.push('--mmproj', mmproj);
  return args;
}

// ---------- runtime binaries ----------
const versionCache = new Map();   // bin -> { version, build, commit } | { error }
export function runtimeInfo(bin) {
  if (versionCache.has(bin)) return versionCache.get(bin);
  let info;
  try {
    // llama-server prints "version: 1.2.0 (build 13368, commit …)" on STDERR; read both streams
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
    const version = (out.match(/version:\s*([^\s]+)/) || [])[1] ?? null;
    const build = Number((out.match(/build\s+(\d+)/) || [])[1] ?? 0) || null;
    const commit = (out.match(/commit\s+([0-9a-f]+)/) || [])[1] ?? null;
    if (r.error || (r.status !== 0 && !version)) throw new Error(r.error?.message || `exit ${r.status}`);
    info = { bin, version, build, commit };
  } catch (e) { info = { bin, error: `cannot run ${bin} --version: ${String(e.message).split('\n')[0]}` }; }
  versionCache.set(bin, info);
  return info;
}
/** Resolve the llama-server binary for a runtime, enforcing min_build. Returns {bin, info} or throws. */
export function resolveRuntime(rt) {
  if (!rt) throw new Error('runtime not defined');
  const info = runtimeInfo(rt.path);
  if (info.error) throw new Error(info.error);
  if (rt.minBuild && (info.build ?? 0) < rt.minBuild) throw new Error(`${rt.path} is build ${info.build ?? '?'} but runtime "${rt.name}" requires >= ${rt.minBuild} (see bin/llama-runtime install)`);
  return { bin: rt.path, info };
}

// ---------- integrity ----------
const shaCache = new Map();       // file -> { size, mtimeMs, sha256 }
export function verifySha(file, expected) {
  return new Promise((resolve, reject) => {
    try {
      const st = fs.statSync(file);
      const c = shaCache.get(file);
      if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return resolve({ ok: c.sha256 === expected, sha256: c.sha256, cached: true });
      const h = crypto.createHash('sha256');
      fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => {
        const sha256 = h.digest('hex');
        shaCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, sha256 });
        resolve({ ok: sha256 === expected, sha256, cached: false });
      });
    } catch (e) { reject(e); }
  });
}

// ---------- editing (the daemon is the only writer of production flags) ----------
/** Replace (or insert) `flags = [...]` inside [models.<alias>] of a registry file. Returns the new text. */
export function setModelFlagsText(txt, alias, flags) {
  const esc = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const header = new RegExp(`^\\s*\\[\\s*models\\s*\\.\\s*"?${esc}"?\\s*\\]\\s*(#.*)?$`, 'm');
  const hm = header.exec(txt);
  const line = `flags = ${quoteArray(flags.map(String))}`;
  if (!hm) throw new Error(`[models.${alias}] not found in registry`);
  const start = hm.index + hm[0].length;
  const rest = txt.slice(start);
  const next = rest.search(/^\s*\[/m);
  const section = next === -1 ? rest : rest.slice(0, next);
  const after = next === -1 ? '' : rest.slice(next);
  const re = /^\s*flags\s*=.*$/m;
  const section2 = re.test(section) ? section.replace(re, line) : `${section}${section.endsWith('\n') || !section ? '' : '\n'}${line}\n`;
  return txt.slice(0, start) + section2 + after;
}
