// The words of waiting (a server from 8b on, `can.waiting`). Every sentence keeps the word rules of what
// Flow says: no word of the list, no exclamation mark. Every time is built here from a fixed afternoon.
import { describe, it, expect } from 'vitest';
import { describeWaiting, describeNotPlanned, waitRefusalWords, setWhenZone } from '../../src/utils.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const NOW = new Date(2030, 0, 7, 14, 0).getTime(); // Monday 14:00, local
/** The words Flow never says (server/src/nudge-words.js NEVER). */
const NEVER = /\b(missed|failed|overdue|late|behind|again|still|yet|finally|only|forgot|don't forget|reminder|you should|you must|you need to|you have to|hurry|urgent|wasted|lazy|great job|well done)\b|!/i;
const wait = (over = {}) => ({ on: null, after: null, since: NOW - 5 * DAY, follow_up_ts: null, planned: false, circular: false, ...over });

describe('a task that waits, in one line', () => {
  setWhenZone(undefined);
  it('waits on a person since a day, with the follow-up asked for', () => {
    expect(describeWaiting(wait({ on: 'Sam', since: NOW - 5 * DAY }), { now: NOW })).toBe('Waits on Sam since Wed');
    expect(describeWaiting(wait({ on: 'Sam', since: NOW - 2 * 60 * MIN }), { now: NOW })).toBe('Waits on Sam since today');
    expect(describeWaiting(wait({ on: 'Sam', since: NOW - 20 * DAY }), { now: NOW })).toBe('Waits on Sam since Dec 18');
    // Review L9: over a year ago, with its year.
    expect(describeWaiting(wait({ on: 'Sam', since: NOW - 400 * DAY }), { now: NOW })).toMatch(/^Waits on Sam since \w{3} \d{1,2}, \d{4}$/);
    expect(describeWaiting(wait({ on: 'Sam', follow_up_ts: NOW + 4 * DAY }), { now: NOW })).toBe('Waits on Sam since Wed · I\'ll ask Fri');
    expect(describeWaiting(wait({ on: 'Sam', follow_up_ts: NOW - DAY }), { now: NOW })).toBe('Waits on Sam since Wed · the follow-up was Sun');
    expect(describeWaiting(wait({ on: 'Sam', since: null }), { now: NOW })).toBe('Waits on Sam');
  });

  it('waits on a task, on both, and a circle that is planned all the same', () => {
    expect(describeWaiting(wait({ after: { id: 't2', title: 'Draft' } }), { now: NOW })).toBe('After “Draft”');
    expect(describeWaiting(wait({ on: 'Sam', after: { id: 't2', title: 'Draft' } }), { now: NOW })).toBe('Waits on Sam since Wed, after “Draft”');
    expect(describeWaiting(wait({ after: { id: 't2', title: 'Draft' }, circular: true, planned: true }), { now: NOW })).toBe('After “Draft”, which is after this: planned');
    expect(describeWaiting(wait({ circular: true, planned: true }), { now: NOW })).toBe('After another task, which is after this: planned');
  });

  it('a dated one says it stays planned, and so does one whose session is open', () => {
    expect(describeWaiting(wait({ on: 'Sam', planned: true }), { now: NOW, deadline: NOW + 4 * DAY + 3 * 60 * MIN })).toBe('Waits on Sam · planned, it is due Fri');
    expect(describeWaiting(wait({ on: 'Sam', planned: true }), { now: NOW })).toBe('Waits on Sam · planned while its session is open');
  });

  it('nothing for a task that does not wait', () => {
    expect(describeWaiting(undefined, { now: NOW })).toBeNull();
    expect(describeWaiting(null)).toBeNull();
  });

  it('why it is not planned: waiting, waiting in a project that is not active, 8a\'s reasons as before, and a reason this page does not know draws nothing', () => {
    expect(describeNotPlanned({ reason: 'waiting' })).toBe('Not planned while it waits.');
    expect(describeNotPlanned({ reason: 'waiting', project: { id: 'p1', name: 'Garden' } })).toBe('Not planned while it waits, and “Garden” is not active.');
    expect(describeNotPlanned({ reason: 'project_paused', project: { id: 'p1', name: 'Garden' } })).toBe('“Garden” is paused: not planned.');
    expect(describeNotPlanned({ reason: 'project_someday', project: { id: 'p1', name: 'Garden' } })).toBe('“Garden” is not active: not planned.');
    expect(describeNotPlanned({ reason: 'blocked_by_weather', project: { id: 'p1', name: 'Garden' } })).toBeNull();
    expect(describeNotPlanned({ reason: 'blocked_by_weather' })).toBeNull();
    expect(describeNotPlanned(undefined)).toBeNull();
  });

  it('a refusal at its field, in words, and a word this page does not know as the server gave it', () => {
    expect(waitRefusalWords('waiting_on', 'invalid')).toBe('Say who or what, in up to 120 characters.');
    expect(waitRefusalWords('follow_up_ts', 'invalid')).toBe('Pick a time after now and within a year.');
    expect(waitRefusalWords('follow_up_ts', 'needs_waiting_on')).toBe('Say who or what it waits on first.');
    expect(waitRefusalWords('after_task_id', 'circular')).toBe('That task comes after this one: they would wait on each other (circular).');
    expect(waitRefusalWords('after_task_id', 'too_long')).toBe('That chain of tasks is longer than 50.');
    expect(waitRefusalWords('after_task_id', 'closed')).toBe('That task is done.');
    expect(waitRefusalWords('after_task_id', 'invalid')).toBe('That task is not there.');
    expect(waitRefusalWords('after_task_id', 'sideways')).toBe('Flow cannot take this: sideways.');
  });

  it('no word of the list in any of them', () => {
    const lines = [
      describeWaiting(wait({ on: 'Sam', follow_up_ts: NOW + DAY }), { now: NOW }), describeWaiting(wait({ on: 'Sam', follow_up_ts: NOW - DAY }), { now: NOW }),
      describeWaiting(wait({ on: 'Sam', planned: true }), { now: NOW, deadline: NOW }), describeWaiting(wait({ on: 'Sam', planned: true }), { now: NOW }),
      describeWaiting(wait({ circular: true, planned: true }), { now: NOW }), describeNotPlanned({ reason: 'waiting', project: { name: 'G' } }),
      ...['invalid', 'needs_waiting_on'].map((c) => waitRefusalWords('follow_up_ts', c)),
      ...['circular', 'too_long', 'closed', 'invalid'].map((c) => waitRefusalWords('after_task_id', c)), waitRefusalWords('waiting_on', 'invalid'),
    ];
    for (const line of lines) expect(line).not.toMatch(NEVER);
  });
});
