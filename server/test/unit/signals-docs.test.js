// The documents of Phase 12b against the code (docs/superpowers/plans/2026-12-20-phase-12b.md, B9):
// the YAML of HOME_ASSISTANT.md §6 names only keys and values of signals.js KEYS (and every key), and
// the three places that speak of 12b to the owner (HOME_ASSISTANT.md §6, README.md's 12b paragraph,
// ROADMAP.md's 12b entry) say "verified" only as "not verified" or "unverified": nothing of it has
// been seen on a real Home Assistant, phone or database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { KEYS, KEY_ORDER } from '../../src/signals.js';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

/** The text from the first line starting with `start` up to (not including) the next line matching `end`. */
function between(text, start, end) {
  const from = text.indexOf(start);
  assert.ok(from >= 0, `found: ${start}`);
  const rest = text.slice(from + start.length);
  const stop = rest.search(end);
  return start + (stop < 0 ? rest : rest.slice(0, stop));
}

const haSection = () => between(read('docs/HOME_ASSISTANT.md'), '\n## 6.', /\n## 7\./);
const yamlBlocks = (text) => [...text.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]);

/** Each automation of a YAML block that passes a key: its key and the literal values its value template can give. */
function automationsOf(yaml) {
  return yaml.split(/\n\s*- alias:/).slice(1).map((chunk) => {
    const key = chunk.match(/^\s*key:\s*"([^"]+)"/m)?.[1] ?? null;
    const valueLine = chunk.match(/^\s*value:\s*(.*)$/m)?.[1] ?? '';
    // Quoted words inside the template: what it can send (a comparison with a state of Home Assistant
    // is quoted too, and so must be a value of the key as well, or the document says something else).
    const literals = [...valueLine.matchAll(/'([^']*)'/g)].map((m) => m[1]);
    return { key, literals, passesState: /trigger\.to_state\.state\s*}}/.test(valueLine) };
  }).filter((a) => a.key !== null);
}

test('HOME_ASSISTANT.md §6: the YAML names only keys and values of KEYS, and wires every key', () => {
  const section = haSection();
  const automations = yamlBlocks(section).flatMap(automationsOf);
  assert.ok(automations.length > 0, '§6 has automations');
  for (const { key, literals } of automations) {
    assert.ok(Object.hasOwn(KEYS, key), `a key of signals.js: ${key}`);
    for (const word of literals) assert.ok(KEYS[key].values.includes(word), `${key}: '${word}' is one of ${KEYS[key].values.join(', ')}`);
  }
  assert.deepEqual([...new Set(automations.map((a) => a.key))].sort(), [...KEY_ORDER].sort(), 'one automation for each key');
  // Every key named anywhere in a YAML block of §6 is one of the five; motion is not a key (item 81).
  for (const yaml of yamlBlocks(section)) {
    for (const [, named] of yaml.matchAll(/"([a-z]+\.[a-z_]+)"/g)) assert.ok(Object.hasOwn(KEYS, named), `a key of signals.js: ${named}`);
  }
  assert.doesNotMatch(section, /motion\.home/);
  assert.doesNotMatch(section, /ttl_seconds/);
});

test('HOME_ASSISTANT.md §6: a key passed as the state itself is one whose states are its values (on, off)', () => {
  for (const { key, passesState } of yamlBlocks(haSection()).flatMap(automationsOf)) {
    if (passesState) assert.deepEqual(KEYS[key].values, ['on', 'off'], `${key} passes Home Assistant's state as it is`);
  }
});

test('"verified" is said only as "not verified" or "unverified" where 12b speaks to the owner', () => {
  const places = {
    'HOME_ASSISTANT.md §6': haSection(),
    "README.md's 12b paragraph": between(read('README.md'), '**What you will notice after the update that brings signals (Phase 12b).**', /\n\*\*(?!What you will notice after the update that brings signals)/),
    "ROADMAP.md's 12b entry": between(read('docs/ROADMAP.md'), '\n### P12b', /\n## /),
  };
  for (const [where, text] of Object.entries(places)) {
    assert.ok(text.length > 200, `${where} was found`);
    for (const m of text.matchAll(/\bverified\b/gi)) {
      assert.match(text.slice(Math.max(0, m.index - 4), m.index), /not $/i, `${where}: "verified" at ${m.index} is "not verified"`);
    }
  }
});
