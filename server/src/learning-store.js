// What is learned, read and worked out (docs/superpowers/plans/2026-12-18-phase-11.md, Tasks 3 and 5):
// the observations are derived from finished tasks and their sessions when the day is worked out,
// never stored; `learned` holds per group the margin in force and the evidence it was set from. The
// day's working-out runs once per owner's day, at its first tick, from work finished before that day,
// as one act of Flow's own (class learning.adjust, switched by learning.enabled). It stores no plan
// and calls no replan: only recommended starts read what it writes. Takes db, now and deps; never
// imports ./db.js.
import { observationOf, groupsOf, evidenceOf, nextPercent, percentFor, adjustSummary, MIN_OBSERVED, CONTEXT_NAMES } from './learning.js';
import { profileValues, CONTEXTS } from './profile.js';
import { dayOf, daySpan } from './day-windows.js';
import { getKv, setKv } from './plan-store.js';
import { act, uncounted } from './journal.js';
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
 * percent changes are written in one act of Flow's own (learning.adjust, a line without images that
 * says the first change and how many more); a group with evidence and no evidence on record yet (no
 * row, or a row a Forget emptied) whose percent stays gets its figures as bookkeeping, so that it is
 * judged by itself; any other row is left with the figures of the day it was set. With the switch
 * off, only the day is kept. deps = { getSettings(), makeId(), emit? } → { day, changes } | null (already worked out)
 */
export function learnIfDue(db, now, deps) {
  const { rollover } = profileValues(db);
  const day = dayOf(now, rollover);
  if (getKv(db, 'learning_day') === day) return null;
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
      if (next !== current) {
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
