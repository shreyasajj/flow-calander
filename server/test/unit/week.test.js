process.env.TZ = 'UTC';
// Unit: the last seven days, said when asked (week.js; docs/superpowers/plans/2026-12-18-phase-11.md,
// Task 8). Pure: facts in, lines, one suggestion and the words out. Each line with its singular; the
// suggestion the first that applies; nothing not done is counted (WK2); the window decides (WK1, WK4)
// over generated weeks; under sixty words with the suggestion kept; the words pass the list (LR14).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { weekOf, weekLines, suggestionOf, WEEK_TERMS, SUGGESTIONS, EMPTY_WEEK, WEEK_HOURS } from '../../src/week.js';
import { NEVER } from '../../src/nudge-words.js';
import { seeded } from '../support/plan-corpus.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
const NOW = Date.UTC(2030, 0, 14, 18);
const FROM = NOW - 7 * DAY;
const facts = (fields = {}) => ({ from: FROM, to: NOW, status: 'confirmed', unknowns: [], done: [], focus_ms: 0, dated: [], finished: [], home: 0, learned: [], caution: [], projects: [], overload: false, ...fields });
const done = (n, project = null) => Array.from({ length: n }, (_, i) => ({ id: `${project ?? 'x'}${i}`, title: `Task ${i}`, project_name: project, completed_at: NOW - (i + 1) * H, deadline_ts: null }));
const said = (f, term) => weekLines(facts(f)).find((l) => l.term === term)?.said;
const never = new RegExp(`\\b(?:${NEVER.join('|')})\\b`, 'i');
/** The template rules of Phase 7, quoted titles left out. */
function judge(sentence) {
  const plain = sentence.replace(/‘[^’]*’/g, 'X');
  assert.ok(!never.test(plain), sentence);
  assert.ok(!sentence.includes('!') && !sentence.includes('%'), sentence);
  // The plan's own lines may open with a figure ("11 hours in focus.").
  assert.match(sentence, /^[A-Z‘0-9].*\.$/, sentence);
}

test('the constants of the week', () => {
  assert.equal(WEEK_HOURS, 168);
  assert.deepEqual(WEEK_TERMS, ['week_done', 'week_focus', 'week_dates', 'week_projects', 'week_home', 'week_learned']);
  assert.deepEqual(SUGGESTIONS, ['suggest_date', 'suggest_pause', 'suggest_finish', 'suggest_time', 'overload']);
});

test('done: how many, and the project with most when two or more are in one', () => {
  assert.equal(said({ done: done(1) }, 'week_done'), 'In the last seven days: one task done.');
  assert.equal(said({ done: [...done(4, 'Flow app'), ...done(2, 'Shed'), ...done(3)] }, 'week_done'), 'In the last seven days: 9 tasks done, 4 of them in ‘Flow app’.');
  assert.equal(said({ done: [...done(2, 'Shed'), ...done(2, 'Attic')] }, 'week_done'), 'In the last seven days: 4 tasks done, 2 of them in ‘Attic’.', 'a tie: by name');
  assert.equal(said({ done: [...done(1, 'Shed'), ...done(1, 'Attic')] }, 'week_done'), 'In the last seven days: 2 tasks done.', 'one each: none named');
});

test('review L6: done is counted by project, not by name: two projects of one name are two', () => {
  const of = (id, name, i) => ({ id: `${id}${i}`, title: `Task ${i}`, project_id: id, project_name: name, completed_at: NOW - (i + 1) * H, deadline_ts: null });
  assert.equal(said({ done: [of('p1', 'Shed', 1), of('p2', 'Shed', 2)] }, 'week_done'), 'In the last seven days: 2 tasks done.');
  const line = weekLines(facts({ done: [of('p1', 'Shed', 1), of('p2', 'Shed', 2), of('p2', 'Shed', 3)] })).find((l) => l.term === 'week_done');
  assert.deepEqual([line.said, line.project], ['In the last seven days: 3 tasks done, 2 of them in ‘Shed’.', { id: 'p2', name: 'Shed', count: 2 }]);
});

test('focus: fifteen minutes or more, to the hour above one', () => {
  assert.equal(said({ focus_ms: 14 * MIN }, 'week_focus'), undefined);
  assert.equal(said({ focus_ms: 45 * MIN }, 'week_focus'), '45 minutes in focus.');
  assert.equal(said({ focus_ms: 60 * MIN }, 'week_focus'), 'An hour in focus.');
  assert.equal(said({ focus_ms: 120 * MIN }, 'week_focus'), '2 hours in focus.');
});

test('review L3: hours rounded from an hour up are said with "About"', () => {
  assert.equal(said({ focus_ms: 70 * MIN }, 'week_focus'), 'About an hour in focus.');
  assert.equal(said({ focus_ms: 11 * H + 20 * MIN }, 'week_focus'), 'About 11 hours in focus.');
  assert.equal(said({ focus_ms: 100 * MIN }, 'week_focus'), 'About 2 hours in focus.');
});

test('dates met: done at or before the date; a date not met is never counted', () => {
  const dated = [{ deadline_ts: NOW - DAY, completed_at: NOW - DAY }, { deadline_ts: NOW - DAY, completed_at: NOW - 2 * H }, { deadline_ts: NOW - 2 * DAY, completed_at: null }];
  assert.equal(said({ dated: dated.slice(0, 1) }, 'week_dates'), 'One date met.');
  assert.equal(said({ dated: [...dated, { deadline_ts: NOW - H, completed_at: NOW - 3 * H }] }, 'week_dates'), '2 dates met.');
  assert.equal(said({ dated: dated.slice(1) }, 'week_dates'), undefined);
});

test('projects finished: one, two, more', () => {
  const p = (name) => ({ id: name, name });
  assert.equal(said({ finished: [p('Tax return')] }, 'week_projects'), '‘Tax return’ is finished.');
  assert.equal(said({ finished: [p('Tax return'), p('Shed')] }, 'week_projects'), '‘Tax return’ and ‘Shed’ are finished.');
  assert.equal(said({ finished: [p('A'), p('B'), p('C'), p('D')] }, 'week_projects'), '‘A’, ‘B’ and 2 more are finished.');
});

test('at home: items, each once', () => {
  assert.equal(said({ home: 1 }, 'week_home'), 'At home: one thing done.');
  assert.equal(said({ home: 6 }, 'week_home'), 'At home: 6 things done.');
});

test('what Flow learned that is in force', () => {
  assert.equal(said({ learned: [{ scope: 'project', key: 'p1', name: 'Flow app' }] }, 'week_learned'), 'Flow now allows more time before a date for ‘Flow app’.');
  assert.equal(said({ learned: [{ scope: 'project', key: 'p1', name: 'Flow app' }, { scope: 'context', key: 'admin', name: 'admin work' }] }, 'week_learned'), 'Flow now allows more time before a date for ‘Flow app’ and admin work.');
});

test('review L4: after a fall the week does not say "more time"', () => {
  const fell = { scope: 'project', key: 'p1', name: 'Flow app', from: 100, to: 50 };
  const rose = { scope: 'context', key: 'admin', name: 'admin work', from: 25, to: 50 };
  assert.equal(said({ learned: [fell] }, 'week_learned'), 'Flow now allows less extra time before a date for ‘Flow app’.');
  assert.equal(said({ learned: [fell, rose] }, 'week_learned'), 'Flow now allows more time before a date for admin work, and less extra time for ‘Flow app’.');
  assert.deepEqual(weekLines(facts({ learned: [fell, rose] })).find((l) => l.term === 'week_learned').groups, [
    { scope: 'project', key: 'p1', name: 'Flow app', from: 100, to: 50 }, { scope: 'context', key: 'admin', name: 'admin work', from: 25, to: 50 }]);
});

test('an estimate is said last, as in the day\'s brief', () => {
  const lines = weekLines(facts({ done: done(2), status: 'estimated', unknowns: [{ type: 'captures_pending', count: 1 }] }));
  assert.deepEqual(lines.map((l) => l.term), ['week_done', 'estimate']);
});

/** An active project with marks, as listProjects gives it. */
const project = (id, marks, last = NOW - 30 * DAY) => ({ id, name: id, status: 'active', created_at: 1, last_activity_at: last, marks: marks.map((kind) => ({ kind, days: Math.floor((NOW - last) / DAY) })) });

test('each suggestion, and the first that applies is the one', () => {
  const all = { caution: [{ task_id: 't1', title: 'Report' }], projects: [project('Garden plan', ['untouched']), project('Flow app', ['no_finish'], NOW - DAY), project('Shed', ['no_time_ahead'], NOW - DAY)], overload: true };
  assert.deepEqual(suggestionOf(facts(all)), { term: 'suggest_date', task_id: 't1', said: '‘Report’ no longer fits before its date. Open it to see what would make room.' });
  assert.deepEqual(suggestionOf(facts({ ...all, caution: [] })), { term: 'suggest_pause', project_id: 'Garden plan', said: '‘Garden plan’ has not been touched for 4 weeks. You could pause it.' });
  assert.deepEqual(suggestionOf(facts({ ...all, caution: [], projects: all.projects.slice(1) })), { term: 'suggest_finish', project_id: 'Flow app', said: 'Time went into ‘Flow app’ and nothing in it was finished in two weeks. You could pick one task to finish.' });
  assert.deepEqual(suggestionOf(facts({ ...all, caution: [], projects: all.projects.slice(2) })), { term: 'suggest_time', project_id: 'Shed', said: '‘Shed’ has no time planned in the next seven days.' });
  assert.deepEqual(suggestionOf(facts({ overload: true })), { term: 'overload', said: 'There is more to do than time to do it in.' });
  assert.equal(suggestionOf(facts()), null);
  // Among several: the oldest last activity, then the name; a project not active is passed over.
  const two = [project('Beta', ['untouched'], NOW - 40 * DAY), project('Alpha', ['untouched'], NOW - 40 * DAY), project('Old', ['untouched'], NOW - 50 * DAY)];
  assert.equal(suggestionOf(facts({ projects: two })).project_id, 'Old');
  assert.equal(suggestionOf(facts({ projects: two.slice(0, 2) })).project_id, 'Alpha');
  assert.equal(suggestionOf(facts({ projects: [{ ...two[2], status: 'paused' }] })), null);
  // One at most, in the answer.
  const week = weekOf(facts(all));
  assert.equal(week.suggestion.term, 'suggest_date');
  assert.ok(week.spoken.endsWith(week.suggestion.said));
});

test('nothing done: no done line, and nothing is counted', () => {
  const week = weekOf(facts({ dated: [{ deadline_ts: NOW - DAY, completed_at: null }], focus_ms: 10 * MIN }));
  assert.deepEqual(week.lines, []);
  assert.deepEqual([week.suggestion, week.spoken], [null, EMPTY_WEEK]);
  assert.equal(EMPTY_WEEK, 'There is nothing to say about the last seven days.');
});

test('under sixty words with every line present; the suggestion is kept; every line is shown', () => {
  const long = (n) => `A very long project name number ${n}`;
  const week = weekOf(facts({
    done: [...done(5, long(1)), ...done(3)], focus_ms: 9 * H, dated: [{ deadline_ts: NOW - DAY, completed_at: NOW - 2 * DAY }],
    finished: [{ id: 'a', name: long(2) }, { id: 'b', name: long(3) }, { id: 'c', name: long(4) }], home: 4,
    learned: [{ scope: 'project', key: 'p', name: long(5) }, { scope: 'context', key: 'admin', name: 'admin work' }, { scope: 'context', key: 'errand', name: 'errands' }],
    status: 'estimated', unknowns: [{ type: 'inbox_open', count: 2 }], caution: [{ task_id: 't', title: long(6) }],
  }));
  assert.deepEqual(week.lines.map((l) => l.term), [...WEEK_TERMS, 'estimate'], 'every line is shown');
  assert.ok(week.spoken.split(/\s+/).length < 60, week.spoken);
  assert.ok(week.spoken.endsWith(week.suggestion.said));
  assert.ok(week.lines.every((l) => typeof l.said === 'string'));
  assert.deepEqual([week.kind, week.from, week.to, week.status], ['week', FROM, NOW, 'estimated']);
});

// ---------- generated weeks: WK1, WK2, WK4 and the words (LR14) ----------

/** A seeded owner's last weeks: what was done, with its project and date, the focus, the chores. */
function ledgerOf(seed) {
  const rnd = seeded(91000 + seed);
  const projects = ['Flow app', 'Shed', 'Tax return', 'Garden plan'];
  const tasks = Array.from({ length: Math.floor(rnd() * 25) }, (_, i) => {
    const doneAt = rnd() < 0.8 ? NOW - Math.floor(rnd() * 10 * DAY) : null;
    return { id: `t${i}`, title: `Task ${i}`, project_name: rnd() < 0.7 ? projects[Math.floor(rnd() * projects.length)] : null, completed_at: doneAt, deadline_ts: rnd() < 0.4 ? NOW - Math.floor(rnd() * 10 * DAY) : null };
  });
  const sessions = Array.from({ length: Math.floor(rnd() * 20) }, () => ({ started_at: NOW - Math.floor(rnd() * 10 * DAY), active_ms: Math.floor(rnd() * 90) * MIN, abandoned: rnd() < 0.2 }));
  const chores = Array.from({ length: Math.floor(rnd() * 8) }, () => NOW - Math.floor(rnd() * 10 * DAY));
  return { tasks, sessions, chores };
}
/** The facts at `now`, by the test's own reading of the window (now − 168 h, now]. */
function factsAt({ tasks, sessions, chores }, now) {
  const inside = (t) => t != null && t > now - WEEK_HOURS * H && t <= now;
  return facts({
    from: now - WEEK_HOURS * H, to: now,
    done: tasks.filter((t) => inside(t.completed_at)),
    focus_ms: sessions.filter((s) => !s.abandoned && inside(s.started_at)).reduce((n, s) => n + s.active_ms, 0),
    dated: tasks.filter((t) => inside(t.deadline_ts)),
    home: chores.filter(inside).length,
  });
}

test('WK1, WK2, WK4 and LR14 over 300 generated weeks', () => {
  let tallied = 0;
  let moved = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const ledger = ledgerOf(seed);
    const week = weekOf(factsAt(ledger, NOW));
    const inside = (t) => t != null && t > NOW - WEEK_HOURS * H && t <= NOW;
    const doneIn = ledger.tasks.filter((t) => inside(t.completed_at));
    const line = (term) => week.lines.find((l) => l.term === term);
    // WK1: the counts are the ledger's in the window, and nothing else.
    assert.equal(line('week_done')?.count ?? 0, doneIn.length, `seed ${seed}`);
    assert.equal(line('week_dates')?.count ?? 0, ledger.tasks.filter((t) => inside(t.deadline_ts) && t.completed_at != null && t.completed_at <= t.deadline_ts).length, `seed ${seed}`);
    assert.equal(line('week_home')?.count ?? 0, ledger.chores.filter(inside).length, `seed ${seed}`);
    // WK2: a closed list of terms; nothing done, no done line; no percentage, no "of N", no number of open work.
    for (const l of week.lines) assert.ok([...WEEK_TERMS, 'estimate'].includes(l.term), l.term);
    if (!doneIn.length) assert.equal(line('week_done'), undefined);
    assert.ok(!/%|\bof \d/.test(week.spoken), week.spoken);
    const open = ledger.tasks.filter((t) => t.completed_at == null || !inside(t.completed_at)).length;
    if (open && !doneIn.length) assert.ok(!week.spoken.includes(`${open} task`), week.spoken);
    // LR14: the words.
    for (const l of week.lines) judge(l.said);
    judge(week.spoken);
    assert.ok(week.spoken.split(/\s+/).length < 60);
    // WK4: an hour later the lines differ only by what crossed the window's edge in that hour.
    const h = 1 + Math.floor(seeded(seed)() * 23);
    const later = weekOf(factsAt(ledger, NOW + h * H));
    const crossed = [...ledger.tasks.flatMap((t) => [t.completed_at, t.deadline_ts]), ...ledger.sessions.map((s) => s.started_at), ...ledger.chores]
      .some((t) => t != null && t > NOW - WEEK_HOURS * H && t <= NOW + h * H - WEEK_HOURS * H);
    if (!crossed) assert.deepEqual(later.lines, week.lines, `seed ${seed}`);
    else moved += 1;
    tallied += week.lines.length;
  }
  assert.ok(tallied >= 600 && moved >= 30, `${tallied} lines, ${moved} weeks with something at the edge`);
});
