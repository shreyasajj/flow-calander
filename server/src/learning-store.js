// What is learned, read and worked out (docs/superpowers/plans/2026-12-18-phase-11.md, Tasks 3 and 5):
// the observations are derived from finished tasks and their sessions when the day is worked out,
// never stored; `learned` holds per group the margin in force and the evidence it was set from. The
// day's working-out runs once per owner's day, at its first tick, from work finished before that day,
// as one act of Flow's own (class learning.adjust, switched by learning.enabled). It stores no plan
// and calls no replan: only recommended starts read what it writes. Takes db, now and deps; never
// imports ./db.js.
import { observationOf, groupsOf, evidenceOf, nextPercent, percentFor, adjustSummary, resetWords, stayWords, learnedWords, MIN_OBSERVED, CONTEXT_NAMES } from './learning.js';
import { profileValues, CONTEXTS } from './profile.js';
import { dayOf, daySpan } from './day-windows.js';
import { getKv, setKv } from './plan-store.js';
import { act, note, uncounted } from './journal.js';
import { COMPENSATORS, PLANS_NOTHING, UndoError } from './undo.js';
import { levelOf } from './autonomy.js';

const keyOf = (scope, key) => `${scope}|${key}`;

/**
 * Every learned row, with the name a sentence gives it: a project's name (null when the project is
 * gone: its row is kept and ignored, Decision 26), a kind of activity's words, or null for 'all'.
 * → [{ scope, key, name, percent, observed, median_x100, previous, changed_at, since, updated_at }]
 */
export function readLearned(db) {
  return db.prepare(`SELECT l.*, p.name AS project_name FROM learned l LEFT JOIN projects p ON l.scope = 'project' AND p.id = l.key ORDER BY l.scope, l.key`).all()
    .map(({ project_name: projectName, ...row }) => ({ ...row, name: row.scope === 'project' ? projectName : row.scope === 'context' ? CONTEXT_NAMES[row.key] ?? row.key : null }));
}

/**
 * The observations of tasks finished before `before`, each judged with the latest Forget that covers it
 * (its project's, its kind's and everything's `since`). → { observations: [{ …observation, groups }], byGroup: Map('scope|key' → [observation]) }
 */
export function readObservations(db, { before }) {
  const since = new Map(db.prepare('SELECT scope, key, since FROM learned').all().map((r) => [keyOf(r.scope, r.key), r.since]));
  const tasks = db.prepare("SELECT * FROM tasks WHERE status = 'done' AND completed_at < ?").all(before);
  const sessions = new Map();
  for (const s of db.prepare("SELECT f.* FROM focus_sessions f JOIN tasks t ON t.id = f.task_id WHERE t.status = 'done' AND t.completed_at < ?").all(before)) {
    if (!sessions.has(s.task_id)) sessions.set(s.task_id, []);
    sessions.get(s.task_id).push(s);
  }
  const observations = [];
  const byGroup = new Map();
  for (const task of tasks) {
    const groups = groupsOf(task);
    const latest = Math.max(since.get(keyOf('all', '')) ?? 0, ...groups.map(([scope, key]) => since.get(keyOf(scope, key)) ?? 0));
    const o = observationOf(task, sessions.get(task.id) ?? [], { before, since: latest });
    if (!o) continue;
    observations.push({ ...o, groups });
    for (const [scope, key] of groups) {
      const k = keyOf(scope, key);
      if (!byGroup.has(k)) byGroup.set(k, []);
      byGroup.get(k).push(o);
    }
  }
  return { observations, byGroup };
}

/** Projects first, by name, then kinds of activity in their order. */
const changeOrder = (a, b) => (a.scope === b.scope ? 0 : a.scope === 'project' ? -1 : 1)
  || (a.scope === 'project' ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.key < b.key ? -1 : 1) : CONTEXTS.indexOf(a.key) - CONTEXTS.indexOf(b.key));

function upsert(db, row) {
  db.prepare(`INSERT INTO learned (scope, key, percent, observed, median_x100, previous, changed_at, since, updated_at)
    VALUES (@scope, @key, @percent, @observed, @median_x100, @previous, @changed_at, @since, @updated_at)
    ON CONFLICT(scope, key) DO UPDATE SET percent = excluded.percent, observed = excluded.observed, median_x100 = excluded.median_x100,
      previous = excluded.previous, changed_at = excluded.changed_at, since = excluded.since, updated_at = excluded.updated_at`).run(row);
}

/**
 * The day's working-out, at most once per owner's day (kv learning_day): from the tasks finished
 * before the start of the day `now` is in, each group with evidence is given nextPercent. Groups whose
 * percent changes so that the margin in force (the larger of it and the stated margin) changes are
 * written in one act of Flow's own (learning.adjust, a line without images that says the first change
 * and how many more); one whose change leaves the margin in force as it was is written as bookkeeping,
 * with no line (review M1, L5); a group with evidence and no evidence on record yet (no
 * row, or a row a Forget emptied) whose percent stays gets its figures as bookkeeping, so that it is
 * judged by itself; any other row is left with the figures of the day it was set. With the switch
 * off, only the day is kept. deps = { getSettings(), makeId(), emit? } → { day, changes } | null (already worked out)
 */
export function learnIfDue(db, now, deps) {
  const { rollover, margin } = profileValues(db);
  const day = dayOf(now, rollover);
  // Days compare as text (YYYY-MM-DD): a rollover or time zone changed after the working-out can put
  // the owner back in the day before, which is not a new day (review L1).
  const stored = getKv(db, 'learning_day');
  if (stored != null && day <= stored) return null;
  if (levelOf(db, deps, 'learning.adjust') !== 'auto') {
    uncounted(db, () => setKv(db, 'learning_day', day));
    return { day, changes: [] };
  }
  const changes = db.transaction(() => {
    const { byGroup } = readObservations(db, { before: daySpan(day, rollover).from });
    const rows = new Map(readLearned(db).map((r) => [keyOf(r.scope, r.key), r]));
    const names = new Map(db.prepare('SELECT id, name FROM projects').all().map((p) => [p.id, p.name]));
    const changed = [];
    const kept = [];
    for (const [k, list] of byGroup) {
      const evidence = evidenceOf(list);
      if (!evidence) continue;
      const [scope, key] = k.split('|');
      const row = rows.get(k);
      const current = row?.percent ?? 0;
      const next = nextPercent(current, evidence);
      const figures = { scope, key, observed: evidence.observed, median_x100: evidence.median_x100, since: row?.since ?? 0, updated_at: now };
      if (next !== current && Math.max(margin, next) === Math.max(margin, current)) {
        // A change that leaves the margin in force as it was (at or under the stated one): kept as
        // bookkeeping, with no line (review M1, L5).
        kept.push({ ...figures, percent: next, previous: current, changed_at: now });
      } else if (next !== current) {
        const name = scope === 'project' ? names.get(key) : CONTEXT_NAMES[key];
        changed.push({ change: { scope, key, name, from: current, to: next, observed: evidence.observed, median_x100: evidence.median_x100 }, row: { ...figures, percent: next, previous: current, changed_at: now } });
      } else if (!row || row.observed < MIN_OBSERVED) {
        kept.push({ ...figures, percent: current, previous: row?.previous ?? null, changed_at: row?.changed_at ?? null });
      }
    }
    if (kept.length) uncounted(db, () => kept.forEach((r) => upsert(db, r)));
    changed.sort((a, b) => changeOrder(a.change, b.change));
    const list = changed.map((c) => c.change);
    if (list.length) {
      const projects = list.filter((c) => c.scope === 'project');
      act(db, {
        actor: 'system', policy: 'learning.adjust', verb: 'learning.adjust', images: false, whyNot: 'learned',
        entity: projects.length === 1 ? { type: 'project', id: projects[0].key } : undefined,
        summary: adjustSummary(list), reason: { day, changes: list },
      }, () => changed.forEach((c) => upsert(db, c.row)), { makeId: deps.makeId, now: () => now });
    }
    uncounted(db, () => setKv(db, 'learning_day', day));
    return list;
  })();
  if (changes.length) deps.emit?.('learning.changed');
  return { day, changes };
}

/**
 * The margin each task's recommended start is worked out with, from `learned` read once:
 * of(task) → { percent, learned: row | null } (learning.js percentFor); marginFor(task) → percent.
 * `profile`: profileValues (the stated margin and the switch).
 */
export function marginsFor(db, profile) {
  const rows = readLearned(db);
  const of = (task) => percentFor(task, rows, { enabled: profile.learning.enabled, margin: profile.margin });
  return { of, marginFor: (task) => of(task).percent };
}

/**
 * What is in force, as GET /api/learning answers: the switch, the stated margin, the day last worked
 * out, and each row with evidence and a margin above 0 (a project's by name, then kinds; a project
 * gone is left out), with whether it is in force now and its sentence. Switched on, a row at or below
 * the stated margin is left out: it is not used (review M2); switched off, every row is listed. The
 * sentence names the owner's day each was set on, with its year when not `now`'s (review L7).
 * → { enabled, margin_percent, day, values: [{ scope, key, name, percent, in_force, observed, median_x100, previous, changed_at, said }] }
 */
export function readLearning(db, now) {
  const { margin, rollover, learning: { enabled } } = profileValues(db);
  const values = readLearned(db).filter((r) => r.scope !== 'all' && r.name !== null && r.observed >= MIN_OBSERVED && r.percent > 0 && (!enabled || r.percent > margin))
    .sort(changeOrder)
    .map((r) => ({ scope: r.scope, key: r.key, name: r.name, percent: r.percent, in_force: enabled && r.percent > margin, observed: r.observed,
      median_x100: r.median_x100, previous: r.previous, changed_at: r.changed_at, said: learnedWords(r, { rollover, now }) }));
  return { enabled, margin_percent: margin, day: getKv(db, 'learning_day') ?? null, values };
}

/** GET /api/status: whether Flow learns, and how many learned margins are in force. → { enabled, in_force } */
export function learningStatus(db) {
  const { enabled, values } = readLearning(db);
  return { enabled, in_force: values.filter((v) => v.in_force).length };
}

/** A refused Forget: 400 invalid_request, with the field that is wrong. */
export class LearningError extends Error {
  constructor(fields) {
    super('Invalid request');
    this.status = 400;
    this.code = 'invalid_request';
    this.fields = fields;
  }
}

const SCOPES = ['project', 'context'];
/** The group a Forget names: null for all, else { scope, key }; or a refusal. */
function groupOf(db, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new LearningError({ body: 'invalid' });
  const { scope, key } = body;
  if (scope === undefined && key === undefined) return null;
  if (scope === undefined) throw new LearningError({ scope: 'required' });
  if (!SCOPES.includes(scope)) throw new LearningError({ scope: 'invalid' });
  if (key === undefined) throw new LearningError({ key: 'required' });
  if (typeof key !== 'string') throw new LearningError({ key: 'invalid' });
  const known = scope === 'context' ? CONTEXTS.includes(key)
    : Boolean(db.prepare('SELECT 1 FROM projects WHERE id = ?').get(key) || db.prepare("SELECT 1 FROM learned WHERE scope = 'project' AND key = ?").get(key));
  if (!known) throw new LearningError({ key: 'unknown' });
  return { scope, key };
}

const allRows = (db) => db.prepare('SELECT scope, key, percent, observed, median_x100, previous, changed_at, since, updated_at FROM learned ORDER BY scope, key').all();

/**
 * Forget (POST /api/learning/reset): what was learned for one group, or for all, is cleared at once:
 * the group's row is emptied (made if absent) with `since = now`, so that only work finished after
 * it teaches again; all: every row so, and ('all', '') too. A project's Clear also clears each kind
 * of its tasks whose evidence is its tasks alone; a kind in force learned from other work too stays,
 * and the reply's `said` says so (review M3). Nothing learned in the scope (no row with evidence, no
 * observation): nothing is written. One act of the owner's (learning.reset),
 * undone by its compensator; it stores no plan. body: {} | { scope, key }; who = { actor, captureId? };
 * deps = { makeId } → { ok: true, removed, journal, said? }. Throws LearningError.
 */
export function resetLearned(db, now, body, who, deps) {
  const group = groupOf(db, body);
  return db.transaction(() => {
    const before = allRows(db);
    const { observations, byGroup } = readObservations(db, { before: now + 1 });
    const evident = new Set([...before.filter((r) => r.scope !== 'all' && r.observed > 0).map((r) => keyOf(r.scope, r.key)), ...byGroup.keys()]);
    const rows = new Map(before.map((r) => [keyOf(r.scope, r.key), r]));
    // A project: the kinds of its tasks whose rows have evidence. One learned from its tasks alone is
    // cleared with it; one learned from other work too stays, and the reply says so (review M3).
    const kinds = { cleared: [], stay: [] };
    if (group?.scope === 'project' && evident.has(keyOf('project', group.key))) {
      const groupsOf = new Map(observations.map((o) => [o.task_id, o.groups]));
      const ofProject = (o) => groupsOf.get(o.task_id).some(([scope, key]) => scope === 'project' && key === group.key);
      const { margin, learning: { enabled } } = profileValues(db);
      for (const { context } of db.prepare('SELECT DISTINCT context FROM tasks WHERE project_id = ? AND context IS NOT NULL ORDER BY context').all(group.key)) {
        const row = rows.get(keyOf('context', context));
        if (!row || row.observed < MIN_OBSERVED) continue;
        if ((byGroup.get(keyOf('context', context)) ?? []).every(ofProject)) kinds.cleared.push(context);
        else if (enabled && row.percent > margin) kinds.stay.push(context);
      }
    }
    const target = group ? [keyOf(group.scope, group.key), ...kinds.cleared.map((k) => keyOf('context', k))]
      : [...new Set([...before.filter((r) => r.scope !== 'all').map((r) => keyOf(r.scope, r.key)), keyOf('all', '')])];
    // One group: whether it had anything (and the kinds cleared with it); all: every group that had (a row with evidence, or observations).
    const removed = group ? (evident.has(target[0]) ? target.length : 0) : evident.size;
    if (!removed) return { ok: true, removed: 0, journal: null };
    for (const k of target) {
      const [scope, key] = k.split('|');
      const row = rows.get(k);
      upsert(db, { scope, key, percent: 0, observed: 0, median_x100: 0, previous: row?.previous ?? null, changed_at: row?.changed_at ?? null, since: now, updated_at: now });
    }
    const name = group?.scope === 'project' ? db.prepare('SELECT name FROM projects WHERE id = ?').get(group.key)?.name ?? null : group ? CONTEXT_NAMES[group.key] : null;
    const kindGroups = (list) => list.map((key) => ({ scope: 'context', key }));
    const journal = note(db, {
      actor: who.actor, captureId: who.captureId, verb: 'learning.reset', kind: 'action', undoable: true,
      entity: group?.scope === 'project' ? { type: 'project', id: group.key } : undefined,
      summary: resetWords(group ? { ...group, name } : null, kindGroups(kinds.cleared)),
      reason: { scope: group?.scope ?? null, key: group?.key ?? null, removed, ...(kinds.cleared.length ? { kinds: kinds.cleared } : {}), before, after: allRows(db) },
    }, { makeId: deps.makeId, now: () => now });
    return { ok: true, removed, journal, ...(kinds.stay.length ? { said: stayWords(kindGroups(kinds.stay)) } : {}) };
  })();
}

/**
 * The undo of Forget (undo.js COMPENSATORS): the rows as they were, when no row of `learned` changed
 * since; else refused. Nothing is planned (PLANS_NOTHING).
 */
function undoReset(db, entry) {
  const { before, after } = JSON.parse(entry.reason);
  if (JSON.stringify(allRows(db)) !== JSON.stringify(after)) throw new UndoError('moved_on', 'Not taken back: what was learned has changed since. Nothing was changed.');
  db.prepare('DELETE FROM learned').run();
  for (const row of before) upsert(db, row);
  return [];
}
COMPENSATORS.set('learning.reset', undoReset);
PLANS_NOTHING.add('learning.reset');
