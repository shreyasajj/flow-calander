process.env.TZ = 'UTC';
// Unit: what a finished task teaches, the median of twelve and a step that does not swing
// (docs/superpowers/plans/2026-12-18-phase-11.md, Task 2). Pure. Generated cases (300 seeds) are judged
// by sorting and counting in the test, never by a second copy of the module.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  observationOf, groupsOf, evidenceOf, nextPercent, percentFor, timesWords, changeWords, adjustSummary, resetWords, stayWords, learnedWords, shortWords, briefWords,
  WINDOW, MIN_OBSERVED, STEP, MAX_PERCENT, CONTEXT_NAMES,
} from '../../src/learning.js';
import { CONTEXTS } from '../../src/profile.js';
import { NEVER } from '../../src/nudge-words.js';
import { seeded } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
/** Monday 14 December 2026, 04:00 UTC: the start of the owner's day being worked out. */
const BEFORE = Date.UTC(2026, 11, 14, 4);

// ---------- an observation: one test per rule, each with the smallest task that breaks only that rule ----------

/** A task finished yesterday at 1.5 times its hour, in one session begun with nothing done. */
const task = (over = {}) => ({ id: 't1', status: 'done', completed_at: BEFORE - 10 * 60 * MIN, done_minutes: 90, project_id: 'p1', context: 'admin', ...over });
const session = (over = {}) => ({ id: 's1', task_id: 't1', started_at: BEFORE - 12 * 60 * MIN, created_at: BEFORE - 12 * 60 * MIN, ended_how: 'done', estimate_minutes: 60, done_before_minutes: 0, counted_minutes: 90, continued_minutes: 0, ...over });
const ok = { before: BEFORE, since: 0 };

test('a finished task whose every minute ran in sessions is one observation: minutes run over the estimate when work began', () => {
  assert.deepEqual(observationOf(task(), [session()], ok), { task_id: 't1', ratio_x100: 150, minutes: 90, estimate: 60, completed_at: task().completed_at });
});

test('rule 1: a task not done teaches nothing', () => {
  assert.equal(observationOf(task({ status: 'in_progress' }), [session()], ok), null);
  assert.equal(observationOf(task({ status: 'done', completed_at: null }), [session()], ok), null);
});

test('rule 2: no session but abandoned ones, or a first session from before 019, teaches nothing', () => {
  assert.equal(observationOf(task(), [], ok), null, 'ticked done with no session');
  assert.equal(observationOf(task({ done_minutes: 0 }), [session({ ended_how: 'abandoned', counted_minutes: 90 })], ok), null, 'abandoned only');
  assert.equal(observationOf(task(), [session({ estimate_minutes: null })], ok), null, 'begun before 019');
  // The first is by started_at: one from before 019 that began first decides, whatever came after.
  const later = session({ id: 's2', started_at: BEFORE - 11 * 60 * MIN, counted_minutes: 45 });
  assert.equal(observationOf(task(), [session({ estimate_minutes: null, counted_minutes: 45 }), later], ok), null);
});

test('rule 3: work done before the first session, or minutes not run in a session, teach nothing', () => {
  assert.equal(observationOf(task({ done_minutes: 120 }), [session({ done_before_minutes: 30 })], ok), null, 'started with 30 minutes done');
  assert.equal(observationOf(task({ done_minutes: 110 }), [session()], ok), null, '20 minutes reported by hand');
});

test('rule 4: fewer than five minutes run teach nothing', () => {
  assert.equal(observationOf(task({ done_minutes: 4 }), [session({ counted_minutes: 4 })], ok), null);
  assert.equal(observationOf(task({ done_minutes: 5 }), [session({ counted_minutes: 5 })], ok).ratio_x100, 8);
});

test('rule 5: a session that lapsed, never ended by the owner, teaches nothing, whether or not it went on by itself', () => {
  assert.equal(observationOf(task(), [session({ ended_how: 'lapsed', continued_minutes: 30 })], ok), null);
  assert.equal(observationOf(task(), [session({ ended_how: 'lapsed', continued_minutes: 0 })], ok), null, 'lapsed at its own first end: not counted either (review L2)');
});

test('rule 6: a task finished at or before a Forget teaches nothing', () => {
  const c = task().completed_at;
  assert.equal(observationOf(task(), [session()], { before: BEFORE, since: c }), null);
  assert.equal(observationOf(task(), [session()], { before: BEFORE, since: c - 1 }).ratio_x100, 150);
});

test('rule 7: a task finished in the day being worked out, or after, teaches nothing', () => {
  assert.equal(observationOf(task({ completed_at: BEFORE }), [session()], ok), null);
  assert.equal(observationOf(task({ completed_at: BEFORE - 1 }), [session()], ok).ratio_x100, 150);
});

test('the minutes are those of every session not abandoned; paused and interrupted time were never counted', () => {
  const sessions = [session({ counted_minutes: 40 }), session({ id: 's2', started_at: BEFORE - 11 * 60 * MIN, estimate_minutes: 60, done_before_minutes: 40, counted_minutes: 50, ended_how: 'stopped' }),
    session({ id: 's3', started_at: BEFORE - 10.5 * 60 * MIN, counted_minutes: 30, ended_how: 'abandoned' })];
  assert.equal(observationOf(task({ done_minutes: 90 }), sessions, ok).minutes, 90);
  // Without M1's second half (whole: false), only the first session's start decides.
  assert.equal(observationOf(task({ done_minutes: 100 }), sessions, { ...ok, whole: false }).minutes, 90);
});

test('the estimate is the first session\'s, whatever the task says now (LR17)', () => {
  const first = session({ counted_minutes: 60, ended_how: 'stopped' });
  // Raised to what it took after the first session began: the second session remembers 120.
  const second = session({ id: 's2', started_at: BEFORE - 11 * 60 * MIN, estimate_minutes: 120, done_before_minutes: 60, counted_minutes: 60 });
  assert.equal(observationOf(task({ done_minutes: 120, duration_minutes: 120 }), [second, first], ok).ratio_x100, 200);
});

test('a task feeds its project and its kind of activity, as it is now', () => {
  assert.deepEqual(groupsOf({ project_id: 'p1', context: 'admin' }), [['project', 'p1'], ['context', 'admin']]);
  assert.deepEqual(groupsOf({ project_id: null, context: 'errand' }), [['context', 'errand']]);
  assert.deepEqual(groupsOf({ project_id: 'p2', context: null }), [['project', 'p2']]);
  assert.deepEqual(groupsOf({ project_id: null, context: null }), []);
});

// ---------- the evidence ----------

/** Observations finished a day apart, oldest first, with these ratios. */
const obs = (ratios, from = BEFORE - 30 * DAY) => ratios.map((r, i) => ({ task_id: `t${String(i).padStart(2, '0')}`, ratio_x100: r, completed_at: from + i * DAY }));

test('four finished tasks are no evidence; five are', () => {
  assert.equal(MIN_OBSERVED, 5);
  assert.equal(evidenceOf(obs([160, 160, 160, 160])), null);
  assert.deepEqual(evidenceOf(obs([160, 160, 160, 160, 160])), { observed: 5, median_x100: 160, step: 50 });
});

test('the newest twelve decide', () => {
  assert.equal(WINDOW, 12);
  // Twelve old ones that took twice their estimates, then twelve that held: only the newest count.
  const e = evidenceOf(obs([...Array(12).fill(200), ...Array(12).fill(100)]));
  assert.deepEqual(e, { observed: 12, median_x100: 100, step: 0 });
  // Of thirteen, the oldest is left out; ties of time by task id, newest first.
  assert.equal(evidenceOf(obs([300, ...Array(6).fill(100), ...Array(6).fill(160)])).median_x100, 130);
  const same = [{ task_id: 'a', ratio_x100: 900, completed_at: 1 }, ...obs(Array(12).fill(100)).map((o) => ({ ...o, completed_at: 1 }))];
  assert.equal(evidenceOf(same).observed, 12);
  assert.equal(evidenceOf(same).median_x100, 100, 'task id "a" is the oldest of a tie, and left out');
});

test('the table of medians and steps', () => {
  for (const [median, step] of [[100, 0], [124, 0], [125, 25], [150, 50], [220, 100], [340, 200], [60, 0], [174, 50], [175, 75], [300, 200]]) {
    assert.equal(evidenceOf(obs(Array(5).fill(median))).step, step, `${median}`);
  }
  // An even count: the mean of the two middle values, rounded.
  assert.equal(evidenceOf(obs([100, 120, 131, 200, 200, 200])).median_x100, 166);
  assert.equal(evidenceOf(obs([100, 100, 125, 150, 200, 200])).median_x100, 138);
});

test('a rise at a higher step; a fall only a full step lower: the table', () => {
  const e = (median) => ({ observed: 6, median_x100: median, step: Math.min(MAX_PERCENT, Math.max(0, Math.floor((median - 100) / STEP) * STEP)) });
  const table = [
    [0, null, 0], [50, null, 50], // no evidence: as it is
    [0, e(160), 50], [25, e(160), 50], [50, e(199), 75], [75, e(199), 75], // a rise when the evidence reaches a higher step
    [50, e(176), 75], [50, e(174), 50], [50, e(151), 50], [50, e(149), 50], // inside the dead band: as it is
    [50, e(126), 50], [50, e(125), 25], [50, e(124), 0], [50, e(100), 0], // a fall only when a full step lower
    [100, e(175), 75], [100, e(176), 100], [200, e(275), 175], [200, e(400), 200], [0, e(60), 0],
  ];
  for (const [current, evidence, want] of table) assert.equal(nextPercent(current, evidence), want, `${current} ${evidence?.median_x100}`);
});

// ---------- generated: LR6, LR7, LR8 ----------

test('LR6: one extreme is nothing (300 seeds)', () => {
  let judged = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(110000 + seed);
    const n = MIN_OBSERVED + Math.floor(rnd() * 10);
    // n values in one step's band (step 0's band is everything below 125).
    const step = Math.floor(rnd() * 9) * STEP;
    const lo = step === 0 ? 40 : 100 + step;
    const hi = 100 + step + STEP - 1;
    const values = Array.from({ length: n }, () => lo + Math.floor(rnd() * (hi - lo + 1)));
    const base = obs(values);
    const extreme = rnd() < 0.5 ? 1 + Math.floor(rnd() * 30) : 1000 + Math.floor(rnd() * 5000);
    // The one more is the newest.
    const more = [...base, { task_id: 'zz', ratio_x100: extreme, completed_at: base.at(-1).completed_at + DAY }];
    const own = (list) => Math.min(MAX_PERCENT, Math.max(0, Math.floor((list - 100) / STEP) * STEP));
    assert.equal(evidenceOf(more).step, evidenceOf(base).step, `seed ${seed}`);
    assert.equal(evidenceOf(base).step, own(evidenceOf(base).median_x100));
    // For any five or more (any values), one more leaves the median within the least and greatest of the others.
    const any = obs(Array.from({ length: n }, () => Math.floor(rnd() * 600)));
    const kept = [...any].sort((a, b) => b.completed_at - a.completed_at).slice(0, WINDOW - 1).map((o) => o.ratio_x100);
    const withOne = evidenceOf([...any, { task_id: 'zz', ratio_x100: extreme, completed_at: any.at(-1).completed_at + DAY }]).median_x100;
    assert.ok(withOne >= Math.min(...kept) && withOne <= Math.max(...kept), `seed ${seed}: ${withOne}`);
    judged += 1;
  }
  assert.equal(judged, 300);
});

/** A walk of medians a day at a time: drifts, holds, jumps. */
function medians(rnd, days) {
  let m = 60 + Math.floor(rnd() * 300);
  return Array.from({ length: days }, () => {
    const r = rnd();
    m = r < 0.4 ? m : r < 0.85 ? m + Math.round((rnd() - 0.5) * 40) : 60 + Math.floor(rnd() * 300);
    return Math.max(40, m);
  });
}

/** The evidence of twelve observations at median `m`, as the working-out makes it (evidenceOf, its step with it). */
const twelveAt = (m) => evidenceOf(Array.from({ length: 12 }, (_, k) => ({ task_id: `o${k}`, ratio_x100: m, completed_at: k })));

test('LR7: no swing (300 seeds)', () => {
  let changes = 0;
  let falls = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(120000 + seed);
    const days = medians(rnd, 30 + Math.floor(rnd() * 40));
    let current = 0;
    let n = 0;
    let down = 0;
    let up = 0;
    let lastAtChange = null;
    for (const [i, m] of days.entries()) {
      if (i) {
        down += Math.max(0, days[i - 1] - m);
        up += Math.max(0, m - days[i - 1]);
      }
      const evidence = twelveAt(m);
      const next = nextPercent(current, evidence);
      if (next < current) {
        // No fall while the evidence is less than a full step lower; and the median fell at least a step since the last change.
        assert.ok(m - 100 <= current - STEP, `seed ${seed} day ${i}: fall at ${m} from ${current}`);
        assert.ok(lastAtChange === null || lastAtChange - m >= STEP, `seed ${seed} day ${i}`);
        falls += 1;
      }
      // No rise leaves the percent above what the evidence ran over.
      if (next > current) assert.ok(next <= m - 100, `seed ${seed} day ${i}: rise to ${next} at ${m}`);
      if (next !== current) {
        n += 1;
        lastAtChange = m;
      }
      current = next;
    }
    // The count, from what was proven above: falls ≤ the downward movement / 25; a run of k rises needs
    // the median up 25 × (k − 1) − 24; so changes ≤ 2 + (up + 3 × down) / 25.
    assert.ok(n <= 2 + (up + 3 * down) / STEP, `seed ${seed}: ${n} changes, up ${up}, down ${down}`);
    changes += n;
  }
  assert.ok(changes >= 300 && falls >= 100, `${changes} changes, ${falls} falls`);
});

test('LR7: a median held within 24 points changes the percent at most twice and never falls (300 seeds)', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(125000 + seed);
    const lo = 60 + Math.floor(rnd() * 250);
    let current = 0;
    let n = 0;
    for (let d = 0; d < 60; d++) {
      const m = lo + Math.floor(rnd() * 25);
      const next = nextPercent(current, twelveAt(m));
      assert.ok(next >= current, `seed ${seed}`);
      if (next !== current) n += 1;
      current = next;
    }
    assert.ok(n <= 2, `seed ${seed}: ${n}`);
  }
});

test('LR8: every percent is a step between 0 and 200, from evidence of at most twelve and at least five (300 seeds)', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(130000 + seed);
    let current = 0;
    for (let d = 0; d < 20; d++) {
      const list = obs(Array.from({ length: Math.floor(rnd() * 20) }, () => Math.floor(rnd() * 2000)));
      const e = evidenceOf(list);
      if (e) assert.ok(e.observed >= MIN_OBSERVED && e.observed <= WINDOW && e.observed === Math.min(WINDOW, list.length), `seed ${seed}`);
      else assert.ok(list.length < MIN_OBSERVED);
      current = nextPercent(current, e);
      assert.ok(current >= 0 && current <= MAX_PERCENT && current % STEP === 0, `seed ${seed}: ${current}`);
    }
  }
});

// ---------- the margin in force ----------

const row = (scope, key, percent, observed = 6, over = {}) => ({ scope, key, percent, observed, median_x100: 100 + percent + 10, changed_at: BEFORE, ...over });

test('a project with five that hold is not padded by its kind; one with none takes its kind\'s', () => {
  const rows = [row('project', 'p1', 0), row('context', 'admin', 100), row('project', 'p2', 50, 3)];
  assert.deepEqual(percentFor({ project_id: 'p1', context: 'admin' }, rows, { enabled: true, margin: 25 }), { percent: 25, learned: null });
  // p2 has too little evidence of its own: its kind's.
  assert.deepEqual(percentFor({ project_id: 'p2', context: 'admin' }, rows, { enabled: true, margin: 25 }), { percent: 100, learned: rows[1] });
  assert.deepEqual(percentFor({ project_id: 'p3', context: 'admin' }, rows, { enabled: true, margin: 25 }), { percent: 100, learned: rows[1] });
  assert.deepEqual(percentFor({ project_id: null, context: 'errand' }, rows, { enabled: true, margin: 25 }), { percent: 25, learned: null });
  // A project with evidence that ran over decides, whatever its kind says.
  const over = [row('project', 'p1', 50), row('context', 'admin', 150)];
  assert.deepEqual(percentFor({ project_id: 'p1', context: 'admin' }, over, { enabled: true, margin: 25 }), { percent: 50, learned: over[0] });
  // A forgotten project (observed 0) falls to its kind, as with no row.
  assert.deepEqual(percentFor({ project_id: 'p1', context: 'admin' }, [row('project', 'p1', 0, 0), row('context', 'admin', 75)], { enabled: true, margin: 25 }).percent, 75);
});

test('off: the stated margin', () => {
  assert.deepEqual(percentFor({ project_id: 'p1', context: 'admin' }, [row('project', 'p1', 200)], { enabled: false, margin: 25 }), { percent: 25, learned: null });
});

test('never below the stated margin (LR2, 300 seeds)', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(140000 + seed);
    const margin = Math.floor(rnd() * 101);
    const rows = ['p1', 'p2'].map((k) => row('project', k, Math.floor(rnd() * 9) * STEP, Math.floor(rnd() * 13)))
      .concat(CONTEXTS.slice(0, 3).map((k) => row('context', k, Math.floor(rnd() * 9) * STEP, Math.floor(rnd() * 13))));
    const t = { project_id: rnd() < 0.7 ? `p${1 + Math.floor(rnd() * 3)}` : null, context: rnd() < 0.7 ? CONTEXTS[Math.floor(rnd() * 4)] : null };
    const enabled = rnd() < 0.8;
    const got = percentFor(t, rows, { enabled, margin });
    assert.ok(got.percent >= margin, `seed ${seed}`);
    // The test's own reading: the project's row with five or more, else the kind's.
    const own = rows.find((r) => r.scope === 'project' && r.key === t.project_id && r.observed >= 5) ?? rows.find((r) => r.scope === 'context' && r.key === t.context && r.observed >= 5);
    assert.equal(got.percent, enabled && own ? Math.max(margin, own.percent) : margin, `seed ${seed}`);
    assert.equal(got.learned, enabled && own && own.percent > margin ? own : null, `seed ${seed}`);
  }
});

// ---------- the words (LR14) ----------

const neverIn = (sentence) => NEVER.filter((w) => new RegExp(`(^|[^a-z’'])${w.replace(/'/g, '[\'’]')}([^a-z]|$)`, 'i').test(sentence.replace(/‘[^’]*’/g, '')));
function judgeWords(sentence, where) {
  assert.deepEqual(neverIn(sentence), [], `${where}: ${sentence}`);
  assert.doesNotMatch(sentence, /!/, where);
  assert.match(sentence, /^[A-Z‘].*\.$/, where);
}

test('times: about what was estimated, less, or about N times, with no trailing zero', () => {
  for (const [m, words] of [[95, 'about what was estimated'], [104, 'about what was estimated'], [94, 'less than estimated'], [150, 'about 1.5 times their estimates'],
    [200, 'about 2 times their estimates'], [105, 'about 1.1 times their estimates'], [134, 'about 1.3 times their estimates'], [1000, 'about 10 times their estimates']]) {
    assert.equal(timesWords(m), words, `${m}`);
  }
});

test('the journal\'s words, as said', () => {
  const flow = { scope: 'project', key: 'p1', name: 'Flow app' };
  const admin = { scope: 'context', key: 'admin', name: 'admin' };
  assert.equal(changeWords({ ...flow, from: 0, to: 50, observed: 6, median_x100: 150 }), 'More time before a date for ‘Flow app’: its last 6 finished tasks took about 1.5 times their estimates.');
  assert.equal(changeWords({ ...admin, from: 0, to: 50, observed: 6, median_x100: 150 }), 'More time before a date for admin work: the last 6 finished tasks of that kind took about 1.5 times their estimates.');
  assert.equal(changeWords({ ...flow, from: 50, to: 25, observed: 8, median_x100: 130 }), 'Less time before a date for ‘Flow app’: its last 8 finished tasks took about 1.3 times their estimates.');
  assert.equal(changeWords({ ...flow, from: 50, to: 0, observed: 8, median_x100: 100 }), 'No extra time before a date for ‘Flow app’ any more: its last 8 finished tasks took about what was estimated.');
  const changes = [{ ...flow, from: 0, to: 50, observed: 6, median_x100: 150 }, { ...admin, from: 0, to: 25, observed: 5, median_x100: 130 }, { ...admin, key: 'errand', from: 25, to: 0, observed: 5, median_x100: 90 }];
  assert.equal(adjustSummary(changes), 'More time before a date for ‘Flow app’: its last 6 finished tasks took about 1.5 times their estimates. And 2 more.');
  assert.equal(adjustSummary(changes.slice(0, 1)), changeWords(changes[0]));
  assert.equal(resetWords(flow), 'Cleared what was learned for ‘Flow app’.');
  assert.equal(resetWords(admin), 'Cleared what was learned for admin work.');
  assert.equal(resetWords(null), 'Cleared everything learned about how long work takes.');
  // Review M3: a project's Clear with the kinds cleared with it, and the kinds that stay.
  assert.equal(resetWords(flow, [{ scope: 'context', key: 'admin' }, { scope: 'context', key: 'errand' }]), 'Cleared what was learned for ‘Flow app’, admin work and errands.');
  assert.equal(stayWords([{ scope: 'context', key: 'admin' }]), 'More time before a date stays for admin work: it was learned from other work too.');
  assert.equal(learnedWords({ ...flow, percent: 50, observed: 6, median_x100: 150, changed_at: Date.UTC(2026, 11, 14, 4, 1) }),
    'Flow allows 50% more time here: when this was set on Monday 14 December, the last 6 finished tasks in ‘Flow app’ had taken about 1.5 times their estimates.');
  assert.equal(learnedWords({ ...admin, percent: 25, observed: 7, median_x100: 132, changed_at: Date.UTC(2026, 11, 15, 4, 1) }),
    'Flow allows 25% more time here: when this was set on Tuesday 15 December, the last 7 finished tasks of admin work had taken about 1.3 times their estimates.');
  // Review L7: the owner's day it was set on (the rollover decides), with the year when it is not this year's.
  const late = { ...flow, percent: 50, observed: 6, median_x100: 150, changed_at: Date.UTC(2026, 11, 16, 2, 30) };
  assert.match(learnedWords(late, { rollover: 240, now: Date.UTC(2026, 11, 17, 9) }), /set on Tuesday 15 December, /);
  assert.match(learnedWords(late, { rollover: 0, now: Date.UTC(2026, 11, 17, 9) }), /set on Wednesday 16 December, /);
  assert.match(learnedWords(late, { rollover: 240, now: Date.UTC(2027, 0, 4, 9) }), /set on Tuesday 15 December 2026, /);
  assert.match(learnedWords({ ...late, changed_at: Date.UTC(2026, 0, 1, 3) }, { rollover: 240, now: Date.UTC(2026, 0, 2, 9) }), /set on Wednesday 31 December 2025, /);
  // Review H2: the short form shown under a row whose start the learned margin made earlier.
  assert.equal(shortWords({ ...flow, percent: 50, median_x100: 150 }), 'Earlier because work in ‘Flow app’ has run about 1.5 times over.');
  assert.equal(shortWords({ ...admin, percent: 25, median_x100: 132 }), 'Earlier because admin work has run about 1.3 times over.');
  assert.equal(shortWords({ scope: 'context', key: 'errand', percent: 100, median_x100: 200 }), 'Earlier because errands have run about 2 times over.');
  assert.equal(briefWords({ ...flow, from: 0, to: 50 }), 'From today Flow allows more time before a date for ‘Flow app’.');
  assert.equal(briefWords({ ...flow, from: 100, to: 50 }), 'From today Flow allows less extra time before a date for ‘Flow app’.');
  assert.deepEqual(Object.keys(CONTEXT_NAMES), CONTEXTS, 'every kind has its name');
});

test('LR14: every sentence keeps the word rules, and a learned sentence\'s figures are the row\'s, on the day it was set (300 seeds)', () => {
  for (let seed = 1; seed <= 300; seed++) {
    const rnd = seeded(150000 + seed);
    const scope = rnd() < 0.5 ? 'project' : 'context';
    const key = scope === 'project' ? `p${seed}` : CONTEXTS[Math.floor(rnd() * CONTEXTS.length)];
    const name = scope === 'project' ? ['Flow app', 'Shed', 'Tax return', 'A very long project name that goes on and on past the edge of eighty characters and more'][seed % 4] : key;
    const observed = MIN_OBSERVED + Math.floor(rnd() * 8);
    const median = 40 + Math.floor(rnd() * 400);
    const from = Math.floor(rnd() * 9) * STEP;
    const to = Math.floor(rnd() * 9) * STEP;
    const change = { scope, key, name, from, to: to === from ? (to + STEP) % (MAX_PERCENT + STEP) : to, observed, median_x100: median };
    const changedAt = Date.UTC(2026, 0, 1) + Math.floor(rnd() * 365) * DAY + Math.floor(rnd() * DAY);
    const stored = { scope, key, name, percent: 25 + Math.floor(rnd() * 8) * STEP, observed, median_x100: median, changed_at: changedAt };
    const sentences = [changeWords(change), adjustSummary([change, change]), resetWords({ scope, key, name }), resetWords(null), resetWords({ scope, key, name }, [{ scope: 'context', key: CONTEXTS[seed % CONTEXTS.length] }]),
      stayWords([{ scope: 'context', key: CONTEXTS[seed % CONTEXTS.length] }]), learnedWords(stored), shortWords(stored), briefWords(change)];
    for (const s of sentences) judgeWords(s, `seed ${seed}`);
    // The figures of the stored row and its day, read back from the sentence by the test.
    const said = learnedWords(stored);
    const d = new Date(changedAt);
    const day = `${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][d.getUTCDay()]} ${d.getUTCDate()} ${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][d.getUTCMonth()]}`;
    assert.ok(said.startsWith(`Flow allows ${stored.percent}% more time here: when this was set on ${day}, the last ${observed} finished tasks `), `seed ${seed}: ${said}`);
    const times = median < 95 ? 'less than estimated' : median < 105 ? 'about what was estimated' : `about ${Math.round(median / 10) / 10} times their estimates`;
    assert.ok(said.endsWith(`had taken ${times}.`), `seed ${seed}: ${said}`);
    assert.match(changeWords(change), new RegExp(`last ${observed} finished tasks`), `seed ${seed}`);
  }
});
