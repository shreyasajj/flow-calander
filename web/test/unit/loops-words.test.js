// The words of the answer to "Am I forgetting anything?" (a server from 8b on, `can.loops`) and of
// what an active project lacks (its marks). Every sentence keeps the word rules of what
// Flow says: no word of the list, no exclamation mark. Every time is built here from a fixed afternoon.
import { describe, it, expect } from 'vitest';
import { describeLoopsDoubt, loopGroupTitle, describeLoopItem, moreWords, describeMarks } from '../../src/utils.js';

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const NOW = new Date(2030, 0, 7, 14, 0).getTime(); // Monday 14:00, local
/** The words Flow never says (server/src/nudge-words.js NEVER). */
const NEVER = /\b(missed|failed|overdue|late|behind|again|still|yet|finally|only|forgot|don't forget|reminder|you should|you must|you need to|you have to|hurry|urgent|wasted|lazy|great job|well done)\b|!/i;

describe('the answer to "Am I forgetting anything?"', () => {
  it('says first why it cannot be sure, each unknown in a few words; one this page does not know is left out', () => {
    expect(describeLoopsDoubt([{ type: 'captures_pending', count: 2 }, { type: 'inbox_open', count: 1 }, { type: 'calendar_failed', sources: ['Work'] }, { type: 'plan_stale' }, { type: 'unplaced', count: 3 }, { type: 'moon_phase' }]))
      .toBe('Flow cannot be sure: 2 things you said are not sorted; 1 item in the inbox is open; the Work calendar could not be read; the plan is not up to date; 3 tasks have no place in the plan.');
    expect(describeLoopsDoubt([{ type: 'captures_pending', count: 1 }, { type: 'inbox_open', count: 2 }, { type: 'calendar_failed', sources: ['Work', 'Home'] }, { type: 'unplaced', count: 1 }]))
      .toBe('Flow cannot be sure: 1 thing you said is not sorted; 2 items in the inbox are open; the Work, Home calendars could not be read; 1 task has no place in the plan.');
    expect(describeLoopsDoubt([{ type: 'moon_phase' }])).toBe('Flow cannot be sure.');
  });

  it('names each group, and one this page does not know by its own word', () => {
    expect(['dates', 'unplaced', 'no_room', 'waiting', 'inbox', 'projects', 'side_quests'].map(loopGroupTitle))
      .toEqual(['Dates that do not fit', 'With no place in the plan', 'No room', 'Waiting', 'In the inbox', 'Projects', 'Side quests']);
  });

  it('says each item, with what it opens', () => {
    expect(describeLoopItem('dates', { task_id: 't4', title: 'Report', deadline_ts: NOW + 4 * DAY, deadline_kind: 'hard', short_minutes: 45, waiting: true }, NOW))
      .toEqual({ text: '“Report”, due Fri · 45 min short · it waits', task_id: 't4' });
    expect(describeLoopItem('dates', { task_id: 't4', title: 'Report', deadline_ts: NOW + 4 * DAY, short_minutes: 0, waiting: false }, NOW)).toEqual({ text: '“Report”, due Fri', task_id: 't4' });
    expect(describeLoopItem('unplaced', { task_id: 't5', title: 'Tiles' }, NOW)).toEqual({ text: '“Tiles”', task_id: 't5' });
    expect(describeLoopItem('no_room', { task_id: 't6', title: 'Shed', short_minutes: 90 }, NOW)).toEqual({ text: '“Shed” · 1 h 30 min with no room', task_id: 't6' });
    expect(describeLoopItem('no_room', { task_id: 't6', title: 'Shed' }, NOW)).toEqual({ text: '“Shed”', task_id: 't6' });
    expect(describeLoopItem('waiting', { task_id: 't7', title: 'Invoice', on: 'Sam', after: null, since: NOW - 20 * DAY, follow_up_ts: NOW - DAY, deadline_ts: null, flags: ['follow_up_passed', 'long'] }, NOW))
      .toEqual({ text: '“Invoice” on Sam since Dec 18 · the follow-up was Sun', task_id: 't7' });
    expect(describeLoopItem('waiting', { task_id: 't8', title: 'Review', on: null, after: { id: 't2', title: 'Draft' }, since: null, follow_up_ts: null, flags: ['dated', 'circular'] }, NOW))
      .toEqual({ text: '“Review” after “Draft” · it has a date and stays planned · on a circle: planned', task_id: 't8' });
    expect(describeLoopItem('inbox', { id: 'i1', kind: 'idea', title: 'A boat' }, NOW)).toEqual({ text: '“A boat” (idea)' });
    expect(describeLoopItem('inbox', { id: 'i2', kind: 'task', title: '' }, NOW)).toEqual({ text: 'An item (task)' });
    expect(describeLoopItem('projects', { mark: 'over_limit', active: 4, limit: 3 }, NOW)).toEqual({ text: '4 projects are active; the limit is 3.' });
    expect(describeLoopItem('projects', { project_id: 'p2', name: 'Garden', mark: 'no_next', said: 'No next step.' }, NOW)).toEqual({ text: '“Garden”: No next step.', project_id: 'p2' });
    expect(describeLoopItem('side_quests', { task_id: 't9', title: 'Kite' }, NOW)).toEqual({ text: '“Kite”', task_id: 't9' });
    expect(describeLoopItem('side_quests', { project_id: 'p9', name: 'Kites' }, NOW)).toEqual({ text: '“Kites”', project_id: 'p9' });
    expect(describeLoopItem('side_quests', {}, NOW)).toEqual({ text: 'An item' });
  });

  it('says how many more there are, and nothing when every one is shown or the group is a count alone', () => {
    expect(moreWords({ count: 8, items: [1, 2, 3, 4, 5] })).toBe('and 3 more');
    expect(moreWords({ count: 5, items: [1, 2, 3, 4, 5] })).toBeNull();
    expect(moreWords({ count: 3, items: [] })).toBeNull();
  });

  it('review M1: a task with no time left, one in a finished or dropped project, and the count of those in paused projects are named', () => {
    expect(['nothing_left', 'closed_projects', 'resting_projects'].map(loopGroupTitle)).toEqual(['No time left, not marked done', 'In finished or dropped projects', 'In paused projects or ideas']);
    expect(describeLoopItem('nothing_left', { task_id: 't1', title: 'Tiles' }, NOW)).toEqual({ text: '“Tiles”', task_id: 't1' });
    expect(describeLoopItem('closed_projects', { task_id: 't2', title: 'Paint', project: { id: 'p', name: 'Kitchen', status: 'done' } }, NOW)).toEqual({ text: '“Paint” · in “Kitchen”, finished', task_id: 't2' });
    expect(describeLoopItem('closed_projects', { task_id: 't2', title: 'Paint', project: { id: 'p', name: 'Kitchen', status: 'dropped' } }, NOW).text).toBe('“Paint” · in “Kitchen”, dropped');
    expect(describeLoopItem('closed_projects', { task_id: 't2', title: 'Paint', project: { id: 'p', name: 'Kitchen', status: 'archived' } }, NOW).text).toBe('“Paint” · in “Kitchen”, not active');
    expect(describeLoopItem('closed_projects', { task_id: 't2', title: 'Paint' }, NOW)).toEqual({ text: '“Paint”', task_id: 't2' });
  });

  it('review M2: a task that starts after the planned days is named with its start', () => {
    expect(loopGroupTitle('starts_later')).toBe('Starting after the planned days');
    expect(describeLoopItem('starts_later', { task_id: 't3', title: 'Planting', earliest_start_ts: NOW + 30 * DAY }, NOW)).toEqual({ text: '“Planting” · starts Feb 6', task_id: 't3' });
    expect(describeLoopItem('starts_later', { task_id: 't3', title: 'Planting' }, NOW)).toEqual({ text: '“Planting”', task_id: 't3' });
  });

  it('no word of the list in any of them', () => {
    const lines = [
      describeLoopsDoubt([{ type: 'captures_pending', count: 2 }, { type: 'inbox_open', count: 1 }, { type: 'calendar_failed', sources: ['W'] }, { type: 'plan_stale' }, { type: 'unplaced', count: 1 }]),
      describeLoopItem('waiting', { task_id: 't', title: 'X', on: 'Sam', after: { title: 'Y' }, since: NOW, follow_up_ts: NOW - DAY, flags: ['dated', 'follow_up_passed', 'long', 'circular'] }, NOW).text,
      describeLoopItem('dates', { task_id: 't', title: 'X', deadline_ts: NOW, short_minutes: 5, waiting: true }, NOW).text,
      describeLoopItem('projects', { mark: 'over_limit', active: 4, limit: 3 }, NOW).text,
      moreWords({ count: 9, items: [1] }),
    ];
    for (const line of lines) expect(line).not.toMatch(NEVER);
  });
});

describe('what an active project lacks', () => {
  it('the first mark, and nearly done beside it; one this page does not know prints its words; none, nothing', () => {
    expect(describeMarks([{ kind: 'nearly_done', said: 'Nearly done: 45 minutes left in 1 task.' }, { kind: 'untouched', said: 'Not touched for 3 weeks.', days: 22 }]))
      .toBe('Not touched for 3 weeks. · Nearly done: 45 minutes left in 1 task.');
    expect(describeMarks([{ kind: 'no_next', said: 'No next step.' }])).toBe('No next step.');
    expect(describeMarks([{ kind: 'nearly_done', said: 'Nearly done: 45 minutes left in 1 task.' }])).toBe('Nearly done: 45 minutes left in 1 task.');
    expect(describeMarks([{ kind: 'gathering_dust', said: 'Dusty.' }])).toBe('Dusty.');
    expect(describeMarks([{ kind: 'no_words' }])).toBeNull();
    expect(describeMarks([])).toBeNull();
    expect(describeMarks(undefined)).toBeNull();
  });
});
