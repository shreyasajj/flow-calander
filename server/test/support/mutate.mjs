#!/usr/bin/env node
// Apply one named mutation (test/support/mutations.js), run its property file in one process with
// a heap cap, require every listed test to be reported `not ok`, and write the sources back.
//   node test/support/mutate.mjs <name>      one mutation
//   node test/support/mutate.mjs --list      the names
// Refuses to start when server/src has changes. One at a time; never inside the suites.
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MUTATIONS } from './mutations.js';

const server = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const name = process.argv[2];
if (!name || name === '--list') {
  for (const n of Object.keys(MUTATIONS)) console.log(n);
  process.exit(name ? 0 : 2);
}
const mutation = MUTATIONS[name];
if (!mutation) {
  console.error(`no mutation named "${name}"`);
  process.exit(2);
}
try {
  execFileSync('git', ['diff', '--quiet', '--', 'src'], { cwd: server });
} catch {
  console.error('server/src has changes: refusing to mutate');
  process.exit(2);
}

const originals = new Map();
const restore = () => {
  for (const [path, text] of originals) writeFileSync(path, text);
  originals.clear();
};
let child;
process.on('SIGINT', () => {
  child?.kill('SIGINT');
  restore();
  process.exit(130);
});

let code;
try {
  for (const [file, from, to] of mutation.edits) {
    const path = join(server, file);
    if (!originals.has(path)) originals.set(path, readFileSync(path, 'utf8'));
    const text = readFileSync(path, 'utf8');
    const at = text.indexOf(from);
    if (at < 0 || text.indexOf(from, at + 1) >= 0) throw new Error(`${file}: the text to change is not there exactly once: ${JSON.stringify(from)}`);
    writeFileSync(path, text.slice(0, at) + to + text.slice(at + from.length));
  }
  const zone = /-(zone|halfhour)\.test\.js$/.test(mutation.file) ? {} : { TZ: 'UTC' };
  const cap = process.env.MUTATE_CAP ?? '640';
  const out = await new Promise((resolve, reject) => {
    let text = '';
    child = spawn(process.execPath, [`--max-old-space-size=${cap}`, '--test-reporter=tap', join('test', 'unit', mutation.file)], { cwd: server, env: { ...process.env, ...zone } });
    child.stdout.on('data', (d) => { text += d; });
    child.stderr.on('data', () => {});
    child.on('error', reject);
    child.on('close', () => resolve(text));
  });
  const notOk = new Set([...out.matchAll(/^not ok \d+ - (.*)$/gm)].map((m) => m[1].trim()));
  const caught = mutation.must.filter((t) => notOk.has(t));
  const missed = mutation.must.filter((t) => !notOk.has(t));
  console.log(`mutation: ${name}`);
  for (const t of caught) console.log(`  caught by: ${t}`);
  for (const t of missed) console.log(`  NOT caught by: ${t}`);
  const others = [...notOk].filter((t) => !mutation.must.includes(t));
  if (others.length) console.log(`  also not ok: ${others.length} (${others.slice(0, 4).join(' | ')}${others.length > 4 ? ' | …' : ''})`);
  code = missed.length ? 1 : 0;
} catch (e) {
  console.error(e.message);
  code = 2;
} finally {
  restore();
}
try {
  execFileSync('git', ['diff', '--quiet', '--', 'src'], { cwd: server });
} catch {
  console.error('server/src was not restored');
  code = 3;
}
process.exit(code);
