// Unit: what a prompt may hold (src/prompt-manifest.js), an event title as a prompt holds it, whether
// the model's address is on the owner's network (src/url.js), and every place the server sends
// anything (Phase 9 E5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PROMPTS, NEVER, cleanTitle, TITLE_MAX } from '../../src/prompt-manifest.js';
import { isLocalAddress } from '../../src/url.js';
import { NEVER as NEVER_WORDS } from '../../src/nudge-words.js';

const src = path.resolve(import.meta.dirname, '..', '..', 'src');

test('the two prompts and what neither holds, in words Settings can show', () => {
  assert.deepEqual(Object.keys(PROMPTS), ['sort', 'draft']);
  assert.deepEqual(PROMPTS.sort.holds, ['thought', 'project.name']);
  assert.deepEqual(PROMPTS.draft.holds, ['dialog', 'project.name', 'event.title', 'task.title']);
  const words = [...Object.values(PROMPTS).flatMap((p) => [p.said, ...p.items]), ...NEVER];
  for (const w of words) {
    assert.ok(w.length > 0 && !w.includes('!'), w);
    assert.ok(!NEVER_WORDS.some((x) => new RegExp(`\\b${x}\\b`, 'i').test(w)), w);
  }
  assert.ok(NEVER.some((w) => /waits on/.test(w)) && NEVER.some((w) => /remember/.test(w)) && NEVER.some((w) => /description/.test(w)));
  // Phase 10: what is kept up at home, and how the day feels.
  assert.ok(NEVER.some((w) => /keep up at home/.test(w)) && NEVER.some((w) => /day feels/.test(w)));
  // Phase 11: what Flow learned about how long work takes.
  assert.ok(NEVER.some((w) => /learned about how long work takes/.test(w)));
  assert.ok(NEVER.some((w) => /the last seven days/.test(w)));
  // Phase 12a: where events are, and the ways there remembered.
  assert.ok(NEVER.some((w) => /ways there Flow remembers/.test(w)));
  // Phase 12b: where the owner is, and what sensors said.
  assert.ok(NEVER.includes('Where you are and what sensors said'));
});

test('an event title as a prompt holds it: no control character, one line, at most 80 characters', () => {
  assert.equal(TITLE_MAX, 80);
  assert.equal(cleanTitle('Dentist'), 'Dentist');
  assert.equal(cleanTitle('  Board\nmeeting\t\u0007 now   '), 'Board meeting now');
  assert.equal(cleanTitle('x'.repeat(300)), 'x'.repeat(80));
  assert.equal(cleanTitle(`${'a'.repeat(79)} b`), 'a'.repeat(79));
  assert.equal(cleanTitle('\u0085\u009f'), '');
  assert.equal(cleanTitle(null), '');
  assert.equal(cleanTitle('🙂'.repeat(100)), '🙂'.repeat(80));
});

test('isLocalAddress over a table: loopback, private and link-local ranges, a bare host and the local names are local; anything else is not', () => {
  const table = {
    'http://127.0.0.1:11434': true, 'http://localhost:11434': true, 'http://ollama:11434': true, 'http://192.168.1.5': true, 'http://10.0.0.1': true,
    'http://172.16.0.9': true, 'http://172.31.255.1': true, 'http://169.254.1.1': true, 'http://[::1]:11434': true, 'http://[fd00::1]': true, 'http://[fe80::1]': true,
    'http://nas.local:11434': true, 'http://box.lan': true, 'http://ai.home.arpa': true, 'http://gpu.internal': true, 'http://OLLAMA.LOCAL': true,
    'https://ollama.example.com': false, 'http://10.0.0.1.example.com': false, 'http://172.32.0.1': false, 'http://8.8.8.8': false, 'http://[2001:db8::1]': false,
    'http://local': true, 'not an address': false, '': false, 'http://': false, 'file:///etc/hosts': false,
  };
  for (const [url, local] of Object.entries(table)) assert.equal(isLocalAddress(url), local, url);
  assert.equal(isLocalAddress(null), false);
});

/** The files of src that call fetch(, each with where it sends. A new one fails here. */
const SENDS = {
  'ai.js': 'the speech server the owner configured (transcription, speech, its list of models) and the model\'s list of models',
  'llm.js': 'the model at the address the owner configured',
  'sync.js': 'the calendars the owner subscribed to (read, and CalDAV writes back)',
  'ha-adapter.js': 'the Home Assistant the owner set up',
  'index.js': 'a buddy\'s Flow server the owner paired with (federation)',
};

test('every file that sends anything is on the list', () => {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js') && /\bfetch\(/.test(fs.readFileSync(p, 'utf8'))) files.push(path.relative(src, p));
    }
  };
  walk(src);
  assert.deepEqual(files.sort(), Object.keys(SENDS).sort());
});

/**
 * Every call of the model in src (`chat(` in ai.js, `chatJson(` anywhere but its definition), each with
 * the prompt of the manifest it sends (review B3). A call the manifest lacks fails here.
 */
const MODEL_CALLS = [
  { file: 'ai.js', within: 'assist', prompt: 'draft' },
  { file: path.join('routes', 'capture.js'), within: 'chatJson', prompt: 'sort' },
];

test('every call of the model sends a prompt of the manifest, and every prompt is sent somewhere', () => {
  const calls = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) {
        const lines = fs.readFileSync(p, 'utf8').split('\n');
        lines.forEach((line, i) => {
          const call = /(?<![\w.])(?:await\s+)?(chat|chatJson)\(/.exec(line);
          if (!call || /^\s*(?:export\s+)?(?:async\s+)?function\b/.test(line) || /^\s*\/\/|^\s*\*/.test(line)) return;
          // The function the call is made in: the nearest "function name(" above it.
          const above = lines.slice(0, i + 1).reverse().map((l) => /function\s+(\w+)\s*\(/.exec(l)).find(Boolean);
          const file = path.relative(src, p);
          // ai.js's own chat() wraps chatJson; its callers are what is counted there.
          if (file === 'ai.js' && call[1] === 'chatJson' && above?.[1] === 'chat') return;
          calls.push({ file, within: file === 'ai.js' ? above?.[1] : call[1] });
        });
      }
    }
  };
  walk(src);
  assert.deepEqual(calls.map((c) => `${c.file} ${c.within}`).sort(), MODEL_CALLS.map((c) => `${c.file} ${c.within}`).sort());
  for (const c of MODEL_CALLS) assert.ok(PROMPTS[c.prompt], c.prompt);
  assert.deepEqual([...new Set(MODEL_CALLS.map((c) => c.prompt))].sort(), Object.keys(PROMPTS).sort());
});
