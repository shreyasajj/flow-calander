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

/** "15:00" on this device's clock, or on `zone`'s when one is given. */
export function fmtTime(ts, zone) {
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', ...(zone ? { timeZone: zone } : {}) });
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
/** A colour '#rgb' or '#rrggbb' as its three channels, 0 to 255. */
const channels = (hex) => {
  const h = hex.slice(1);
  const full = h.length === 3 ? [...h].map((c) => c + c).join('') : h;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
};
/** The relative luminance of a colour (WCAG 2). */
const luminance = (hex) => {
  const [r, g, b] = channels(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** The WCAG contrast ratio of two colours '#rgb' or '#rrggbb': 1 (none) to 21 (black on white). */
export function contrastRatio(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}
/** Black or white, whichever reads better on `color` (a project's or an event's); white, as before, for a colour this cannot read. */
export function textOn(color) {
  if (!/^#[0-9a-f]{6}$/i.test(color ?? '')) return '#fff';
  return contrastRatio(color, '#ffffff') >= contrastRatio(color, '#000000') ? '#fff' : '#000';
}

/** Each colour of PROJECT_COLORS in words, for its swatch's name. */
export const COLOR_NAMES = { '#6c5ce7': 'Purple', '#00b894': 'Green', '#e17055': 'Orange', '#0984e3': 'Blue', '#e84393': 'Pink', '#fdcb6e': 'Yellow', '#00cec9': 'Teal', '#a29bfe': 'Lavender' };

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
  // P5: work longer on one date; taken with POST /day/:day/windows, removed from that day's menu.
  add_window: (o) => {
    const [y, m, d] = o.day.split('-').map(Number);
    const weekday = new Date(y, m - 1, d).toLocaleDateString([], { weekday: 'long' });
    const until = clockOf(o.end_minute);
    return {
      label: `${o.area === 'personal' ? 'Keep going' : 'Work'} until ${until} on ${weekday} (${fmtMinutes(o.minutes)} more)`,
      done: `Extra hours on ${weekday} until ${until} — remove them from that day's menu`,
      request: { method: 'POST', path: `/day/${o.day}/windows`, body: { start_minute: o.start_minute, end_minute: o.end_minute, area: o.area, source: 'option' } },
    };
  },
};

/**
 * Words for one issue: { headline, reasons: string[], options: [{ label, done, request: { method?, path, body } }] },
 * or null for a kind this UI does not know. `request` takes the option: a PATCH unless it names its method.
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

// ---------- Today (a server from P5 on, docs/API.md §4b) ----------
// Every sentence is built from the fields the server sent. A term, kind, state or unknown this UI
// does not know yields no words (null) and never breaks the line: a newer server shows what it can.

/**
 * The zone the words of Today are said in: the server's planning zone (GET /today `zone`, a newer
 * server), so "today" and every time are the plan's; undefined (an older server, or a zone this
 * browser does not know): this device's.
 */
let whenZone;
export function setWhenZone(zone) {
  try {
    whenZone = zone ? new Intl.DateTimeFormat([], { timeZone: zone }).resolvedOptions().timeZone : undefined;
  } catch {
    whenZone = undefined;
  }
}
const dayIn = (ts, zone) => (zone ? new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ts) : localDay(ts));

/** "15:00" today; "Fri 12:00" within the week; a date beyond it. On `zone`'s clock (by default the server's, setWhenZone). */
export function fmtWhen(ts, now = Date.now(), zone = whenZone) {
  if (dayIn(ts, zone) === dayIn(now, zone)) return fmtTime(ts, zone);
  const days = Math.abs(ts - now) / DAY;
  const tz = zone ? { timeZone: zone } : {};
  const day = days < 6 ? new Date(ts).toLocaleDateString([], { weekday: 'short', ...tz }) : new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric', ...tz });
  return `${day} ${fmtTime(ts, zone)}`;
}

/** Whether free time counts down to its end: it ends today, or at bedtime (just past midnight). Day shape off, it may run into tomorrow: then it is the rest of today. */
export function freeCountsDown(f, now = Date.now()) {
  if (!f?.free || f.until == null) return false;
  return f.because?.kind === 'sleep' || dayIn(f.until, whenZone) === dayIn(now, whenZone);
}

/** "1 h 15 min", "45 min", "2 h": a span of minutes in words. */
export function fmtMinutes(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return `${h} h ${m} min`;
  return h ? `${h} h` : `${m} min`;
}

/** Time left from `now` to `at`, on the minute: "1 h 15 min left", or null once it has passed. */
export function timeLeft(at, now = Date.now()) {
  const minutes = Math.ceil((at - now) / MIN);
  return minutes > 0 ? `${fmtMinutes(minutes)} left` : null;
}

export const quoted = (title) => `“${title}”`;

/** A project's state as said after its name (review H2): the words of the five states, else the state itself. */
const STATE_SAID = { paused: 'paused', idea: 'idea', done: 'finished', dropped: 'dropped' };
/** "Garden (paused)" for a project that is not active; its name alone when active or of a server with no states. */
export const projectLabel = (p) => (p.status && p.status !== 'active' ? `${p.name} (${STATE_SAID[p.status] ?? p.status})` : p.name);
const NOT_ACTIVE_SAID = { paused: 'is paused', idea: 'is an idea', done: 'is finished', dropped: 'is dropped' };
/** Why a task is not planned (review H2): "“Garden” is paused: not planned." `status` of its project. */
export const notPlannedWords = (name, status) => `${quoted(name)} ${NOT_ACTIVE_SAID[status] ?? 'is not active'}: not planned.`;
/**
 * The server's `not_planned` of a task (review H2) in words, or null: its project's state (8a), or
 * that it waits (8b), with the project beside it when that is not active either. A reason this page
 * does not know (a newer server) draws nothing.
 */
export function describeNotPlanned(np) {
  if (np?.reason === 'waiting') return np.project ? `Not planned while it waits, and ${quoted(np.project.name)} is not active.` : 'Not planned while it waits.';
  if (!np?.project || !String(np.reason).startsWith('project_')) return null;
  return notPlannedWords(np.project.name, np.reason.slice('project_'.length));
}
const capitalise = (text) => text.charAt(0).toUpperCase() + text.slice(1);

/** A day said short, on the plan's clock: "today", "Tue" within six days, "Dec 18" beyond, "Dec 18, 2028" more than a year away. */
export function shortDay(ts, now = Date.now(), zone = whenZone) {
  if (dayIn(ts, zone) === dayIn(now, zone)) return 'today';
  const tz = zone ? { timeZone: zone } : {};
  if (Math.abs(ts - now) < 6 * DAY) return new Date(ts).toLocaleDateString([], { weekday: 'short', ...tz });
  // More than a year away, with its year (review L9).
  const year = Math.abs(ts - now) > 365 * DAY ? { year: 'numeric' } : {};
  return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric', ...year, ...tz });
}

/** The follow-up of a wait: "I'll ask Fri" ahead, "the follow-up was Sun" once it has passed. */
const followUpWords = (ts, now) => (ts > now ? `I'll ask ${shortDay(ts, now)}` : `the follow-up was ${shortDay(ts, now)}`);

/**
 * A task's wait (`waiting`, a server from 8b on) in one line, or null: "Waits on Sam since Tue",
 * "… · I'll ask Fri", "After “Draft”", "Waits on Sam · planned, it is due Fri" (a date is never hidden
 * by a wait), "After “Draft”, which is after this: planned" (a circle blocks nothing). `deadline`:
 * the task's date, when it has one.
 */
export function describeWaiting(w, { now = Date.now(), deadline = null } = {}) {
  if (!w) return null;
  const after = w.after ? `after ${quoted(w.after.title)}` : null;
  if (w.circular) return `${capitalise(after ?? 'after another task')}, which is after this: planned`;
  const since = !w.planned && w.on && w.since != null ? ` since ${shortDay(w.since, now)}` : '';
  const head = w.on ? `Waits on ${w.on}${since}${after ? `, ${after}` : ''}` : capitalise(after);
  const tail = [];
  if (w.on && w.follow_up_ts != null) tail.push(followUpWords(w.follow_up_ts, now));
  if (w.planned) tail.push(deadline != null ? `planned, it is due ${shortDay(deadline, now)}` : 'planned while its session is open');
  return [head, ...tail].join(' · ');
}

/**
 * What "It's here" did, from the task in the reply (PATCH, a server from 8b on): it no longer waits, or, when it
 * comes after another task too, what it waits for now.
 */
export function arrivedWords(title, on, task) {
  const w = task?.waiting;
  if (!w) return `${quoted(title)} no longer waits.`;
  return `${quoted(title)} no longer waits on ${on}. ${describeWaiting(w)}.`;
}

/** Each refusal of a wait the server names at its field (400 `fields`), in words. */
const WAIT_REFUSALS = {
  waiting_on: { invalid: 'Say who or what, in up to 120 characters.' },
  follow_up_ts: { invalid: 'Pick a time after now and within a year.', needs_waiting_on: 'Say who or what it waits on first.' },
  after_task_id: {
    circular: 'That task comes after this one: they would wait on each other (circular).', too_long: 'That chain of tasks is longer than 50.',
    closed: 'That task is done.', invalid: 'That task is not there.',
  },
};
/** A refusal at one of the waiting fields in words; a word this page does not know, as the server gave it. */
export const waitRefusalWords = (field, code) => WAIT_REFUSALS[field]?.[code] ?? `Flow cannot take this: ${code}.`;

// ---------- "Am I forgetting anything?" (GET /open-loops, a server from 8b on) and a project's marks ----------

const many = (n, one, more) => `${n} ${n === 1 ? one : more}`;
/** Each thing the answer cannot know, in a few words; null for one this page does not know. */
const LOOP_DOUBTS = {
  captures_pending: (u) => `${many(u.count, 'thing you said is', 'things you said are')} not sorted`,
  inbox_open: (u) => `${many(u.count, 'item in the inbox is', 'items in the inbox are')} open`,
  calendar_failed: (u) => `the ${u.sources.join(', ')} calendar${u.sources.length > 1 ? 's' : ''} could not be read`,
  plan_stale: () => 'the plan is not up to date',
  unplaced: (u) => `${many(u.count, 'task has', 'tasks have')} no place in the plan`,
};
/** Why the answer is not complete, said first: "Flow cannot be sure: 2 things you said are not sorted; …." */
export function describeLoopsDoubt(unknowns = []) {
  const said = unknowns.map((u) => LOOP_DOUBTS[u.type]?.(u)).filter(Boolean);
  return said.length ? `Flow cannot be sure: ${said.join('; ')}.` : 'Flow cannot be sure.';
}

const LOOP_GROUPS = {
  dates: 'Dates that do not fit', unplaced: 'With no place in the plan', no_room: 'No room', waiting: 'Waiting', inbox: 'In the inbox', projects: 'Projects',
  nothing_left: 'No time left, not marked done', closed_projects: 'In finished or dropped projects', resting_projects: 'In paused projects or ideas',
  starts_later: 'Starting after the planned days',
};
const CLOSED_WORDS = { done: 'finished', dropped: 'dropped' };
/** A group of the answer by its kind; one this page does not know by its own word. */
export const loopGroupTitle = (kind) => LOOP_GROUPS[kind] ?? capitalise(String(kind).replace(/_/g, ' '));

/** An item that is not of a kind this page knows: its task or project by name, else "An item". */
const someItem = (x) => {
  if (x.task_id) return { text: quoted(x.title ?? 'a task'), task_id: x.task_id };
  if (x.project_id) return { text: quoted(x.name ?? 'a project'), project_id: x.project_id };
  return { text: 'An item' };
};
const LOOP_ITEMS = {
  dates: (x, now) => ({
    text: [`${quoted(x.title)}, due ${shortDay(x.deadline_ts, now)}`, x.short_minutes > 0 ? `${fmtMinutes(x.short_minutes)} short` : null, x.waiting ? 'it waits' : null].filter(Boolean).join(' · '),
    task_id: x.task_id,
  }),
  unplaced: (x) => ({ text: quoted(x.title), task_id: x.task_id }),
  no_room: (x) => ({ text: x.short_minutes > 0 ? `${quoted(x.title)} · ${fmtMinutes(x.short_minutes)} with no room` : quoted(x.title), task_id: x.task_id }),
  waiting: (x, now) => {
    const head = [quoted(x.title), x.on ? `on ${x.on}` : null, x.after ? `after ${quoted(x.after.title)}` : null].filter(Boolean).join(' ');
    const flags = x.flags ?? [];
    const text = [
      x.on && x.since != null ? `${head} since ${shortDay(x.since, now)}` : head,
      x.follow_up_ts != null && x.follow_up_ts <= now ? `the follow-up was ${shortDay(x.follow_up_ts, now)}` : null,
      flags.includes('dated') ? 'it has a date and stays planned' : null,
      flags.includes('circular') ? 'on a circle: planned' : null,
    ].filter(Boolean).join(' · ');
    return { text, task_id: x.task_id };
  },
  inbox: (x) => ({ text: `${x.title ? quoted(x.title) : 'An item'} (${x.kind})` }),
  nothing_left: (x) => ({ text: quoted(x.title), task_id: x.task_id }),
  starts_later: (x, now) => ({ text: x.earliest_start_ts != null ? `${quoted(x.title)} · starts ${shortDay(x.earliest_start_ts, now)}` : quoted(x.title), task_id: x.task_id }),
  closed_projects: (x) => ({
    text: x.project ? `${quoted(x.title)} · in ${quoted(x.project.name)}, ${CLOSED_WORDS[x.project.status] ?? 'not active'}` : quoted(x.title),
    task_id: x.task_id,
  }),
  projects: (x) => (x.mark === 'over_limit'
    ? { text: `${x.active} projects are active; the limit is ${x.limit}.` }
    : { text: `${quoted(x.name)}: ${x.said}`, project_id: x.project_id }),
};
/** One item of a group in words, with the task or project it opens: { text, task_id? , project_id? }. */
export const describeLoopItem = (kind, item, now = Date.now()) => (LOOP_ITEMS[kind] ?? someItem)(item, now);
/**
 * "and 3 more" when a group holds more than it lists; null when every one is shown, or when the group
 * is a count alone (no item listed: its heading says how many).
 */
export const moreWords = (group) => (group.items.length && group.count > group.items.length ? `and ${group.count - group.items.length} more` : null);

/**
 * What an active project lacks (`marks`, GET /projects of a server from 8b on), as one quiet line:
 * the first mark's words, and "nearly done" beside it; a kind this page does not know prints its
 * words. Null when there is none.
 */
export function describeMarks(marks = []) {
  const first = marks.find((m) => m.kind !== 'nearly_done' && m.said);
  const near = marks.find((m) => m.kind === 'nearly_done' && m.said);
  const said = [first?.said, near?.said].filter(Boolean);
  return said.length ? said.join(' · ') : null;
}

/** What a reason of a recommendation says, as a phrase (no capital, no stop). */
const REASON_PHRASES = {
  event_now: (r, now) => `you are in it until ${fmtWhen(r.end_ts, now)}`,
  leave_by: (r, now) => (r.at <= now ? 'leave now' : `leave by ${fmtWhen(r.at, now)}`),
  break_due: (r, now) => `a break is planned until ${fmtWhen(r.end_ts, now)}`,
  sleep: (r, now) => `nothing is planned until ${fmtWhen(r.end_ts, now)}`,
  // A soft date that slips is later than meant; only a hard one is "short". Never "0 min".
  at_risk: (r) => {
    const by = r.short_minutes > 0 ? fmtMinutes(r.short_minutes) : null;
    if (r.deadline_kind === 'soft') return by ? `it will be later than you meant, by ${by}` : 'it will be later than you meant';
    return by ? `it is ${by} short of its date` : 'it is short of time for its date';
  },
  past_recommended_start: (r, now) => `it should have been started by ${fmtWhen(r.at, now)}`,
  // A hard date is a promise; a soft one is a wish, said more gently.
  deadline: (r, now) => (r.deadline_kind === 'hard' ? `it must be done by ${fmtWhen(r.deadline_ts, now)}` : `you meant to finish it by ${fmtWhen(r.deadline_ts, now)}`),
  planned_now: (r, now) => `it is planned now, until ${fmtWhen(r.end_ts, now)}`,
  planned_next: (r, now) => `it is the next thing planned, at ${fmtWhen(r.start_ts, now)}`,
  in_progress: () => 'you have started it',
  asap: () => 'it is marked as soon as possible',
  continues_project: () => 'it carries on the same project',
  fits_before: (r, now) => `it fits before ${fmtWhen(r.at, now)}`,
  time_is_yours: (r, now) => (r.until == null ? 'nothing needs you for the rest of the day' : `nothing needs you until ${fmtWhen(r.until, now)}`),
  work_hours: (r, now) => `working hours until ${fmtWhen(r.end_ts, now)}`,
  nothing_fits: () => 'nothing planned fits before then',
  // A focus session (a server from 6b on).
  in_session: (r, now) => `you are on it until ${fmtWhen(r.until, now)}`,
  paused: (r, now) => `it is paused since ${fmtWhen(r.since, now)}`,
  // A tired day (a server from Phase 10 on): a light task offered first.
  easy_now: () => 'it is easy, for a tired day',
};

/**
 * Today's few at home (`today.upkeep`, a server from Phase 10 on) as the line shows them:
 * { session: [{ id, name, minutes }], minutes, past: [{ id, name, minutes }], done } — `done`: nothing
 * is left today and something was done. Null when there is nothing to say: no item kept up, or nothing
 * due and nothing done. Fields this page does not know are passed over.
 */
export function describeUpkeep(upkeep) {
  if (!upkeep) return null;
  const session = upkeep.session ?? [];
  const past = upkeep.past ?? [];
  if (!session.length && !past.length) return upkeep.done_today?.length ? { session, minutes: 0, past, done: true } : null;
  return { session, minutes: upkeep.session_minutes, past, done: false };
}

/** A name inside a sentence: its first letter small unless it starts a capital run ("TV stand"), as the server says it. */
const inSentence = (name) => (/^[A-Z][a-z]/.test(name) ? `${name.charAt(0).toLowerCase()}${name.slice(1)}` : name);

/** Today's session at home in one line ("At home: trash, dishes · 10 min"), as the phone's glance shows it; null without one. */
export function homeLine(upkeep) {
  const session = upkeep?.session ?? [];
  if (!session.length) return null;
  return `At home: ${session.map((x) => inSentence(x.name)).join(', ')} · ${fmtMinutes(upkeep.session_minutes)}`;
}

/**
 * Where a thing kept up at home stands (GET /upkeep, an item's `state`, `days_since`, `every_days`),
 * in a few words: "due in 3 days", "due tomorrow", "due today", "due" (due since earlier: no count of
 * the days it waited, review L8), "past its longest gap", "paused", "done today"; null for a state this
 * page does not know.
 */
export function describeItem(item) {
  const ahead = item.every_days - item.days_since; // days until due, for an item not due yet
  const since = -ahead; // days since it was due
  switch (item.state) {
    case 'fresh': return ahead === 1 ? 'due tomorrow' : `due in ${ahead} days`;
    case 'due': return since === 0 ? 'due today' : 'due';
    case 'over': return 'past its longest gap';
    case 'paused': return 'paused';
    case 'done_today': return 'done today';
    default: return null;
  }
}

/**
 * Reasons said as a whole sentence of the server's own (`said`), after the phrases: Phase 11's
 * `learned_margin`, why a start is earlier ("Flow allows 50% more time here: when this was set on …").
 * Without its sentence there is nothing to say of it.
 */
const REASON_SENTENCES = new Set(['learned_margin']);
const sentenceOf = (r) => (REASON_SENTENCES.has(r?.term) && typeof r.said === 'string' && r.said ? r.said : null);

/** One reason of a recommendation as a sentence, or null for a term this UI does not know. */
export function describeReason(reason, now = Date.now()) {
  if (REASON_SENTENCES.has(reason?.term)) return sentenceOf(reason);
  const phrase = REASON_PHRASES[reason?.term];
  return phrase ? `${capitalise(phrase(reason, now))}.` : null;
}

/**
 * The reasons this UI knows, as one sentence ("It should have been started by 14:00; it must be done by
 * Fri 12:00."), then the server's own sentences (the learned margin), or null.
 */
export function describeWhy(reasons = [], now = Date.now()) {
  // An older server gives `at_risk` no date kind: it is the kind of the date given with it.
  const kind = reasons.find((r) => r.term === 'deadline')?.deadline_kind;
  const phrases = reasons.filter((r) => REASON_PHRASES[r.term]).map((r) => REASON_PHRASES[r.term](r.term === 'at_risk' ? { deadline_kind: kind, ...r } : r, now));
  const said = [phrases.length ? `${capitalise(phrases.join('; '))}.` : null, ...reasons.map(sentenceOf)].filter(Boolean);
  return said.length ? said.join(' ') : null;
}

// ---------- The last seven days (a server from Phase 11 on, `can.week`; GET /briefing?kind=week) ----------

/** The lines of the week this page shows, in the server's order (server/src/week.js WEEK_TERMS, then the estimate). */
const WEEK_LINES = new Set(['week_done', 'week_focus', 'week_dates', 'week_projects', 'week_home', 'week_learned', 'estimate']);
/** The one suggestion's kinds (week.js SUGGESTIONS). */
const WEEK_SUGGESTIONS = new Set(['suggest_date', 'suggest_pause', 'suggest_finish', 'suggest_time', 'overload']);
/** Said when there is no line and no suggestion, as the server says it. */
export const NOTHING_THIS_WEEK = 'There is nothing to say about the last seven days.';
const saidOf = (x, kinds) => kinds.has(x?.term) && typeof x.said === 'string' && x.said !== '';

/**
 * The last seven days as the page shows them: { lines: [sentence], suggestion: { term, said, task_id?,
 * project_id? } | null }, each line in the server's words. A line or a suggestion of a kind this page
 * does not know is left out; with nothing at all, the one sentence. Null without an answer.
 */
export function describeWeek(reply) {
  if (!reply) return null;
  const lines = (reply.lines ?? []).filter((l) => saidOf(l, WEEK_LINES)).map((l) => l.said);
  const suggestion = saidOf(reply.suggestion, WEEK_SUGGESTIONS) ? reply.suggestion : null;
  return { lines: lines.length || suggestion ? lines : [NOTHING_THIS_WEEK], suggestion };
}

/**
 * The next action (or an alternative) in words: { line, why } — `line` the one thing to do, `why`
 * one sentence or null — or null for a kind this UI does not know. Never "free" in working hours.
 */
export function describeAction(action, now = Date.now()) {
  if (!action) return null;
  const until = action.until == null ? null : fmtWhen(action.until, now);
  const known = (term) => action.reason?.some((r) => r.term === term);
  switch (action.kind) {
    case 'task': return { line: action.title, why: describeWhy(action.reason, now) };
    case 'event': return { line: `${action.title} until ${until}`, why: null };
    case 'prepare': return {
      line: action.title ? `Get ready for ${quoted(action.title)}` : 'Time to leave',
      why: describeWhy(action.reason.filter((r) => r.term === 'leave_by'), now),
    };
    case 'rest': return known('sleep')
      ? { line: 'Rest: it is the night', why: describeWhy(action.reason, now) }
      : { line: until ? `Take a break until ${until}` : 'Take a break', why: null };
    case 'free': return {
      line: until ? `This time is yours until ${until}.` : 'This time is yours for the rest of the day.',
      why: known('nothing_fits') ? 'Nothing planned fits before then.' : null,
    };
    case 'idle': {
      // A block of the plan coming before the window ends is what is next: named, with its time.
      const coming = action.reason.find((r) => r.term === 'planned_next' && r.title);
      if (known('work_hours') && coming) return { line: `Working hours. Nothing until ${quoted(coming.title)} at ${fmtWhen(coming.start_ts, now)}.`, why: null };
      return known('work_hours')
        ? { line: `Working hours until ${fmtWhen(action.reason.find((r) => r.term === 'work_hours').end_ts, now)}. Nothing is planned.`, why: null }
        : { line: until ? `Something is due, but nothing fits before ${until}.` : 'Something is due, but nothing fits now.', why: null };
    }
    default: return null;
  }
}

/** What covers now: "Write report, until 15:00", "Break until 15:15", or null. */
export function describeCurrent(current, now = Date.now()) {
  if (!current) return null;
  const until = fmtWhen(current.end_ts, now);
  if (current.kind === 'task') return `${current.title}, until ${until}`;
  if (current.kind === 'break') return `Break until ${until}`;
  if (current.kind === 'event') return `${current.title} until ${until}`;
  if (current.kind === 'travel') return `On the way${current.title ? ` to ${quoted(current.title)}` : ''} until ${until}`;
  return null;
}

/** Something Flow does not know, in words ("2 things you said are not sorted yet"), or null for a type this UI does not know. */
export function describeUnknown(u) {
  if (u.type === 'captures_pending') return u.count === 1 ? '1 thing you said is not sorted yet' : `${u.count} things you said are not sorted yet`;
  if (u.type === 'inbox_open') return u.count === 1 ? '1 item in the inbox is open' : `${u.count} items in the inbox are open`;
  if (u.type === 'calendar_failed') return `the ${u.sources.join(', ')} calendar${u.sources.length > 1 ? 's' : ''} could not be read`;
  if (u.type === 'plan_stale') return 'the plan could not be brought up to date';
  return null;
}

/** What ends free time, after its time: "then leave for “Dentist”", or null. A soft date is said more gently. */
export function describeBoundary(b) {
  if (!b) return null;
  if (b.kind === 'event') return b.leave ? `then leave for ${quoted(b.title)}` : `then ${quoted(b.title)} starts`;
  if (b.kind === 'pin') return `then ${quoted(b.title)}, which you pinned`;
  if (b.kind === 'obligation') return b.firm ? `then start ${quoted(b.title)} to be safe for its date` : `then start ${quoted(b.title)} to keep it on track`;
  if (b.kind === 'planned') return `then ${quoted(b.title)} is planned`;
  if (b.kind === 'work_hours') return 'then work starts';
  if (b.kind === 'sleep') return 'then it is bedtime';
  return null;
}

/**
 * Free or not, in words: { free, text } — "Free until 18:30", "Free for the rest of today",
 * "Working hours until 17:00", "In “Dentist” until 15:00", "Not free: “Report” should be started
 * now" — or null for a context this UI does not know. Free is said only when the server says so.
 */
export function describeFreedom(f, now = Date.now(), { taskNow = null } = {}) {
  if (!f) return null;
  const at = (ts) => fmtWhen(ts, now);
  if (f.free) return { free: true, text: freeCountsDown(f, now) ? `Free until ${at(f.until)}` : 'Free for the rest of today' };
  const b = f.because ?? {};
  if (f.context === 'work_hours') return { free: false, text: `Working hours until ${at(b.at)}` };
  if (f.context === 'event') return { free: false, text: `In ${quoted(b.title)} until ${at(b.at)}` };
  if (f.context === 'travel') return { free: false, text: `On the way until ${at(b.at)}` };
  if (f.context === 'sleep') return { free: false, text: `Night until ${at(b.at)}` };
  // The task recommended (`taskNow`) is named there already: said once.
  if (f.context === 'own_time' && b.kind === 'block') return { free: false, text: b.id != null && b.id === taskNow ? `Planned until ${at(b.at)}` : `${quoted(b.title)} is planned until ${at(b.at)}` };
  if (f.context === 'own_time' && b.kind === 'obligation') {
    return { free: false, text: `Not free: ${quoted(b.title)} should be started ${b.at <= now ? 'now' : `by ${at(b.at)}`}` };
  }
  return null;
}

/** A hard date the plan cannot meet: "“Report” is 1 h 30 min short for Fri 12:00." */
export const describeCaution = (c, now = Date.now()) => `${quoted(c.title)} is ${fmtMinutes(c.short_minutes)} short for ${fmtWhen(c.deadline_ts, now)}.`;

/** The next commitment: "Dentist 16:00 · leave by 15:15". */
export function describeCommitment(c, now = Date.now(), { places = false } = {}) {
  if (!c) return null;
  const leaves = c.leave_at != null && c.leave_at < c.start_ts;
  // A server that remembers places (12a): a time to leave that goes by the way remembered for the place says so.
  const remembered = places && leaves && c.way?.from === 'place' && c.way.minutes > 0 ? ` (${c.way.minutes} min, as last time)` : '';
  const leave = leaves ? ` · leave by ${fmtWhen(c.leave_at, now)}${remembered}` : '';
  return `${c.title} ${fmtWhen(c.start_ts, now)}${leave}`;
}

/**
 * Navigate (12a): a link that hands an event's location, as written, to the phone's maps app, which
 * searches it. Flow sends it nowhere and holds no coordinates (`0,0` is the scheme's "search this").
 */
export const navigateHref = (location) => `geo:0,0?q=${encodeURIComponent(location)}`;

/** Open and flexible time left today: "2 h 15 min open, 1 h planned for things that can move.", or null when both are zero. */
export function describeOpen(f) {
  const open = f?.open_minutes_today ?? 0;
  const flexible = f?.flexible_minutes_today ?? 0;
  if (!open && !flexible) return null;
  if (!flexible) return `${fmtMinutes(open)} open today.`;
  if (!open) return `${fmtMinutes(flexible)} planned today for things that can move.`;
  return `${fmtMinutes(open)} open, ${fmtMinutes(flexible)} planned for things that can move.`;
}

/** GET /api/today as a server from P5 on answers it, or null when `value` is not that. */
export const todayOf = (value) => (value && value.next_action && value.freedom ? value : null);

/**
 * Until when an answer of GET /api/today holds by the clock alone: the earliest of when its
 * recommendation stops, the next necessary change, the end of free time, the end of the firm
 * blocks and the start of the next planned block (`next_block`, from a newer server). After it the answer is read again (the plan itself is followed through the revision).
 */
export function todayValidUntil(today) {
  const ends = [today.next_action?.until, today.next_transition?.at, today.freedom?.until, today.firm_until, today.next_block?.start_ts].filter(Number.isFinite);
  return ends.length ? Math.min(...ends) : Infinity;
}

/** A date in words: a hard one must be met, a soft one was meant (said more gently). */
const owedBy = (o, now) => {
  if (o.deadline_ts == null) return 'as soon as possible';
  return o.deadline_kind === 'hard' ? `must be done by ${fmtWhen(o.deadline_ts, now)}` : `meant for ${fmtWhen(o.deadline_ts, now)}`;
};

/**
 * One row of GET /obligations (or of today.obligations) in words: its date, and where it stands.
 * A soft date that slips is said gently; a state this UI does not know says nothing.
 */
export function describeObligation(o, now = Date.now()) {
  const head = `${quoted(o.title)} — ${owedBy(o, now)}`;
  const hard = o.deadline_kind === 'hard';
  // Never "0 min short": without a number the words say where it stands without one.
  const short = o.short_minutes > 0 ? fmtMinutes(o.short_minutes) : null;
  const later = short ? `${head} · later than you meant, by ${short}` : `${head} · later than you meant`;
  switch (o.state) {
    case 'protected': return o.planned_start != null ? `${head} · planned from ${fmtWhen(o.planned_start, now)}` : head;
    // A start the server could not check with its planner (`estimated`) is said as "about".
    case 'due_to_start': return o.estimated ? `${head} · about time to start` : `${head} · start now`;
    case 'at_risk': return !hard ? later : short ? `${head} · ${short} short` : `${head} · short of time`;
    case 'behind': return !hard ? later : short ? `${head} · no longer fits, ${short} short` : `${head} · no longer fits`;
    case 'later': return `${head} · after the plan's horizon`;
    default: return null;
  }
}

/** today.overload in one or two plain sentences, or null when there is nothing to say. */
export function describeOverload(o) {
  if (!o) return null;
  const areas = [['work needs', o.work], ['personal things need', o.personal]]
    .filter(([, a]) => a && a.needed_minutes > a.available_minutes)
    .map(([name, a]) => `${name} ${fmtMinutes(a.needed_minutes)} and ${fmtMinutes(a.available_minutes)} ${a.available_minutes === 1 ? 'is' : 'are'} free`);
  const parts = [];
  if (areas.length) parts.push(`More is asked than there is time for: ${areas.join('; ')}.`);
  if (o.at_risk) parts.push(o.at_risk === 1 ? 'One deadline cannot be met as planned.' : `${o.at_risk} deadlines cannot be met as planned.`);
  if (o.unplanned_minutes) parts.push(`${fmtMinutes(o.unplanned_minutes)} of work has no room yet.`);
  return parts.length ? parts.join(' ') : null;
}

/** A check changes nothing; every answer says so. */
export const CHECK_CHANGES_NOTHING = 'Nothing has been changed or reserved.';

/**
 * The answer of GET /freedom/check in words: { verdict, lines }. The verdict is one sentence; the
 * lines say what would move, what would be late, what stays, and always that nothing was changed.
 */
export function describeCheck(c, now = Date.now()) {
  const lateWords = (l) => (l.deadline_kind === 'hard'
    ? `${quoted(l.title)} must be done by ${fmtWhen(l.deadline_ts, now)} and would be ${fmtMinutes(l.short_minutes)} short`
    : `${quoted(l.title)} would be later than you meant (${fmtWhen(l.deadline_ts, now)}), by ${fmtMinutes(l.short_minutes)}`);
  const lines = [];
  let verdict;
  // Tonight is answered in one sentence that names it and its hours.
  const tonight = c.span?.name === 'tonight' ? ` (${fmtWhen(c.span.from, now)}–${fmtWhen(c.span.to, now)})` : null;
  if (c.verdict === 'no') {
    verdict = tonight ? `No, not tonight${tonight}: ${lateWords(c.late[0])}.` : `No: ${lateWords(c.late[0])}.`;
    lines.push(c.largest
      ? `You could take ${c.largest.exact ? 'at most ' : ''}${fmtMinutes(c.largest.minutes)}, until ${fmtWhen(c.largest.to, now)}.`
      : 'Not even 15 minutes is free of that.');
    for (const l of c.late.slice(1)) lines.push(`Also: ${lateWords(l)}.`);
  } else if (c.verdict === 'yes_but') {
    verdict = tonight ? `Yes, you can take tonight off${tonight}, but not everything stays on time.` : 'Yes, but not everything stays on time.';
    for (const l of c.late) lines.push(`${lateWords(l)}.`.replace(/^./, (x) => x.toUpperCase()));
    if (c.unplanned_minutes) lines.push(`${fmtMinutes(c.unplanned_minutes)} of planned work would find no room.`);
  } else {
    verdict = tonight ? `Yes, you can take tonight off${tonight}: nothing would be late.` : 'Yes. Nothing would be late.';
  }
  if (c.moved_count) {
    const later = c.moved.filter((m) => m.later_day).length;
    lines.push(`${c.moved_count === 1 ? '1 thing' : `${c.moved_count} things`} planned then would move${later ? ', some to another day' : ''}.`);
  }
  for (const p of c.pinned_inside ?? []) lines.push(`${quoted(p.title)} is pinned at ${fmtWhen(p.start_ts, now)} and stays.`);
  for (const x of c.caution ?? []) lines.push(`⚠ ${describeCaution(x, now)}`);
  if (c.status === 'estimated') lines.push('This is an estimate: Flow is missing something.');
  lines.push(CHECK_CHANGES_NOTHING);
  return { verdict, lines };
}

/**
 * Whether a planned block may still move (a server from P5 on): it starts after `firmUntil` (Today's
 * firm_until), is not pinned, and its task has no hard date. Without Today nothing is said to move.
 */
export function isTentative(block, task, firmUntil) {
  if (firmUntil == null) return false;
  return block.start_ts > firmUntil && !block.locked && !(task?.deadline_ts != null && task.deadline_kind === 'hard');
}

const ORDER_WORDS = {
  in_progress: (other) => `it was started and ${other} was not`,
  asap: (other) => `it is marked as soon as possible and ${other} is not`,
  deadline: (other) => `its date comes before that of ${other}`,
  priority: (other) => `it matters more than ${other}`,
  age: (other) => `it was added before ${other}`,
};
const RULE_WORDS = {
  recovery: 'a break next to it was shortened for a deadline',
  transitions: 'switching time next to it was dropped for a deadline',
  utilisation: 'it uses time Flow would have kept free, for a deadline',
};
const BLOCK_PHRASES = {
  pinned: () => 'you put it here',
  in_progress: () => 'it is under way',
  deadline_first: (r, now) => `it must be done by ${fmtWhen(r.deadline_ts, now)}, so it goes first`,
  relaxed: (r) => RULE_WORDS[r.rule] ?? null,
  earliest_start: () => 'it is the earliest you said it may start',
  kept: (r, now) => `it has stood here since ${fmtWhen(r.since, now)}`,
  // The server names a task of the same area that could have used this time and was placed after it.
  order: (r, now, taskMap) => {
    const words = ORDER_WORDS[r.by]?.(taskMap[r.task_id] ? quoted(taskMap[r.task_id].title) : 'another task');
    return words ? `${words}, which could also use this time` : null;
  },
  first_free: () => 'it is the first free time in your hours',
  placed: () => 'the plan fitted it around what it placed first',
  tentative: () => 'it may still move: only the next two hours are fixed',
};

/** The reasons of GET /explain?type=block in one sentence ("Why here: …"), or null when none is known. */
export function describeBlockWhy(reasons = [], now = Date.now(), taskMap = {}) {
  const words = reasons.map((r) => BLOCK_PHRASES[r.term]?.(r, now, taskMap) ?? null).filter(Boolean);
  return words.length ? `Why here: ${words.join('; ')}.` : null;
}

// ---------- The journal: recent changes, undo, what Flow does by itself (a server from 6a on, docs/API.md §4c) ----------
// The server writes each change's summary and each refusal's sentence; these say only what it sends as a code.

/** Why a plan was made (`placed.reason`, as GET /api/status names reasons), as the end of a sentence. */
const PLAN_REASONS = {
  tick: 'as the day went on',
  retry: 'as the day went on',
  startup: 'when Flow started',
  'calendar.synced': 'after a calendar changed',
  'task.changed': 'after a task changed',
  'event.changed': 'after an event changed',
  'block.locked': 'after a block was pinned or let go',
  manual: 'when you asked to plan again',
  'profile.changed': 'after your day shape changed',
  'settings.changed': 'after your settings changed',
  'day.profile': 'after a day’s type or hours changed',
  'day.started': 'when you started your day',
  'day.reset': 'when you planned the rest of the day again',
  'time.off': 'when you took time off',
  'journal.undo': 'after a change was taken back',
  'capture.processed': 'after something you said was sorted',
};

/** Since when a block is where it is (GET /explain?type=block `placed`): "Here since Tue 14:05, after a calendar changed.", or null. */
export function describePlaced(placed, now = Date.now()) {
  if (!placed) return null;
  const why = PLAN_REASONS[placed.reason];
  return `Here since ${fmtWhen(placed.at, now)}${why ? `, ${why}` : ''}.`;
}

const WHY_NOT = {
  repeating: 'Repeating events cannot be taken back here.',
  // The travel of an event a calendar owns (an imported event's travel, 12a). Not "it happened on a
  // calendar": the owner gave it here. A place it taught is cleared under Settings, Ways there.
  calendar: 'The event belongs to its calendar, so its travel cannot be taken back here. A way there it taught can be cleared under Settings, Ways there.',
  is_undo: 'This was an undo.',
  too_large: 'Too large to take back.',
  too_old: 'Older than a week.',
  fact: 'That is a record of time worked, so it stays.',
  // Phase 11: what Flow learned would be worked out again the next morning; it is cleared instead.
  learned: 'Clear it under What Flow does by itself.',
  // Phase 12a: a remembered way cleared (and every line whose only images were of it).
  cleared: 'Cleared for good, so it cannot be taken back.',
};

/** Why a change cannot be taken back (a line's `why_not`), in one sentence, or null. */
export const describeWhyNot = (code) => WHY_NOT[code] ?? null;

/** A day in words, weekday first ("Monday 14 January"), on `zone`'s clock (by default the server's, setWhenZone). */
export function longDay(ts, zone = whenZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', ...(zone ? { timeZone: zone } : {}) })
    .formatToParts(ts).map((p) => [p.type, p.value]));
  return `${parts.weekday} ${parts.day} ${parts.month}`;
}

/**
 * One value of what Flow learned (GET /learning `values`, Phase 11) as its line under the switch:
 * "‘Shed repairs’ · 50% more time before a date · since Monday 14 January"; a kind of activity is not
 * quoted. Switched off (`enabled` false), a value says it is not used. Switched on, a value not in force
 * (the owner's own margin is as high: a server before review M2 lists it) is not shown: null.
 */
export function describeLearned(value, { enabled = true } = {}) {
  if (enabled && !value.in_force) return null;
  const name = value.scope === 'project' ? `‘${value.name}’` : value.name;
  const since = Number.isFinite(value.changed_at) ? ` · since ${longDay(value.changed_at)}` : '';
  return `${name} · ${value.percent}% more time before a date${since}${value.in_force ? '' : ' · not used: switched off'}`;
}

/** Who made a change: null for the owner, "Flow" (also any kind this UI does not know), a buddy's name, "Said to Flow" or "Another app" for an integration. */
export function describeActor(line, buddies = []) {
  const [kind, id] = String(line.actor).split(/:(.*)/);
  if (kind === 'user') return null;
  if (kind === 'system') return 'Flow';
  if (kind === 'buddy') return buddies.find((b) => b.id === id)?.name ?? 'A buddy';
  if (kind === 'integration') return line.capture_id ? 'Said to Flow' : 'Another app';
  // A kind this UI does not know (a newer server's) is not the owner: it is Flow's.
  return 'Flow';
}

const LEVELS = { auto: 'Does it', notify: 'Does it and tells you', confirm: 'Never by itself' };

/** A level of GET /autonomy in words, or null for one this UI does not know. */
export const describeLevel = (level) => LEVELS[level] ?? null;

// ---------- Acting on the day: Reset My Day and taking time off (a server from 6a on, docs/API.md §4c.4, §4c.5) ----------
// No sentence counts what was not done (R-27-03): it says what was planned, what moved and what is short.

const things = (n) => (n === 1 ? '1 thing' : `${n} things`);
/** Where what moved went: '' (within the day), ' to another day' (all of it), ', some to another day'. */
const laterWords = (count, moved, all) => {
  const later = moved.filter((m) => m.later_day).length;
  if (!later) return '';
  return later === count ? all : ', some to another day';
};

/** The reply of POST /day/reset in words: { said, cautions } — "Planned the rest of today again. 2 things moved to another day." */
export function describeReset(r, now = Date.now()) {
  const cautions = (r.short ?? []).map((c) => describeCaution(c, now));
  if (!r.changed) return { said: 'Nothing needed to move.', cautions };
  const count = r.moved_count ?? 0;
  const moved = count ? ` ${things(count)} moved${laterWords(count, r.moved ?? [], ' to another day') || ' within today'}.` : '';
  return { said: `Planned the rest of today again.${moved}`, cautions };
}

/**
 * The reply of POST /freedom/take that held the time (201, or `already`) in words: { verdict, lines }.
 * The time is held as an ordinary event, "Time off"; what it cost is said, as the check said it would.
 */
export function describeTaken(r, now = Date.now()) {
  const times = `${fmtWhen(r.event.start_ts, now)}–${fmtWhen(r.event.end_ts, now)}`;
  if (r.already) return { verdict: `That time is already yours: ${quoted(r.event.title)}, ${times}.`, lines: [] };
  const lines = (r.late ?? []).map((l) => (l.deadline_kind === 'hard'
    ? `${quoted(l.title)} must be done by ${fmtWhen(l.deadline_ts, now)} and is now ${fmtMinutes(l.short_minutes)} short.`
    : `${quoted(l.title)} will be later than you meant (${fmtWhen(l.deadline_ts, now)}), by ${fmtMinutes(l.short_minutes)}.`));
  if (r.unplanned_minutes) lines.push(`${fmtMinutes(r.unplanned_minutes)} of planned work found no room.`);
  const count = r.moved_count ?? 0;
  if (count) lines.push(`${things(count)} planned then moved${laterWords(count, r.moved ?? [], ', to another day')}.`);
  for (const p of r.pinned_inside ?? []) lines.push(`${quoted(p.title)} is pinned at ${fmtWhen(p.start_ts, now)} and stays.`);
  return { verdict: `${r.forced ? 'Taken anyway' : 'Taken'}. ${quoted(r.event.title)} is on your calendar, ${times}.`, lines };
}

// ---------- A focus session (a server from 6b on, docs/API.md §4d) ----------

/**
 * The minutes a session has run at `now`: what the server counted when Today was read (`asOf`, its
 * `now`), plus, while it runs, the whole minutes since. Paused, it does not count.
 */
export function activeMinutes(session, now, asOf) {
  const since = session.state === 'running' ? Math.max(0, Math.floor((now - asOf) / MIN)) : 0;
  return session.active_minutes + since;
}

/**
 * The session in one line: { state: 'running' | 'paused' | null, line } — "Write report · 1 h 12 min ·
 * until 16:00", "Write report · paused since 14:30 · held until 16:00". A state this UI does not
 * know is the title alone, with no state (and so no buttons). Null without a session.
 */
export function describeSession(session, now, asOf) {
  if (!session) return null;
  if (session.state === 'running') {
    const ran = activeMinutes(session, now, asOf);
    return { state: 'running', line: `${session.title} · ${ran ? fmtMinutes(ran) : 'just started'} · until ${fmtWhen(session.until, now)}` };
  }
  if (session.state === 'paused') {
    const held = session.held && session.until != null ? ` · held until ${fmtWhen(session.until, now)}` : '';
    return { state: 'paused', line: `${session.title} · paused since ${fmtWhen(session.paused_at, now)}${held}` };
  }
  return { state: null, line: session.title };
}

/**
 * What a session step did that the page says once on Today: the session another start stopped
 * ("Stopped “Mow the lawn” after 25 min.") and each hard date it made short ("“Tax return” is now
 * short for Fri 12:00."), after a switch or a Stop; what an extension moved ("“Tax” moved.", as the
 * voice says it). → { said: string | null, cautions: [string] } | null
 */
export function describeSessionChange(reply, now = Date.now()) {
  if (!reply) return null;
  const moved = reply.ok === true && reply.moved?.length ? reply.moved : null;
  const said = reply.ended?.ended_how === 'switched' ? `Stopped ${quoted(reply.ended.title)} after ${fmtMinutes(reply.ended.active_minutes)}.`
    : moved ? `${quoted(moved[0].title)}${moved.length > 1 ? ` and ${moved.length - 1} more` : ''} moved.` : null;
  const cautions = (reply.consequences?.short ?? []).map((x) => `${quoted(x.title)} is now short for ${fmtWhen(x.deadline_ts, now)}.`);
  return said || cautions.length ? { said, cautions } : null;
}

/** A session the clock ended (Today's `session_ended`): "“Write report” ended at 16:00.", or null. */
export function describeSessionEnded(ended, now) {
  if (!ended) return null;
  return ended.ended_how === 'lapsed' && ended.ended_at != null ? `${quoted(ended.title)} ended at ${fmtWhen(ended.ended_at, now)}.` : `${quoted(ended.title)} ended.`;
}

const STOP_WORDS = {
  event: (s, at) => `${quoted(s.title)} needs you from ${at}`,
  pin: (s, at) => `${quoted(s.title)} is pinned from ${at}`,
  sleep: (s, at) => `it is bedtime at ${at}`,
  work_hours: (s, at) => `work starts at ${at}`,
};

/**
 * A refused extension (POST /focus/extend `ok: false`) in words: { said, fits } — "Not now: “Tax
 * return” would miss Fri 12:00 by 30 min." — and the longest extension that would fit (minutes), or null.
 */
export function describeRefusal(r, now = Date.now()) {
  let why = 'there is no room for more';
  if (r.stop) why = (STOP_WORDS[r.stop.kind] ?? ((s, at) => `something fixed comes at ${at}`))(r.stop, fmtWhen(r.stop.at, now));
  else if (r.late?.length) why = `${quoted(r.late[0].title)} would miss ${fmtWhen(r.late[0].deadline_ts, now)} by ${fmtMinutes(r.late[0].short_minutes)}`;
  return { said: `Not now: ${why}.`, fits: r.largest?.minutes ?? null };
}

/** Whether a refused extension is refused only for a hard date it would cost: then, and only then, it may be taken anyway. */
export const costsAHardDate = (r) => !r.stop && (r.late ?? []).some((l) => l.deadline_kind === 'hard');

// ---------- When Flow is closed: Home Assistant (a server from 7b on, docs/API.md §4f) ----------

/**
 * The channel's state in one plain line (GET /nudges/channel `home_assistant`): "Working.", "Not tested
 * yet.", "Home Assistant has not answered since 15:10.", "Home Assistant refused the token." (only after a 401 or
 * 403), "Home Assistant does not know that phone.", "Off.". A
 * state this page does not know is "Not known.", never shown as working.
 */
export function describeChannelState(ha, now = Date.now()) {
  switch (ha?.state) {
    case 'off': return 'Off.';
    case 'untested': return 'Not tested yet.';
    case 'ok': return 'Home Assistant accepts Flow\'s messages.';
    case 'failing': return ha.last_ok_at != null ? `Home Assistant has not answered since ${fmtWhen(ha.last_ok_at, now)}.` : 'Home Assistant has not answered.';
    case 'refused': return 'Home Assistant refused the token.';
    case 'no_service': return 'Home Assistant does not know that phone.';
    default: return 'Not known.';
  }
}

/**
 * The fold's state line (review L4): what stops anything being sent comes first (Flow set to stay
 * silent, no address, no token), then the channel's state.
 */
export function describeReach(ha, now = Date.now()) {
  if (ha?.state === undefined) return describeChannelState(ha, now);
  if (ha.nudges_on === false) return 'Nothing is sent: Flow is set to stay silent until asked.';
  if (!ha.url) return 'Not set up.';
  if (!ha.token_set) return 'No token. Paste one to use Home Assistant.';
  return describeChannelState(ha, now);
}

/** Why a request to Home Assistant came to nothing (`error` of POST /nudges/test or /nudges/channel/devices), in words. */
const CHANNEL_ERRORS = {
  not_set: 'Enter the address and the token first.',
  unreachable: 'Flow could not reach that address.',
  refused: 'Home Assistant refused the token.',
  no_service: 'Home Assistant does not know that phone.',
};
export const describeChannelError = (error) => CHANNEL_ERRORS[error] ?? 'Home Assistant answered in a way Flow does not know.';

/** POST /nudges/test in words: "Sent. Check your phone." or why not. */
export const describeChannelTest = (reply) => (reply?.ok ? 'Sent. Check your phone.' : describeChannelError(reply?.error));

/** A refused save of `notify` (PUT /settings `fields`), in words, or null when no field of it was named. */
export function describeNotifyRefusal(fields = {}) {
  const named = Object.entries(fields ?? {}).filter(([k]) => k.startsWith('notify.'));
  if (!named.length) return null;
  const [key, why] = named[0];
  if (why === 'not_ready') return key.startsWith('notify.speaker') ? 'The speaker needs its entity (and, for a media player, a voice).' : 'Flow needs the address, the phone and the token first.';
  if (key.endsWith('.url')) return 'Flow cannot use that address: it starts with http:// or https://, with nothing after a path.';
  if (key.endsWith('.service')) return 'That is not the name of a notify service (like mobile_app_pixel_9).';
  if (key.endsWith('.entity') || key.endsWith('.tts')) return 'That is not an entity (like media_player.kitchen).';
  return `Flow cannot use that (${key}).`;
}

/**
 * What Home Assistant needs so the buttons on a notification answer Flow (docs/HOME_ASSISTANT.md §5.3),
 * with this server's address filled in: the rest_command and the one automation.
 */
export function relayYaml(origin) {
  return `# Assumed, not tried: Home Assistant 2024.10 or later (the triggers:, trigger: and action: keys).
# configuration.yaml
rest_command:
  flow_nudge_answer:
    url: "${origin}/api/nudges/answer"
    method: post
    content_type: "application/json"
    timeout: 10
    headers:
      authorization: !secret flow_notify_token
    payload: '{{ {"action": action} | tojson }}'

# One automation (in the automation editor: Edit in YAML)
alias: Flow notification buttons
triggers:
  - trigger: event
    event_type: mobile_app_notification_action
conditions:
  - condition: template
    value_template: "{{ trigger.event.data.action.startswith('FLOW_') }}"
actions:
  - action: rest_command.flow_nudge_answer
    data:
      action: "{{ trigger.event.data.action }}"
`;
}

/**
 * Which brief Today offers at `now` (the plan's clock, setWhenZone): the day in brief before 5 PM, the
 * day in review from then. `day`: the owner's day as the server names it (GET /api/today `day`, by
 * the day's rollover): while the clock's date is past it (1 AM, before the rollover) the day is still
 * the one before, so its review is offered, never "Today in brief" (review L7).
 */
export function briefKind(now = Date.now(), zone = whenZone, day = null) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23', ...(zone ? { timeZone: zone } : {}) })
    .formatToParts(now).map((p) => [p.type, p.value]));
  if (day && `${parts.year}-${parts.month}-${parts.day}` > day) return 'evening';
  return Number(parts.hour) < 17 ? 'morning' : 'evening';
}

// ---------- Projects (a server from 8a on, `can.projects`, docs/API.md §4g) ----------
// No sentence counts what was not done, scores a project or hurries: it says what is, and what an act did.

const tasksWord = (n) => (n === 1 ? '1 task' : `${n} tasks`);
/** How long ago, in days: "today", "yesterday", "12 days ago". */
const daysAgo = (at, now) => {
  const days = Math.floor((now - at) / DAY);
  return days < 1 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`;
};

/**
 * What a change of state took out of the plan (PATCH /projects/:id `left`) in words, or null when it
 * took nothing: "2 tasks left the plan. “Report” has a date and stays planned."
 */
export function describeLeft(left) {
  if (!left) return null;
  const parts = [];
  if (left.unplanned) parts.push(`${tasksWord(left.unplanned)} left the plan.`);
  const dated = left.dated ?? [];
  if (dated.length === 1) parts.push(`${quoted(dated[0].title)} has a date and stays planned.`);
  else if (dated.length > 1) parts.push(`${dated.length} tasks with a date stay planned.`);
  return parts.length ? parts.join(' ') : null;
}

/**
 * The answer of an activation past the limit (409 `over_limit`) in words: { said, rows, impact } —
 * the server's sentence, each active project with its facts ("1 open task · 45 min left · worked on
 * today"), and what activating would do to the plan.
 */
export function describeOverLimit(answer, now = Date.now()) {
  const rows = (answer.active ?? []).map((p) => {
    const work = p.open_tasks ? `${p.open_tasks} open ${p.open_tasks === 1 ? 'task' : 'tasks'} · ${fmtMinutes(p.left_minutes)} left` : 'no open task';
    const touched = p.last_activity_at == null ? 'no work on it' : `worked on ${daysAgo(p.last_activity_at, now)}`;
    return { id: p.id, name: p.name, line: `${work} · ${touched}` };
  });
  const impact = [];
  if (answer.impact?.added_minutes) impact.push(`It would add ${fmtMinutes(answer.impact.added_minutes)} of work in the next seven days.`);
  for (const t of answer.impact?.late ?? []) impact.push(`${quoted(t.title)} would not meet its date, ${fmtWhen(t.deadline_ts, now)}.`);
  return { said: answer.said ?? answer.error ?? '', rows, impact };
}

const GROUPS = [['active', 'Active'], ['paused', 'Paused'], ['idea', 'Ideas'], ['finished', 'Finished lately']];
/** How long a finished or dropped project is listed. */
const FINISHED_SHOWN_MS = 30 * DAY;

/**
 * The Projects tab's groups, in order, none empty: active, paused, ideas, finished lately (done or
 * dropped in the last thirty days), then each state this page does not know under its own word, and
 * last Earlier: done or dropped before that (review M5), so every project stays in reach. A row with
 * no state (a server from before 8a) is active, as it is there. → [{ key, title, projects }]
 */
export function projectGroups(projects, now = Date.now()) {
  const groups = new Map(GROUPS.map(([key, title]) => [key, { key, title, projects: [] }]));
  for (const p of projects) {
    const status = p.status ?? 'active';
    let key = status;
    if (status === 'done' || status === 'dropped') key = p.status_at == null || now - p.status_at > FINISHED_SHOWN_MS ? 'earlier' : 'finished';
    if (!groups.has(key)) groups.set(key, { key, title: key.charAt(0).toUpperCase() + key.slice(1), projects: [] });
    groups.get(key).projects.push(p);
  }
  const earlier = groups.get('earlier');
  groups.delete('earlier');
  return [...groups.values(), ...(earlier ? [earlier] : [])].filter((g) => g.projects.length);
}

/** The first line of a text, trimmed: what a note shows folded. */
export const firstLine = (text) => String(text ?? '').trim().split(/\r?\n/)[0].trim();

/** An address in a note: http or https only, up to a space; punctuation that ends a sentence is not part of it. */
const NOTE_LINK = /https?:\/\/[^\s<>"]+/g;
/**
 * A note as text and links, to draw: [{ text } | { link }]. Only http and https become links; any
 * other address (javascript:, ftp:) stays text.
 */
export function noteParts(text) {
  const parts = [];
  let at = 0;
  for (const m of String(text).matchAll(NOTE_LINK)) {
    const link = m[0].replace(/[.,;:!?)\]]+$/, '');
    if (m.index > at) parts.push({ text: text.slice(at, m.index) });
    parts.push({ link });
    at = m.index + link.length;
  }
  if (at < text.length) parts.push({ text: text.slice(at) });
  return parts;
}

/** Where work was left (a resume, 8a), in one line: "Last time, Tue 4:00 PM: <next step, else the first line>"; null without one. */
export function describeResume(resume, now = Date.now()) {
  if (!resume) return null;
  return `Last time, ${fmtWhen(resume.at, now)}: ${resume.next ?? firstLine(resume.text)}`;
}

// ---------- Signals (a server from 12b on, `can.signals`, docs/API.md §4m) ----------
// A reading is said in the server's own sentence (`said`); the page adds only where it came from and,
// when Flow does not believe it, why. Nothing here counts, scores or hurries.

/**
 * One reading of GET /signals as its line: "Out of bed since 7:40 AM · from ‘Kitchen display’", then,
 * said wrong by the owner, "· you said this is wrong; Flow goes by nothing until it changes", or not
 * believed any more, "· not heard for 13 hours, so Flow goes by nothing", or else, arrived 20 minutes or
 * more after its sensor changed (`late_minutes`), "· arrived 25 minutes after its sensor changed, so it
 * starts no day". A row with no sentence (a
 * newer server's this page cannot say) → null.
 */
export function describeReading(r, now = Date.now()) {
  if (typeof r?.said !== 'string' || !r.said) return null;
  let from = '';
  if (r.from === 'this page') from = ' · from this page';
  else if (typeof r.from === 'string' && r.from) from = ` · from ‘${r.from}’`;
  let why = '';
  if (r.doubted === true) why = ' · you said this is wrong; Flow goes by nothing until it changes';
  else if (r.fresh === false) {
    const hours = Number.isFinite(r.observed_at) ? Math.max(1, Math.floor((now - r.observed_at) / (60 * MIN))) : null;
    why = ` · not heard ${hours === null ? 'lately' : `for ${hours} hour${hours === 1 ? '' : 's'}`}, so Flow goes by nothing`;
  } else if (Number.isInteger(r.late_minutes)) {
    // A server from 14a on: the reading arrived 20 minutes or more after its sensor changed.
    why = ` · arrived ${r.late_minutes} minutes after its sensor changed, so it starts no day`;
  }
  return `${r.said}${from}${why}`;
}

/** The quiet line on Today of a day two devices started: "Day started at 7:42 AM, from two signals". */
export const describeSignalsStart = (at, now = Date.now()) => `Day started at ${fmtWhen(at, now)}, from two signals`;
