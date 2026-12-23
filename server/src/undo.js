// Undo (docs/ARCHITECTURE.md §7.3): an act is taken back by applying its images backwards, only if
// every row it touched is still as it left it; otherwise nothing is applied and the refusal says
// what changed. The plan before the act is given back when it can be; when it cannot, the plan is
// made again and a note says how many things have new times. A plan-only act (a reset, a fresh
// replan) is taken back by planning from the plan before it. Time worked is a fact: it is never rolled back. Takes db; never imports ./db.js.
import { act, quoted, titleOf, IMAGES_KEPT_MS } from './journal.js';
import { JOURNALED, BOOKKEEPING, columnsOf } from './journal-triggers.js';
import { changeDays, latestPlanId } from './scheduler.js';
import { readPlan } from './plan-store.js';
import { plainWords } from './naming.js';

export class UndoError extends Error {
  /** code: 'not_found' | 'not_undoable' | 'already_undone' | 'too_old' | 'moved_on'; why?; blocked?: [{ table, row_id, title, why, fields? }] */
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

/** Verbs undone by an act of their own instead of by images (6b registers some). name → (db, entry, now, deps) => value */
export const COMPENSATORS = new Map();
/**
 * What an undo says beside what it gave back, read after it (Phase 9 registers the limit on active
 * projects): (db, entry, now) → a sentence or null. A note never refuses an undo.
 */
export const NOTES = [];
/**
 * What the planner reads that no image holds and that may change after an act (6b registers the
 * focus session): (db, entry) → true when it changed since `entry`. The plan of before is then
 * not given back as it was: it is made again from the rows.
 */
export const PLAN_INPUTS = [];
/**
 * Journaled tables the planner never reads (Phase 10: what is kept up at home, and a tired day). An
 * act whose every image is of one of them is taken back by its images alone: nothing is planned,
 * as nothing was planned when it was done.
 */
export const NOT_PLANNED = new Set(['upkeep_items', 'day_energy']);
/**
 * Verbs whose compensator changes nothing the planner reads (Phase 11: Forget, learning.reset): their
 * undo is taken back by the compensator alone, and nothing is planned.
 */
export const PLANS_NOTHING = new Set();

const compared = (row) => Object.keys(row).filter((k) => !BOOKKEEPING.includes(k));
const same = (a, b) => (a ?? null) === (b ?? null);

/** The images of entry `id`, newest first. */
const imagesOf = (db, id) => db.prepare('SELECT tbl, row_id, op, before, after FROM journal_changes WHERE entry_id = ? ORDER BY seq DESC').all(id)
  .map((c) => ({ ...c, before: JSON.parse(c.before), after: JSON.parse(c.after) }));

/**
 * Check every image against the rows as they are, newest first, as if the later images were
 * already applied: → [blocked] (empty: every one can be applied).
 */
function check(db, images) {
  const state = new Map();
  const rowOf = (tbl, key) => {
    const k = `${tbl} ${key}`;
    if (!state.has(k)) state.set(k, db.prepare(`SELECT * FROM ${tbl} WHERE "${JOURNALED[tbl].key}" = ?`).get(key) ?? null);
    return state.get(k);
  };
  const blocked = [];
  for (const image of images) {
    const row = rowOf(image.tbl, image.row_id);
    const title = titleOf(image.tbl, image.after ?? image.before);
    const block = (why, fields) => blocked.push({ table: image.tbl, row_id: image.row_id, title, why, ...(fields ? { fields } : {}) });
    if (image.op === 'insert') {
      // Gone already: nothing to take back. Changed since: refused. A project a task was given
      // since (and keeps, once the act's own later images are taken back) is changed too.
      const fields = row ? compared(image.after).filter((k) => !same(row[k], image.after[k])) : [];
      if (row && image.tbl === 'projects' && usedBy(db, image.row_id, rowOf)) fields.push('tasks');
      if (fields.length) block('changed', fields);
    } else if (image.op === 'update') {
      const fields = compared(image.after).filter((k) => !same(image.before[k], image.after[k]));
      if (!row) block('missing');
      else if (fields.some((k) => !same(row[k], image.after[k]))) block('changed', fields.filter((k) => !same(row[k], image.after[k])));
      else if (goneType(db, image)) block('missing');
    } else if (row) {
      block('exists');
    } else if (goneType(db, image)) {
      block('missing');
    }
    // A name given back that another row holds since (a thing kept up at home made again, or renamed
    // to it): two of one name would be left (review L1).
    if (image.before && UNIQUE_NAMES.has(image.tbl) && !same(image.before.name, image.after?.name) && nameTaken(db, image, rowOf)) {
      blocked.push({ table: image.tbl, row_id: image.row_id, title: image.before.name, why: 'taken' });
    }
    state.set(`${image.tbl} ${image.row_id}`, image.before);
  }
  return blocked;
}

/** Tables whose rows are unique by the words of their name (upkeep-store.js). */
const UNIQUE_NAMES = new Set(['upkeep_items']);
/** Whether another row of the table holds the name `image` gives back, as the rows are once the act's later images are taken back (`rowOf`). */
const nameTaken = (db, image, rowOf) => db.prepare(`SELECT id FROM ${image.tbl} WHERE id != ?`).all(image.row_id)
  .some((r) => rowOf(image.tbl, r.id) && plainWords(rowOf(image.tbl, r.id).name) === plainWords(image.before.name));

/** Whether a task holds project `id`, as the rows are once the act's later images are taken back (`rowOf`). */
const usedBy = (db, id, rowOf) => db.prepare('SELECT id FROM tasks WHERE project_id = ?').all(id).some((t) => rowOf('tasks', t.id)?.project_id === id);

/** A date given back to a day type deleted since: it cannot be (a task's project can: it comes back without it). */
const goneType = (db, image) => image.tbl === 'day_overrides' && image.before?.day_profile_id != null
  && !db.prepare('SELECT 1 FROM day_profiles WHERE id = ?').get(image.before.day_profile_id);

/**
 * A task's (or a memory's, Phase 9) project deleted since: it comes back without it, and a note says
 * so; of a memory, none of its words. → the row to write
 */
function withoutGoneProject(db, row, notes, tbl = 'tasks') {
  if (!row.project_id || db.prepare('SELECT 1 FROM projects WHERE id = ?').get(row.project_id)) return row;
  notes.push(tbl === 'memories' ? 'Something remembered came back without its project, which was deleted since.' : `${quoted(row.title)} came back without its project, which was deleted since.`);
  return { ...row, project_id: null };
}
/** The tables whose rows name a project that may be gone by the time of an undo. */
const FILED = new Set(['tasks', 'memories']);

/**
 * Inside an act that removes a task (its delete, or an undo that takes its creation back): its notes,
 * by statement so the journal sees each. One with a project stays the project's (its task_id
 * released); one with none goes with the task, so no note is left with no subject (review).
 */
export function releaseTaskNotes(db, taskId) {
  db.prepare('DELETE FROM checkpoints WHERE task_id = ? AND project_id IS NULL').run(taskId);
  db.prepare('UPDATE checkpoints SET task_id = NULL WHERE task_id = ?').run(taskId);
}

/** Apply the images backwards (checked first). → notes */
function apply(db, images, now) {
  const notes = [];
  for (const image of images) {
    const { key } = JOURNALED[image.tbl];
    const columns = columnsOf(db, image.tbl);
    const stamp = (row) => ({
      ...row,
      ...(columns.includes('version') ? { version: (row.version ?? 0) + 1 } : {}),
      ...(columns.includes('updated_at') ? { updated_at: now } : {}),
    });
    if (image.op === 'insert') {
      if (image.tbl === 'tasks') releaseTaskNotes(db, image.row_id);
      db.prepare(`DELETE FROM ${image.tbl} WHERE "${key}" = ?`).run(image.row_id);
    } else if (image.op === 'update') {
      const current = db.prepare(`SELECT * FROM ${image.tbl} WHERE "${key}" = ?`).get(image.row_id);
      const fields = compared(image.after).filter((k) => !same(image.before[k], image.after[k]));
      let back = Object.fromEntries(fields.map((k) => [k, image.before[k]]));
      if (FILED.has(image.tbl) && 'project_id' in back) back = withoutGoneProject(db, { ...back, title: current.title }, notes, image.tbl);
      const set = stamp({ ...back, version: current.version, updated_at: current.updated_at });
      const names = Object.keys(set).filter((k) => columns.includes(k));
      db.prepare(`UPDATE ${image.tbl} SET ${names.map((k) => `"${k}" = @${k}`).join(', ')} WHERE "${key}" = @__key`).run({ ...pick(set, names), __key: image.row_id });
    } else {
      const row = FILED.has(image.tbl) ? withoutGoneProject(db, stamp(image.before), notes, image.tbl) : stamp(image.before);
      const names = Object.keys(row).filter((k) => columns.includes(k));
      db.prepare(`INSERT INTO ${image.tbl} (${names.map((k) => `"${k}"`).join(', ')}) VALUES (${names.map((k) => `@${k}`).join(', ')})`).run(pick(row, names));
    }
  }
  return notes;
}
const pick = (row, names) => Object.fromEntries(names.map((k) => [k, row[k]]));

/** The line of entry `id` as undo reads it, or a refusal. */
function undoable(db, id, now) {
  const entry = db.prepare('SELECT * FROM journal WHERE id = ?').get(id);
  if (!entry) throw new UndoError('not_found', 'No such change');
  if (entry.undone_at !== null) throw new UndoError('already_undone', 'This was already taken back');
  if (entry.undo_of !== null) throw new UndoError('not_undoable', 'An undo cannot be taken back', { why: 'is_undo' });
  // Pruned (journal.js prune): stored as not undoable, and still too old.
  const pruned = entry.why_not === 'too_old';
  if (entry.kind !== 'action' || (!entry.undoable && !pruned)) throw new UndoError('not_undoable', 'This cannot be taken back', { why: entry.why_not ?? 'audit' });
  if (pruned || entry.ts < now - IMAGES_KEPT_MS) throw new UndoError('too_old', 'This is too old to take back', { why: 'too_old' });
  return entry;
}

/** Words for what blocks an undo: "‘Report’ was changed after it". */
export function describeBlocked(blocked) {
  const [first] = blocked;
  if (!first) return 'Something it changed is no longer as it was.';
  const name = first.title ? quoted(first.title) : 'Something it changed';
  const what = { changed: 'was changed after it', missing: 'is gone', exists: 'is back', taken: 'has the name of another thing kept up at home' }[first.why];
  return `${name} ${what}${blocked.length > 1 ? `, and ${blocked.length - 1} more` : ''}.`;
}

/**
 * Take back entry `id`. All or nothing. deps = replan's deps + { makeId, actor, captureId? }.
 * → { journal: { id, summary, undoable: false }, undone: { id, summary }, notes: [string], schedule }
 * Throws UndoError: refused, nothing written.
 */
export function undo(db, id, now, deps) {
  try {
    return db.transaction(() => undoNow(db, id, now, deps))();
  } catch (e) {
    // A constraint the checks do not know of (a row an image points at, gone since): the
    // transaction is rolled back, so it is a refusal like any other, never a failure.
    if (String(e?.code).startsWith('SQLITE_CONSTRAINT')) {
      throw new UndoError('moved_on', `Not taken back: ${describeBlocked([])} Nothing was changed.`, { blocked: [] });
    }
    throw e;
  }
}

/**
 * The blocks of a plan that have not ended by `now`, as comparable keys, by task: time, piece and pin,
 * not the id, which a plan made again gives anew (review M8: the same times are not new times).
 */
function aheadByTask(blocks, now) {
  const out = new Map();
  for (const b of blocks.filter((x) => x.end_ts > now)) {
    const keys = out.get(b.task_id) ?? [];
    keys.push(JSON.stringify([b.start_ts, b.end_ts, b.seq, Number(b.locked)]));
    out.set(b.task_id, keys);
  }
  for (const keys of out.values()) keys.sort();
  return out;
}

/** How many tasks have blocks ahead that are not as in `before` (time, piece and pin). */
export function thingsMoved(before, after, now) {
  const was = aheadByTask(before, now);
  const is = aheadByTask(after, now);
  const tasks = new Set([...was.keys(), ...is.keys()]);
  return [...tasks].filter((t) => JSON.stringify(was.get(t) ?? []) !== JSON.stringify(is.get(t) ?? [])).length;
}

/** The note an undo ends with when the plan could not be given back as it was. */
export const newTimes = (n) => (n === 1 ? '1 thing has a new time.' : `${n} things have new times.`);

/** Thrown inside the savepoint of an exact attempt that did not give the plan back: rolls it back. */
const INEXACT = Symbol('inexact');

function undoNow(db, id, now, deps) {
  const entry = undoable(db, id, now);
  const compensator = COMPENSATORS.get(entry.verb);
  const images = imagesOf(db, id);
  const blocked = compensator ? [] : check(db, images);
  if (blocked.length) throw new UndoError('moved_on', `Not taken back: ${describeBlocked(blocked)} Nothing was changed.`, { blocked });
  const planBefore = entry.plan_before ? JSON.parse(entry.plan_before) : null;
  /** The act of taking back: its line, the rows put back, and the line marked undone. */
  const takeBack = () => act(db, {
    actor: deps.actor,
    verb: 'journal.undo',
    summary: `Took back: ${entry.summary}`,
    entity: entry.entity_type ? { type: entry.entity_type, id: entry.entity_id } : undefined,
    captureId: deps.captureId,
    undoOf: entry.id,
  }, () => {
    const notes = compensator ? compensator(db, entry, now, deps) ?? [] : apply(db, images, now);
    // A window taken away by undo forgets the plan its own removal would give back.
    for (const image of images.filter((i) => i.tbl === 'day_windows' && i.op === 'insert')) db.prepare('DELETE FROM kv WHERE key = ?').run(`day_window_plan:${image.row_id}`);
    db.prepare('UPDATE journal SET undone_at = ? WHERE id = ?').run(now, entry.id);
    return notes;
  }, { makeId: deps.makeId, now: () => now });
  // Taken back without planning only when nothing was planned when it was done: a line that kept the
  // plan before goes the way of any act below (review L9). A verb added to PLANS_NOTHING or a table to
  // NOT_PLANNED must be checked against this: its act keeps no plan before and changes nothing the
  // planner reads (planInput), nor anything PLAN_INPUTS asks about.
  if (!entry.plan_before && (compensator ? PLANS_NOTHING.has(entry.verb) : images.length && images.every((i) => NOT_PLANNED.has(i.tbl)))) {
    const { value: notes, journal } = takeBack();
    return { journal, undone: { id: entry.id, summary: entry.summary }, notes: [...notes, ...NOTES.map((note) => note(db, entry, now)).filter(Boolean)], schedule: readPlan(db) };
  }
  /** Put the rows back and plan: from `plan` (the plan before, given back) or, without it, as any change. */
  const run = (plan) => {
    let notes = [];
    let journal;
    const { schedule } = changeDays(db, now, deps, () => {
      ({ value: notes, journal } = takeBack());
    }, { plan, reason: 'journal.undo', release: !plan });
    return { journal, notes, schedule };
  };
  // The rows are given back exactly or not at all (above). The plan of before is given back when
  // it can be: the act changed only the plan, or no plan was stored since the one it caused, and
  // nothing else the planner reads (PLAN_INPUTS) changed since. An
  // act that changed rows tries that in a savepoint; when the planner does not give every block
  // ahead back as it was, the attempt is rolled back and the plan is made again from the rows.
  // An act with no row images and no act of its own (a reset, a plan made again) changed only the
  // plan: its undo is the plan of before, given back as the planner can with what holds now (a
  // session, a task resting), whatever happened since; PLAN_INPUTS is not asked.
  const planOnly = !compensator && !images.length;
  const exact = planBefore && (planOnly || ((!images.length || latestPlanId(db) === (entry.plan_id ?? planBefore.plan_id)) && !PLAN_INPUTS.some((changed) => changed(db, entry))));
  const justBefore = db.prepare('SELECT id, task_id, start_ts, end_ts, seq, locked FROM schedule_blocks').all();
  let out;
  if (exact && images.length) {
    try {
      out = db.transaction(() => {
        const tried = run(planBefore);
        if (thingsMoved(planBefore.blocks, tried.schedule.blocks, now)) throw INEXACT;
        return tried;
      })();
    } catch (e) {
      if (e !== INEXACT) throw e;
      out = run(undefined);
    }
  } else {
    out = run(exact ? planBefore : undefined);
  }
  // Everything back: nothing more is said. Otherwise, plainly, how many things have new times.
  const moved = planBefore ? thingsMoved(planBefore.blocks, out.schedule.blocks, now) : 0;
  // A plan-only act whose plan of before cannot be given back at all (what holds now keeps every block
  // where it is): refused, never a "took back" that changed nothing. The transaction is rolled back.
  if (planOnly && moved && !thingsMoved(justBefore, out.schedule.blocks, now)) {
    throw new UndoError('moved_on', 'Not taken back: the plan as it was before cannot be given back now (time has moved on, or a session or a task resting holds its place). Nothing was changed.', { blocked: [] });
  }
  const said = NOTES.map((note) => note(db, entry, now)).filter(Boolean);
  const notes = [...out.notes, ...(moved ? [newTimes(moved)] : []), ...said];
  return { journal: out.journal, undone: { id: entry.id, summary: entry.summary }, notes, schedule: out.schedule };
}
