// Rules judged case by case while a corpus is walked, read by the tests afterwards. A property file
// walks its scenarios once, keeps only what this ledger keeps (counts, a digest of the cases, the
// first few failures, tallies and small sets), and lets every plan go before the next seed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

/** What a rule's case returns when it judged nothing: it is then not counted. */
export const NOT_JUDGED = Symbol('not judged');

/** Failures kept per rule, and how much of each message. */
const KEPT = 5;
const CUT = 500;

/** The first six bytes of sha256(label), as a number: XORed, the digest of a set of cases. */
const labelHash = (label) => createHash('sha256').update(label).digest().readUIntBE(0, 6);

/**
 * One per test file. → {
 *   check(name, label, fn)   one case of rule `name`; a throw is kept as `${label}: ${message}` (the
 *                            first five, each cut at 500 characters) and counted; a case whose fn returns
 *                            NOT_JUDGED (a rule with nothing to judge here) is not counted at all.
 *                            → fn's value, or undefined
 *   tally(name, by = 1), mark(name, member)   numbers and small sets, for "the corpus is not trivial"
 *   count(name), size(name), members(name) (sorted), judged(name), digest(name), failed(name), failures(name)
 *   expect(name, { atLeast })   throws `${failed} of ${judged} break it; the first: …`, or when fewer
 *                               than `atLeast` (by default 1) cases were judged
 *   broken()                    every rule with a failure, each as `${name}: ${failed} of ${judged} break it; …`
 * With WALK_ONLY_RULE set (test/support/mutate.mjs, a mutation's `alone`), only the failures of rules
 * whose name starts with it are kept: the others are judged and counted as passing, so a mutation is
 * shown to be caught by that rule alone.
 *   names()                     every rule judged, in first-seen order
 *   rules()                     { name: [judged, digest] } for every rule judged
 *   checkpoint(label)           with MEM_TRACE=1 and --expose-gc: collect, then print the heap in use
 * }
 */
export function ledger({ only = process.env.WALK_ONLY_RULE } = {}) {
  const rules = new Map();
  const tallies = new Map();
  const sets = new Map();
  const rule = (name) => {
    let r = rules.get(name);
    if (!r) rules.set(name, (r = { judged: 0, digest: 0, failed: 0, failures: [] }));
    return r;
  };
  return {
    check(name, label, fn) {
      const r = rule(name);
      r.judged += 1;
      r.digest = xor48(r.digest, labelHash(label));
      try {
        const value = fn();
        if (value !== NOT_JUDGED) return value;
        r.judged -= 1;
        r.digest = xor48(r.digest, labelHash(label));
        if (r.judged === 0 && r.failed === 0) rules.delete(name);
        return undefined;
      } catch (e) {
        if (only && !name.startsWith(only)) return undefined;
        r.failed += 1;
        if (r.failures.length < KEPT) r.failures.push(`${label}: ${e?.message ?? e}`.slice(0, CUT));
        return undefined;
      }
    },
    tally(name, by = 1) {
      tallies.set(name, (tallies.get(name) ?? 0) + by);
    },
    mark(name, member) {
      let s = sets.get(name);
      if (!s) sets.set(name, (s = new Set()));
      s.add(member);
    },
    count: (name) => tallies.get(name) ?? 0,
    size: (name) => sets.get(name)?.size ?? 0,
    members: (name) => [...(sets.get(name) ?? [])].sort(),
    judged: (name) => rules.get(name)?.judged ?? 0,
    digest: (name) => (rules.get(name)?.digest ?? 0).toString(16).padStart(12, '0'),
    failed: (name) => rules.get(name)?.failed ?? 0,
    failures: (name) => [...(rules.get(name)?.failures ?? [])],
    expect(name, { atLeast = 1 } = {}) {
      const r = rules.get(name) ?? { judged: 0, failed: 0, failures: [] };
      assert.equal(r.failed, 0, `${r.failed} of ${r.judged} break it; the first: ${r.failures[0]}`);
      assert.ok(r.judged >= atLeast, `${r.judged} judged, fewer than ${atLeast}`);
    },
    names: () => [...rules.keys()],
    broken: () => [...rules].filter(([, r]) => r.failed).map(([name, r]) => `${name}: ${r.failed} of ${r.judged} break it; the first: ${r.failures[0]}`),
    rules() {
      return Object.fromEntries([...rules.keys()].map((name) => [name, [rules.get(name).judged, this.digest(name)]]));
    },
    checkpoint(label) {
      if (process.env.MEM_TRACE !== '1' || typeof globalThis.gc !== 'function') return;
      globalThis.gc();
      process.stderr.write(`# heap ${label}: ${Math.round(process.memoryUsage().heapUsed / 1048576)} MB\n`);
    },
  };
}

/** XOR of two numbers below 2^48 (bitwise operators in JavaScript stop at 32 bits). */
function xor48(a, b) {
  const hi = (Math.floor(a / 2 ** 24) ^ Math.floor(b / 2 ** 24)) >>> 0;
  const lo = ((a % 2 ** 24) ^ (b % 2 ** 24)) >>> 0;
  return hi * 2 ** 24 + lo;
}
