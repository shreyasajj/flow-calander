// A tiny in-memory stand-in for the Flow API, installed as global fetch.
// Component tests check what the UI sends and renders; the real server is
// covered by server/test/integration.
import { vi } from 'vitest';

export const H = 60 * 60 * 1000;

/** 'YYYY-MM-DD' of a moment, by the local clock. */
export const localDay = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/**
 * What GET /day answers (a server from P4 on): seven days from today, each the usual day type with
 * work 09:00–17:00, not started. Default: day shape off and no offer. `shape` and `days` (a function
 * of each day and its offset from today) change it. Asked with `?day=&count=`, the fake answers
 * those days instead, made the same way (`range`, not sent as JSON).
 */
export function dayInfo(now = Date.now(), { shape = {}, days = (d) => d } = {}) {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  // Before the rollover (04:00) the day is still yesterday's.
  if (now < midnight.getTime() + 4 * H) midnight.setDate(midnight.getDate() - 1);
  const entry = (offset) => {
    const date = new Date(midnight);
    date.setDate(date.getDate() + offset);
    const start = date.getTime();
    const next = new Date(date);
    next.setDate(next.getDate() + 1);
    return days({
      day: localDay(start), from: start + 4 * H, to: next.getTime() + 4 * H,
      profile: { id: 'usual', name: 'Usual', kind: 'usual' }, override: false, started_at: null, start_source: null,
      windows: [{ start_ts: start + 9 * H, end_ts: start + 17 * H, area: 'work', discretionary: false }], busy: [], sleep: null,
    }, offset);
  };
  const list = Array.from({ length: 7 }, (_, i) => entry(i));
  const info = { today: list[0].day, shape: { on: false, offer: false, ...shape }, days: list };
  // Whole days from today to the local date `day` (noon to noon, so a clock change does not count).
  const offsetOf = (day) => {
    const [y, m, d] = day.split('-').map(Number);
    return Math.round((new Date(y, m - 1, d, 12).getTime() - new Date(midnight).setHours(12)) / (24 * H));
  };
  Object.defineProperty(info, 'range', {
    value: (day, count) => ({ today: info.today, shape: info.shape, days: Array.from({ length: count }, (_, i) => entry(offsetOf(day) + i)) }),
  });
  return info;
}

/** GET /day as a server from P4 on answers it: the days asked for, or `day` as it is when it has no range. */
const dayReply = (day) => (req) => {
  const query = new URL(req.url).searchParams;
  return query.has('day') && day?.range ? day.range(query.get('day'), Number(query.get('count') ?? 1)) : day;
};

/**
 * What GET /today answers (a server from P5 on): working on "Write report" until an hour from now,
 * free from then until three hours from now, when the dentist needs leaving for. `over` changes any
 * field. The fake answers 404 for /today unless a test routes it (an older server).
 */
export function todayInfo(now = Date.now(), over = {}) {
  return {
    now, day: localDay(now), status: 'confirmed', unknowns: [],
    current: { kind: 'task', id: 't1', block_id: 'b1', title: 'Write report', start_ts: now - H, end_ts: now + H },
    next_action: {
      kind: 'task', task_id: 't1', title: 'Write report', until: now + H, minutes: 60,
      reason: [{ term: 'planned_now', start_ts: now - H, end_ts: now + H }, { term: 'deadline', deadline_ts: now + 26 * H, deadline_kind: 'hard' }],
      alternatives: [{ kind: 'task', task_id: 't2', title: 'Mow the lawn', until: now + H, minutes: 30, reason: [{ term: 'planned_next', start_ts: now + 2 * H }] }],
    },
    freedom: {
      free: false, context: 'work_hours', until: null, because: { kind: 'work_hours', at: now + 2 * H, firm: true },
      caution: [], open_minutes_today: 135, flexible_minutes_today: 60,
    },
    next_transition: { at: now + 2.5 * H, kind: 'event', id: 'e1', title: 'Dentist', firm: true, leave: true },
    next_commitment: { type: 'event', id: 'e1', title: 'Dentist', start_ts: now + 3 * H, leave_at: now + 2.5 * H },
    obligations: [], overload: null, firm_until: now + 2 * H,
    ...over,
  };
}

/**
 * A project as GET /projects answers it from 8a: the stored fields and the computed ones (an active
 * project with one open task planned next and no note). `over` changes any field.
 */
export function projectRow(over = {}) {
  return {
    id: 'p1', name: 'Launch', color: '#6c5ce7', created_at: 0, status: 'active', status_at: null, note: '', done_when: '', capture_id: null,
    open_tasks: 1, left_minutes: 60, dated_tasks: 0, last_activity_at: null, next_task: { id: 't1', title: 'Write report' }, last_checkpoint: null,
    ...over,
  };
}

/**
 * A task's `waiting` as every route of a server from 8b on returns it (a wait on a person since a day
 * ago, not planned). `over` changes any field.
 */
export function waitingOf(now = Date.now(), over = {}) {
  return { on: 'Sam', after: null, since: now - 24 * H, follow_up_ts: null, planned: false, circular: false, ...over };
}

/**
 * Today's few at home (`today.upkeep`, a server from Phase 10 on, as upkeep.js sessionOf reads them):
 * Trash and Dishes due, 10 of a 25-minute budget, nothing past its longest gap, nothing done today.
 * `over` changes any field. A server before Phase 10 sends no `upkeep` and no `can.upkeep`.
 */
export function upkeepToday(over = {}) {
  return {
    budget_minutes: 25, done_minutes: 0, session: [{ id: 'u1', name: 'Trash', minutes: 5 }, { id: 'u2', name: 'Dishes', minutes: 5 }], session_minutes: 10,
    past: [], more_due: 0, done_today: [], ...over,
  };
}

/** The starter list GET /upkeep offers while nothing is kept up (server/src/upkeep.js STARTER). */
export const UPKEEP_STARTER = [
  ['Dishes', 1, 2, 5, 0], ['Trash', 3, 5, 5, 0], ['Kitchen', 3, 6, 10, 1], ['Plants', 3, 6, 5, 2], ['Tidying', 4, 8, 10, 3],
  ['Laundry', 7, 10, 20, 4], ['Vacuuming', 7, 14, 15, 5], ['Bathroom', 7, 14, 20, 6], ['Bedroom', 7, 14, 10, 2], ['Appliance care', 90, 120, 20, 30],
].map(([name, every, max, minutes, dueIn]) => ({ name, every_days: every, max_days: max, minutes, due_in_days: dueIn }));

/** One item as GET /upkeep lists it (a server from Phase 10 on): Kitchen, every 3 days, due today. `over` changes any field. */
export function upkeepItem(over = {}) {
  return {
    id: 'u1', name: 'Kitchen', every_days: 3, max_days: 6, minutes: 10, note: '', paused: false, last_done_at: null, state: 'due', days_since: 3, due_day: '2030-01-07', ...over,
  };
}

/**
 * What GET /upkeep answers: `items` (none: the starter list is offered), the budget and the load. `over`
 * changes any field.
 */
export function upkeepList(items = [], over = {}) {
  return {
    budget_minutes: 25, load_minutes: items.length ? 4 : 0, items, today: upkeepToday({ session: [], session_minutes: 0 }),
    ...(items.length ? {} : { starter: UPKEEP_STARTER }), ...over,
  };
}

/**
 * What GET /briefing?kind=week answers (Phase 11, server/src/week.js): two lines and the suggestion to
 * pause ‘Garden plan’. `over` changes any field. A server before Phase 11 has no `can.week` and refuses
 * the kind; the fake answers it only where a test routes GET /briefing.
 */
export function weekReply(now = Date.now(), over = {}) {
  return {
    kind: 'week', from: now - 168 * H, to: now, status: 'confirmed', unknowns: [],
    lines: [
      { term: 'week_done', count: 3, project: { name: 'Shed repairs', count: 2 }, said: 'In the last seven days: 3 tasks done, 2 of them in ‘Shed repairs’.' },
      { term: 'week_home', count: 2, said: 'At home: 2 things done.' },
    ],
    suggestion: { term: 'suggest_pause', project_id: 'p2', said: '‘Garden plan’ has not been touched for 4 weeks. You could pause it.' },
    spoken: 'In the last seven days: 3 tasks done, 2 of them in ‘Shed repairs’. At home: 2 things done. ‘Garden plan’ has not been touched for 4 weeks. You could pause it.',
    ...over,
  };
}

/**
 * One value of GET /learning (Phase 11, server/src/learning-store.js readLearning): 50% more time before a
 * date for ‘Shed repairs’, in force, set on Monday 14 January 2030 at noon (local). `over` changes any field.
 */
export function learnedValue(over = {}) {
  return {
    scope: 'project', key: 'p1', name: 'Shed repairs', percent: 50, in_force: true, observed: 6, median_x100: 150, previous: 0,
    changed_at: new Date(2030, 0, 14, 12).getTime(),
    said: 'Flow allows 50% more time here: when this was set on Monday 14 January, the last 6 finished tasks in ‘Shed repairs’ had taken about 1.5 times their estimates.',
    ...over,
  };
}

/** What GET /learning answers: switched on, the owner's margin 25%, the `values` given. `over` changes any field. */
export function learningReply(values = [], over = {}) {
  return { enabled: true, margin_percent: 25, day: '2030-01-14', values, ...over };
}

/**
 * An event's `way` as every event of a server from Phase 12a carries it (server/src/places.js shownWay):
 * none, known. `over` changes any field. An older server sends no `way`.
 */
export function wayOf(over = {}) {
  return { before_minutes: 0, after_minutes: 0, from: null, label: null, known: true, ...over };
}

/** A made-up place, for every fixture of Phase 12a. */
export const DENTAL = 'Greenway Dental, 4 Mill Lane, Anytown';

/** One remembered way as GET /places lists it (Phase 12a): 40 there, 30 back, two events ahead. `over` changes any field. */
export function placeRow(over = {}) {
  return { key: DENTAL.toLowerCase(), label: DENTAL, before_minutes: 40, after_minutes: 30, updated_at: 0, events_ahead: 2, ...over };
}

/** What GET /places answers: places kept, the rows given. `over` changes any field. A server before 12a answers 404. */
export function placesReply(places = [], over = {}) {
  return { enabled: true, places, ...over };
}

/**
 * One reading as GET /signals lists it (Phase 12b, server/src/signals-read.js readingOf): out of bed
 * since an hour ago, heard then, believed, from ‘Kitchen display’. `over` changes any field. A server
 * before 12b answers 404 for /signals.
 */
export function readingRow(now = Date.now(), over = {}) {
  return {
    key: 'bed.occupied', value: 'off', since: now - H, observed_at: now - H, expires_at: now + 11 * H, fresh: true, doubted: false,
    from: 'Kitchen display', said: 'Out of bed since 7:40 AM', ...over,
  };
}

/** What GET /signals answers: the readings given, in the order given. */
export function signalsReply(readings = []) {
  return { readings };
}

/** The 409 of an activation past the limit (8a), as a Response. `over` changes any field of its body. */
export function overLimit(now = Date.now(), over = {}) {
  const body = {
    error: 'That would be 4 active projects. Your limit is 3.', code: 'over_limit', limit: 3, active_count: 3,
    active: [
      { id: 'p1', name: 'Launch', open_tasks: 1, left_minutes: 45, last_activity_at: now },
      { id: 'p2', name: 'Garden', open_tasks: 3, left_minutes: 240, last_activity_at: now - 12 * 24 * H },
      { id: 'p3', name: 'Taxes', open_tasks: 2, left_minutes: 180, last_activity_at: now - 2 * 24 * H },
    ],
    suggest: { finish: 'p1', pause: 'p2' },
    impact: { added_minutes: 120, late: [] },
    said: 'That would be 4 active projects; your limit is 3. ‘Launch’ has 45 minutes left. ‘Garden’ was last touched 12 days ago.',
    ...over,
  };
  return new Response(JSON.stringify(body), { status: 409, headers: { 'Content-Type': 'application/json' } });
}

export function sampleData(now = Date.now()) {
  const tasks = [
    { id: 't1', title: 'Write report', status: 'todo', priority: 'high', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, project_id: 'p1', description: '' },
    { id: 't2', title: 'Mow the lawn', status: 'todo', priority: 'low', category: 'personal', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: now + 2 * H, project_id: null, description: '' },
    { id: 't3', title: 'Old chore', status: 'done', priority: 'medium', category: 'work', duration_minutes: 30, min_chunk_minutes: 30, deadline_ts: null, project_id: null, description: '' },
  ];
  const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, { enabled: true, start: '09:00', end: '17:00' }]));
  return {
    tasks,
    projects: [{ id: 'p1', name: 'Launch', color: '#6c5ce7' }],
    events: [],
    schedule: {
      blocks: [{ id: 'b1', task_id: 't1', start_ts: now + H, end_ts: now + 2 * H }],
      health: { t1: { atRisk: false, unscheduledMinutes: 0 }, t2: { atRisk: true, unscheduledMinutes: 60, missesDeadline: false } },
    },
    settings: {
      horizonDays: 14, workHours: hours, personalHours: hours, ollama: { url: '', model: '' }, whisper: { url: '', model: '' },
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, autoTimeZone: true,
    },
    buddies: [],
    notifications: [{ id: 'n1', message: 'Bob added a task', kind: 'success', read: 0, created_at: now }],
    inbox: { captures: [], counts: { pending: 0, open_items: 0 } },
    day: dayInfo(now),
  };
}

/**
 * Install a fake fetch. `routes` maps "METHOD /path" (path after /api) to a
 * value or (req) => value | Response. Unmatched requests → 404.
 */
export function installFakeServer({ data = sampleData(), routes = {}, authRequired = false } = {}) {
  const calls = [];
  // The requests not yet answered, so a test can say what was in flight when it gave up (E6).
  const open = new Set();
  const waiting = [];
  const defaults = {
    'GET /auth': { required: authRequired },
    'GET /tasks': () => data.tasks,
    'GET /projects': () => data.projects,
    'GET /events': () => data.events,
    'GET /schedule': () => data.schedule,
    'GET /settings': () => data.settings,
    'GET /buddies': () => data.buddies,
    'GET /notifications': () => data.notifications,
    'GET /captures': () => data.inbox,
    'GET /sources': [],
    'GET /feed-info': { token: 'feedtoken' },
    'GET /tokens': [],
    // Since P3 the server says whether anything changed; `data.revision` moves it in a test.
    'GET /revision': () => ({ revision: data.revision ?? 1 }),
    // Since P4 the days as the owner lives them (day shape, day types, started or not). An older
    // server answers 404: a test overrides it with `undefined`.
    'GET /day': (req) => dayReply(data.day)(req),
    // Since P5 what to do now (GET /today): `data.today` when a test sets it, else 404 as a server
    // before P5 answers, so every test of what came before opens on the calendar.
    'GET /today': () => data.today ?? new Response(JSON.stringify({ error: 'not found' }), { status: 404 }),
    // From 6a, GET /journal, GET /autonomy, POST /day/reset and POST /freedom/take: not routed here, so
    // they answer 404 as a server before 6a does, and write replies carry no `journal`. A test of 6a
    // routes them.
  };
  const table = { ...defaults, ...routes };
  const fetchMock = vi.fn(async (input, init = {}) => {
    const url = new URL(String(input), 'http://ui.test');
    const method = (init.method || 'GET').toUpperCase();
    const apiPath = url.pathname.replace(/^\/api/, '');
    let body = init.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* raw */ } }
    const req = { method, url: url.href, path: apiPath, headers: init.headers || {}, body };
    calls.push(req);
    const handler = table[`${method} ${apiPath}`];
    if (handler === undefined) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    open.add(req);
    try {
      const out = typeof handler === 'function' ? await handler(req) : handler;
      if (out instanceof Response) return out;
      return new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } });
    } finally {
      open.delete(req);
      if (!open.size) for (const resolve of waiting.splice(0)) resolve();
    }
  });
  vi.stubGlobal('fetch', fetchMock);
  const inFlight = () => [...open].map((r) => `${r.method} ${r.path}`);
  /** Resolves once no request is in flight (at once when none is). */
  const idle = () => (open.size ? new Promise((resolve) => { waiting.push(resolve); }) : Promise.resolve());
  return { calls, data, fetch: fetchMock, inFlight, idle };
}

/** A route handler that answers with an API error, e.g. fail(400, 'Title is required'). */
export const fail = (status, error) => () =>
  new Response(JSON.stringify({ error }), { status, headers: { 'Content-Type': 'application/json' } });

/** A route handler that behaves like a dropped connection (fetch rejects). */
export const offline = () => () => { throw new TypeError('Failed to fetch'); };
