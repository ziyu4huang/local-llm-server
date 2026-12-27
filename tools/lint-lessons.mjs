#!/usr/bin/env node
// lint-lessons.mjs — the lessons ledger contract (docs/lessons.tsv): header, 7 columns per row,
// unique L### ids, status in {landed, open}, every landed row points at a path that exists, and
// no `open` rows at commit time (—allow-open N for work in progress). Exit 1 on any violation.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(ROOT, 'docs', 'lessons.tsv');
const allowOpen = Number(process.argv.includes('--allow-open') ? process.argv[process.argv.indexOf('--allow-open') + 1] : 0);
const HEAD = ['id', 'date', 'symptom', 'root_cause', 'landing', 'status'];
const problems = [];
if (!fs.existsSync(file)) { console.error(`lessons ledger missing: ${file}`); process.exit(1); }
const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
const head = lines[0].split('\t');
if (head.join() !== HEAD.join()) problems.push(`header must be ${HEAD.join('\t')} (got ${head.join('\t')})`);
const ids = new Set(); let open = 0;
lines.slice(1).forEach((l, i) => {
  const c = l.split('\t'); const at = `line ${i + 2}`;
  if (c.length !== HEAD.length) { problems.push(`${at}: expected ${HEAD.length} columns, got ${c.length}`); return; }
  const [id, date, symptom, cause, landing, status] = c;
  if (!/^L\d{3,}$/.test(id)) problems.push(`${at}: id "${id}" must be L###`);
  if (ids.has(id)) problems.push(`${at}: duplicate id ${id}`); ids.add(id);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) problems.push(`${at}: date must be YYYY-MM-DD`);
  if (!symptom || !cause) problems.push(`${at}: symptom and root_cause are required`);
  if (!['landed', 'open'].includes(status)) problems.push(`${at}: status must be landed|open (got "${status}")`);
  if (status === 'open') open += 1;
  if (status === 'landed') {
    const target = landing.split(/[\s(]/)[0];
    if (!target) problems.push(`${at}: landed row needs a landing`);
    else if (!fs.existsSync(path.join(ROOT, target))) problems.push(`${at}: landing "${target}" does not exist`);
  }
});
if (open > allowOpen) problems.push(`${open} open lesson(s); resolve or re-land them before committing (--allow-open N to override)`);
for (const p of problems) console.error(`FAIL ${p}`);
console.log(problems.length ? `lessons: ${problems.length} problem(s)` : `lessons: ${lines.length - 1} rows, ${open} open — ok`);
process.exit(problems.length ? 1 : 0);
