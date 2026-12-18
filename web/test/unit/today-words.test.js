// The words of Today (a server from P5 on): each built from the fields the server sent; what this
// UI does not know says nothing. Dates are local, so these pass in any time zone.
import { describe, it, expect } from 'vitest';
import {
  MIN, fmtTime, fmtWhen, setWhenZone, freeCountsDown, fmtMinutes, timeLeft, describeReason, describeWhy, describeAction, describeCurrent, describeUnknown,
  describeBoundary, describeFreedom, describeCaution, describeCommitment, describeOpen, todayOf, todayValidUntil, describeObligation, describeOverload, describeCheck, CHECK_CHANGES_NOTHING, isTentative, describeBlockWhy,
  describeReset, describeTaken, activeMinutes, describeSession, describeSessionEnded, describeRefusal, costsAHardDate,
  describeUpkeep, homeLine, describeItem, describeWeek, NOTHING_THIS_WEEK, navigateHref,
} from '../../src/utils.js';

const H = 60 * MIN;
const NOW = new Date(2030, 0, 7, 14, 0).getTime(); // Monday 14:00, local
const at = (day, h, m = 0) => new Date(2030, 0, 7 + day, h, m).getTime();
/** Every term the server may give a recommendation (server/src/next-action.js TERMS), each with its fields. */
const TERMS = {
  event_now: { end_ts: at(0, 15) }, leave_by: { at: at(0, 15), start_ts: at(0, 15, 30) }, break_due: { end_ts: at(0, 15) }, sleep: { end_ts: at(1, 7, 30) },
  at_risk: { short_minutes: 90 }, past_recommended_start: { at: at(0, 13) }, deadline: { deadline_ts: at(4, 12), deadline_kind: 'hard' },
  planned_now: { start_ts: at(0, 13), end_ts: at(0, 15) }, planned_next: { start_ts: at(0, 16) }, in_progress: {}, asap: {},
  continues_project: { project_id: 'p1' }, fits_before: { at: at(0, 16) }, time_is_yours: { until: at(0, 18, 30) }, work_hours: { end_ts: at(0, 17) }, nothing_fits: {},
  in_session: { until: at(0, 16) }, paused: { since: at(0, 13, 30) }, easy_now: {},
};

describe('the words of Today', () => {
  it('times are said by the clock today, by the weekday this week, by the date beyond', () => {
    expect(fmtWhen(at(0, 15), NOW)).toBe(fmtTime(at(0, 15)));
    expect(fmtWhen(at(4, 12), NOW)).toBe(`Fri ${fmtTime(at(4, 12))}`);
    expect(fmtWhen(at(10, 9), NOW)).toBe(`Jan 17 ${fmtTime(at(10, 9))}`);
    expect([fmtMinutes(75), fmtMinutes(45), fmtMinutes(120)]).toEqual(['1 h 15 min', '45 min', '2 h']);
    expect(timeLeft(NOW + 75 * MIN, NOW)).toBe('1 h 15 min left');
    expect(timeLeft(NOW + 30 * 1000, NOW)).toBe('1 min left');
    expect(timeLeft(NOW, NOW)).toBeNull();
  });

  it('times are said on the clock of the zone the server plans in, when it says which', () => {
    const zoned = Date.UTC(2030, 0, 7, 14); // 23:00 on Monday in Tokyo
    const later = zoned + 2 * H; // 01:00 on Tuesday there
    const tokyo = (ts, opts) => new Date(ts).toLocaleString([], { timeZone: 'Asia/Tokyo', ...opts });
    const time = (ts) => tokyo(ts, { hour: 'numeric', minute: '2-digit' });
    expect(fmtWhen(later, zoned, 'Asia/Tokyo')).toBe(`${tokyo(later, { weekday: 'short' })} ${time(later)}`);
    expect(fmtWhen(zoned + 30 * MIN, zoned, 'Asia/Tokyo')).toBe(time(zoned + 30 * MIN));
    expect(fmtTime(later, 'Asia/Tokyo')).toBe(time(later));
    setWhenZone('Asia/Tokyo');
    expect(fmtWhen(later, zoned)).toBe(`${tokyo(later, { weekday: 'short' })} ${time(later)}`);
    setWhenZone('Not/AZone');
    expect(fmtWhen(at(0, 15), NOW)).toBe(fmtTime(at(0, 15)));
    setWhenZone('Asia/Tokyo');
    setWhenZone(undefined);
    expect(fmtWhen(at(0, 15), NOW)).toBe(fmtTime(at(0, 15)));
  });

  it('a soft date that slips is said gently, by how much later than meant; never "0 min short"', () => {
    const soft = { term: 'deadline', deadline_ts: at(4, 12), deadline_kind: 'soft' };
    expect(describeWhy([{ term: 'at_risk', short_minutes: 30 }, soft], NOW)).toBe(`It will be later than you meant, by 30 min; you meant to finish it by Fri ${fmtTime(at(4, 12))}.`);
    expect(describeReason({ term: 'at_risk', short_minutes: 30, deadline_kind: 'soft' }, NOW)).toBe('It will be later than you meant, by 30 min.');
    expect(describeReason({ term: 'at_risk', short_minutes: 90, deadline_kind: 'hard' }, NOW)).toBe('It is 1 h 30 min short of its date.');
    expect(describeReason({ term: 'at_risk' }, NOW)).toBe('It is short of time for its date.');
    expect(describeWhy([{ term: 'at_risk', short_minutes: 0 }, soft], NOW)).toBe(`It will be later than you meant; you meant to finish it by Fri ${fmtTime(at(4, 12))}.`);
  });

  it('each reason has its words, and an unknown one is skipped', () => {
    for (const [term, fields] of Object.entries(TERMS)) {
      const words = describeReason({ term, ...fields }, NOW);
      expect(words, term).toMatch(/^[A-Z].*\.$/);
      expect(words, term).not.toMatch(/%|undefined|NaN|null/);
    }
    expect(describeReason({ term: 'deadline', deadline_ts: at(4, 12), deadline_kind: 'hard' }, NOW)).toBe(`It must be done by Fri ${fmtTime(at(4, 12))}.`);
    // A soft date is said more gently than a hard one.
    expect(describeReason({ term: 'deadline', deadline_ts: at(4, 12), deadline_kind: 'soft' }, NOW)).toBe(`You meant to finish it by Fri ${fmtTime(at(4, 12))}.`);
    expect(describeReason({ term: 'leave_by', at: NOW, start_ts: at(0, 15) }, NOW)).toBe('Leave now.');
    expect(describeReason({ term: 'time_is_yours', until: null }, NOW)).toBe('Nothing needs you for the rest of the day.');
    expect(describeReason({ term: 'a_newer_term' }, NOW)).toBeNull();
    expect(describeWhy([{ term: 'a_newer_term' }, { term: 'at_risk', short_minutes: 90 }, { term: 'asap' }], NOW))
      .toBe('It is 1 h 30 min short of its date; it is marked as soon as possible.');
    expect(describeWhy([{ term: 'a_newer_term' }], NOW)).toBeNull();
    expect(describeWhy(undefined, NOW)).toBeNull();
  });

  it('each kind of recommendation has its sentence; an unknown kind has none', () => {
    const task = { kind: 'task', task_id: 't1', title: 'Write report', until: at(0, 15), reason: [{ term: 'past_recommended_start', at: at(0, 13) }, { term: 'deadline', deadline_ts: at(4, 12), deadline_kind: 'hard' }] };
    expect(describeAction(task, NOW)).toEqual({ line: 'Write report', why: `It should have been started by ${fmtTime(at(0, 13))}; it must be done by Fri ${fmtTime(at(4, 12))}.` });
    expect(describeAction({ kind: 'event', title: 'Dentist', until: at(0, 15), reason: [{ term: 'event_now', end_ts: at(0, 15) }] }, NOW)).toEqual({ line: `Dentist until ${fmtTime(at(0, 15))}`, why: null });
    expect(describeAction({ kind: 'prepare', title: 'Dentist', until: at(0, 15), reason: [{ term: 'leave_by', at: at(0, 14, 45), start_ts: at(0, 15) }] }, NOW))
      .toEqual({ line: 'Get ready for “Dentist”', why: `Leave by ${fmtTime(at(0, 14, 45))}.` });
    expect(describeAction({ kind: 'prepare', title: null, until: at(0, 15), reason: [{ term: 'leave_by', at: NOW, start_ts: at(0, 15) }] }, NOW)).toEqual({ line: 'Time to leave', why: 'Leave now.' });
    expect(describeAction({ kind: 'rest', title: null, until: at(0, 15), reason: [{ term: 'break_due', end_ts: at(0, 15) }] }, NOW)).toEqual({ line: `Take a break until ${fmtTime(at(0, 15))}`, why: null });
    expect(describeAction({ kind: 'rest', title: null, until: null, reason: [{ term: 'break_due', end_ts: at(0, 15) }] }, NOW).line).toBe('Take a break');
    expect(describeAction({ kind: 'rest', title: null, until: at(1, 7, 30), reason: [{ term: 'sleep', end_ts: at(1, 7, 30) }] }, NOW))
      .toEqual({ line: 'Rest: it is the night', why: `Nothing is planned until Tue ${fmtTime(at(1, 7, 30))}.` });
    expect(describeAction({ kind: 'free', title: null, until: at(0, 18, 30), reason: [{ term: 'time_is_yours', until: at(0, 18, 30) }] }, NOW))
      .toEqual({ line: `This time is yours until ${fmtTime(at(0, 18, 30))}.`, why: null });
    expect(describeAction({ kind: 'free', title: null, until: null, reason: [{ term: 'time_is_yours', until: null }, { term: 'nothing_fits' }] }, NOW))
      .toEqual({ line: 'This time is yours for the rest of the day.', why: 'Nothing planned fits before then.' });
    // In working hours with nothing planned it is never "free".
    expect(describeAction({ kind: 'idle', title: null, until: at(0, 17), reason: [{ term: 'work_hours', end_ts: at(0, 17) }] }, NOW))
      .toEqual({ line: `Working hours until ${fmtTime(at(0, 17))}. Nothing is planned.`, why: null });
    // A block of the plan coming before the window ends is what is next: named, with its time.
    expect(describeAction({ kind: 'idle', title: null, until: at(0, 11), reason: [{ term: 'work_hours', end_ts: at(0, 17) }, { term: 'planned_next', start_ts: at(0, 11), task_id: 'r', title: 'Review' }] }, NOW))
      .toEqual({ line: `Working hours. Nothing until “Review” at ${fmtTime(at(0, 11))}.`, why: null });
    expect(describeAction({ kind: 'idle', title: null, until: at(0, 16), reason: [{ term: 'nothing_fits' }] }, NOW).line).toBe(`Something is due, but nothing fits before ${fmtTime(at(0, 16))}.`);
    expect(describeAction({ kind: 'idle', title: null, until: null, reason: [{ term: 'nothing_fits' }] }, NOW).line).toBe('Something is due, but nothing fits now.');
    expect(describeAction({ kind: 'a_newer_kind', title: 'x', until: null, reason: [] }, NOW)).toBeNull();
    expect(describeAction(null, NOW)).toBeNull();
  });

  it('what covers now, and nothing for what this UI does not know', () => {
    const c = (kind, title = null) => ({ kind, title, start_ts: at(0, 13), end_ts: at(0, 15) });
    expect(describeCurrent(c('task', 'Write report'), NOW)).toBe(`Write report, until ${fmtTime(at(0, 15))}`);
    expect(describeCurrent(c('break'), NOW)).toBe(`Break until ${fmtTime(at(0, 15))}`);
    expect(describeCurrent(c('event', 'Dentist'), NOW)).toBe(`Dentist until ${fmtTime(at(0, 15))}`);
    expect(describeCurrent(c('travel', 'Dentist'), NOW)).toBe(`On the way to “Dentist” until ${fmtTime(at(0, 15))}`);
    expect(describeCurrent(c('travel'), NOW)).toBe(`On the way until ${fmtTime(at(0, 15))}`);
    expect(describeCurrent(c('a_newer_kind'), NOW)).toBeNull();
    expect(describeCurrent(null, NOW)).toBeNull();
  });

  it('each unknown has its words; one this UI does not know has none (the answer is still an estimate)', () => {
    expect(describeUnknown({ type: 'captures_pending', count: 1 })).toBe('1 thing you said is not sorted yet');
    expect(describeUnknown({ type: 'captures_pending', count: 2 })).toBe('2 things you said are not sorted yet');
    expect(describeUnknown({ type: 'inbox_open', count: 1 })).toBe('1 item in the inbox is open');
    expect(describeUnknown({ type: 'inbox_open', count: 3 })).toBe('3 items in the inbox are open');
    expect(describeUnknown({ type: 'calendar_failed', sources: ['Work'] })).toBe('the Work calendar could not be read');
    expect(describeUnknown({ type: 'calendar_failed', sources: ['Work', 'Family'] })).toBe('the Work, Family calendars could not be read');
    expect(describeUnknown({ type: 'plan_stale' })).toBe('the plan could not be brought up to date');
    expect(describeUnknown({ type: 'location_stale' })).toBeNull();
  });

  it('what ends free time, more gently for a soft date', () => {
    expect(describeBoundary({ kind: 'event', title: 'Dentist', leave: true })).toBe('then leave for “Dentist”');
    expect(describeBoundary({ kind: 'event', title: 'Dentist', leave: false })).toBe('then “Dentist” starts');
    expect(describeBoundary({ kind: 'pin', title: 'Gym' })).toBe('then “Gym”, which you pinned');
    expect(describeBoundary({ kind: 'obligation', title: 'Tax return', firm: true })).toBe('then start “Tax return” to be safe for its date');
    expect(describeBoundary({ kind: 'obligation', title: 'Paint', firm: false })).toBe('then start “Paint” to keep it on track');
    expect(describeBoundary({ kind: 'planned', title: 'Tax', firm: true })).toBe('then “Tax” is planned');
    expect(describeBoundary({ kind: 'work_hours' })).toBe('then work starts');
    expect(describeBoundary({ kind: 'sleep' })).toBe('then it is bedtime');
    expect(describeBoundary({ kind: 'a_newer_kind' })).toBeNull();
    expect(describeBoundary(null)).toBeNull();
  });

  it('free is said only when the server says so; working hours are never free', () => {
    const f = (fields) => describeFreedom({ caution: [], open_minutes_today: 0, flexible_minutes_today: 0, ...fields }, NOW);
    expect(f({ free: true, context: 'own_time', until: at(0, 18, 30), because: { kind: 'work_hours' } })).toEqual({ free: true, text: `Free until ${fmtTime(at(0, 18, 30))}` });
    expect(f({ free: true, context: 'own_time', until: null, because: null })).toEqual({ free: true, text: 'Free for the rest of today' });
    // Free past the end of today (day shape off: no bedtime) is the rest of today, with no countdown.
    expect(f({ free: true, context: 'own_time', until: at(1, 9), because: { kind: 'work_hours', at: at(1, 9) } })).toEqual({ free: true, text: 'Free for the rest of today' });
    expect(f({ free: true, context: 'own_time', until: at(1, 0, 30), because: { kind: 'sleep', at: at(1, 0, 30) } })).toEqual({ free: true, text: `Free until Tue ${fmtTime(at(1, 0, 30))}` });
    const free = (until, kind) => ({ free: true, until, because: { kind, at: until } });
    expect([free(at(0, 18), 'event'), free(at(1, 9), 'work_hours'), free(at(1, 0, 30), 'sleep'), free(null, null), { free: false, until: at(0, 18) }, null].map((x) => freeCountsDown(x, NOW)))
      .toEqual([true, false, true, false, false, false]);
    expect(f({ free: false, context: 'work_hours', until: null, because: { kind: 'work_hours', at: at(0, 17) } })).toEqual({ free: false, text: `Working hours until ${fmtTime(at(0, 17))}` });
    expect(f({ free: false, context: 'event', until: null, because: { kind: 'event', title: 'Dentist', at: at(0, 15) } }).text).toBe(`In “Dentist” until ${fmtTime(at(0, 15))}`);
    expect(f({ free: false, context: 'travel', until: null, because: { kind: 'travel', at: at(0, 15) } }).text).toBe(`On the way until ${fmtTime(at(0, 15))}`);
    expect(f({ free: false, context: 'sleep', until: null, because: { kind: 'sleep', at: at(1, 7, 30) } }).text).toBe(`Night until Tue ${fmtTime(at(1, 7, 30))}`);
    expect(f({ free: false, context: 'own_time', until: null, because: { kind: 'obligation', title: 'Report', at: at(0, 13) } }).text).toBe('Not free: “Report” should be started now');
    expect(f({ free: false, context: 'own_time', until: null, because: { kind: 'obligation', title: 'Report', at: at(0, 16) } }).text).toBe(`Not free: “Report” should be started by ${fmtTime(at(0, 16))}`);
    // A block of the plan running now is never free.
    expect(f({ free: false, context: 'own_time', until: null, because: { kind: 'block', id: 'p', title: 'Paint', at: at(0, 20), firm: false } }).text).toBe(`“Paint” is planned until ${fmtTime(at(0, 20))}`);
    expect(f({ free: false, context: 'a_newer_context', until: null, because: {} })).toBeNull();
    expect(f({ free: false, context: 'own_time', until: null })).toBeNull();
    expect(describeFreedom(null, NOW)).toBeNull();
  });

  it('a short deadline, the next commitment and the open time in words', () => {
    expect(describeCaution({ task_id: 't9', title: 'Report', short_minutes: 90, deadline_ts: at(4, 12) }, NOW)).toBe(`“Report” is 1 h 30 min short for Fri ${fmtTime(at(4, 12))}.`);
    expect(describeCommitment({ title: 'Dentist', start_ts: at(0, 16), leave_at: at(0, 15, 15) }, NOW)).toBe(`Dentist ${fmtTime(at(0, 16))} · leave by ${fmtTime(at(0, 15, 15))}`);
    expect(describeCommitment({ title: 'Call', start_ts: at(0, 16), leave_at: at(0, 16) }, NOW)).toBe(`Call ${fmtTime(at(0, 16))}`);
    expect(describeCommitment(null, NOW)).toBeNull();
    expect(describeOpen({ open_minutes_today: 135, flexible_minutes_today: 60 })).toBe('2 h 15 min open, 1 h planned for things that can move.');
    expect(describeOpen({ open_minutes_today: 135, flexible_minutes_today: 0 })).toBe('2 h 15 min open today.');
    expect(describeOpen({ open_minutes_today: 0, flexible_minutes_today: 45 })).toBe('45 min planned today for things that can move.');
    expect(describeOpen({ open_minutes_today: 0, flexible_minutes_today: 0 })).toBeNull();
    expect(describeOpen(undefined)).toBeNull();
  });

  it('the next commitment says a remembered way as last time, and only that (12a)', () => {
    const c = { title: 'Dentist', start_ts: at(0, 16), leave_at: at(0, 15, 20) };
    const plain = `Dentist ${fmtTime(at(0, 16))} · leave by ${fmtTime(at(0, 15, 20))}`;
    expect(describeCommitment({ ...c, way: { minutes: 40, from: 'place', label: 'Greenway Dental' } }, NOW, { places: true })).toBe(`${plain} (40 min, as last time)`);
    expect(describeCommitment({ ...c, way: { minutes: 40, from: 'place', label: 'Greenway Dental' } }, NOW)).toBe(plain);
    expect(describeCommitment({ ...c, way: { minutes: 40, from: 'own', label: null } }, NOW, { places: true })).toBe(plain);
    // No time to leave (none needed, or the way back alone): nothing is said of a way.
    expect(describeCommitment({ ...c, leave_at: at(0, 16), way: { minutes: 0, from: 'place', label: 'Greenway Dental' } }, NOW, { places: true })).toBe(`Dentist ${fmtTime(at(0, 16))}`);
    expect(describeCommitment(c, NOW, { places: true })).toBe(plain);
  });

  it('Navigate searches the location as written, encoded (12a)', () => {
    const table = [
      ['Greenway Dental, 4 Mill Lane, Anytown', 'geo:0,0?q=Greenway%20Dental%2C%204%20Mill%20Lane%2C%20Anytown'],
      ['Harbour Offices, Room 2', 'geo:0,0?q=Harbour%20Offices%2C%20Room%202'],
      ['Smith & Sons', 'geo:0,0?q=Smith%20%26%20Sons'],
      ['Café Zürich #3?', 'geo:0,0?q=Caf%C3%A9%20Z%C3%BCrich%20%233%3F'],
      ['東京駅', 'geo:0,0?q=%E6%9D%B1%E4%BA%AC%E9%A7%85'],
    ];
    for (const [text, href] of table) expect(navigateHref(text)).toBe(href);
  });

  it('an answer of GET /today is recognised, and holds until its first change', () => {
    const today = { next_action: { until: NOW + 2 * H }, freedom: { until: NOW + 3 * H }, next_transition: { at: NOW + H }, firm_until: NOW + 2 * H };
    expect(todayOf(today)).toBe(today);
    expect([todayOf(null), todayOf({ error: 'not found' }), todayOf({ next_action: {} })]).toEqual([null, null, null]);
    expect(todayValidUntil(today)).toBe(NOW + H);
    expect(todayValidUntil({ next_action: { until: null }, freedom: { until: null }, next_transition: null, firm_until: NOW + 2 * H })).toBe(NOW + 2 * H);
    expect(todayValidUntil({ next_action: {}, freedom: {} })).toBe(Infinity);
    // The next planned block ends the answer too (a server that sends next_block).
    expect(todayValidUntil({ ...today, next_block: { start_ts: NOW + 30 * 60 * 1000 } })).toBe(NOW + 30 * 60 * 1000);
  });
});

describe('the words of deadlines and of a check', () => {
  const ob = (over) => ({ id: 't1', title: 'Report', deadline_ts: at(4, 12), deadline_kind: 'hard', planned_start: null, short_minutes: 0, ...over });
  const fri = `Fri ${fmtTime(at(4, 12))}`;

  it('each state of an obligation in words, a soft date more gently', () => {
    expect(describeObligation(ob({ state: 'protected', planned_start: at(1, 9) }), NOW)).toBe(`“Report” — must be done by ${fri} · planned from Tue ${fmtTime(at(1, 9))}`);
    expect(describeObligation(ob({ state: 'protected' }), NOW)).toBe(`“Report” — must be done by ${fri}`);
    expect(describeObligation(ob({ state: 'due_to_start' }), NOW)).toBe(`“Report” — must be done by ${fri} · start now`);
    expect(describeObligation(ob({ state: 'due_to_start', estimated: true }), NOW)).toBe(`“Report” — must be done by ${fri} · about time to start`);
    expect(describeObligation(ob({ state: 'at_risk', short_minutes: 90 }), NOW)).toBe(`“Report” — must be done by ${fri} · 1 h 30 min short`);
    expect(describeObligation(ob({ state: 'at_risk', short_minutes: 90, deadline_kind: 'soft' }), NOW)).toBe(`“Report” — meant for ${fri} · later than you meant, by 1 h 30 min`);
    expect(describeObligation(ob({ state: 'behind', short_minutes: 30 }), NOW)).toBe(`“Report” — must be done by ${fri} · no longer fits, 30 min short`);
    expect(describeObligation(ob({ state: 'behind', short_minutes: 30, deadline_kind: 'soft' }), NOW)).toBe(`“Report” — meant for ${fri} · later than you meant, by 30 min`);
    expect(describeObligation(ob({ state: 'later', deadline_ts: at(40, 12) }), NOW)).toMatch(/^“Report” — must be done by Feb 16 .* · after the plan's horizon$/);
    expect(describeObligation(ob({ state: 'protected', deadline_ts: null, deadline_kind: null }), NOW)).toBe('“Report” — as soon as possible');
    // Never "0 min short": without a number, the words say where it stands without one.
    expect(describeObligation(ob({ state: 'behind', short_minutes: undefined }), NOW)).toBe(`“Report” — must be done by ${fri} · no longer fits`);
    expect(describeObligation(ob({ state: 'at_risk', short_minutes: 0 }), NOW)).toBe(`“Report” — must be done by ${fri} · short of time`);
    expect(describeObligation(ob({ state: 'behind', short_minutes: undefined, deadline_kind: 'soft' }), NOW)).toBe(`“Report” — meant for ${fri} · later than you meant`);
    expect(describeObligation(ob({ state: 'a_newer_state' }), NOW)).toBeNull();
  });

  it('overload in a sentence or two, nothing when nothing is over', () => {
    const area = (needed, available) => ({ needed_minutes: needed, available_minutes: available });
    expect(describeOverload(null)).toBeNull();
    expect(describeOverload({ work: area(720, 480), personal: area(60, 600), at_risk: 0, unplanned_minutes: 0 }))
      .toBe('More is asked than there is time for: work needs 12 h and 8 h are free.');
    expect(describeOverload({ work: area(720, 480), personal: area(120, 1), at_risk: 2, unplanned_minutes: 90 }))
      .toBe('More is asked than there is time for: work needs 12 h and 8 h are free; personal things need 2 h and 1 min is free. 2 deadlines cannot be met as planned. 1 h 30 min of work has no room yet.');
    expect(describeOverload({ work: area(60, 600), personal: area(60, 600), at_risk: 1, unplanned_minutes: 0 })).toBe('One deadline cannot be met as planned.');
    expect(describeOverload({ work: area(60, 600), personal: null, at_risk: 0, unplanned_minutes: 0 })).toBeNull();
  });

  it('a check says what would happen, and always that nothing was changed or reserved', () => {
    const base = { ok: true, span: { from: NOW, to: NOW + H, name: null }, moved: [], moved_count: 0, late: [], unplanned_minutes: 0, pinned_inside: [], largest: null, status: 'confirmed', unknowns: [], caution: [] };
    const late = (kind, short = 90) => ({ task_id: 't1', title: 'Report', deadline_ts: at(4, 12), deadline_kind: kind, short_minutes: short });
    expect(describeCheck({ ...base, verdict: 'yes' }, NOW)).toEqual({ verdict: 'Yes. Nothing would be late.', lines: [CHECK_CHANGES_NOTHING] });
    expect(CHECK_CHANGES_NOTHING).toBe('Nothing has been changed or reserved.');
    expect(describeCheck({ ...base, verdict: 'yes', moved: [{ later_day: false }], moved_count: 1 }, NOW).lines[0]).toBe('1 thing planned then would move.');
    expect(describeCheck({ ...base, verdict: 'yes', moved: [{ later_day: true }], moved_count: 7 }, NOW).lines[0]).toBe('7 things planned then would move, some to another day.');
    expect(describeCheck({ ...base, verdict: 'yes_but', late: [late('soft', 30)], unplanned_minutes: 60 }, NOW)).toEqual({
      verdict: 'Yes, but not everything stays on time.',
      lines: [`“Report” would be later than you meant (${fri}), by 30 min.`, '1 h of planned work would find no room.', CHECK_CHANGES_NOTHING],
    });
    expect(describeCheck({ ...base, verdict: 'no', late: [late('hard'), late('soft', 15)], largest: { from: NOW, to: NOW + 45 * MIN, minutes: 45 } }, NOW)).toEqual({
      verdict: `No: “Report” must be done by ${fri} and would be 1 h 30 min short.`,
      lines: [`You could take 45 min, until ${fmtTime(NOW + 45 * MIN)}.`, `Also: “Report” would be later than you meant (${fri}), by 15 min.`, CHECK_CHANGES_NOTHING],
    });
    expect(describeCheck({ ...base, verdict: 'no', late: [late('hard')], largest: { from: NOW, to: NOW + 45 * MIN, minutes: 45, exact: true } }, NOW).lines[0]).toBe(`You could take at most 45 min, until ${fmtTime(NOW + 45 * MIN)}.`);
    const no = describeCheck({
      ...base, verdict: 'no', late: [late('hard')], status: 'estimated',
      pinned_inside: [{ block_id: 'b7', task_id: 't7', title: 'Call', start_ts: at(0, 14, 30), end_ts: at(0, 15) }],
      caution: [{ task_id: 't9', title: 'Tax', short_minutes: 30, deadline_ts: at(4, 12) }],
    }, NOW);
    expect(no.lines).toEqual([
      'Not even 15 minutes is free of that.', `“Call” is pinned at ${fmtTime(at(0, 14, 30))} and stays.`, `⚠ “Tax” is 30 min short for ${fri}.`,
      'This is an estimate: Flow is missing something.', CHECK_CHANGES_NOTHING,
    ]);
    expect(describeCheck({ ...base, verdict: 'yes', pinned_inside: undefined, caution: undefined }, NOW).lines).toEqual([CHECK_CHANGES_NOTHING]);
  });

  it('tonight is answered in one sentence that names it and its hours', () => {
    const base = { ok: true, span: { from: at(0, 18), to: at(0, 23), name: 'tonight' }, moved: [], moved_count: 0, late: [], unplanned_minutes: 0, pinned_inside: [], largest: null, status: 'confirmed', unknowns: [], caution: [] };
    const hours = `${fmtTime(at(0, 18))}–${fmtTime(at(0, 23))}`;
    const late = (kind) => ({ task_id: 't1', title: 'Report', deadline_ts: at(4, 12), deadline_kind: kind, short_minutes: 90 });
    expect(describeCheck({ ...base, verdict: 'yes' }, NOW).verdict).toBe(`Yes, you can take tonight off (${hours}): nothing would be late.`);
    expect(describeCheck({ ...base, verdict: 'yes_but', late: [late('soft')] }, NOW).verdict).toBe(`Yes, you can take tonight off (${hours}), but not everything stays on time.`);
    expect(describeCheck({ ...base, verdict: 'no', late: [late('hard')] }, NOW).verdict).toBe(`No, not tonight (${hours}): “Report” must be done by ${fri} and would be 1 h 30 min short.`);
    expect(describeCheck({ ...base, verdict: 'yes', span: { ...base.span, name: null } }, NOW).verdict).toBe('Yes. Nothing would be late.');
  });
});

describe('the words of a block', () => {
  it('a block may still move past firm_until, unless pinned or owed by a hard date; without Today never', () => {
    const block = { start_ts: NOW + 3 * H, locked: 0 };
    expect(isTentative(block, { deadline_ts: null }, NOW + 2 * H)).toBe(true);
    expect(isTentative({ ...block, start_ts: NOW + H }, {}, NOW + 2 * H)).toBe(false);
    expect(isTentative({ ...block, locked: 1 }, {}, NOW + 2 * H)).toBe(false);
    expect(isTentative(block, { deadline_ts: at(4, 12), deadline_kind: 'hard' }, NOW + 2 * H)).toBe(false);
    expect(isTentative(block, { deadline_ts: at(4, 12), deadline_kind: 'soft' }, NOW + 2 * H)).toBe(true);
    expect(isTentative(block, undefined, NOW + 2 * H)).toBe(true);
    expect(isTentative(block, {}, null)).toBe(false);
  });

  it('each reason for a block has its words; what this UI does not know is skipped', () => {
    const taskMap = { t2: { title: 'Expenses' } };
    const one = (r) => describeBlockWhy([r], NOW, taskMap);
    expect(one({ term: 'pinned' })).toBe('Why here: you put it here.');
    expect(one({ term: 'in_progress' })).toBe('Why here: it is under way.');
    expect(one({ term: 'deadline_first', deadline_ts: at(4, 12) })).toBe(`Why here: it must be done by Fri ${fmtTime(at(4, 12))}, so it goes first.`);
    expect(one({ term: 'relaxed', rule: 'recovery' })).toBe('Why here: a break next to it was shortened for a deadline.');
    expect(one({ term: 'relaxed', rule: 'transitions' })).toBe('Why here: switching time next to it was dropped for a deadline.');
    expect(one({ term: 'relaxed', rule: 'utilisation' })).toBe('Why here: it uses time Flow would have kept free, for a deadline.');
    expect(one({ term: 'relaxed', rule: 'a_newer_rule' })).toBeNull();
    expect(one({ term: 'earliest_start' })).toBe('Why here: it is the earliest you said it may start.');
    expect(one({ term: 'kept', since: at(-1, 9) })).toBe(`Why here: it has stood here since Sun ${fmtTime(at(-1, 9))}.`);
    expect(one({ term: 'order', by: 'in_progress', task_id: 't2' })).toBe('Why here: it was started and “Expenses” was not, which could also use this time.');
    expect(one({ term: 'order', by: 'asap', task_id: 't2' })).toBe('Why here: it is marked as soon as possible and “Expenses” is not, which could also use this time.');
    expect(one({ term: 'order', by: 'deadline', task_id: 't2' })).toBe('Why here: its date comes before that of “Expenses”, which could also use this time.');
    expect(one({ term: 'order', by: 'priority', task_id: 'gone' })).toBe('Why here: it matters more than another task, which could also use this time.');
    expect(one({ term: 'order', by: 'age', task_id: 't2' })).toBe('Why here: it was added before “Expenses”, which could also use this time.');
    expect(one({ term: 'order', by: 'a_newer_field', task_id: 't2' })).toBeNull();
    expect(one({ term: 'first_free' })).toBe('Why here: it is the first free time in your hours.');
    expect(one({ term: 'placed' })).toBe('Why here: the plan fitted it around what it placed first.');
    expect(one({ term: 'tentative' })).toBe('Why here: it may still move: only the next two hours are fixed.');
    expect(one({ term: 'a_newer_term' })).toBeNull();
    expect(describeBlockWhy()).toBeNull();
  });
});

// ---------- Reset My Day and taking time off (a server from 6a on, docs/API.md §4c.4, §4c.5) ----------
/** Words that count what was not done, or blame: never in what Flow says (R-27-03). */
const PENALTY = /missed|failed|overdue|late again|not done|didn.t|behind|should have/i;

describe('the words of acting on the day', () => {
  const reset = (over = {}) => ({
    ok: true, day: '2030-01-07', changed: true, schedule: { blocks: [] }, moved: [], moved_count: 0, later_minutes: 0,
    kept: { events: 1, pins: 1 }, short: [], journal: { id: 'j1', summary: 'Planned the rest of today again from 2 PM', undoable: true }, ...over,
  });
  const move = (title, later) => ({ task_id: title, title, minutes: 60, to_ts: later ? at(1, 9) : at(0, 16), later_day: later });

  it('a reset in words: what moved, nothing moved, something short', () => {
    expect(describeReset(reset({ changed: false }), NOW)).toEqual({ said: 'Nothing needed to move.', cautions: [] });
    expect(describeReset(reset({ moved: [move('A', true), move('B', true)], moved_count: 2, later_minutes: 120 }), NOW).said)
      .toBe('Planned the rest of today again. 2 things moved to another day.');
    expect(describeReset(reset({ moved: [move('A', false)], moved_count: 1 }), NOW).said).toBe('Planned the rest of today again. 1 thing moved within today.');
    expect(describeReset(reset({ moved: [move('A', true), move('B', false)], moved_count: 7 }), NOW).said)
      .toBe('Planned the rest of today again. 7 things moved, some to another day.');
    expect(describeReset(reset(), NOW).said).toBe('Planned the rest of today again.');
    // A hard date the new plan cannot meet: the caution line Today already has.
    const short = [{ task_id: 't', title: 'Tax return', deadline_ts: at(4, 12), short_minutes: 60 }];
    expect(describeReset(reset({ short, moved: [move('A', true)], moved_count: 1 }), NOW).cautions).toEqual([`“Tax return” is 1 h short for Fri ${fmtTime(at(4, 12))}.`]);
    // A newer server's fields are ignored; an older reply without lists says only what it can.
    expect(describeReset({ ok: true, changed: true, extra: 1 }, NOW)).toEqual({ said: 'Planned the rest of today again.', cautions: [] });
  });

  const taken = (over = {}) => ({
    ok: true, verdict: 'yes', event: { id: 'e9', title: 'Time off', start_ts: at(0, 18), end_ts: at(0, 23) }, moved: [], moved_count: 0, late: [],
    unplanned_minutes: 0, pinned_inside: [], schedule: { blocks: [] }, journal: { id: 'j2', summary: 'Time off 6 PM–11 PM', undoable: true }, ...over,
  });
  const span = `${fmtTime(at(0, 18))}–${fmtTime(at(0, 23))}`;

  it('time taken in words: it is held, and what it cost is said', () => {
    expect(describeTaken(taken(), NOW)).toEqual({ verdict: `Taken. “Time off” is on your calendar, ${span}.`, lines: [] });
    const cost = describeTaken(taken({
      verdict: 'yes_but', moved: [move('Expenses', true)], moved_count: 1, unplanned_minutes: 30,
      late: [{ task_id: 't', title: 'Tax', deadline_ts: at(4, 12), deadline_kind: 'soft', short_minutes: 60 }],
      pinned_inside: [{ block_id: 'b', task_id: 'c', title: 'Call', start_ts: at(0, 19), end_ts: at(0, 19, 30) }],
    }), NOW);
    expect(cost.verdict).toBe(`Taken. “Time off” is on your calendar, ${span}.`);
    expect(cost.lines).toEqual([
      `“Tax” will be later than you meant (Fri ${fmtTime(at(4, 12))}), by 1 h.`,
      '30 min of planned work found no room.',
      '1 thing planned then moved, to another day.',
      `“Call” is pinned at ${fmtTime(at(0, 19))} and stays.`,
    ]);
    const anyway = describeTaken(taken({ verdict: 'no', forced: true, moved_count: 2, moved: [move('A', false), move('B', true)], late: [{ task_id: 't', title: 'Report', deadline_ts: at(4, 12), deadline_kind: 'hard', short_minutes: 90 }] }), NOW);
    expect(anyway.verdict).toBe(`Taken anyway. “Time off” is on your calendar, ${span}.`);
    expect(anyway.lines).toEqual([`“Report” must be done by Fri ${fmtTime(at(4, 12))} and is now 1 h 30 min short.`, '2 things planned then moved, some to another day.']);
    expect(describeTaken(taken({ moved_count: 1, moved: [move('A', false)] }), NOW).lines).toEqual(['1 thing planned then moved.']);
    // Already held: nothing was written, and it says so.
    expect(describeTaken({ ok: true, already: true, event: taken().event }, NOW)).toEqual({ verdict: `That time is already yours: “Time off”, ${span}.`, lines: [] });
  });

  it('no wording counts what was not done', () => {
    const said = [
      describeReset(reset({ changed: false }), NOW), describeReset(reset({ moved: [move('A', true)], moved_count: 3, short: [{ title: 'T', deadline_ts: at(1, 9), short_minutes: 30 }] }), NOW),
      describeTaken(taken({ verdict: 'no', forced: true, late: [{ title: 'R', deadline_ts: at(1, 9), deadline_kind: 'hard', short_minutes: 30 }], unplanned_minutes: 15 }), NOW),
    ].flatMap((w) => Object.values(w).flat());
    for (const words of said) expect(words).not.toMatch(PENALTY);
  });
});

describe('the words of a focus session (a server from 6b on)', () => {
  const session = (over = {}) => ({
    id: 's1', task_id: 't1', title: 'Write report', state: 'running', pause_kind: null, ended_how: null, started_at: at(0, 13), planned_end: at(0, 16),
    until: at(0, 16), paused_at: null, ended_at: null, active_minutes: 72, extended_minutes: 0, continued_minutes: 0, planned: true, step_minutes: 30, held: true, rest_until: null, ...over,
  });

  it('a session in words: running, paused, held or not, and a state this UI does not know', () => {
    expect(describeSession(session(), NOW, NOW)).toEqual({ state: 'running', line: `Write report · 1 h 12 min · until ${fmtTime(at(0, 16))}` });
    expect(describeSession(session({ active_minutes: 0 }), NOW, NOW).line).toBe(`Write report · just started · until ${fmtTime(at(0, 16))}`);
    const paused = session({ state: 'paused', pause_kind: 'pause', paused_at: at(0, 13, 30) });
    expect(describeSession(paused, NOW, NOW)).toEqual({ state: 'paused', line: `Write report · paused since ${fmtTime(at(0, 13, 30))} · held until ${fmtTime(at(0, 16))}` });
    const released = session({ state: 'paused', pause_kind: 'interruption', paused_at: at(0, 13, 30), held: false, until: null });
    expect(describeSession(released, NOW, NOW).line).toBe(`Write report · paused since ${fmtTime(at(0, 13, 30))}`);
    expect(describeSession(session({ state: 'resting' }), NOW, NOW)).toEqual({ state: null, line: 'Write report' });
    expect(describeSession(null, NOW, NOW)).toBeNull();
  });

  it('the time run counts up by the clock while running, and not while paused', () => {
    expect(activeMinutes(session(), NOW + 5 * MIN + 30 * 1000, NOW)).toBe(77);
    expect(activeMinutes(session({ state: 'paused', pause_kind: 'pause', paused_at: NOW }), NOW + 5 * MIN, NOW)).toBe(72);
    expect(activeMinutes(session(), NOW - MIN, NOW)).toBe(72);
  });

  it('a session ended by the clock in words; an ending this UI does not know names only the task', () => {
    expect(describeSessionEnded(session({ state: 'ended', ended_how: 'lapsed', ended_at: at(0, 16) }), NOW)).toBe(`“Write report” ended at ${fmtTime(at(0, 16))}.`);
    expect(describeSessionEnded(session({ state: 'ended', ended_how: 'evaporated', ended_at: at(0, 16) }), NOW)).toBe('“Write report” ended.');
    expect(describeSessionEnded(null, NOW)).toBeNull();
  });

  it('a refused extension names the date or the stop, and what fits', () => {
    const late = [{ task_id: 't2', title: 'Tax return', deadline_ts: at(4, 12), deadline_kind: 'hard', short_minutes: 30 }];
    expect(describeRefusal({ ok: false, stop: null, late, largest: { minutes: 15 } }, NOW))
      .toEqual({ said: `Not now: “Tax return” would miss Fri ${fmtTime(at(4, 12))} by 30 min.`, fits: 15 });
    expect(describeRefusal({ ok: false, stop: { at: at(0, 16, 15), kind: 'event', title: 'Dentist' }, late: [], largest: null }, NOW))
      .toEqual({ said: `Not now: “Dentist” needs you from ${fmtTime(at(0, 16, 15))}.`, fits: null });
    const stop = (kind, title) => describeRefusal({ ok: false, stop: { at: at(0, 17), kind, title }, late: [], largest: null }, NOW).said;
    expect(stop('pin', 'Call')).toBe(`Not now: “Call” is pinned from ${fmtTime(at(0, 17))}.`);
    expect(stop('sleep')).toBe(`Not now: it is bedtime at ${fmtTime(at(0, 17))}.`);
    expect(stop('work_hours')).toBe(`Not now: work starts at ${fmtTime(at(0, 17))}.`);
    expect(stop('comet')).toBe(`Not now: something fixed comes at ${fmtTime(at(0, 17))}.`);
    expect(describeRefusal({ ok: false, stop: null, late: [], largest: null }, NOW).said).toBe('Not now: there is no room for more.');
    expect(costsAHardDate({ ok: false, stop: null, late })).toBe(true);
    expect(costsAHardDate({ ok: false, stop: { at: at(0, 17), kind: 'event' }, late })).toBe(false);
    expect(costsAHardDate({ ok: false, stop: null, late: [{ ...late[0], deadline_kind: 'soft' }] })).toBe(false);
    expect(costsAHardDate({ ok: false })).toBe(false);
  });

  it('the in_session and paused reasons have their words', () => {
    expect(describeReason({ term: 'in_session', until: at(0, 16) }, NOW)).toBe(`You are on it until ${fmtTime(at(0, 16))}.`);
    expect(describeReason({ term: 'paused', since: at(0, 13, 30) }, NOW)).toBe(`It is paused since ${fmtTime(at(0, 13, 30))}.`);
  });
});

describe('the words of home and a tired day (a server from Phase 10 on)', () => {
  const item = (id, name, minutes) => ({ id, name, minutes });
  const upkeep = (over = {}) => ({
    budget_minutes: 25, done_minutes: 0, session: [item('u1', 'Trash', 5), item('u2', 'Dishes', 5)], session_minutes: 10, past: [], more_due: 0, done_today: [], ...over,
  });

  it('easy_now is said as easy, for a tired day', () => {
    expect(describeReason({ term: 'easy_now' }, NOW)).toBe('It is easy, for a tired day.');
    expect(describeWhy([{ term: 'easy_now' }, { term: 'planned_next', start_ts: at(0, 16) }], NOW)).toBe(`It is easy, for a tired day; it is the next thing planned, at ${fmtTime(at(0, 16))}.`);
  });

  it('describeUpkeep: the session and its minutes, past its gap beside it, done for today, or nothing', () => {
    expect(describeUpkeep(null)).toBeNull();
    expect(describeUpkeep(undefined)).toBeNull();
    expect(describeUpkeep(upkeep())).toEqual({ session: [item('u1', 'Trash', 5), item('u2', 'Dishes', 5)], minutes: 10, past: [], done: false });
    const deep = item('u9', 'Deep clean', 60);
    expect(describeUpkeep(upkeep({ session: [], session_minutes: 0, past: [deep] }))).toEqual({ session: [], minutes: 0, past: [deep], done: false });
    expect(describeUpkeep(upkeep({ past: [deep] })).past).toEqual([deep]);
    // Nothing due and something done today: done for today. Nothing due and nothing done: nothing.
    expect(describeUpkeep(upkeep({ session: [], session_minutes: 0, done_minutes: 5, done_today: [item('u1', 'Trash', 5)] }))).toEqual({ session: [], minutes: 0, past: [], done: true });
    expect(describeUpkeep(upkeep({ session: [], session_minutes: 0, more_due: 2 }))).toBeNull();
    // A newer server's reading with fields this page does not know, or one missing a list, is read as far as it goes.
    expect(describeUpkeep({ session: [item('u1', 'Trash', 5)], session_minutes: 5, a_newer_field: 1 })).toEqual({ session: [item('u1', 'Trash', 5)], minutes: 5, past: [], done: false });
  });

  it('homeLine: the line the phone shows, names as said in a sentence; null without a session', () => {
    expect(homeLine(upkeep())).toBe('At home: trash, dishes · 10 min');
    expect(homeLine(upkeep({ session: [item('u3', 'TV stand', 15)], session_minutes: 15 }))).toBe('At home: TV stand · 15 min');
    expect(homeLine(upkeep({ session: [], session_minutes: 0, done_today: [item('u1', 'Trash', 5)] }))).toBeNull();
    expect(homeLine(null)).toBeNull();
    for (const line of [homeLine(upkeep())]) expect(line).not.toMatch(/overdue|late|behind|still|only|again|yet|!/i);
  });

  it('describeItem: where a thing kept up stands, in words, with no count of what was not done', () => {
    const at = (state, days_since, every_days = 3) => describeItem({ state, days_since, every_days });
    // Due since earlier is "due": no count of the days it waited (review L8).
    expect([at('fresh', 0), at('fresh', 2), at('due', 3), at('due', 4), at('due', 7), at('over', 9), at('paused', 1), at('done_today', 0)])
      .toEqual(['due in 3 days', 'due tomorrow', 'due today', 'due', 'due', 'past its longest gap', 'paused', 'done today']);
    expect(describeItem({ state: 'a_newer_state', days_since: 1, every_days: 3 })).toBeNull();
  });
});

describe('the words of Phase 11: why a start is earlier, and the last seven days', () => {
  const LEARNED = 'Flow allows 50% more time here: when this was set on Monday 14 December, the last 6 finished tasks in ‘Shed repairs’ had taken about 1.5 times their estimates.';
  const learned = { term: 'learned_margin', scope: 'project', name: 'Shed repairs', percent: 50, said: LEARNED };

  it('the learned sentence is said whole, in the server\'s words, after the other reasons', () => {
    expect(describeWhy([learned, { term: 'past_recommended_start', at: at(0, 13) }, { term: 'deadline', deadline_ts: at(4, 12), deadline_kind: 'hard' }], NOW))
      .toBe(`It should have been started by ${fmtTime(at(0, 13))}; it must be done by Fri ${fmtTime(at(4, 12))}. ${LEARNED}`);
    expect(describeWhy([learned], NOW)).toBe(LEARNED);
    expect(describeReason(learned, NOW)).toBe(LEARNED);
    // Without its sentence there is nothing to say of it.
    expect(describeWhy([{ ...learned, said: undefined }, { term: 'asap' }], NOW)).toBe('It is marked as soon as possible.');
    expect(describeReason({ ...learned, said: '' }, NOW)).toBeNull();
  });

  const week = (over = {}) => ({
    kind: 'week', from: NOW - 168 * H, to: NOW, status: 'confirmed', unknowns: [],
    lines: [
      { term: 'week_done', count: 9, project: { name: 'Shed repairs', count: 4 }, said: 'In the last seven days: 9 tasks done, 4 of them in ‘Shed repairs’.' },
      { term: 'week_focus', minutes: 660, said: '11 hours in focus.' },
      { term: 'week_dates', count: 3, said: '3 dates met.' },
      { term: 'week_projects', projects: [{ id: 'p2', name: 'Tax return' }], said: '‘Tax return’ is finished.' },
      { term: 'week_home', count: 6, said: 'At home: 6 things done.' },
      { term: 'week_learned', groups: [{ scope: 'project', key: 'p1', name: 'Shed repairs' }], said: 'Flow now allows more time before a date for ‘Shed repairs’.' },
      { term: 'estimate', unknowns: ['captures_pending'], said: 'This is an estimate: some of what you told Flow is not sorted yet.' },
    ],
    suggestion: { term: 'suggest_pause', project_id: 'p3', said: '‘Garden plan’ has not been touched for 4 weeks. You could pause it.' },
    spoken: 'In the last seven days: 9 tasks done.',
    ...over,
  });

  it('describeWeek: every line the page knows, in the server\'s order and words, then the one suggestion', () => {
    const words = describeWeek(week());
    expect(words.lines).toEqual([
      'In the last seven days: 9 tasks done, 4 of them in ‘Shed repairs’.', '11 hours in focus.', '3 dates met.', '‘Tax return’ is finished.',
      'At home: 6 things done.', 'Flow now allows more time before a date for ‘Shed repairs’.', 'This is an estimate: some of what you told Flow is not sorted yet.',
    ]);
    expect(words.suggestion).toEqual({ term: 'suggest_pause', project_id: 'p3', said: '‘Garden plan’ has not been touched for 4 weeks. You could pause it.' });
    for (const term of ['suggest_date', 'suggest_finish', 'suggest_time', 'overload']) expect(describeWeek(week({ suggestion: { term, said: 'Said.' } })).suggestion.term).toBe(term);
  });

  it('describeWeek: a line or a suggestion of a kind this page does not know is left out; nothing at all has its one sentence', () => {
    const newer = describeWeek(week({ lines: [{ term: 'week_newer', said: 'Something newer.' }, { term: 'week_home', count: 1, said: 'At home: one thing done.' }, { term: 'week_focus' }], suggestion: { term: 'suggest_newer', said: 'Do something newer.' } }));
    expect(newer).toEqual({ lines: ['At home: one thing done.'], suggestion: null });
    expect(describeWeek(week({ lines: [], suggestion: null }))).toEqual({ lines: [NOTHING_THIS_WEEK], suggestion: null });
    expect(describeWeek(week({ lines: undefined, suggestion: undefined }))).toEqual({ lines: [NOTHING_THIS_WEEK], suggestion: null });
    // A suggestion alone is said alone.
    expect(describeWeek(week({ lines: [], suggestion: { term: 'overload', said: 'There is more to do than time to do it in.' } })).lines).toEqual([]);
    expect(NOTHING_THIS_WEEK).toBe('There is nothing to say about the last seven days.');
    expect(describeWeek(null)).toBeNull();
  });
});
