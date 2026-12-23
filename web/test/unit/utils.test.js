// Date, time and duration helpers. Dates are built in local time, so these pass in any time zone.
import { describe, it, expect } from 'vitest';
import {
  MIN, DAY, startOfWeek, daysToLoad, addDays, fmtTime, fmtDateTime, fmtDuration, toLocalInput, fromLocalInput, describeIssue, durationChoices, mergeEdit,
  localDay, streaksOf, describeShape, describeDayShape, clockOf, describeRelaxed, describePlaced, describeWhyNot, describeActor, describeLevel, describeLearned, longDay, setWhenZone,
  describeReading, describeSignalsStart,
} from '../../src/utils.js';

describe('utils', () => {
  it('the first day of this week as a local date, and the day before until noon on it', () => {
    expect(daysToLoad(new Date(2026, 11, 9, 15, 30).getTime())).toEqual({ day: '2026-12-07', count: 14 }); // Wednesday
    expect(daysToLoad(new Date(2026, 11, 13, 23, 59).getTime())).toEqual({ day: '2026-12-07', count: 14 }); // Sunday night
    expect(daysToLoad(new Date(2026, 11, 7, 12).getTime())).toEqual({ day: '2026-12-07', count: 14 }); // Monday noon
    // Monday morning: by a rollover up to 12:00 the server's today may still be Sunday.
    expect(daysToLoad(new Date(2026, 11, 7, 2).getTime())).toEqual({ day: '2026-12-06', count: 14 });
    // A week the clocks change in (wherever the tests run, the dates are local).
    expect(daysToLoad(new Date(2030, 2, 13, 9).getTime())).toEqual({ day: '2030-03-11', count: 14 });
    expect(daysToLoad(new Date(2030, 9, 30, 9).getTime())).toEqual({ day: '2030-10-28', count: 14 });
  });

  it('startOfWeek is Monday at midnight, also from a Sunday', () => {
    const monday = new Date(2026, 11, 7).getTime(); // Mon 7 Dec 2026
    expect(startOfWeek(new Date(2026, 11, 9, 15, 30).getTime())).toBe(monday); // Wednesday afternoon
    expect(startOfWeek(new Date(2026, 11, 13, 23, 59).getTime())).toBe(monday); // Sunday night
    expect(startOfWeek(monday)).toBe(monday);
  });

  it('addDays keeps the wall-clock time, across months', () => {
    expect(addDays(new Date(2026, 11, 30, 9, 15).getTime(), 3)).toBe(new Date(2027, 0, 2, 9, 15).getTime());
    expect(addDays(new Date(2026, 11, 7).getTime(), -1)).toBe(new Date(2026, 11, 6).getTime());
    expect(DAY).toBe(24 * 60 * MIN);
  });

  it('fmtDuration shows hours and minutes, dropping a zero part', () => {
    expect(fmtDuration(90)).toBe('1h 30m');
    expect(fmtDuration(120)).toBe('2h');
    expect(fmtDuration(45)).toBe('45m');
    expect(fmtDuration(0)).toBe('0m');
  });

  it('fmtTime and fmtDateTime show the minutes of the given time', () => {
    const ts = new Date(2026, 11, 9, 14, 5).getTime();
    expect(fmtTime(ts)).toMatch(/05/);
    expect(fmtDateTime(ts)).toMatch(/05/);
    expect(fmtDateTime(ts)).toMatch(/9/);
  });

  it('datetime-local values round-trip; empty means no time', () => {
    const ts = new Date(2026, 0, 5, 8, 7).getTime();
    expect(toLocalInput(ts)).toBe('2026-01-05T08:07');
    expect(fromLocalInput('2026-01-05T08:07')).toBe(ts);
    expect(toLocalInput(null)).toBe('');
    expect(toLocalInput(undefined)).toBe('');
    expect(fromLocalInput('')).toBeNull();
  });
});

describe('describeIssue: what does not fit, in words', () => {
  const tasks = {
    t1: { id: 't1', title: 'Tax return', min_chunk_minutes: 60, version: 4 },
    t2: { id: 't2', title: 'Write report', version: 2 },
  };
  const issue = (fields) => ({ task_id: 't1', shortfall_minutes: 45, window: {}, because: [], options: [], ...fields });

  it('each kind of issue has a headline', () => {
    expect(describeIssue(issue({ kind: 'hard_deadline_miss' }), tasks).headline).toBe("45m won't fit before the deadline");
    expect(describeIssue(issue({ kind: 'window_too_small' }), tasks).headline)
      .toBe('The free time before the deadline is in pieces shorter than its 1h minimum');
    expect(describeIssue(issue({ kind: 'window_too_small', task_id: 't2' }), tasks).headline)
      .toBe('The free time before the deadline is in pieces shorter than its minimum block');
    expect(describeIssue(issue({ kind: 'no_room_in_horizon', shortfall_minutes: 120 }), tasks).headline).toBe("2h doesn't fit");
    expect(describeIssue(issue({ kind: 'locked_conflict', because: [{ type: 'event', id: 'e1', title: 'Dentist', minutes: 30 }] }), tasks).headline)
      .toBe('Pinned here, but it overlaps Dentist');
    expect(describeIssue(issue({ kind: 'locked_conflict' }), tasks).headline).toBe('Pinned here, but it overlaps an event');
  });

  it('each reason reads as a phrase', () => {
    const { reasons } = describeIssue(issue({
      kind: 'hard_deadline_miss',
      because: [
        { type: 'event', id: 'e1', title: 'Dentist', minutes: 60 },
        { type: 'task', id: 't2', title: 'Write report', minutes: 120 },
        { type: 'outside_hours', minutes: 390 },
        { type: 'too_late', minutes: 180 },
        { type: 'fragments', minutes: 40 },
      ],
    }), tasks);
    expect(reasons).toEqual([
      'Dentist (1h)', 'Write report (2h)', '6h 30m is outside your hours', 'it needs 3h more than the time left', '40m is in pieces too short to use',
    ]);
  });

  it('each option reads as an action and carries the request that applies it', () => {
    const to = new Date(2030, 0, 10, 15).getTime();
    const { options } = describeIssue(issue({
      kind: 'window_too_small',
      options: [
        { action: 'extend_deadline', to },
        { action: 'reduce_estimate', minutes: 75 },
        { action: 'reduce_min_chunk', minutes: 15 },
        { action: 'defer_task', task_id: 't2', until: to, frees_minutes: 60 },
        { action: 'unlock', block_id: 'b7' },
      ],
    }), tasks);
    expect(options.map((o) => o.label)).toEqual([
      `Move the deadline to ${fmtDateTime(to)}`, 'Cut it to 1h 15m', 'Allow blocks as short as 15m', 'Start “Write report” after this deadline', 'Unpin it',
    ]);
    expect(options.map((o) => o.request)).toEqual([
      { path: '/tasks/t1', body: { deadline_ts: to, version: 4 } },
      { path: '/tasks/t1', body: { duration_minutes: 75, version: 4 } },
      { path: '/tasks/t1', body: { min_chunk_minutes: 15, version: 4 } },
      { path: '/tasks/t2', body: { earliest_start_ts: to, version: 2 } },
      { path: '/blocks/b7', body: { locked: false } },
    ]);
    expect(options.map((o) => o.done)).toEqual([
      `The deadline is now ${fmtDateTime(to)}`, 'It is now 1h 15m', 'Blocks can now be as short as 15m',
      '“Write report” now starts after this deadline', 'Unpinned — Flow can move it again',
    ]);
  });

  it('a task from an older list is changed without a version', () => {
    const { options } = describeIssue(issue({ kind: 'hard_deadline_miss', task_id: 'old', options: [{ action: 'reduce_estimate', minutes: 30 }, { action: 'defer_task', task_id: 'gone', until: 5 }] }), {});
    expect(options.map((o) => o.request)).toEqual([
      { path: '/tasks/old', body: { duration_minutes: 30 } },
      { path: '/tasks/gone', body: { earliest_start_ts: 5 } },
    ]);
  });

  it('unknown kinds, reasons and options are skipped', () => {
    expect(describeIssue(issue({ kind: 'needs_a_nap' }), tasks)).toBeNull();
    const described = describeIssue(issue({
      kind: 'hard_deadline_miss',
      because: [{ type: 'daydreaming', minutes: 480 }, { type: 'fragments', minutes: 30 }],
      options: [{ action: 'hire_an_assistant' }, { action: 'reduce_estimate', minutes: 30 }],
    }), tasks);
    expect(described.reasons).toEqual(['30m is in pieces too short to use']);
    expect(described.options.map((o) => o.label)).toEqual(['Cut it to 30m']);
    const bare = describeIssue({ kind: 'no_room_in_horizon', task_id: 't1', shortfall_minutes: 15 }, tasks);
    expect(bare).toEqual({ headline: "15m doesn't fit", reasons: [], options: [] });
  });

  it('a task that is gone is named "another task"', () => {
    const { reasons, options } = describeIssue(issue({
      kind: 'hard_deadline_miss',
      because: [{ type: 'task', id: 'gone', minutes: 30 }, { type: 'event', id: 'e1', minutes: 15 }],
      options: [{ action: 'defer_task', task_id: 'gone', until: 1 }],
    }), tasks);
    expect(reasons).toEqual(['another task (30m)', 'an event (15m)']);
    expect(options[0].label).toBe('Start “another task” after this deadline');
  });
});

describe('durationChoices', () => {
  it('a duration that is not one of the usual choices is offered too, in order', () => {
    expect(durationChoices([15, 30, 60], 30)).toEqual([15, 30, 60]);
    expect(durationChoices([15, 30, 60], 45)).toEqual([15, 30, 45, 60]);
    expect(durationChoices([15, 30, 60], '75')).toEqual([15, 30, 60, 75]);
  });
});

describe('mergeEdit: an edit made from an older copy', () => {
  const base = { title: 'Report', minutes: 60, days: ['mon'] };

  it('what only the other device changed is taken; what only I changed is kept', () => {
    const { form, changed } = mergeEdit(base, { ...base, minutes: 90 }, { ...base, title: 'Annual report' });
    expect(form).toEqual({ title: 'Annual report', minutes: 90, days: ['mon'] });
    expect(changed).toEqual([{ key: 'title', kept: false }]);
  });

  it('where both changed a field, mine is kept and the clash is named', () => {
    const { form, changed } = mergeEdit(base, { ...base, title: 'Mine', days: ['tue'] }, { ...base, title: 'Theirs', days: ['tue'] });
    expect(form).toEqual({ title: 'Mine', minutes: 60, days: ['tue'] });
    expect(changed).toEqual([{ key: 'title', kept: true }, { key: 'days', kept: false }]);
  });

  it('nothing changed elsewhere leaves my edit as it is', () => {
    expect(mergeEdit(base, { ...base, title: 'Mine' }, base)).toEqual({ form: { ...base, title: 'Mine' }, changed: [] });
  });
});

describe('the shape of a day (P4)', () => {
  const at = (h, m = 0) => new Date(2030, 0, 9, h, m).getTime();
  const block = (id, from, to) => ({ id, task_id: 't', start_ts: from, end_ts: to });

  it('localDay names the local date', () => {
    expect(localDay(new Date(2030, 0, 9, 23, 59).getTime())).toBe('2030-01-09');
    expect(localDay(new Date(2030, 10, 30, 0, 0).getTime())).toBe('2030-11-30');
  });

  it('streaks are found from blocks by their gaps', () => {
    // 09:00–10:00, 10:10–11:00 (a ten-minute gap joins), 11:15–12:00 (fifteen minutes does not), 14:00–15:00.
    const blocks = [block('d', at(14), at(15)), block('a', at(9), at(10)), block('c', at(11, 15), at(12)), block('b', at(10, 10), at(11))];
    expect(streaksOf(blocks).map((s) => s.map((b) => b.id))).toEqual([['a', 'b'], ['c'], ['d']]);
    expect(streaksOf([])).toEqual([]);
  });

  it('a shape row is described by its kind, with its times', () => {
    const times = `${fmtTime(at(11, 30))} to ${fmtTime(at(12, 15))}`;
    const row = (kind, extra) => ({ kind, start_ts: at(11, 30), end_ts: at(12, 15), ...extra });
    expect(describeShape(row('recovery', { task_id: 't' }))).toEqual({ kind: 'recovery', label: `Break, ${times}`, text: `Break until ${fmtTime(at(12, 15))}` });
    expect(describeShape(row('recovery', { relaxed: true }))).toEqual({
      kind: 'recovery', label: `Shortened break, ${times}`, text: `Break until ${fmtTime(at(12, 15))} · shortened`,
    });
    expect(describeShape(row('transition'))).toEqual({ kind: 'transition', label: `Switching, ${times}`, text: '' });
    expect(describeShape(row('travel'), 'Dentist')).toEqual({ kind: 'travel', label: `Travel for “Dentist”, ${times}`, text: 'Travel' });
    expect(describeShape(row('travel'))).toEqual({ kind: 'travel', label: `Travel, ${times}`, text: 'Travel' });
    expect(describeShape(row('lunch'))).toBeNull();
  });
});

describe('describeDayShape: what day shape does, in one sentence', () => {
  const values = (over) => ({
    'focus.preferred_minutes': 150, 'recovery.minutes': 45, 'utilisation.percent': 65, 'sleep.bedtime_minute': 1410, 'sleep.minutes': 480, ...over,
  });

  it('says the session, the break, the share and the night', () => {
    expect(describeDayShape(values())).toBe('Sessions of about 2½ hours, 45-minute breaks, 65% of personal time planned, nothing between 23:30 and 07:30.');
    expect(describeDayShape(values({ 'focus.preferred_minutes': 45 }))).toMatch(/^Sessions of about 45 minutes,/);
    expect(describeDayShape(values({ 'focus.preferred_minutes': 60 }))).toMatch(/^Sessions of about 1 hour,/);
    expect(describeDayShape(values({ 'focus.preferred_minutes': 135 }))).toMatch(/^Sessions of about 2 hours 15 minutes,/);
    // A bedtime after midnight.
    expect(describeDayShape(values({ 'sleep.bedtime_minute': 1470, 'sleep.minutes': 450 }))).toMatch(/between 00:30 and 08:00\.$/);
  });

  it('clockOf reads a minute of the day, past midnight too', () => {
    expect(clockOf(0)).toBe('00:00');
    expect(clockOf(1410)).toBe('23:30');
    expect(clockOf(1470)).toBe('00:30');
  });
});

describe('the reasons and relaxations of day shape (P4)', () => {
  const due = new Date(2030, 0, 9, 16).getTime();
  const tasks = {
    t1: { id: 't1', title: 'Report', deadline_ts: due },
    t2: { id: 't2', title: 'Tax return', deadline_ts: due },
    t3: { id: 't3', title: 'Read', deadline_ts: null },
  };
  const reasons = (because) => describeIssue({ kind: 'hard_deadline_miss', task_id: 't1', shortfall_minutes: 30, window: {}, because, options: [] }, tasks).reasons;

  it('each new reason has its sentence', () => {
    expect(reasons([
      { type: 'sleep', minutes: 450 }, { type: 'travel', minutes: 45, title: 'Dentist' }, { type: 'travel', minutes: 30 },
      { type: 'commute', minutes: 60 }, { type: 'kept_free', minutes: 120 }, { type: 'breaks', minutes: 45 },
    ])).toEqual([
      '7h 30m of that is night', '45m is travel for “Dentist”', '30m is travel', '1h is your commute',
      '2h is kept free: Flow does not plan all of your personal time', '45m is breaks that cannot be shorter',
    ]);
  });

  it('a reason of a type this UI does not know is skipped', () => {
    expect(reasons([{ type: 'gravity', minutes: 10 }, { type: 'sleep', minutes: 60 }])).toEqual(['1h of that is night']);
  });

  it('each relaxed rule has its sentence and names the task', () => {
    expect(describeRelaxed([
      { rule: 'recovery', task_ids: ['t1'] },
      { rule: 'transitions', task_ids: ['t1', 't3'] },
      { rule: 'utilisation', task_ids: ['t2'] },
    ], tasks)).toEqual({
      t1: [
        'Breaks next to “Report” are shortened, so that more work with a deadline is done in time',
        'Switching time next to “Report” is dropped, so that more work with a deadline is done in time',
      ],
      t3: ['Switching time next to “Read” is dropped, so that more work with a deadline is done in time'],
      t2: [`“Tax return” uses time Flow would have kept free, so that more of it is done by ${fmtDateTime(tasks.t2.deadline_ts)}`],
    });
  });

  it('a task the list does not know is named all the same', () => {
    expect(describeRelaxed([{ rule: 'utilisation', task_ids: ['gone'] }], tasks)).toEqual({ gone: ['“this task” uses time Flow would have kept free, so that more of it is done in time'] });
  });

  it('nothing relaxed says nothing', () => {
    expect(describeRelaxed([], tasks)).toEqual({});
    expect(describeRelaxed(undefined, tasks)).toEqual({});
  });

  it('a relaxed rule this UI does not know is skipped', () => {
    expect(describeRelaxed([{ rule: 'lunch', task_ids: ['t1'] }], tasks)).toEqual({});
  });
});

// ---------- The journal (a server from 6a on, docs/API.md §4c) ----------
describe('the words of recent changes', () => {
  const NOW = new Date(2030, 0, 10, 14, 0).getTime(); // Thursday 14:00, local
  const at = (day, h, m = 0) => new Date(2030, 0, 10 + day, h, m).getTime();

  it('each reason a plan was made has its words; one this UI does not know has none', () => {
    const reasons = ['tick', 'retry', 'startup', 'calendar.synced', 'task.changed', 'event.changed', 'block.locked', 'manual', 'profile.changed',
      'settings.changed', 'day.profile', 'day.started', 'day.reset', 'time.off', 'journal.undo', 'capture.processed'];
    const said = reasons.map((reason) => describePlaced({ at: at(-2, 14, 5), reason, journal_id: null }, NOW));
    for (const words of said) expect(words).toMatch(new RegExp(`^Here since Tue ${fmtTime(at(-2, 14, 5))}, .+\\.$`));
    expect(new Set(said).size).toBeGreaterThan(10);
    expect(describePlaced({ at: at(-2, 14, 5), reason: 'calendar.synced' }, NOW)).toBe(`Here since Tue ${fmtTime(at(-2, 14, 5))}, after a calendar changed.`);
    // Today: the time alone. A reason from a newer server: the time, and no clause.
    expect(describePlaced({ at: at(0, 9), reason: 'day.started' }, NOW)).toBe(`Here since ${fmtTime(at(0, 9))}, when you started your day.`);
    expect(describePlaced({ at: at(0, 9), reason: 'something.new' }, NOW)).toBe(`Here since ${fmtTime(at(0, 9))}.`);
    // An older server (no placed), or a plan no longer kept: nothing.
    expect(describePlaced(undefined, NOW)).toBeNull();
    expect(describePlaced(null, NOW)).toBeNull();
  });

  it('each why-not has its sentence; one this UI does not know has none', () => {
    const codes = ['repeating', 'calendar', 'is_undo', 'too_large', 'too_old', 'fact', 'learned', 'cleared'];
    const said = codes.map(describeWhyNot);
    expect(said.every((s) => typeof s === 'string' && /^[A-Z].*\.$/.test(s))).toBe(true);
    expect(new Set(said).size).toBe(codes.length);
    expect(describeWhyNot('repeating')).toBe('Repeating events cannot be taken back here.');
    expect(describeWhyNot('too_old')).toBe('Older than a week.');
    // A focus session's pause or stop (6b): time worked stays.
    expect(describeWhyNot('fact')).toBe('That is a record of time worked, so it stays.');
    // What Flow learned (Phase 11) would come back the next morning: it is cleared, not taken back.
    expect(describeWhyNot('learned')).toBe('Clear it under What Flow does by itself.');
    // A remembered way cleared (Phase 12a): for good. An imported event's travel: the owner gave it here.
    expect(describeWhyNot('cleared')).toBe('Cleared for good, so it cannot be taken back.');
    expect(describeWhyNot('calendar')).toBe('The event belongs to its calendar, so its travel cannot be taken back here. A way there it taught can be cleared under Settings, Ways there.');
    expect(describeWhyNot('newer_reason')).toBeNull();
    // An audit line is a note, not something refused: no sentence.
    expect(describeWhyNot('audit')).toBeNull();
    expect(describeWhyNot(null)).toBeNull();
  });

  it('who made a change: nothing for the owner, Flow, a buddy by name, something said or another app', () => {
    const buddies = [{ id: 'b1', name: 'Sam' }];
    expect(describeActor({ actor: 'user' }, buddies)).toBeNull();
    expect(describeActor({ actor: 'system' }, buddies)).toBe('Flow');
    expect(describeActor({ actor: 'buddy:b1' }, buddies)).toBe('Sam');
    expect(describeActor({ actor: 'buddy:gone' }, buddies)).toBe('A buddy');
    expect(describeActor({ actor: 'integration:tok1', capture_id: 'c1' }, buddies)).toBe('Said to Flow');
    expect(describeActor({ actor: 'integration:tok1', capture_id: null })).toBe('Another app');
    // An actor this UI does not know (a newer server's) is not shown as the owner.
    expect(describeActor({ actor: 'someone:new' })).toBe('Flow');
    expect(describeActor({ actor: 'scheduler' })).toBe('Flow');
  });

  it('what Flow does by itself, in words for each level; a level this UI does not know has none', () => {
    expect(['auto', 'notify', 'confirm'].map(describeLevel)).toEqual(['Does it', 'Does it and tells you', 'Never by itself']);
    expect(describeLevel('later')).toBeNull();
  });
});

describe('describeSessionChange', () => {
  it('says what a switch stopped and each date made short; nothing to say is null', async () => {
    const { describeSessionChange } = await import('../../src/utils.js');
    expect(describeSessionChange(null)).toBeNull();
    expect(describeSessionChange({ ended: { ended_how: 'stopped', title: 'A', active_minutes: 5 }, consequences: { short: [] } })).toBeNull();
    const now = new Date(2030, 0, 7, 14).getTime();
    expect(describeSessionChange({ consequences: { short: [{ title: 'Tax', deadline_ts: new Date(2030, 0, 7, 16).getTime() }] } }, now).said).toBeNull();
    expect(describeSessionChange({ ended: { ended_how: 'switched', title: 'A', active_minutes: 80 } }, now)).toEqual({ said: 'Stopped “A” after 1 h 20 min.', cautions: [] });
  });

  it('says what an extension moved, as the voice does', async () => {
    const { describeSessionChange } = await import('../../src/utils.js');
    expect(describeSessionChange({ ok: true, verdict: 'yes_but', moved: [{ title: 'Tax', minutes: 30 }] })).toEqual({ said: '“Tax” moved.', cautions: [] });
    expect(describeSessionChange({ ok: true, verdict: 'yes_but', moved: [{ title: 'Tax' }, { title: 'B' }, { title: 'C' }] }).said).toBe('“Tax” and 2 more moved.');
    expect(describeSessionChange({ ok: true, verdict: 'yes', moved: [] })).toBeNull();
    expect(describeSessionChange({ ok: false, moved: [{ title: 'Tax' }] })).toBeNull();
  });
});

describe('what Flow learned about how long work takes, in words (Phase 11)', () => {
  const value = (over = {}) => ({ scope: 'project', key: 'p1', name: 'Shed repairs', percent: 50, in_force: true, observed: 6, median_x100: 150, previous: 0, changed_at: new Date(2030, 0, 14, 12).getTime(), said: '…', ...over });

  it('a day is said whole, weekday first, on the plan\'s clock', () => {
    expect(longDay(new Date(2030, 0, 14, 12).getTime())).toBe('Monday 14 January');
    // 23:30 on Sunday in UTC is Monday morning in Tokyo.
    expect(longDay(Date.UTC(2030, 0, 13, 23, 30), 'Asia/Tokyo')).toBe('Monday 14 January');
    setWhenZone('Asia/Tokyo');
    expect(longDay(Date.UTC(2030, 0, 13, 23, 30))).toBe('Monday 14 January');
    setWhenZone(undefined);
  });

  it('one line per value: the group, more time before a date, since when; switched off, not used; not in force while on, nothing', () => {
    expect(describeLearned(value())).toBe('‘Shed repairs’ · 50% more time before a date · since Monday 14 January');
    // A kind of activity is not quoted (it is not a name).
    expect(describeLearned(value({ scope: 'context', key: 'admin', name: 'admin work', percent: 25 }))).toBe('admin work · 25% more time before a date · since Monday 14 January');
    // Review M2: switched on, a value not in force (an older server lists it) is not shown.
    expect(describeLearned(value({ in_force: false }))).toBeNull();
    expect(describeLearned(value({ in_force: false }), { enabled: false })).toBe('‘Shed repairs’ · 50% more time before a date · since Monday 14 January · not used: switched off');
    // No date stored: none said.
    expect(describeLearned(value({ changed_at: null }))).toBe('‘Shed repairs’ · 50% more time before a date');
    for (const [v, enabled] of [[value(), true], [value({ in_force: false }), false]]) expect(describeLearned(v, { enabled })).not.toMatch(/forgot|overdue|late|behind|still|only|again|yet|!/i);
  });
});

describe('what Flow knows from sensors (a server from 12b on)', () => {
  /** The words Flow never says (server/src/nudge-words.js NEVER). */
  const NEVER = /\b(missed|failed|overdue|late|behind|again|still|yet|finally|only|forgot|don't forget|reminder|you should|you must|you need to|you have to|hurry|urgent|wasted|lazy|great job|well done)\b|!/i;
  const now = new Date(2030, 0, 7, 8, 0).getTime();
  const H = 60 * MIN;
  const reading = (over = {}) => ({
    key: 'bed.occupied', value: 'off', since: now - H, observed_at: now - H, expires_at: now + 11 * H, fresh: true, doubted: false,
    from: 'Kitchen display', said: 'Out of bed since 7:00 AM', ...over,
  });

  it('a reading believed: the server\'s sentence and where it came from', () => {
    expect(describeReading(reading(), now)).toBe('Out of bed since 7:00 AM · from ‘Kitchen display’');
    // Sent by the signed-in page itself: said plainly, not as a name.
    expect(describeReading(reading({ from: 'this page' }), now)).toBe('Out of bed since 7:00 AM · from this page');
    // A server that names no sender: the sentence alone.
    expect(describeReading(reading({ from: undefined }), now)).toBe('Out of bed since 7:00 AM');
  });

  it('a stale and a doubted reading say why Flow goes by nothing', () => {
    const stale = reading({ observed_at: now - 13 * H, expires_at: now - H, fresh: false });
    expect(describeReading(stale, now)).toBe('Out of bed since 7:00 AM · from ‘Kitchen display’ · not heard for 13 hours, so Flow goes by nothing');
    expect(describeReading(reading({ observed_at: now - 90 * MIN, fresh: false }), now)).toMatch(/not heard for 1 hour, so/);
    // No time to count from: said without one.
    expect(describeReading(reading({ observed_at: null, fresh: false }), now)).toMatch(/· not heard lately, so Flow goes by nothing$/);
    // Doubted is said over stale: the owner's word is why.
    expect(describeReading(reading({ doubted: true, fresh: false }), now))
      .toBe('Out of bed since 7:00 AM · from ‘Kitchen display’ · you said this is wrong; Flow goes by nothing until it changes');
    for (const r of [reading(), stale, reading({ doubted: true, fresh: false })]) expect(describeReading(r, now)).not.toMatch(NEVER);
  });

  it('a reading that arrived long after its sensor changed says so (late_minutes, a server from 14a on)', () => {
    const late = reading({ late_minutes: 25 });
    expect(describeReading(late, now)).toBe('Out of bed since 7:00 AM · from ‘Kitchen display’ · arrived 25 minutes after its sensor changed, so it starts no day');
    // Without the field, or from an older server, the line is what it was.
    expect(describeReading(reading({ late_minutes: undefined }), now)).toBe('Out of bed since 7:00 AM · from ‘Kitchen display’');
    expect(describeReading(reading({ late_minutes: null }), now)).toBe('Out of bed since 7:00 AM · from ‘Kitchen display’');
    expect(describeReading(reading({ late_minutes: 'soon' }), now)).toBe('Out of bed since 7:00 AM · from ‘Kitchen display’');
    // What the owner said, or a sensor not heard, says more than when it arrived: said alone.
    expect(describeReading(reading({ late_minutes: 25, doubted: true }), now)).toMatch(/you said this is wrong; Flow goes by nothing until it changes$/);
    expect(describeReading(reading({ late_minutes: 25, observed_at: null, fresh: false }), now)).toMatch(/not heard lately, so Flow goes by nothing$/);
    // The words are held to the list Flow never says ("late" is on it and is not used).
    expect(describeReading(late, now)).not.toMatch(NEVER);
  });

  it('a reading with no sentence is not shown (a newer server\'s row this page cannot say)', () => {
    expect(describeReading(reading({ said: undefined }), now)).toBeNull();
    expect(describeReading(null, now)).toBeNull();
  });

  it('the quiet line of a day two devices started', () => {
    setWhenZone(undefined);
    const at = new Date(2030, 0, 7, 7, 42).getTime();
    expect(describeSignalsStart(at, now)).toBe(`Day started at ${fmtTime(at)}, from two signals`);
    expect(describeSignalsStart(at, now)).not.toMatch(NEVER);
  });
});
