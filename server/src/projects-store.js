// Projects as a portfolio, stored (docs/superpowers/plans/2026-12-16-phase-8.md, 8a Task 4): the
// list with what each project holds, a project made, changed or given a state (with the limit on
// active projects asked first, and nothing written when it asks), and deleted with its notes. Every write is one act of the journal. Takes `db`, `now` and `deps`
// (replan's: getSettings, makeId); never imports ./db.js.
import { actOn, planInput } from './scheduler.js';
import { planSchedule } from './plan.js';
import { readPlan } from './plan-store.js';
import { profileValues } from './profile.js';
import { quoted } from './journal.js';
import { planAfter } from './focus-sessions.js';
import { PROJECT_COLORS } from './projects.js';
import { STATES, workOf, activityOf, nextTaskOf, limitFacts, overLimitWords } from './portfolio.js';

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;
/** The longest note and "done when". */
export const NOTE_MAX = 2000;
export const DONE_WHEN_MAX = 300;
/** At most this many tasks are named as made late by an activation. */
const LATE_NAMED = 5;
const IMPACT_DAYS = 7;
/** A date the plan misses (plan-issues.js). */
const MISSES = new Set(['hard_deadline_miss', 'window_too_small']);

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

/** One project as every route returns it (the contract "A project"). */
function viewOf(p, all, blocks) {
  const last = all.checkpoints.filter((c) => c.project_id === p.id).at(-1);
  return {
    ...p,
    ...workOf(p, all.tasks),
    last_activity_at: activityOf(p, all),
    next_task: nextTaskOf(p, all.tasks, blocks),
    last_checkpoint: last ? { id: last.id, at: last.created_at, text: last.text, next: last.next } : null,
  };
}

/** GET /api/projects: every project, oldest first, with what it holds. Writes nothing. */
export function listProjects(db, now) {
  const all = portfolioOf(db);
  const blocks = db.prepare('SELECT task_id, start_ts FROM schedule_blocks WHERE end_ts > ?').all(now);
  return all.projects.map((p) => viewOf(p, all, blocks));
}

/** One project as the routes return it, or null. */
export function projectView(db, now, id) {
  return listProjects(db, now).find((p) => p.id === id) ?? null;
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
  const { error, said } = overLimitWords(facts, limit, now);
  return {
    error, code: 'over_limit', limit, active_count: facts.active_count, active: facts.active, suggest: facts.suggest,
    impact: impactOf(db, now, deps, project, all), said,
  };
}

/**
 * What activating `project` would do to the plan: its minutes placed in the next seven days and the
 * dated tasks the stored plan meets and that plan would not. null when it has no open undated task.
 */
function impactOf(db, now, deps, project, all) {
  const mine = all.tasks.filter((t) => t.project_id === project.id && ['todo', 'in_progress'].includes(t.status));
  if (!mine.some((t) => t.deadline_ts == null)) return null;
  const input = planInput(db, now, deps, { active: project.id });
  const plan = planSchedule({ ...input, options: false, makeId: () => 'what-if' });
  const ids = new Set(mine.map((t) => t.id));
  const end = now + IMPACT_DAYS * DAY;
  const added = plan.blocks.filter((b) => ids.has(b.task_id)).reduce((sum, b) => sum + Math.max(0, Math.min(b.end_ts, end) - Math.max(b.start_ts, now)), 0);
  const misses = (issues) => new Set(issues.filter((i) => MISSES.has(i.kind)).map((i) => i.task_id));
  const before = misses(readPlan(db).issues ?? []);
  const after = misses(plan.issues);
  const late = all.tasks.filter((t) => t.deadline_ts != null && ['todo', 'in_progress'].includes(t.status) && !before.has(t.id) && after.has(t.id))
    .sort((a, b) => a.deadline_ts - b.deadline_ts).slice(0, LATE_NAMED).map((t) => ({ task_id: t.id, title: t.title, deadline_ts: t.deadline_ts }));
  return { added_minutes: Math.round(added / MIN), late };
}

/** The ids of the tasks the planner is given now. */
const plannedIds = (db, now, deps) => new Set(planInput(db, now, deps).tasks.map((t) => t.id));

/** The verb's words for a change of state. */
const STATE_SUMMARY = { idea: 'kept as an idea', active: 'activated', paused: 'paused', done: 'finished', dropped: 'dropped' };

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
  const summary = stateChange
    ? `${quoted(next.name)} ${STATE_SUMMARY[next.status]}${instead ? ` instead of ${quoted(instead.name)}` : ''}`
    : `Project ${quoted(next.name)} changed`;
  const { journal, link, owe } = actOn(db, {
    ...who, verb: stateChange ? 'project.state' : 'project.update', summary, entity: { type: 'project', id }, ...(reason ? { reason } : {}),
  }, () => {
    db.prepare('UPDATE projects SET name = @name, color = @color, note = @note, done_when = @done_when, status = @status, status_at = @status_at WHERE id = @id').run(next);
    if (instead) db.prepare("UPDATE projects SET status = 'paused', status_at = ? WHERE id = ?").run(now, instead.id);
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
    // Unassigning is a change to each task: a device holding the old version is told.
    db.prepare('UPDATE tasks SET project_id = NULL, version = version + 1, updated_at = ? WHERE project_id = ?').run(now, id);
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  }, { makeId: deps.makeId, now: () => now });
  return { journal };
}
