process.env.TZ = 'UTC';
// What a learned margin moves, over the plan corpus (docs/superpowers/plans/2026-12-18-phase-11.md,
// Task 9). Each case of the corpus (seeds 1 to SEEDS, day shape off and on) is planned once at its own
// `now` and its obligations read with learned rows drawn for it (projects and kinds, 0 to 200 in steps
// of 25, with evidence), at a stated margin of 0, 25, 50 or 100:
//   LR1  with no row above the stated margin, or the switch off, the rows are deeply equal to the rows
//        read without marginFor;
//   LR2  every row's margin (but a row `later`, walked with none) is at least the test's own ceil to the grid(max(15, left × stated / 100));
//   LR3  every latest start is the same with the learned rows and with none;
//   LR2  (review H1) no recommended start is later with the learned rows than with none, and none is
//        later at the stated 25 with every task's margin 50, 100 or 200 (counted: earlier, the same,
//        later, and the rows that carry the learned sentence).
// M3: each dated task `protected` at the stated 25, read again at 50, 100 and 200: the share that
// becomes `due_to_start` (and, the corpus's `now` being off the grid, within one grid step of it), and the share whose margin does not fit at all (its recommended start is
// then the first moment it can be worked on). M4: the estimates of the project with most open minutes
// scaled by 1.5 and the case planned again on the first plan: the blocks of other tasks that move,
// within the owner's day and within seven days. Measured, not judged: the corpus is built to stress the
// planner, not to look like the owner's days.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scenario, seeded, checkRuleCounts } from '../support/plan-corpus.js';
import { ledger, NOT_JUDGED } from '../support/ledger.js';
import { planSchedule } from '../../src/plan.js';
import { obligationsOf, walksOf } from '../../src/obligations.js';
import { percentFor } from '../../src/learning.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
const GRID = 15 * MIN;
const SEEDS = Number(process.env.ROOM_SEEDS ?? 300);
const ROLLOVER = 4 * H;
const PROJECTS = ['p1', 'p2', 'p3', 'p4', 'p5'];
const KINDS = ['work_computer', 'personal_computer', 'admin', 'household', 'exercise', 'errand', 'social', 'travel', 'eating', 'rest'];
const L = ledger();
const TALLIES = ['cases', 'cases with a learned margin above the stated', 'rows with a learned margin', 'rows with a learned margin below the stated', 'starts moved earlier'];
const M3 = { protected: 0, due: { 50: 0, 100: 0, 200: 0 }, soon: { 50: 0, 100: 0, 200: 0 }, unfit: { 50: 0, 100: 0, 200: 0 } };
const H1 = { earlier: 0, same: 0, later: 0, said: 0 };
const M4 = { cases: 0, moved: { day: 0, week: 0 }, blocks: { day: 0, week: 0 }, casesMoved: { day: 0, week: 0 } };

const ceilGrid = (ms) => Math.ceil(ms / GRID) * GRID;
/** The start of the owner's day `now` falls in (UTC, the rollover at 04:00). */
const dayStartOf = (now) => Math.floor((now - ROLLOVER) / DAY) * DAY + ROLLOVER;

/** Learned rows drawn for a case: some projects and kinds, each 0 to 200 in steps of 25, with evidence. */
function rowsFor(r) {
  const rows = [];
  for (const key of PROJECTS) if (r() < 0.6) rows.push({ scope: 'project', key, percent: 25 * Math.floor(r() * 9), observed: 5 + Math.floor(r() * 8) });
  for (const key of KINDS) if (r() < 0.3) rows.push({ scope: 'context', key, percent: 25 * Math.floor(r() * 9), observed: 5 + Math.floor(r() * 8) });
  return rows;
}

function room(seed, day) {
  const label = `seed ${seed}${day ? ' shaped' : ''}`;
  // With rules: the corpus gives tasks a project of five and a kind only there (withActivities).
  const input = scenario(seed, { with: { hard: 0.5, earliest: 0.15, done: 0.15 }, rules: true, ...(day ? { day } : {}) });
  const r = seeded(seed * 104729 + (day ? 7 : 0));
  const plan = planSchedule(input);
  const stated = [0, 25, 50, 100][Math.floor(r() * 4)];
  const rows = rowsFor(r);
  const plain = obligationsOf(input, plan, { marginPercent: stated });
  const marginFor = (t) => percentFor(t, rows, { enabled: true, margin: stated }).percent;
  const learned = obligationsOf(input, plan, { marginPercent: stated, marginFor });
  L.tally('cases');
  const above = input.tasks.some((t) => marginFor(t) > stated);
  if (above) L.tally('cases with a learned margin above the stated');

  // LR1: with every row at or below the stated margin, or the switch off, nothing is different.
  const below = rows.map((row) => ({ ...row, percent: Math.min(row.percent, stated) }));
  L.check('LR1 nothing learned, nothing different', label, () => {
    assert.deepEqual(obligationsOf(input, plan, { marginPercent: stated, marginFor: (t) => percentFor(t, below, { enabled: true, margin: stated }).percent }), plain);
    assert.deepEqual(obligationsOf(input, plan, { marginPercent: stated, marginFor: (t) => percentFor(t, rows, { enabled: false, margin: stated }).percent }), plain);
  });
  const byId = new Map(input.tasks.map((t) => [t.id, t]));
  for (const o of learned) {
    const p = plain.find((x) => x.id === o.id);
    const t = byId.get(o.id);
    const row = rows.find((x) => (x.scope === 'project' && x.key === t?.project_id) || (x.scope === 'context' && x.key === t?.context));
    if (row) L.tally('rows with a learned margin');
    if (row && row.percent < stated) L.tally('rows with a learned margin below the stated');
    L.check('LR2 never less than stated', `${label} ${o.id}`, () => {
      // A row `later` (its date past the horizon, or no time before it) is walked with no margin at all.
      if (o.state === 'later') return NOT_JUDGED;
      if (o.remaining_minutes > 0) assert.ok(o.margin_minutes * MIN >= ceilGrid(Math.max(15 * MIN, (o.remaining_minutes * MIN * stated) / 100)), `${o.margin_minutes} minutes at ${stated}%`);
    });
    L.check('LR3 the last call is the same', `${label} ${o.id}`, () => assert.equal(o.latest_start, p.latest_start));
    if (o.recommended_start != null && p.recommended_start != null && o.recommended_start < p.recommended_start) L.tally('starts moved earlier');
    L.check('LR2 a learned margin never makes the start later', `${label} ${o.id}`, () => {
      if (o.recommended_start == null || p.recommended_start == null) return NOT_JUDGED;
      assert.ok(o.recommended_start <= p.recommended_start, `${(o.recommended_start - p.recommended_start) / MIN} minutes later with what was learned`);
    });
  }

  // Review H1: the stated 25 against one learned margin of 50, 100 or 200 for every task: the start is
  // never later; counted as earlier, the same or later (the first two of which are said).
  const at25plain = stated === 25 ? plain : obligationsOf(input, plan, { marginPercent: 25 });
  for (const percent of [50, 100, 200]) {
    for (const o of obligationsOf(input, plan, { marginPercent: 25, marginFor: () => percent })) {
      const p = at25plain.find((x) => x.id === o.id);
      L.check('LR2 a learned margin never makes the start later', `${label} ${o.id} at ${percent}`, () => {
        if (o.recommended_start == null || p.recommended_start == null) return NOT_JUDGED;
        H1[o.recommended_start < p.recommended_start ? 'earlier' : o.recommended_start === p.recommended_start ? 'same' : 'later'] += 1;
        if (o.margin_learned) H1.said += 1;
        assert.ok(o.recommended_start <= p.recommended_start, `${(o.recommended_start - p.recommended_start) / MIN} minutes later at ${percent}%`);
      });
    }
  }

  // M3: what a margin of 50, 100 and 200 does to each dated task protected at 25.
  const at25 = stated === 25 ? plain : obligationsOf(input, plan, { marginPercent: 25 });
  const ids = at25.filter((o) => o.state === 'protected' && o.deadline_ts != null && o.remaining_minutes > 0).map((o) => o.id);
  if (ids.length) {
    M3.protected += ids.length;
    for (const p of [50, 100, 200]) {
      const read = obligationsOf(input, plan, { marginPercent: p });
      const { gaps } = walksOf(input, plan, { marginPercent: p });
      for (const id of ids) {
        const o = read.find((x) => x.id === id);
        if (o?.state === 'due_to_start') M3.due[p] += 1;
        // The corpus's `now` is off the grid, so a start "as soon as it can be worked on" is up to one
        // grid step after it: due to start by then.
        if (o?.state === 'due_to_start' || (o?.state === 'protected' && o.recommended_start <= input.now + GRID)) M3.soon[p] += 1;
        if (gaps.get(id) === null) M3.unfit[p] += 1;
      }
    }
  }

  // M4: the estimates of the project with most open minutes, by 1.5; planned again on the first plan.
  const open = new Map();
  for (const t of input.tasks) if (t.project_id && t.status !== 'done') open.set(t.project_id, (open.get(t.project_id) ?? 0) + t.duration_minutes - (t.done_minutes ?? 0));
  const [top] = [...open].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  if (top) {
    M4.cases += 1;
    const scaled = { ...input, previous: plan.blocks, tasks: input.tasks.map((t) => (t.project_id === top[0] ? { ...t, duration_minutes: Math.ceil((t.duration_minutes * 1.5) / 15) * 15 } : t)) };
    const again = planSchedule(scaled);
    const projectOf = new Map(input.tasks.map((t) => [t.id, t.project_id]));
    const kept = new Set(again.blocks.map((b) => `${b.task_id} ${b.start_ts} ${b.end_ts}`));
    const dayEnd = dayStartOf(input.now) + DAY;
    for (const [span, end] of [['day', dayEnd], ['week', input.now + 7 * DAY]]) {
      const others = plan.blocks.filter((b) => projectOf.get(b.task_id) !== top[0] && b.end_ts > input.now && b.start_ts < end);
      const moved = others.filter((b) => !kept.has(`${b.task_id} ${b.start_ts} ${b.end_ts}`)).length;
      M4.blocks[span] += others.length;
      M4.moved[span] += moved;
      if (moved) M4.casesMoved[span] += 1;
    }
  }
}

test(`what a learned margin moves, over the plan corpus (seeds 1 to ${SEEDS}, both shapes)`, () => {
  for (let seed = 1; seed <= SEEDS; seed++) for (const day of [undefined, {}]) room(seed, day);
  const share = (n, of) => `${n} of ${of} (${((100 * n) / Math.max(1, of)).toFixed(1)}%)`;
  console.log(`M3: of ${M3.protected} dated tasks protected at 25%: due to start at 50% ${share(M3.due[50], M3.protected)}, at 100% ${share(M3.due[100], M3.protected)}, at 200% ${share(M3.due[200], M3.protected)}; `
    + `due to start within ${GRID / MIN} minutes at 50% ${share(M3.soon[50], M3.protected)}, at 100% ${share(M3.soon[100], M3.protected)}, at 200% ${share(M3.soon[200], M3.protected)}; `
    + `the margin does not fit at 50% ${share(M3.unfit[50], M3.protected)}, at 100% ${share(M3.unfit[100], M3.protected)}, at 200% ${share(M3.unfit[200], M3.protected)}`);
  console.log(`M4: over ${M4.cases} cases, other tasks' blocks that moved: in the owner's day ${share(M4.moved.day, M4.blocks.day)} (${M4.casesMoved.day} cases), within seven days ${share(M4.moved.week, M4.blocks.week)} (${M4.casesMoved.week} cases)`);
  console.log(`H1: at the stated 25 against 50, 100 and 200: ${JSON.stringify(H1)} (said: rows carrying the learned sentence)`);
  console.log(`tallies: ${JSON.stringify(Object.fromEntries(TALLIES.map((t) => [t, L.count(t)])))}`);
  const broken = L.broken();
  assert.equal(broken.length, 0, `${broken.length} rules break:\n${broken.join('\n')}`);
  for (const name of L.names()) L.expect(name);
});

/** Floors, a little under the measured run (in parentheses). */
const FLOORS = {
  cases: 600, // (600)
  'cases with a learned margin above the stated': 500, // (536)
  'rows with a learned margin': 1600, // (1713)
  'rows with a learned margin below the stated': 300, // (339)
  'starts moved earlier': 130, // (153)
};

test('the corpus is not trivial', (t) => {
  if (process.env.ROOM_SEEDS) return t.skip('a run of other than the default seeds is not held to the floors');
  for (const [name, floor] of Object.entries(FLOORS)) assert.ok(L.count(name) >= floor, `${name}: ${L.count(name)} < ${floor}`);
});

test('every rule is judged on the cases it was judged on before', (t) => {
  if (process.env.ROOM_SEEDS) return t.skip('a run of other than the default seeds is not recorded');
  checkRuleCounts('learning-room', L, TALLIES);
});
