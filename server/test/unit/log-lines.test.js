// Unit: every log line of server/src names an error by its kind (Phase 14, S1). A message or a
// stack can quote what was sent (body-parser quotes the body; a model's error quotes its answer; a
// calendar's error its address), so no `console.*` call, and no call of a function named `log` or
// `warn`, holds `.message`, `.stack` or a caught error itself. The allowlist is empty.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.resolve(import.meta.dirname, '../../src');
const ALLOWED = [];

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []));

/** The text between the bracket at `open` and its match. */
function argsAt(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')' && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/** Every log call of `text` that prints an error's words: → [{ line, call }]. */
export function leaks(text) {
  const caught = new Set([...text.matchAll(/catch\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g)].map((m) => m[1]));
  const found = [];
  for (const m of text.matchAll(/\b(console\.(?:log|warn|error|info|debug)|(?:[\w$]+\.)*(?:log|warn)\??\.?)\(/g)) {
    const args = argsAt(text, m.index + m[0].length - 1);
    const bare = [...caught].some((name) => new RegExp(`(^|[^\\w$.])${name.replace(/[\\$]/g, '\\$&')}(?!\\s*\\??\\.(name|code))(?![\\w$])`).test(args));
    if (/\.(message|stack)\b/.test(args) || bare) found.push({ line: text.slice(0, m.index).split('\n').length, call: `${m[1]}(${args})` });
  }
  return found;
}

test('the scan finds a message, a stack and a caught error, and passes a kind', () => {
  assert.equal(leaks("try { x(); } catch (e) { console.warn('failed:', e.message); }").length, 1);
  assert.equal(leaks("try { x(); } catch (err) { log(`failed: ${err.stack}`); }").length, 1);
  assert.equal(leaks("try { x(); } catch (e) { console.error(e); }").length, 1);
  assert.equal(leaks("try { x(); } catch ($e$) { console.error($e$); }").length, 1, 'every $ of a name is taken as it is');
  assert.equal(leaks("try { x(); } catch (e) { deps.log?.(`failed ${e}`); }").length, 1);
  assert.equal(leaks("try { x(); } catch (e) { console.warn('failed:', e.name, e?.code); }").length, 0);
  assert.equal(leaks("console.log(`running on ${port}`); warn(`capture ${id} not sorted: ${reason}`);").length, 0);
});

test('no log line in server/src prints an error\'s message or stack', () => {
  const found = walk(SRC).flatMap((file) => leaks(fs.readFileSync(file, 'utf8')).map((l) => `${path.relative(SRC, file)}:${l.line} ${l.call}`));
  assert.deepEqual(found.filter((f) => !ALLOWED.some((a) => f.startsWith(a))), []);
  assert.deepEqual(ALLOWED, []);
});
