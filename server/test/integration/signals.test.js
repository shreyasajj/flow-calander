// Integration: the rest_command and the automations that docs/HOME_ASSISTANT.md §6 tells the owner to
// paste, rendered by this test from the document's own YAML blocks (the automation's `observed_at`
// template with a state trigger's time, then the payload with the data the automation passes), sent as
// a `signals` token to a real server: accepted for each key and value, each dated by its own change.
// The document and the route cannot drift apart. The test is the sender (Home
// Assistant is not run); the template is evaluated with Jinja's rules for what it uses (a filter binds
// tighter than `*`, as in Home Assistant).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { startServer } from './helpers.js';
import { KEYS, KEY_ORDER } from '../../src/signals.js';
import { pinnedClock, runningFrom, MONDAY_9 } from '../support/clock.js';

let clock = runningFrom(MONDAY_9);

const DOC = path.resolve(import.meta.dirname, '../../../docs/HOME_ASSISTANT.md');

/** The YAML block of §6 that defines the rest_command flow_signal. → its text */
export function restCommandOf(markdown) {
  const section = markdown.slice(markdown.indexOf('\n## 6.'), markdown.indexOf('\n## 7.'));
  const block = [...section.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]).find((b) => /rest_command:/.test(b) && /flow_signal:/.test(b));
  assert.ok(block, 'HOME_ASSISTANT.md §6 has a yaml block with rest_command flow_signal');
  return block;
}

/** The `observed_at` template every automation of §6 passes, one and the same for each. → its text */
export function observedAtOf(markdown) {
  const section = markdown.slice(markdown.indexOf('\n## 6.'), markdown.indexOf('\n## 7.'));
  const found = [...section.matchAll(/^\s*observed_at:\s*(".*")\s*$/gm)].map((m) => JSON.parse(m[1]));
  assert.ok(found.length > 0, 'HOME_ASSISTANT.md §6 has automations that pass observed_at');
  assert.equal(new Set(found).size, 1, 'every automation of §6 dates its reading the same way');
  return found[0];
}

/** A field of the block: `name: value` on one line, or a quoted value over several, or a block scalar. */
export function fieldOf(yaml, name) {
  const lines = yaml.split('\n');
  const at = lines.findIndex((l) => new RegExp(`^\\s*${name}:`).test(l));
  if (at < 0) return null;
  const first = lines[at].replace(new RegExp(`^\\s*${name}:\\s*`), '');
  if (/^[>|]/.test(first)) {
    const indent = lines[at].match(/^\s*/)[0].length;
    const body = [];
    for (const l of lines.slice(at + 1)) {
      if (l.trim() && l.match(/^\s*/)[0].length <= indent) break;
      body.push(l.trim());
    }
    return body.join(first.startsWith('>') ? ' ' : '\n').trim();
  }
  for (const quote of ["'", '"']) {
    if (first.startsWith(quote)) {
      const rest = [first.slice(1), ...lines.slice(at + 1)].join('\n');
      const pattern = quote === "'" ? /^((?:[^']|'')*)'/ : /^((?:[^"\\]|\\.)*)"/;
      const inner = rest.match(pattern)[1];
      return (quote === "'" ? inner.replace(/''/g, "'") : inner).replace(/\n\s*/g, ' ');
    }
  }
  return first.trim();
}

/** Jinja's expressions, as far as the template uses them: literals, dicts, lists, names, a call, `*`, filters. */
export function renderTemplate(template, context) {
  return template.replace(/\{\{([\s\S]*?)\}\}/g, (_, expr) => {
    const v = evaluate(expr, context);
    return typeof v === 'string' ? v : String(v);
  });
}

const FILTERS = { tojson: (v) => JSON.stringify(v), int: (v) => Math.trunc(Number(v)) || 0, float: (v) => Number(v) };
const CALLS = { as_timestamp: (v) => Date.parse(v) / 1000 };

function evaluate(source, context) {
  const tokens = source.match(/\s*(\d+(?:\.\d+)?|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[A-Za-z_][\w.]*|[{}[\]():,|*])/g).map((t) => t.trim());
  let i = 0;
  const peek = () => tokens[i];
  const take = (want) => {
    const t = tokens[i++];
    if (want !== undefined && t !== want) throw new Error(`expected ${want}, found ${t}`);
    return t;
  };
  const primary = () => {
    const t = take();
    if (t === '(') {
      const v = product();
      take(')');
      return v;
    }
    if (t === '{') {
      const out = {};
      while (peek() !== '}') {
        const k = primary();
        take(':');
        out[k] = product();
        if (peek() === ',') take(',');
      }
      take('}');
      return out;
    }
    if (t === '[') {
      const out = [];
      while (peek() !== ']') {
        out.push(product());
        if (peek() === ',') take(',');
      }
      take(']');
      return out;
    }
    if (/^['"]/.test(t)) return t.slice(1, -1);
    if (/^\d/.test(t)) return Number(t);
    if (peek() === '(') {
      take('(');
      const arg = product();
      take(')');
      return CALLS[t](arg);
    }
    return t.split('.').reduce((o, k) => o?.[k], context);
  };
  const filtered = () => {
    let v = primary();
    while (peek() === '|') {
      take('|');
      v = FILTERS[take()](v);
    }
    return v;
  };
  const product = () => {
    let v = filtered();
    while (peek() === '*') {
      take('*');
      v *= filtered();
    }
    return v;
  };
  const v = product();
  assert.equal(i, tokens.length, `the whole expression was read: ${source}`);
  return v;
}

let server;
let token;
before(async () => {
  clock = runningFrom(MONDAY_9);
  server = await startServer({ ...pinnedClock(MONDAY_9), APP_PASSWORD: 'it-signals-secret' });
  const made = await server.api('/tokens', { method: 'POST', body: { name: 'Home Assistant sensors', scopes: ['signals'] } });
  assert.equal(made.status, 200);
  token = made.data.token;
});
after(async () => {
  await server?.stop();
});

test('the evaluator reads a filter before a product, as Jinja does', () => {
  assert.equal(renderTemplate('{{ 1.5 * 1000 | int }}', {}), '1500');
  assert.equal(renderTemplate('{{ (1.0005 * 1000) | int }}', {}), '1000');
  assert.equal(renderTemplate('{{ {"a": [key, 2]} | tojson }}', { key: 'k' }), '{"a":["k",2]}');
  assert.equal(renderTemplate('{{ as_timestamp(t) }}', { t: '2030-01-07T07:30:00.250+00:00' }), String(Date.UTC(2030, 0, 7, 7, 30, 0, 250) / 1000));
});

test('the body the documented rest_command renders, sent as that token, is accepted: for each key and value', async () => {
  const yaml = restCommandOf(fs.readFileSync(DOC, 'utf8'));
  assert.equal(new URL(fieldOf(yaml, 'url')).pathname, '/api/signals');
  assert.equal(fieldOf(yaml, 'method'), 'post');
  assert.equal(fieldOf(yaml, 'content_type'), 'application/json');
  const template = fieldOf(yaml, 'payload');
  const dating = observedAtOf(fs.readFileSync(DOC, 'utf8'));
  // A change a minute ago, with Home Assistant's own sub-second time, as a state trigger gives it.
  let at = clock() - 60 * 1000;
  const sent = [];
  for (const key of KEY_ORDER) {
    for (const value of KEYS[key].values) {
      at += 1234.567;
      const last = new Date(Math.floor(at)).toISOString().replace('Z', '+00:00');
      // The automation's data: the change's own time in whole milliseconds (Jinja's precedence: the
      // parentheses make it `(seconds * 1000) | int`), as Home Assistant renders it before the call.
      const observed = Number(renderTemplate(dating, { trigger: { to_state: { state: value, last_changed: last } } }));
      assert.ok(Number.isSafeInteger(observed) && Math.abs(observed - Math.floor(at)) <= 1, `${key} ${value}: observed_at ${observed} is the change's time in ms`);
      const body = renderTemplate(template, { key, value, observed_at: observed });
      assert.equal(JSON.parse(body).signals[0].observed_at, observed);
      const r = await server.api('/signals', { method: 'POST', body: JSON.parse(body), auth: false, headers: { Authorization: `Bearer ${token}` } });
      assert.equal(r.status, 200, `${key} ${value}: ${body} → ${JSON.stringify(r.data)}`);
      assert.deepEqual(r.data, { ok: true, accepted: 1, ignored: 0 }, `${key} ${value}: ${body}`);
      sent.push([key, value]);
    }
  }
  assert.equal(sent.length, 10);
  const db = new Database(path.join(server.dataDir, 'flow.db'), { readonly: true });
  try {
    assert.deepEqual(db.prepare('SELECT key, value FROM signals ORDER BY key').all().map((r) => [r.key, r.value]).sort(),
      KEY_ORDER.map((k) => [k, KEYS[k].values[1]]).sort(), 'each key holds the last value sent');
  } finally {
    db.close();
  }
});
