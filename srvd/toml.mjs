// toml.mjs — a small TOML reader for the model registry (no dependencies).
//
// Supported subset (enough for config files, and all a config file should need):
//   tables  [a]  [a.b]  with bare / "quoted" keys, comments (#...), blank lines
//   keys    key = value   and dotted keys  a.b = value
//   values  "basic strings" (with escapes), 'literal strings', integers (with _), floats,
//           true / false, arrays [ ... ] (may span lines), inline tables { k = v, ... }
// Not supported: multi-line strings ("""..."""), dates, arrays of tables ([[x]]).
// Anything else is a hard error with the file:line, because a silently mis-read model
// path is exactly the kind of bug a registry must not have.

export function parse(src, { file = 'registry.toml' } = {}) {
  let i = 0, line = 1;
  const root = {};
  const defined = new Set();      // explicitly defined table headers (no double definition)
  let cur = root;

  const fail = (m) => { throw Object.assign(new Error(`${file}:${line}: ${m}`), { tomlLine: line }); };
  const isBare = (c) => /[A-Za-z0-9_-]/.test(c);
  const nl = () => { if (src[i] === '\r' && src[i + 1] === '\n') i++; if (src[i] === '\n') { line++; i++; return true; } return false; };
  const skipSpace = () => { while (src[i] === ' ' || src[i] === '\t') i++; };
  const skipComment = () => { if (src[i] === '#') while (i < src.length && src[i] !== '\n') i++; };
  const skipTrivia = () => { for (;;) { skipSpace(); skipComment(); if (!nl()) break; } };

  function strBasic() {
    if (src[i + 1] === '"' && src[i + 2] === '"') fail('multi-line strings are not supported');
    i++; let out = '';
    while (i < src.length && src[i] !== '"') {
      const c = src[i];
      if (c === '\n') fail('unterminated string');
      if (c === '\\') {
        const n = src[++i];
        const map = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', b: '\b', f: '\f' };
        if (n === 'u') { out += String.fromCharCode(parseInt(src.slice(i + 1, i + 5), 16)); i += 5; continue; }
        if (n === 'U') { out += String.fromCodePoint(parseInt(src.slice(i + 1, i + 9), 16)); i += 9; continue; }
        if (!(n in map)) fail(`unknown escape \\${n}`);
        out += map[n]; i++; continue;
      }
      out += c; i++;
    }
    if (src[i] !== '"') fail('unterminated string');
    i++; return out;
  }
  function strLiteral() {
    i++; let out = '';
    while (i < src.length && src[i] !== "'") { if (src[i] === '\n') fail('unterminated string'); out += src[i++]; }
    if (src[i] !== "'") fail('unterminated string');
    i++; return out;
  }
  function keySeg() {
    skipSpace();
    if (src[i] === '"') return strBasic();
    if (src[i] === "'") return strLiteral();
    const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i));
    if (!m) fail('expected a key');
    i += m[0].length; return m[0];
  }
  function dottedKey() {
    const segs = [keySeg()];
    for (;;) { skipSpace(); if (src[i] === '.') { i++; segs.push(keySeg()); } else break; }
    return segs;
  }
  function array() {
    i++; const out = [];
    for (;;) {
      skipTrivia();
      if (src[i] === ']') { i++; return out; }
      out.push(value());
      skipTrivia();
      if (src[i] === ',') { i++; continue; }
      if (src[i] === ']') { i++; return out; }
      fail('expected "," or "]" in array');
    }
  }
  function inlineTable() {
    i++; const o = {};
    for (;;) {
      skipSpace();
      if (src[i] === '}') { i++; return o; }
      const segs = dottedKey(); skipSpace();
      if (src[i] !== '=') fail('expected "=" in inline table'); i++;
      setPath(o, segs, value(), false); skipSpace();
      if (src[i] === ',') { i++; continue; }
      if (src[i] === '}') { i++; return o; }
      fail('expected "," or "}" in inline table');
    }
  }
  function value() {
    skipSpace();
    const c = src[i];
    if (c === '"') return strBasic();
    if (c === "'") return strLiteral();
    if (c === '[') return array();
    if (c === '{') return inlineTable();
    const m = /^[^\s,#\]\}]+/.exec(src.slice(i));
    if (!m) fail('expected a value');
    const tok = m[0]; i += tok.length;
    if (tok === 'true') return true;
    if (tok === 'false') return false;
    const bare = tok.replace(/_/g, '');
    if (/^[+-]?\d+$/.test(bare)) return parseInt(bare, 10);
    if (/^[+-]?(\d+\.\d+([eE][+-]?\d+)?|\d+[eE][+-]?\d+|\d+)$/.test(bare) && /[.eE]/.test(bare)) return parseFloat(bare);
    if (/^\d{4}-\d{2}-\d{2}/.test(tok)) fail('dates are not supported in this TOML subset');
    fail(`unsupported value "${tok}"`);
  }
  function setPath(obj, segs, v, isHeader) {
    let o = obj;
    for (const s of segs.slice(0, -1)) {
      if (!(s in o)) o[s] = {};
      else if (typeof o[s] !== 'object' || Array.isArray(o[s])) fail(`key "${s}" is not a table`);
      o = o[s];
    }
    const last = segs[segs.length - 1];
    if (isHeader) {
      if (last in o) {
        if (typeof o[last] !== 'object' || Array.isArray(o[last]) || defined.has(segs.join('.'))) fail(`table [${segs.join('.')}] is defined twice or conflicts with a key`);
      } else o[last] = {};
      defined.add(segs.join('.'));
      return o[last];
    }
    if (last in o) fail(`key "${segs.join('.')}" is defined twice`);
    o[last] = v;
    return null;
  }
  function tableHeader() {
    const isArray = src[i + 1] === '[';
    if (isArray) fail('arrays of tables ([[...]]) are not supported');
    i++; skipSpace();
    const segs = dottedKey(); skipSpace();
    if (src[i] !== ']') fail('expected "]" to close the table header'); i++;
    cur = setPath(root, segs, null, true);
  }

  for (;;) {
    skipTrivia();
    if (i >= src.length) break;
    if (src[i] === '[') { tableHeader(); continue; }
    const segs = dottedKey(); skipSpace();
    if (src[i] !== '=') fail('expected "=" after key'); i++;
    setPath(cur, segs, value(), false);
    skipSpace(); skipComment();
    if (i < src.length && !nl()) fail('expected end of line after value');
  }
  return root;
}

/** Quote a JS string as a TOML basic string. */
export function quote(s) {
  return JSON.stringify(String(s)).replace(/\u007f/g, '\\u007F');
}

/** Render a string array as a single-line TOML array. */
export function quoteArray(arr) {
  return `[${arr.map(quote).join(', ')}]`;
}
