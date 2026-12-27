// registry.test.mjs — registry loading/validation, argv construction, flags editing, legacy fallback.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRegistry, lookup, serverArgsFor, setModelFlagsText, registryFromLegacy, resolveRuntime, runtimeInfo } from '../srvd/registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUB = path.join(HERE, 'fake-llama-server.mjs');
const GOOD = `
default = "alpha"
[runtimes.brew]
kind = "brew"
[runtimes.pinned]
kind = "path"
path = "${STUB}"
min_build = 100

[models.alpha]
name = "Alpha"
path = "~/Models/x/alpha.gguf"
mmproj = "~/Models/x/mmproj.gguf"
sha256 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
ctx = 4096
parallel = 2
flags = ["--jinja", "-fa", "on"]
draft = { type = "dflash2", path = "~/Models/x/d.gguf", n_max = 4, p_min = 0 }
meta = { license = "apache-2.0" }
aliases = ["alpha-7b"]
typo_key = 1

[models.bad]
path = "/x.gguf"
sha256 = "ABCD"
ctx = "ten"
class = "huge"
runtime = "nope"
idle_min = -5
`;
const write = (txt) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lls-reg-')); const f = path.join(d, 'registry.toml'); fs.writeFileSync(f, txt); return f; };

test('registry: valid entry is normalised, unknown keys warned, bad entry keeps its reasons', () => {
  const reg = loadRegistry(write(GOOD));
  assert.equal(reg.source, 'file'); assert.equal(reg.default, 'alpha');
  assert.equal(reg.models.length, 2);
  const a = reg.models[0];
  assert.equal(a.path, `${os.homedir()}/Models/x/alpha.gguf`); assert.equal(a.mmproj, `${os.homedir()}/Models/x/mmproj.gguf`);
  assert.equal(a.klass, 'primary'); assert.equal(a.idleMin, -1); assert.equal(a.minFreeGb, 0); assert.equal(a.enabled, true);
  assert.deepEqual(a.flags, ['--jinja', '-fa', 'on']);
  assert.deepEqual(a.draft, { type: 'dflash2', path: `${os.homedir()}/Models/x/d.gguf`, nMax: 4, pMin: 0 });
  assert.deepEqual(a.meta, { license: 'apache-2.0' }); assert.deepEqual(a.aliases, ['alpha-7b']);
  assert.deepEqual(a.invalid, []);
  assert.ok(reg.warnings.some((w) => /unknown key "typo_key"/.test(w)));
  const b = reg.models[1];
  assert.ok(b.invalid.some((s) => /sha256 must be 64 hex/.test(s)), 'a short sha256 is rejected rather than silently skipped');
  assert.ok(b.invalid.some((s) => /ctx must be/.test(s)));
  assert.ok(b.invalid.some((s) => /class must be/.test(s)));
  assert.ok(b.invalid.some((s) => /runtime "nope"/.test(s)));
  assert.ok(b.invalid.some((s) => /idle_min/.test(s)));
  assert.equal(a.sha256, '0123456789abcdef'.repeat(4));
});

test('registry: lookup by alias, alias list and case', () => {
  const reg = loadRegistry(write(GOOD));
  assert.equal(lookup(reg, 'alpha').alias, 'alpha');
  assert.equal(lookup(reg, 'alpha-7b').alias, 'alpha');
  assert.equal(lookup(reg, 'ALPHA').alias, 'alpha');
  assert.equal(lookup(reg, 'nope'), null);
});

test('registry: argv is exactly what llama-server gets (flags, draft, mmproj)', () => {
  const reg = loadRegistry(write(GOOD));
  const a = reg.models[0];
  const args = serverArgsFor(a, { port: 1236 });
  assert.deepEqual(args, ['--host', '127.0.0.1', '--port', '1236', '-m', a.path, '-a', 'alpha', '-c', '4096', '-np', '2', '--jinja', '-fa', 'on', '-md', `${os.homedir()}/Models/x/d.gguf`, '--spec-type', 'draft-dflash2', '--spec-draft-n-max', '4', '--draft-p-min', '0', '--mmproj', a.mmproj]);
  const noDraft = serverArgsFor(a, { port: 1, draft: null, mmproj: '' });
  assert.ok(!noDraft.includes('-md') && !noDraft.includes('--mmproj'));
  const mtp = serverArgsFor({ ...a, draft: { type: 'mtp', path: '' } }, { port: 1, mmproj: '' });
  assert.ok(mtp.includes('--spec-type') && mtp[mtp.indexOf('--spec-type') + 1] === 'draft-mtp' && !mtp.includes('-md'), 'embedded MTP head needs no -md');
});

test('registry: setModelFlagsText rewrites only the named block (or inserts the line)', () => {
  const txt = `[models.a]\nname = "A"\nflags = ["--jinja"]\n\n[models.b]\nname = "B"\nflags = ["-fa", "on"]\n`;
  const out = setModelFlagsText(txt, 'a', ['--jinja', '-fa', 'on', '-ub', '512']);
  assert.equal(out, `[models.a]\nname = "A"\nflags = ["--jinja", "-fa", "on", "-ub", "512"]\n\n[models.b]\nname = "B"\nflags = ["-fa", "on"]\n`);
  const inserted = setModelFlagsText(`[models.a]   # comment\nname = "A"\n`, 'a', ['--jinja']);
  assert.equal(inserted, `[models.a]   # comment\nname = "A"\nflags = ["--jinja"]\n`);
  assert.throws(() => setModelFlagsText(txt, 'zzz', ['x']), /\[models.zzz\] not found/);
  const reg = loadRegistry(write(out));
  assert.deepEqual(reg.models[0].flags, ['--jinja', '-fa', 'on', '-ub', '512']);
  assert.deepEqual(reg.models[1].flags, ['-fa', 'on']);
});

test('registry: missing file falls back to the legacy server.conf keys', () => {
  const reg = loadRegistry('/nonexistent/registry.toml', { conf: { MODEL: '/m.gguf', MMPROJ: '/p.gguf', ALIAS: 'legacy', CTX: '8192', PARALLEL: '1', EXTRA_FLAGS: '--jinja -fa on', LLAMA_SERVER_BIN: '/bin/llama-server' } });
  assert.equal(reg.source, 'legacy'); assert.equal(reg.default, 'legacy');
  assert.deepEqual(reg.models[0].flags, ['--jinja', '-fa', 'on']); assert.equal(reg.runtimes.brew.path, '/bin/llama-server');
  assert.ok(reg.warnings[0].match(/legacy/));
  assert.equal(registryFromLegacy({ MODEL: '/m.gguf' }).models[0].alias, 'default');
});

test('registry: runtime resolution enforces min_build and caches --version', () => {
  const info = runtimeInfo(STUB);
  assert.equal(info.build, 99999); assert.equal(info.version, '1.2.0');
  assert.equal(resolveRuntime({ name: 't', kind: 'path', path: STUB, minBuild: 99999 }).bin, STUB);
  assert.throws(() => resolveRuntime({ name: 't', kind: 'path', path: STUB, minBuild: 100000 }), /requires >= 100000/);
  assert.throws(() => resolveRuntime({ name: 't', kind: 'path', path: '/definitely/missing/llama-server', minBuild: 0 }), /cannot run/);
  // the real llama-server prints --version on stderr; a wrapper script proves we read it
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lls-rt-'));
  const wrapper = path.join(dir, 'llama-server');
  fs.writeFileSync(wrapper, `#!/bin/sh\nFAKE_VERSION_STDERR=1 exec "${process.execPath}" "${STUB}" "$@"\n`);
  fs.chmodSync(wrapper, 0o755);
  const w = runtimeInfo(wrapper);
  assert.equal(w.error, undefined); assert.equal(w.build, 99999); assert.equal(w.version, '1.2.0');
  assert.equal(resolveRuntime({ name: 't', kind: 'path', path: wrapper, minBuild: 13468 }).info.build, 99999);
});
