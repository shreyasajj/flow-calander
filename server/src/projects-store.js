// Projects as a portfolio, stored (docs/superpowers/plans/2026-12-16-phase-8.md, 8a Tasks 4, 5): the
// list with what each project holds, a project made, changed or given a state (with the limit on
// active projects asked first, and nothing written when it asks), deleted with its notes, and the
// notes left when stopping. Every write is one act of the journal. Takes `db`, `now` and `deps`
// (replan's: getSettings, makeId); never imports ./db.js.
import { actOn, planInput } from './scheduler.js';
import { planSchedule } from './plan.js';
import { profileValues } from './profile.js';
import { quoted } from './journal.js';
import { planAfter } from './focus-sessions.js';
import { PROJECT_COLORS } from './projects.js';
import { STATES, workOf, nextTaskOf, limitFacts, overLimitWords, nextOf, resumeOf, resumeView, notPlannedOf, plannable, marksOf, AHEAD_DAYS, MARK_DAYS } from './portfolio.js';
import { getKv } from './plan-store.js';
import { NOTES } from './undo.js';
import { waitingOf, circularOf, waitView, CHAIN_MAX } from './waiting.js';

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;
/** The longest note and "done when". */
export const NOTE_MAX = 2000;
export const DONE_WHEN_MAX = 300;
const IMPACT_DAYS = 7;

/** A refused request: `code` and the HTTP status the route answers, with what the reply carries. */
export class ProjectError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'ProjectError';
    this.code = code;
    Object.assign(this, extra);
  }
}
const invalid = (field) => new ProjectError('invalid_request', `Invalid ${field}`, { fields: { [field]: 'invalid' } });

/** Everything the computed fields read, once. */
function portfolioOf(db) {
  return {
    projects: db.prepare('SELECT * FROM projects ORDER BY created_at, rowid').all(),
    tasks: db.prepare('SELECT id, title, project_id, status, priority, duration_minutes, done_minutes, deadline_ts, completed_at, created_at FROM tasks').all(),
    sessions: db.prepare('SELECT task_id, started_at FROM focus_sessions').all(),
    checkpoints: db.prepare('SELECT id, project_id, task_id, text, next, created_at FROM checkpoints ORDER BY created_at, rowid').all(),
  };
}

/**
 * What the list's computed fields read, bounded (review: unbounded reads): the open tasks of projects,
 * and per project the latest session started on its tasks, task completed and note left, by aggregate;
 * the waits in force among its open tasks (Phase 8b: the open tasks that wait, and the open tasks they
 * wait on, through the two indexes of 016); `id`: one project only (a write's reply).
 * → { projects, open: Map, started: Map, completed: Map, noted: Map, waiting: Map(task id → wait) }
 */
function listFacts(db, now, id = null) {
  const one = (column) => (id === null ? '' : ` AND ${column} = ?`);
  const args = id === null ? [] : [id];
  const byProject = (rows) => new Map(rows.map((r) => [r.project_id, r]));
  const open = new Map();
  for (const t of db.prepare(`SELECT id, title, project_id, status, priority, duration_minutes, done_minutes, deadline_ts, earliest_start_ts, created_at FROM tasks
    WHERE project_id IS NOT NULL AND status IN ('todo', 'in_progress')${one('project_id')}`).all(...args)) open.set(t.project_id, [...(open.get(t.project_id) ?? []), t]);
  return {
    projects: db.prepare(`SELECT * FROM projects WHERE 1 = 1${one('id')} ORDER BY created_at, rowid`).all(...args),
    open,
    started: byProject(db.prepare(`SELECT t.project_id, MAX(f.started_at) AS at FROM focus_sessions f JOIN tasks t ON t.id = f.task_id
      WHERE t.project_id IS NOT NULL${one('t.project_id')} GROUP BY t.project_id`).all(...args)),
    completed: byProject(db.prepare(`SELECT project_id, MAX(completed_at) AS at FROM tasks WHERE project_id IS NOT NULL${one('project_id')} GROUP BY project_id`).all(...args)),
    noted: byProject(db.prepare(`SELECT c.project_id, c.id, c.text, c.next, c.created_at FROM checkpoints c WHERE c.project_id IS NOT NULL${one('c.project_id')}
      AND c.rowid = (SELECT d.rowid FROM checkpoints d WHERE d.project_id = c.project_id ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1)`).all(...args)),
    waiting: waitsOf(db, one, args),
    // Phase 11: over the last MARK_DAYS by the clock given, (now - 14 days, now].
    recent: recentOf(db, now, one, args),
  };
}

/**
 * Per project, over (now − MARK_DAYS days, now]: the minutes its tasks' sessions not abandoned ran,
 * started in the window; its tasks done in it; its tasks made in it. → Map(project id → { focus, done, added })
 */
function recentOf(db, now, one, args) {
  const from = now - MARK_DAYS * DAY;
  const out = new Map();
  const at = (id) => out.get(id) ?? out.set(id, { focus: 0, done: 0, added: 0 }).get(id);
  for (const r of db.prepare(`SELECT t.project_id, SUM(f.active_ms) AS ms FROM focus_sessions f JOIN tasks t ON t.id = f.task_id
    WHERE t.project_id IS NOT NULL AND f.ended_how IS NOT 'abandoned' AND f.started_at > ? AND f.started_at <= ?${one('t.project_id')} GROUP BY t.project_id`).all(from, now, ...args)) at(r.project_id).focus = Math.floor(r.ms / MIN);
  for (const r of db.prepare(`SELECT project_id, SUM(status = 'done' AND completed_at > ? AND completed_at <= ?) AS done, SUM(created_at > ? AND created_at <= ?) AS added FROM tasks
    WHERE project_id IS NOT NULL${one('project_id')} GROUP BY project_id`).all(from, now, from, now, ...args)) Object.assign(at(r.project_id), { done: r.done, added: r.added });
  return out;
}

/**
 * The waits in force among projects' open tasks: those that wait, and the open tasks they wait on, each
 * read through its index of 016; then each chain followed on by primary key, as waitFacts does, up to
 * CHAIN_MAX, so a circle through tasks of no project is seen as one (review L7).
 */
function waitsOf(db, one, args) {
  const waiting = db.prepare(`${WAIT_SELECT} WHERE waiting_since IS NOT NULL AND status IN ('todo', 'in_progress') AND project_id IS NOT NULL${one('project_id')}`).all(...args);
  if (!waiting.length) return new Map();
  const ids = new Set(waiting.map((t) => t.id));
  const awaited = db.prepare(`${WAIT_SELECT} WHERE status IN ('todo', 'in_progress') AND id IN (SELECT after_task_id FROM tasks WHERE after_task_id IS NOT NULL
    AND status IN ('todo', 'in_progress') AND project_id IS NOT NULL${one('project_id')})`).all(...args).filter((t) => !ids.has(t.id));
  const read = new Map([...waiting, ...awaited].map((t) => [t.id, t]));
  const byKey = db.prepare(`${WAIT_SELECT} WHERE id = ?`);
  for (const t of awaited) {
    let id = t.after_task_id;
    for (let steps = 0; id != null && !read.has(id) && steps < CHAIN_MAX; steps++) {
      const next = byKey.get(id);
      if (!next || !OPEN_STATUS.has(next.status)) break;
      read.set(id, next);
      id = next.after_task_id;
    }
  }
  return waitingOf([...read.values()]);
}

/**
 * One project as every route returns it (the contract "A project"; Phase 8b: `waiting_tasks`,
 * `next_block_at` and `marks`, portfolio.js marksOf). `blocks`: the stored blocks ending after now;
 * `stale`: whether the stored plan is stale.
 */
function viewOf(p, facts, blocks, { now, stale }) {
  const tasks = facts.open.get(p.id) ?? [];
  const last = facts.noted.get(p.id);
  const times = [facts.started.get(p.id)?.at, facts.completed.get(p.id)?.at, last?.created_at, p.status_at].filter((x) => x != null);
  const starts = tasks.map((t) => firstStarts(blocks).get(t.id)).filter((x) => x !== undefined);
  const waits = tasks.filter((t) => facts.waiting.has(t.id));
  // Free work: no date, no wait, and able to start within the days a mark looks at (review L6).
  const ahead = now + AHEAD_DAYS * DAY;
  const free = tasks.filter((t) => t.deadline_ts == null && !facts.waiting.has(t.id) && (t.earliest_start_ts == null || t.earliest_start_ts < ahead)).reduce((sum, t) => sum + Math.max(0, (t.duration_minutes ?? 0) - (t.done_minutes ?? 0)), 0);
  const worked = facts.started.get(p.id)?.at != null || facts.completed.get(p.id)?.at != null || tasks.some((t) => t.done_minutes > 0);
  const view = {
    ...p,
    ...workOf(p, tasks),
    last_activity_at: times.length ? Math.max(...times) : null,
    next_task: nextTaskOf(p, tasks, blocks),
    last_checkpoint: last ? { id: last.id, at: last.created_at, text: last.text, next: last.next } : null,
    waiting_tasks: waits.length,
    next_block_at: starts.length ? Math.min(...starts) : null,
    focus_minutes_14d: facts.recent.get(p.id)?.focus ?? 0,
    done_14d: facts.recent.get(p.id)?.done ?? 0,
    added_14d: facts.recent.get(p.id)?.added ?? 0,
  };
  return { ...view, marks: marksOf({ ...view, free_left_minutes: free, worked }, { now, stale }) };
}

/** The earliest start of each task's blocks in `blocks`, made once per list of blocks. */
const FIRST = new WeakMap();
function firstStarts(blocks) {
  let map = FIRST.get(blocks);
  if (!map) {
    map = new Map();
    for (const b of blocks) if (!(map.get(b.task_id) <= b.start_ts)) map.set(b.task_id, b.start_ts);
    FIRST.set(blocks, map);
  }
  return map;
}

/** Whether the stored plan is stale, as Today's unknowns say it (today.js unknownsOf): one kv read and one row. */
const staleOf = (db) => getKv(db, 'plan_dirty') !== undefined || !db.prepare('SELECT 1 FROM plans LIMIT 1').get();

const OPEN_STATUS = new Set(['todo', 'in_progress']);
const WAIT_SELECT = 'SELECT id, title, status, waiting_on, waiting_since, follow_up_ts, after_task_id FROM tasks';

/**
 * What the waits of `list` rest on, read as little as it needs (Phase 8b): for a list, the open tasks
 * in one read; for one task, its chain of after_task_id by primary key (at most CHAIN_MAX + 1 reads).
 * → the open tasks waitingOf and circularOf are asked about
 */
function waitFacts(db, list, many) {
  if (many) return db.prepare(`${WAIT_SELECT} WHERE status IN ('todo', 'in_progress')`).all();
  const [task] = list;
  if (!OPEN_STATUS.has(task.status)) return [];
  const byKey = db.prepare(`${WAIT_SELECT} WHERE id = ?`);
  const chain = [task];
  const seen = new Set([task.id]);
  for (let id = task.after_task_id; id != null && !seen.has(id) && chain.length <= CHAIN_MAX;) {
    const next = byKey.get(id);
    if (!next || !OPEN_STATUS.has(next.status)) break;
    chain.push(next);
    seen.add(id);
    id = next.after_task_id;
  }
  return chain;
}

/**
 * Tasks as the API returns them (review H2; Phase 8b): an open task the planner is not given gains
 * `not_planned` ({ reason: 'waiting', project? } when a wait in force keeps it out, else { reason:
 * 'project_…', project: { id, name } }); an open task with a wait in force, or on a circle, gains
 * `waiting` (waiting.js waitView, with `planned`: whether it is in the planner's input all the same).
 * Every other task is returned as stored. Takes one task or a list; reads two small tables and the
 * waits (waitFacts).
 */
export function withNotPlanned(db, tasks) {
  const many = Array.isArray(tasks);
  const list = many ? tasks : [tasks];
  const projects = new Map(db.prepare('SELECT id, name, status FROM projects').all().map((p) => [p.id, p]));
  const held = new Set(db.prepare('SELECT task_id FROM focus_sessions WHERE open = 1').all().map((s) => s.task_id));
  const open = waitFacts(db, list, many);
  const waiting = waitingOf(open);
  const circle = circularOf(open);
  const byId = new Map(open.map((t) => [t.id, t]));
  const out = list.map((t) => {
    const project = t.project_id ? projects.get(t.project_id) : undefined;
    const why = notPlannedOf(t, project, held, waiting);
    const onCircle = circle.has(t.id);
    const after = onCircle ? byId.get(t.after_task_id) : null;
    const wait = OPEN_STATUS.has(t.status) ? waitView(t, waiting.get(t.id), { planned: plannable(t, project, held, waiting), circular: onCircle, after: after && { id: after.id, title: after.title } }) : null;
    return why || wait ? { ...t, ...(wait ? { waiting: wait } : {}), ...(why ? { not_planned: why } : {}) } : t;
  });
  return many ? out : out[0];
}

/** A task's `waiting` as Today's next action carries it, or null (one task: its chain by key). */
export function waitingView(db, taskId) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  return task ? withNotPlanned(db, task).waiting ?? null : null;
}

/** GET /api/projects: every project, oldest first, with what it holds. Writes nothing. */
export function listProjects(db, now) {
  const facts = listFacts(db, now);
  const blocks = db.prepare('SELECT task_id, start_ts FROM schedule_blocks WHERE end_ts > ?').all(now);
  const stale = staleOf(db);
  return facts.projects.map((p) => viewOf(p, facts, blocks, { now, stale }));
}

/** One project as the routes return it, or null: its own rows only, not the whole list. */
export function projectView(db, now, id) {
  const facts = listFacts(db, now, id);
  const blocks = db.prepare('SELECT b.task_id, b.start_ts FROM schedule_blocks b JOIN tasks t ON t.id = b.task_id WHERE b.end_ts > ? AND t.project_id = ?').all(now, id);
  return facts.projects.length ? viewOf(facts.projects[0], facts, blocks, { now, stale: staleOf(db) }) : null;
}

const text = (body, key, max) => {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) throw invalid(key);
  return value;
};

/** The fields of a request, checked. Absent fields are undefined. */
function fieldsOf(body, { create }) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw invalid('body');
  const out = {};
  if (create || body.name !== undefined) {
    if (typeof body.name !== 'string' || !body.name.trim()) {
      if (create) throw new ProjectError('invalid_request', 'Name is required', { fields: { name: 'required' } });
    } else out.name = body.name.trim();
  }
  if (body.color !== undefined && body.color !== null && body.color !== '') {
    if (typeof body.color !== 'string') throw invalid('color');
    out.color = body.color;
  }
  if (body.status !== undefined) {
    if (!(create ? ['idea', 'active'] : STATES).includes(body.status)) throw invalid('status');
    out.status = body.status;
  }
  out.note = text(body, 'note', NOTE_MAX);
  out.done_when = text(body, 'done_when', DONE_WHEN_MAX);
  if (body.force !== undefined && typeof body.force !== 'boolean') throw invalid('force');
  out.force = body.force === true;
  if (body.instead !== undefined && typeof body.instead !== 'string') throw invalid('instead');
  out.instead = body.instead;
  if (body.dated !== undefined && !DATED_WAYS.includes(body.dated)) throw invalid('dated');
  out.dated = body.dated ?? 'keep';
  return out;
}

/**
 * The limit's answer when one more active project would be over it, or null (the contract "The
 * limit's answer"). One what-if plan for the impact. Writes nothing.
 */
export function limitAnswer(db, now, deps, project) {
  const all = portfolioOf(db);
  const limit = profileValues(db).projects.limit;
  const facts = limitFacts({ ...all, limit, except: project.id });
  if (!facts.over) return null;
  const impact = impactOf(db, now, deps, project, all);
  const { error, said } = overLimitWords(facts, limit, now, impact);
  return {
    error, code: 'over_limit', limit, active_count: facts.active_count, active: facts.active, suggest: facts.suggest, impact, said,
  };
}

/**
 * What activating `project` would do to the plan (Phase 8b F1, Decision 24): its minutes placed in the
 * next seven days, and of its own open undated work the minutes the what-if plan finds no room for
 * before the horizon. `late` is always empty: hard dates are planned first and undated work last, and
 * kept positions are kept, so a further project delays nothing placed (kept for older pages).
 * null when it has no open undated task.
 */
function impactOf(db, now, deps, project, all) {
  const mine = all.tasks.filter((t) => t.project_id === project.id && ['todo', 'in_progress'].includes(t.status));
  const undated = new Set(mine.filter((t) => t.deadline_ts == null).map((t) => t.id));
  if (!undated.size) return null;
  const input = planInput(db, now, deps, { active: project.id });
  const plan = planSchedule({ ...input, options: false, makeId: () => 'what-if' });
  const ids = new Set(mine.map((t) => t.id));
  const end = now + IMPACT_DAYS * DAY;
  const added = plan.blocks.filter((b) => ids.has(b.task_id)).reduce((sum, b) => sum + Math.max(0, Math.min(b.end_ts, end) - Math.max(b.start_ts, now)), 0);
  const unplaced = plan.issues.filter((i) => i.kind === 'no_room_in_horizon' && undated.has(i.task_id)).reduce((sum, i) => sum + i.shortfall_minutes, 0);
  return { added_minutes: Math.round(added / MIN), late: [], unplaced_minutes: unplaced, horizon_days: input.settings.horizonDays };
}

/** The ids of the tasks the planner is given now. */
const plannedIds = (db, now, deps) => new Set(planInput(db, now, deps).tasks.map((t) => t.id));

/** The verb's words for a change of state. */
const STATE_SUMMARY = { idea: 'kept as an idea', active: 'activated', paused: 'paused', done: 'finished', dropped: 'dropped' };
/**
 * What becomes of a project's open tasks with a date when it is finished or dropped (review M6):
 * kept planned (as before, the default), marked done, or their dates removed (then they leave the plan).
 */
export const DATED_WAYS = ['keep', 'done', 'undate'];
const datedSaid = (way, n) => {
  if (way === 'done') return `${n === 1 ? '1 task' : `${n} tasks`} with a date marked done`;
  return n === 1 ? "1 task's date removed" : `${n} tasks' dates removed`;
};

/**
 * Check a request that would make a project active. → { reason, instead } (instead: the project paused
 * in its place). Throws ProjectError over_limit (409, with the answer) or invalid_request.
 */
function asked(db, now, deps, project, { force, instead }) {
  if (instead !== undefined) {
    const other = db.prepare('SELECT * FROM projects WHERE id = ?').get(instead);
    if (!other || other.status !== 'active' || other.id === project.id) throw new ProjectError('invalid_request', 'Invalid instead', { fields: { instead: 'invalid' } });
    return { instead: other };
  }
  const answer = limitAnswer(db, now, deps, project);
  if (!answer) return {};
  if (!force) throw new ProjectError('over_limit', answer.error, { answer });
  return { reason: { override: 'over_limit', limit: answer.limit, active_count: answer.active_count } };
}

/** What a change of state took out of the plan, and the dated tasks that stay. */
function leftOf(db, project, before, after) {
  const open = db.prepare("SELECT id, title, deadline_ts FROM tasks WHERE project_id = ? AND status IN ('todo', 'in_progress') ORDER BY deadline_ts, created_at").all(project.id);
  return {
    unplanned: open.filter((t) => before.has(t.id) && !after.has(t.id)).length,
    dated: project.status === 'active' ? [] : open.filter((t) => t.deadline_ts != null).map((t) => ({ task_id: t.id, title: t.title, deadline_ts: t.deadline_ts })),
  };
}

/**
 * POST /api/projects. A request naming `status: 'active'` is asked against the limit; one naming no
 * status (an older client) makes an active project as before and is never asked.
 * → { project, journal }; throws ProjectError
 */
export function createProject(db, now, deps, body, who) {
  const f = fieldsOf(body ?? {}, { create: true });
  const project = {
    id: deps.makeId(), name: f.name, color: f.color ?? PROJECT_COLORS[0], created_at: now, status: f.status ?? 'active',
    status_at: f.status === undefined ? null : now, note: f.note ?? '', done_when: f.done_when ?? '', capture_id: null,
  };
  const { reason, instead } = f.status === 'active' ? asked(db, now, deps, project, f) : {};
  const { journal, link, owe } = actOn(db, {
    ...who, verb: 'project.create', summary: `Project ${quoted(project.name)} added${instead ? ` instead of ${quoted(instead.name)}` : ''}`,
    entity: { type: 'project', id: project.id }, ...(reason ? { reason } : {}),
  }, () => {
    db.prepare(`INSERT INTO projects (id, name, color, created_at, status, status_at, note, done_when, capture_id)
      VALUES (@id, @name, @color, @created_at, @status, @status_at, @note, @done_when, @capture_id)`).run(project);
    if (instead) db.prepare("UPDATE projects SET status = 'paused', status_at = ? WHERE id = ?").run(now, instead.id);
  }, { makeId: deps.makeId, now: () => now });
  const schedule = instead ? planAfter(db, 'project.state', now, deps, { link, owe }) : undefined;
  return { project: projectView(db, now, project.id), journal, ...(schedule ? { schedule } : {}) };
}

/**
 * PATCH /api/projects/:id. Name, colour and notes are one `project.update`; a change of state is one
 * `project.state` that replans inside the act and answers `schedule` and `left`. Only a change to
 * active, named by the request, is asked against the limit.
 * → { project, journal, schedule?, left? }; throws ProjectError
 */
export function changeProject(db, now, deps, id, body, who) {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!project) throw new ProjectError('not_found', 'Not found');
  const f = fieldsOf(body ?? {}, { create: false });
  const next = {
    ...project, name: f.name ?? project.name, color: f.color ?? project.color, note: f.note ?? project.note, done_when: f.done_when ?? project.done_when,
  };
  const stateChange = f.status !== undefined && f.status !== project.status;
  if (stateChange) Object.assign(next, { status: f.status, status_at: now });
  const fieldsChange = ['name', 'color', 'note', 'done_when'].some((k) => next[k] !== project[k]);
  if (!stateChange && !fieldsChange) return { project: projectView(db, now, id), journal: null };
  const { reason, instead } = stateChange && f.status === 'active' ? asked(db, now, deps, project, f) : {};
  const before = stateChange ? plannedIds(db, now, deps) : null;
  // Finished or dropped with tasks that have a date: those the owner chose to close or undate, in this
  // same act. A task with its session open is left to the session.
  const dated = stateChange && ['done', 'dropped'].includes(next.status) && f.dated !== 'keep'
    ? db.prepare(`SELECT id FROM tasks WHERE project_id = ? AND status IN ('todo', 'in_progress') AND deadline_ts IS NOT NULL
      AND id NOT IN (SELECT task_id FROM focus_sessions WHERE open = 1)`).all(id).map((t) => t.id)
    : [];
  const summary = stateChange
    ? `${quoted(next.name)} ${STATE_SUMMARY[next.status]}${instead ? ` instead of ${quoted(instead.name)}` : ''}${dated.length ? `; ${datedSaid(f.dated, dated.length)}` : ''}`
    : `Project ${quoted(next.name)} changed`;
  const { journal, link, owe } = actOn(db, {
    ...who, verb: stateChange ? 'project.state' : 'project.update', summary, entity: { type: 'project', id }, ...(reason ? { reason } : {}),
  }, () => {
    db.prepare('UPDATE projects SET name = @name, color = @color, note = @note, done_when = @done_when, status = @status, status_at = @status_at WHERE id = @id').run(next);
    if (instead) db.prepare("UPDATE projects SET status = 'paused', status_at = ? WHERE id = ?").run(now, instead.id);
    const close = f.dated === 'done'
      ? db.prepare("UPDATE tasks SET status = 'done', completed_at = @now, updated_at = @now, version = version + 1 WHERE id = @id")
      : db.prepare("UPDATE tasks SET deadline_ts = NULL, deadline_kind = 'soft', updated_at = @now, version = version + 1 WHERE id = @id");
    for (const taskId of dated) close.run({ now, id: taskId });
  }, { makeId: deps.makeId, now: () => now });
  if (!stateChange) return { project: projectView(db, now, id), journal };
  const schedule = planAfter(db, 'project.state', now, deps, { link, owe });
  return { project: projectView(db, now, id), journal, schedule, left: leftOf(db, next, before, plannedIds(db, now, deps)) };
}

/**
 * DELETE /api/projects/:id: its notes first, by statement (so the journal sees each), then its tasks
 * unassigned, then the project; one act. → { journal }
 */
export function deleteProject(db, now, deps, id, who) {
  const project = db.prepare('SELECT name FROM projects WHERE id = ?').get(id);
  const { journal } = actOn(db, {
    ...who, verb: 'project.delete', summary: () => `Project ${quoted(project.name)} deleted`, entity: { type: 'project', id },
  }, () => {
    db.prepare('DELETE FROM checkpoints WHERE project_id = ?').run(id);
    // Phase 9: what was remembered under it is kept, under no project (by statement, so undo files it again).
    db.prepare('UPDATE memories SET project_id = NULL, updated_at = ? WHERE project_id = ?').run(now, id);
    // Unassigning is a change to each task: a device holding the old version is told.
    db.prepare('UPDATE tasks SET project_id = NULL, version = version + 1, updated_at = ? WHERE project_id = ?').run(now, id);
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  }, { makeId: deps.makeId, now: () => now });
  return { journal };
}

// ---------- Checkpoints (Task 5) ----------

/** The longest note. */
export const CHECKPOINT_MAX = 4000;
export const SOURCES = ['typed', 'said', 'phone'];
/** A stop this recent is the one a note with no subject belongs to. */
export const RECENT_STOP_MS = 30 * MIN;

// A task's notes released inside the act that removes it (undo.js, so an undone creation does too).
export { releaseTaskNotes } from './undo.js';

/** Phase 9: an undo that brings a project back to active past the limit is never refused; it says so. */
export const overLimitNote = (n, limit) => `${n} projects are active, over the limit of ${limit}.`;
NOTES.push((db, entry) => {
  // Only an undo that made a project active: one that was not (or was gone) and is again (review L3).
  const back = db.prepare("SELECT before, after FROM journal_changes WHERE entry_id = ? AND tbl = 'projects' AND before IS NOT NULL").all(entry.id)
    .some((image) => JSON.parse(image.before).status === 'active' && JSON.parse(image.after ?? 'null')?.status !== 'active');
  if (!back) return null;
  const limit = profileValues(db).projects.limit;
  const n = db.prepare("SELECT COUNT(*) AS n FROM projects WHERE status = 'active'").get().n;
  return n > limit ? overLimitNote(n, limit) : null;
});

/** A checkpoint row as the routes return it. */
const checkpointOf = (db, id) => db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id);

/** The text of a note, checked: 1 to 4000 characters once trimmed. → the trimmed text */
function noteText(value) {
  const t = typeof value === 'string' ? value.trim() : '';
  if (!t || t.length > CHECKPOINT_MAX) throw invalid('text');
  return t;
}

/**
 * Where a note with nothing named belongs: the task of the open session, else of the session that
 * ended most recently within 30 minutes. → { task, session_id } | null
 */
function subjectNow(db, now) {
  const s = db.prepare('SELECT id, task_id FROM focus_sessions WHERE open = 1').get()
    ?? db.prepare('SELECT id, task_id FROM focus_sessions WHERE open IS NULL AND ended_at IS NOT NULL AND ended_at >= ? AND ended_at <= ? ORDER BY ended_at DESC LIMIT 1').get(now - RECENT_STOP_MS, now);
  if (!s) return null;
  return { task: db.prepare('SELECT id, title, project_id FROM tasks WHERE id = ?').get(s.task_id), session_id: s.id };
}

/** " for ‘<project or task>’", or '' for a note whose subject is gone (one left before the review's fix). */
const forName = (db, row) => {
  const name = row.project_id ? db.prepare('SELECT name FROM projects WHERE id = ?').get(row.project_id)?.name
    : row.task_id ? db.prepare('SELECT title FROM tasks WHERE id = ?').get(row.task_id)?.title : undefined;
  return name === undefined ? '' : ` for ${quoted(name)}`;
};

/** A note's id made by the client, so a request sent again after a lost reply keeps it once (review M9). */
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * POST /api/checkpoints: the owner's words, kept whole, with the sentence that is the next step. One
 * act; no replan. A client's `id` already kept with the same words is that note again, with nothing
 * written (`repeated: true`). → { checkpoint, journal, repeated? }; throws ProjectError (invalid_request,
 * needs_subject, not_found, id_taken)
 */
export function addCheckpoint(db, now, deps, body, who) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw invalid('body');
  const text = noteText(body.text);
  if (body.id != null && (typeof body.id !== 'string' || !CLIENT_ID.test(body.id))) throw invalid('id');
  const kept = body.id != null ? checkpointOf(db, body.id) : null;
  if (kept && kept.text === text) return { checkpoint: kept, journal: null, repeated: true };
  if (kept) throw new ProjectError('id_taken', 'Another note has this id');
  for (const key of ['project_id', 'task_id', 'session_id', 'capture_id']) if (body[key] != null && typeof body[key] !== 'string') throw invalid(key);
  const source = body.source ?? 'typed';
  if (!SOURCES.includes(source)) throw invalid('source');
  let task = null;
  let projectId;
  let sessionId = body.session_id ?? null;
  if (body.task_id != null) {
    task = db.prepare('SELECT id, title, project_id FROM tasks WHERE id = ?').get(body.task_id);
    if (!task) throw new ProjectError('not_found', 'No such task');
    projectId = task.project_id;
  } else if (body.project_id != null) {
    if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(body.project_id)) throw new ProjectError('not_found', 'No such project');
    projectId = body.project_id;
  } else if (body.session_id != null) {
    // The session named is the subject, however long ago it ended and whatever runs now (review M3):
    // the phone's Note names the session it was typed on.
    const s = db.prepare('SELECT task_id FROM focus_sessions WHERE id = ?').get(body.session_id);
    task = s && db.prepare('SELECT id, title, project_id FROM tasks WHERE id = ?').get(s.task_id);
    if (!task) throw new ProjectError('not_found', 'No such session');
    projectId = task.project_id;
  } else {
    const found = subjectNow(db, now);
    if (!found) throw new ProjectError('needs_subject', 'Say which project or task this note is for');
    ({ task } = found);
    projectId = task.project_id;
    sessionId = found.session_id;
  }
  const row = {
    id: body.id ?? deps.makeId(), project_id: projectId, task_id: task?.id ?? null, session_id: sessionId, capture_id: body.capture_id ?? null,
    text, next: nextOf(text), source, created_at: now, updated_at: now,
  };
  const { journal } = actOn(db, {
    ...who, verb: 'checkpoint.add', summary: `Note kept${forName(db, row)}`, entity: { type: 'checkpoint', id: row.id },
  }, () => db.prepare(`INSERT INTO checkpoints (id, project_id, task_id, session_id, capture_id, text, next, source, created_at, updated_at)
    VALUES (@id, @project_id, @task_id, @session_id, @capture_id, @text, @next, @source, @created_at, @updated_at)`).run(row), { makeId: deps.makeId, now: () => now });
  return { checkpoint: checkpointOf(db, row.id), journal };
}

/** PATCH /api/checkpoints/:id { text }: the words changed, the next step made again. → { checkpoint, journal } */
export function changeCheckpoint(db, now, deps, id, body, who) {
  const row = checkpointOf(db, id);
  if (!row) throw new ProjectError('not_found', 'Not found');
  const text = noteText(body?.text);
  if (text === row.text) return { checkpoint: row, journal: null };
  const { journal } = actOn(db, {
    ...who, verb: 'checkpoint.update', summary: `Note${forName(db, row)} changed`, entity: { type: 'checkpoint', id },
  }, () => db.prepare('UPDATE checkpoints SET text = ?, next = ?, updated_at = ? WHERE id = ?').run(text, nextOf(text), now, id), { makeId: deps.makeId, now: () => now });
  return { checkpoint: checkpointOf(db, id), journal };
}

/** DELETE /api/checkpoints/:id. → { journal } */
export function removeCheckpoint(db, now, deps, id, who) {
  const row = checkpointOf(db, id);
  if (!row) throw new ProjectError('not_found', 'Not found');
  const { journal } = actOn(db, {
    ...who, verb: 'checkpoint.delete', summary: `Note${forName(db, row)} deleted`, entity: { type: 'checkpoint', id },
  }, () => db.prepare('DELETE FROM checkpoints WHERE id = ?').run(id), { makeId: deps.makeId, now: () => now });
  return { journal };
}

/** GET /api/checkpoints: a project's or a task's notes, newest first. Writes nothing. */
export function listCheckpoints(db, { project_id: projectId, task_id: taskId, limit = 20 }) {
  const column = taskId !== undefined ? 'task_id' : 'project_id';
  return db.prepare(`SELECT * FROM checkpoints WHERE ${column} = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(taskId ?? projectId, limit);
}

/**
 * The resume of a task (its newest note, or its project's) or of a project (its newest note): two
 * indexed reads, no scan. → { checkpoint_id, at, text, next, said } | null
 */
export function readResume(db, now, { taskId, projectId }, options) {
  let found;
  if (taskId !== undefined) {
    const task = db.prepare('SELECT id, project_id FROM tasks WHERE id = ?').get(taskId);
    if (!task) return null;
    // Two indexed rows; of two made at one instant the one stored later (rowid) is the newer.
    const own = db.prepare('SELECT rowid AS n, * FROM checkpoints WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(task.id);
    const its = task.project_id ? db.prepare('SELECT rowid AS n, * FROM checkpoints WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(task.project_id) : undefined;
    found = resumeOf([own, its].filter(Boolean).sort((a, b) => a.n - b.n), task);
  } else {
    found = db.prepare('SELECT * FROM checkpoints WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(projectId) ?? null;
  }
  return found ? resumeView(found, now, options) : null;
}
