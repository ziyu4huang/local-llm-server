// toml.test.mjs — the registry's TOML subset: what it must parse, and what it must refuse.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parse, quote, quoteArray } from '../srvd/toml.mjs';

test('toml: tables, dotted headers, quoted keys, comments, blank lines', () => {
  const r = parse(`# top\ndefault = "a"   # c\n\n[runtimes.brew]\nkind = "brew"\nmin_build = 1_000\n\n[models."qwen4-gguf"]\nname = 'Qwen4'\n["models".x]\npath = "/p"\n`);
  assert.equal(r.default, 'a');
  assert.deepEqual(r.runtimes.brew, { kind: 'brew', min_build: 1000 });
  assert.equal(r.models['qwen4-gguf'].name, 'Qwen4');
  assert.equal(r.models.x.path, '/p');
});

test('toml: scalar types, escapes, arrays across lines, inline tables, dotted keys', () => {
  const r = parse(`
a = 42
b = -3
c = 2.5
d = 1e3
e = true
f = false
g = "line\\nbreak \\u00e9 \\"q\\" \\\\"
h = 'raw\\n'
arr = [
  "--jinja",   # comment inside
  "-fa",
  "on",
]
nested = [1, 2]
inline = { type = "dflash2", n_max = 4, p_min = 0.0, path = "" }
deep.key = "v"
empty = []
`);
  assert.equal(r.a, 42); assert.equal(r.b, -3); assert.equal(r.c, 2.5); assert.equal(r.d, 1000);
  assert.equal(r.e, true); assert.equal(r.f, false);
  assert.equal(r.g, 'line\nbreak é "q" \\');
  assert.equal(r.h, 'raw\\n');
  assert.deepEqual(r.arr, ['--jinja', '-fa', 'on']);
  assert.deepEqual(r.nested, [1, 2]);
  assert.deepEqual(r.inline, { type: 'dflash2', n_max: 4, p_min: 0, path: '' });
  assert.deepEqual(r.deep, { key: 'v' });
  assert.deepEqual(r.empty, []);
});

test('toml: hard errors carry file:line', () => {
  const bad = [
    ['[a]\n[a]\n', /registry.toml:2: .*defined twice/],
    ['x = 1\nx = 2\n', /:2: key "x" is defined twice/],
    ['x = """a"""\n', /multi-line strings/],
    ['s = "unterminated\n', /unterminated string/],
    ['x = 1979-05-27\n', /dates are not supported/],
    ['[a]\nb = [1, 2\n', /expected "," or "\]"/],
    ['[a]\nb = { k = 1 c = 2 }\n', /expected "," or "}"/],
    ['[a]\nb = \n', /expected a value/],
    ['x = 1 y = 2\n', /expected end of line/],
    ['[[a]]\n', /arrays of tables/],
    ['x = "a"\nx.y = 1\n', /is not a table/],
  ];
  for (const [src, re] of bad) assert.throws(() => parse(src), re, JSON.stringify(src));
});

test('toml: writers produce strings the parser reads back', () => {
  const flags = ['--jinja', '-fa', 'on', '--desc', 'say "hi"\\'];
  const txt = `flags = ${quoteArray(flags)}\ns = ${quote('a\\b"c')}\n`;
  const r = parse(txt);
  assert.deepEqual(r.flags, flags);
  assert.equal(r.s, 'a\\b"c');
});
