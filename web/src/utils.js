export const MIN = 60 * 1000;
export const DAY = 24 * 60 * MIN;

export function startOfWeek(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  const shift = (d.getDay() + 6) % 7; // Monday first
  d.setDate(d.getDate() - shift);
  return d.getTime();
}

/**
 * The days a full load reads from GET /day: this week and the next, from the week's first day (a
 * local date). Before noon on that day the day before is read too (it is then fourteen days from it):
 * by the server's rollover (at most 12:00) today may still be the last day of the week before.
 * → { day: 'YYYY-MM-DD', count: 14 }
 */
export function daysToLoad(now) {
  const first = startOfWeek(now);
  const noon = new Date(first);
  noon.setHours(12);
  return { day: localDay(now < noon.getTime() ? addDays(first, -1) : first), count: 14 };
}

/** 'YYYY-MM-DD' of a moment, by the local clock: how the server names a day. */
export function localDay(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function addDays(ts, days) {
  const d = new Date(ts);
  d.setDate(d.getDate() + days);
  return d.getTime();
}

export function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function fmtDateTime(ts) {
  return new Date(ts).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function fmtDuration(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

/** "just now", "5m ago", "3h ago", then a date. */
export function timeAgo(ts) {
  const mins = Math.round((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

// <input type="datetime-local"> value <-> epoch ms
export function toLocalInput(ts) {
  if (ts == null) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fromLocalInput(value) {
  return value ? new Date(value).getTime() : null;
}

export const PRIORITY_LABELS = { asap: 'ASAP', high: 'High', medium: 'Medium', low: 'Low' };
export const PRIORITY_COLORS = { asap: '#ff5252', high: '#ffa726', medium: '#42a5f5', low: '#9e9e9e' };

export const DURATION_OPTIONS = [15, 30, 45, 60, 90, 120, 180, 240, 300, 360, 480];
export const CHUNK_OPTIONS = [15, 30, 45, 60, 90, 120];
export const PROJECT_COLORS = ['#6c5ce7', '#00b894', '#e17055', '#0984e3', '#e84393', '#fdcb6e', '#00cec9', '#a29bfe'];

/** The usual choices, plus `value` when it is not one of them (a task set elsewhere), in order. */
export function durationChoices(choices, value) {
  const v = Number(value);
  return choices.includes(v) ? choices : [...choices, v].sort((a, b) => a - b);
}

// ---------- The shape of a day (a server from P4 on, docs/API.md §4a.5) ----------

/** Gaps shorter than this between two blocks make them one session (a streak). */
const STREAK_GAP = 15 * MIN;

/** Blocks in start order, cut into streaks: runs in which each gap is under 15 minutes. → block[][] */
export function streaksOf(blocks) {
  const streaks = [];
  for (const b of [...blocks].sort((x, y) => x.start_ts - y.start_ts)) {
    const last = streaks.at(-1);
    if (last && b.start_ts - Math.max(...last.map((x) => x.end_ts)) < STREAK_GAP) last.push(b);
    else streaks.push([b]);
  }
  return streaks;
}

const SHAPE_NAMES = { recovery: 'Break', transition: 'Switching', travel: 'Travel' };

/**
 * A row of the plan's `shape` in words: { kind, label (its accessible name, with its times), text (what
 * is written on it) }, or null for a kind this UI does not know. `owner` names the event or task a
 * travel row belongs to.
 */
export function describeShape(row, owner) {
  const name = SHAPE_NAMES[row.kind];
  if (!name) return null;
  const times = `${fmtTime(row.start_ts)} to ${fmtTime(row.end_ts)}`;
  if (row.kind === 'recovery') {
    const until = `Break until ${fmtTime(row.end_ts)}`;
    return row.relaxed
      ? { kind: row.kind, label: `Shortened break, ${times}`, text: `${until} · shortened` }
      : { kind: row.kind, label: `Break, ${times}`, text: until };
  }
  if (row.kind === 'travel') return { kind: row.kind, label: `${owner ? `Travel for “${owner}”` : 'Travel'}, ${times}`, text: 'Travel' };
  return { kind: row.kind, label: `${name}, ${times}`, text: '' };
}

/** The kinds of activity a task may have (a server from P4 on), in plain words; null is "not set". */
export const CONTEXT_LABELS = {
  work_computer: 'Work on a computer', personal_computer: 'Personal computer', admin: 'Admin', household: 'Housework',
  exercise: 'Exercise', errand: 'Errand', social: 'Seeing people', travel: 'Travel', eating: 'Eating', rest: 'Rest',
};

/** 'HH:MM' of a minute of the day (1470 → '00:30': past midnight is the next morning). */
export const clockOf = (minute) => {
  const m = ((minute % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

/** "2½ hours", "1 hour", "45 minutes", "2 hours 15 minutes". */
function hoursInWords(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m} minutes`;
  if (m === 30) return `${h}½ hours`;
  const hours = `${h} hour${h === 1 ? '' : 's'}`;
  return m ? `${hours} ${m} minutes` : hours;
}

/** What day shape does, in one sentence, from the profile's values ({ key: number }). */
export function describeDayShape(v) {
  const bedtime = v['sleep.bedtime_minute'];
  return `Sessions of about ${hoursInWords(v['focus.preferred_minutes'])}, ${v['recovery.minutes']}-minute breaks, `
    + `${v['utilisation.percent']}% of personal time planned, nothing between ${clockOf(bedtime)} and ${clockOf(bedtime + v['sleep.minutes'])}.`;
}

// What the planner could not fit (GET /api/schedule `issues`, docs/API.md §4.1), in the user's words.
// A newer server may send a kind, a reason or an option this UI does not know: it is left out.
const nameOf = (title, fallback) => title || fallback;
const taskName = (id, title, taskMap) => nameOf(title || taskMap[id]?.title, 'another task');

const HEADLINES = {
  hard_deadline_miss: (issue) => `${fmtDuration(issue.shortfall_minutes)} won't fit before the deadline`,
  window_too_small: (issue, task) => (task?.min_chunk_minutes
    ? `The free time before the deadline is in pieces shorter than its ${fmtDuration(task.min_chunk_minutes)} minimum`
    : 'The free time before the deadline is in pieces shorter than its minimum block'),
  no_room_in_horizon: (issue) => `${fmtDuration(issue.shortfall_minutes)} doesn't fit`,
  locked_conflict: (issue) => `Pinned here, but it overlaps ${nameOf(issue.because?.find((b) => b.type === 'event')?.title, 'an event')}`,
};

const REASONS = {
  event: (b) => `${nameOf(b.title, 'an event')} (${fmtDuration(b.minutes)})`,
  task: (b, taskMap) => `${taskName(b.id, b.title, taskMap)} (${fmtDuration(b.minutes)})`,
  outside_hours: (b) => `${fmtDuration(b.minutes)} is outside your hours`,
  too_late: (b) => `it needs ${fmtDuration(b.minutes)} more than the time left`,
  fragments: (b) => `${fmtDuration(b.minutes)} is in pieces too short to use`,
  // From P4: hard busy time, the share of personal time kept free, and breaks at their shortest.
  sleep: (b) => `${fmtDuration(b.minutes)} of that is night`,
  travel: (b) => `${fmtDuration(b.minutes)} is travel${b.title ? ` for “${b.title}”` : ''}`,
  commute: (b) => `${fmtDuration(b.minutes)} is your commute`,
  kept_free: (b) => `${fmtDuration(b.minutes)} is kept free: Flow does not plan all of your personal time`,
  breaks: (b) => `${fmtDuration(b.minutes)} is breaks that cannot be shorter`,
};

/** "is done by Fri, Jan 9, 4:00 PM", or "is done in time" for a task without a deadline. */
const doneBy = (task) => (task?.deadline_ts ? `is done by ${fmtDateTime(task.deadline_ts)}` : 'is done in time');
// What the plan relaxed for a deadline (schedule.relaxed, a server from P4 on), for one task. A
// break or a switch is shortened next to the task named, for whichever obligation needed the time
// (it may be another); the time over the target is taken only when more of that task is then done by its date.
const RELAXED = {
  recovery: (task, name) => `Breaks next to “${name}” are shortened, so that more work with a deadline is done in time`,
  transitions: (task, name) => `Switching time next to “${name}” is dropped, so that more work with a deadline is done in time`,
  utilisation: (task, name) => `“${name}” uses time Flow would have kept free, so that more of it ${doneBy(task)}`,
};

/**
 * What the plan relaxed, as sentences for each task it names: { taskId: string[] }, in the plan's
 * order. Nothing relaxed (or an older server) says nothing; a rule this UI does not know is skipped.
 */
export function describeRelaxed(relaxed = [], taskMap = {}) {
  const out = {};
  for (const { rule, task_ids: ids } of relaxed) {
    if (!RELAXED[rule]) continue;
    for (const id of ids) (out[id] ??= []).push(RELAXED[rule](taskMap[id], taskMap[id]?.title || 'this task'));
  }
  return out;
}

/** A PATCH of a task, naming the version the client holds when it has one. */
const taskPatch = (id, fields, taskMap) => {
  const version = taskMap[id]?.version;
  return { path: `/tasks/${id}`, body: version === undefined ? fields : { ...fields, version } };
};

// Each option is applied with an ordinary request (there is no "apply" endpoint).
const OPTIONS = {
  extend_deadline: (o, issue, taskMap) => ({
    label: `Move the deadline to ${fmtDateTime(o.to)}`,
    done: `The deadline is now ${fmtDateTime(o.to)}`,
    request: taskPatch(issue.task_id, { deadline_ts: o.to }, taskMap),
  }),
  reduce_estimate: (o, issue, taskMap) => ({
    label: `Cut it to ${fmtDuration(o.minutes)}`,
    done: `It is now ${fmtDuration(o.minutes)}`,
    request: taskPatch(issue.task_id, { duration_minutes: o.minutes }, taskMap),
  }),
  reduce_min_chunk: (o, issue, taskMap) => ({
    label: `Allow blocks as short as ${fmtDuration(o.minutes)}`,
    done: `Blocks can now be as short as ${fmtDuration(o.minutes)}`,
    request: taskPatch(issue.task_id, { min_chunk_minutes: o.minutes }, taskMap),
  }),
  defer_task: (o, issue, taskMap) => {
    const name = taskName(o.task_id, null, taskMap);
    return {
      label: `Start “${name}” after this deadline`,
      done: `“${name}” now starts after this deadline`,
      request: taskPatch(o.task_id, { earliest_start_ts: o.until }, taskMap),
    };
  },
  unlock: (o) => ({
    label: 'Unpin it',
    done: 'Unpinned — Flow can move it again',
    request: { path: `/blocks/${o.block_id}`, body: { locked: false } },
  }),
};

/**
 * Words for one issue: { headline, reasons: string[], options: [{ label, done, request: { path, body } }] },
 * or null for a kind this UI does not know. `request` is the PATCH that takes the option.
 */
export function describeIssue(issue, taskMap = {}) {
  const headline = HEADLINES[issue.kind];
  if (!headline) return null;
  return {
    headline: headline(issue, taskMap[issue.task_id]),
    reasons: (issue.because || []).filter((b) => REASONS[b.type]).map((b) => REASONS[b.type](b, taskMap)),
    options: (issue.options || []).filter((o) => OPTIONS[o.action]).map((o) => ({ action: o.action, ...OPTIONS[o.action](o, issue, taskMap) })),
  };
}

/** Every issue this UI can describe: [{ issue, headline, reasons, options }], in the server's order. */
export function describeIssues(issues = [], taskMap = {}) {
  return issues.flatMap((issue) => {
    const described = describeIssue(issue, taskMap);
    return described ? [{ issue, ...described }] : [];
  });
}

/**
 * An edit made from an older copy (`base`) of something another device has since changed (`theirs`):
 * fields I did not touch take their value, fields I changed keep mine. `changed` names every field the
 * other device changed, and `kept: true` where mine differs from theirs and was kept.
 * → { form, changed: [{ key, kept }] }
 */
export function mergeEdit(base, mine, theirs) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const form = {};
  const changed = [];
  for (const key of Object.keys(mine)) {
    const touched = !same(mine[key], base[key]);
    form[key] = touched ? mine[key] : theirs[key];
    if (!same(theirs[key], base[key])) changed.push({ key, kept: touched && !same(mine[key], theirs[key]) });
  }
  return { form, changed };
}
