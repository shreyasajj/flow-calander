// The words of projects and of the notes left on them (a server from 8a on, `can.projects`). Every
// sentence keeps the word rules of what Flow says: no word of the list, no exclamation mark.
import { describe, it, expect } from 'vitest';
import { describeLeft, describeOverLimit, projectGroups, fmtWhen, firstLine, noteParts, describeResume } from '../../src/utils.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2030, 0, 7, 14, 0).getTime(); // Monday 14:00, local
/** The words Flow never says (server/src/nudge-words.js NEVER). */
const NEVER = /\b(missed|failed|overdue|late|behind|again|still|yet|finally|only|forgot|don't forget|reminder|you should|you must|you need to|you have to|hurry|urgent|wasted|lazy|great job|well done)\b|!/i;

describe('what a change of state took out of the plan', () => {
  it('says what left and what stays because it has a date', () => {
    expect(describeLeft({ unplanned: 3, dated: [] }, NOW)).toBe('3 tasks left the plan.');
    expect(describeLeft({ unplanned: 1, dated: [{ task_id: 't1', title: 'Report', deadline_ts: NOW + DAY }] }, NOW))
      .toBe('1 task left the plan. “Report” has a date and stays planned.');
    expect(describeLeft({ unplanned: 0, dated: [{ title: 'A', deadline_ts: NOW }, { title: 'B', deadline_ts: NOW }] }, NOW))
      .toBe('2 tasks with a date stay planned.');
    expect(describeLeft({ unplanned: 0, dated: [] }, NOW)).toBeNull();
    expect(describeLeft(undefined, NOW)).toBeNull();
    for (const left of [{ unplanned: 2, dated: [{ title: 'R', deadline_ts: NOW }] }, { unplanned: 1, dated: [{}, {}] }]) {
      expect(describeLeft(left, NOW)).not.toMatch(NEVER);
    }
  });
});

describe('the answer at the limit', () => {
  const answer = {
    error: 'That would be 4 active projects. Your limit is 3.', code: 'over_limit', limit: 3, active_count: 3,
    active: [
      { id: 'p1', name: 'Flow', open_tasks: 1, left_minutes: 45, last_activity_at: NOW - 2 * 60 * 1000 },
      { id: 'p2', name: 'Garden', open_tasks: 4, left_minutes: 300, last_activity_at: NOW - 12 * DAY },
      { id: 'p3', name: 'Taxes', open_tasks: 0, left_minutes: 0, last_activity_at: null },
    ],
    suggest: { finish: 'p1', pause: 'p2' },
    impact: { added_minutes: 360, late: [{ task_id: 't4', title: 'Report', deadline_ts: NOW + DAY }] },
    said: 'That would be 4 active projects; your limit is 3. ‘Flow’ has 45 minutes left. ‘Garden’ was last touched 12 days ago.',
  };

  it('says what the server said, each active project with its facts, and what activating would do', () => {
    const words = describeOverLimit(answer, NOW);
    expect(words.said).toBe(answer.said);
    expect(words.rows).toEqual([
      { id: 'p1', name: 'Flow', line: '1 open task · 45 min left · worked on today' },
      { id: 'p2', name: 'Garden', line: '4 open tasks · 5 h left · worked on 12 days ago' },
      { id: 'p3', name: 'Taxes', line: 'no open task · no work on it' },
    ]);
    expect(words.impact).toEqual(['It would add 6 h of work in the next seven days.', `“Report” would not meet its date, ${fmtWhen(NOW + DAY, NOW)}.`]);
    for (const line of [words.said, ...words.rows.map((r) => r.line), ...words.impact]) expect(line).not.toMatch(NEVER);
  });

  it('an older or a newer body is still said: no said, no impact, a touched-yesterday project', () => {
    const words = describeOverLimit({ error: 'Over the limit', active: [{ id: 'p1', name: 'A', open_tasks: 2, left_minutes: 30, last_activity_at: NOW - DAY - 1 }], impact: null }, NOW);
    expect(words).toEqual({ said: 'Over the limit', rows: [{ id: 'p1', name: 'A', line: '2 open tasks · 30 min left · worked on yesterday' }], impact: [] });
    expect(describeOverLimit({ impact: { added_minutes: 0, late: [] } }, NOW)).toEqual({ said: '', rows: [], impact: [] });
  });
});

describe('the groups of the Projects tab', () => {
  const p = (id, status, over = {}) => ({ id, name: id, status, status_at: null, created_at: 0, ...over });
  it('active, paused, ideas, finished lately (thirty days, done and dropped), any state this page does not know, then earlier (review M5)', () => {
    const groups = projectGroups([
      p('a', 'active'), p('i', 'idea'), p('d', 'done', { status_at: NOW - 2 * DAY }), p('old', 'done', { status_at: NOW - 31 * DAY }),
      p('x', 'dropped', { status_at: NOW - DAY }), p('w', 'waiting'), p('s', 'paused'), p('a2', 'active'), p('never', 'done'),
    ], NOW);
    expect(groups.map((g) => [g.key, g.title, g.projects.map((x) => x.id)])).toEqual([
      ['active', 'Active', ['a', 'a2']], ['paused', 'Paused', ['s']], ['idea', 'Ideas', ['i']], ['finished', 'Finished lately', ['d', 'x']], ['waiting', 'Waiting', ['w']],
      ['earlier', 'Earlier', ['old', 'never']],
    ]);
    expect(projectGroups([], NOW)).toEqual([]);
    // A row with no state (a server from before 8a) is active, as it is there.
    expect(projectGroups([{ id: 'o', name: 'Old' }], NOW).map((g) => g.key)).toEqual(['active']);
  });
});

describe('a note left when stopping', () => {
  it('its first line, and its links drawn only for http and https', () => {
    expect(firstLine('  Checked the proxy.\nNext time I need to restart it.')).toBe('Checked the proxy.');
    expect(firstLine('')).toBe('');
    expect(firstLine(undefined)).toBe('');
    expect(noteParts('See https://example.com/a?b=1, and http://x.test. Not javascript:alert(1) or ftp://y.')).toEqual([
      { text: 'See ' }, { link: 'https://example.com/a?b=1' }, { text: ', and ' }, { link: 'http://x.test' }, { text: '. Not javascript:alert(1) or ftp://y.' },
    ]);
    expect(noteParts('no link')).toEqual([{ text: 'no link' }]);
    expect(noteParts('https://a.test')).toEqual([{ link: 'https://a.test' }]);
  });
});

describe('where it was left', () => {
  it('in one line: the next step, else the first line, with its day and time', () => {
    const at = new Date(2030, 0, 7, 9, 30).getTime();
    expect(describeResume({ at, text: 'Did the proxy.\nNext time I need to restart it.', next: 'Next time I need to restart it' }, NOW))
      .toBe(`Last time, ${fmtWhen(at, NOW)}: Next time I need to restart it`);
    expect(describeResume({ at: at - DAY, text: 'Did the proxy.\nThen lunch.', next: null }, NOW)).toBe(`Last time, ${fmtWhen(at - DAY, NOW)}: Did the proxy.`);
    expect(describeResume(null, NOW)).toBeNull();
    expect(describeResume({ at, text: 'x', next: null }, NOW)).not.toMatch(NEVER);
  });
});
