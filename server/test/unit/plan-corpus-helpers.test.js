// Unit: the corpus's own reading of whether a stored plan meets a task's date (test/support/plan-corpus.js
// planCoversLeft), the grain N18 judges a last call's plan at (docs/superpowers/plans/2026-12-21-phase-13.md,
// L1): the task's blocks not yet over, before its date, counted from where work was last counted (a
// block in progress from its start, or from the last report), against the whole work left. Exact: no
// rounding on either side. Made-up tasks; no plan is made.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCoversLeft, minutesBefore, seeded } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
/** Monday 4 January 2030, `h`:`m`:`s` UTC. */
const at = (h, m = 0, s = 0) => Date.UTC(2030, 0, 4, h, m, s);
const task = (fields) => ({ id: 't3', duration_minutes: 600, done_minutes: 0, done_at: null, deadline_ts: at(23), deadline_kind: 'hard', ...fields });
const block = (start, end, task_id = 't3') => ({ id: `b${start}`, task_id, start_ts: start, end_ts: end });
/** The block of the walk's case, 11:15 to 16:30 (315 minutes), and one more the next morning of `more` minutes. */
const walkCase = (more) => [block(at(11, 15), at(16, 30)), block(at(24 + 9), at(24 + 9) + more * MIN)];
const NOW = at(11, 43, 59);
const late = { deadline_ts: at(24 + 18) };

test('a block in progress off the minute that covers exactly what is left: covered', () => {
  // 600 minutes of work, none reported: 315 + 285 planned. From now 571.02 minutes; the work left less
  // the running block's minutes so far, rounded up for display, is 572: the old clause said short.
  const t = task(late);
  const blocks = walkCase(285);
  assert.equal(planCoversLeft(t, blocks, NOW), true);
  const fromNow = minutesBefore(blocks, t.deadline_ts, NOW);
  assert.ok(Math.abs(fromNow - 571.0167) < 0.001, `${fromNow}`);
  assert.ok(fromNow < Math.ceil(600 - (NOW - at(11, 15)) / MIN), 'the rounded-up comparison is the one that called it short');
});

test('one minute short: not covered', () => {
  assert.equal(planCoversLeft(task(late), walkCase(284), NOW), false);
});

test('one grid step short: not covered', () => {
  assert.equal(planCoversLeft(task(late), walkCase(270), NOW), false);
});

test('nothing in progress, whole minutes: the same answer as minutes from now against the work left', () => {
  const r = seeded(1313);
  let covered = 0;
  for (let k = 0; k < 20; k++) {
    const now = at(8) + Math.floor(r() * 120) * MIN;
    const duration = 30 + Math.floor(r() * 16) * 15;
    const done = r() < 0.5 ? 0 : Math.floor(r() * 30);
    const t = task({ duration_minutes: duration, done_minutes: done, done_at: done ? now - Math.floor(r() * 300) * MIN : null, deadline_ts: at(18) });
    // Blocks on the grid, all ahead of now, some across the date; with or without a gap of a step.
    const blocks = [];
    let start = Math.ceil((now + MIN) / (15 * MIN)) * 15 * MIN;
    const left = duration - done;
    const target = left + (r() < 0.5 ? 15 : -15);
    for (let placed = 0; placed < target;) {
      const len = 15 * (1 + Math.floor(r() * 4));
      blocks.push(block(start, start + len * MIN));
      placed += len;
      start += (len + (r() < 0.3 ? 15 : 0)) * MIN + (r() < 0.2 ? 5 * H : 0);
    }
    blocks.push(block(at(9), at(10), 'other'));
    const own = blocks.filter((b) => b.task_id === t.id);
    const plain = minutesBefore(own, t.deadline_ts, now) >= left;
    assert.equal(planCoversLeft(t, blocks, now), plain, `case ${k}`);
    assert.equal(planCoversLeft(t, blocks, now), minutesBefore(own, t.deadline_ts, now) >= Math.ceil(left), `case ${k}: the old clause, on the minute`);
    if (plain) covered += 1;
  }
  assert.ok(covered > 3 && covered < 17, `both answers are reached: ${covered} of 20 covered`);
});

test('work reported during the block is counted once', () => {
  // 20 minutes reported at 11:35 inside the block: 580 left, counted from 11:35 (295 minutes of this
  // block). Counted from the block's start too (315), a plan one minute short would look covered.
  const t = task({ ...late, done_minutes: 20, done_at: at(11, 35, 40) });
  assert.equal(planCoversLeft(t, walkCase(285), NOW), true);
  assert.equal(planCoversLeft(t, walkCase(284), NOW), false);
});

test('a block that ended before now adds nothing', () => {
  // An hour this morning that ran with nothing reported, and 540 minutes ahead: the plan is short by 60.
  const t = task(late);
  const blocks = [block(at(9), at(10)), block(at(12), at(21))];
  assert.equal(minutesBefore(blocks, t.deadline_ts, -Infinity), 600, 'read with no cut, the ended hour would count');
  assert.equal(planCoversLeft(t, blocks, NOW), false);
});

test('minutes after the date add nothing', () => {
  // 300 minutes, one block 11:00 to 16:30 begun now (on the minute): to 4 PM it covers 300, to 3 PM 240.
  const blocks = [block(at(11), at(16, 30))];
  assert.equal(planCoversLeft(task({ duration_minutes: 300, deadline_ts: at(16) }), blocks, at(11)), true);
  assert.equal(planCoversLeft(task({ duration_minutes: 300, deadline_ts: at(15) }), blocks, at(11)), false);
});

test('another task\'s blocks add nothing', () => {
  const t = task(late);
  assert.equal(planCoversLeft(t, [...walkCase(284), block(at(17), at(18), 'other')], NOW), false);
});
