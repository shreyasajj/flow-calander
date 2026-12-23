// What is kept up at home, stored (docs/superpowers/plans/2026-12-18-phase-10.md, Task 3): items added
// (one or many), changed, deleted and marked done, each one act of the owner's in the journal, undone
// like any other. No write here plans: upkeep is not a planner input, and what is due is read, never
// stored (upkeep.js). Takes db, now and deps; never imports ./db.js.
import { act } from './journal.js';
import { profileValues } from './profile.js';
import { dayOf, daySpan } from './day-windows.js';
import { plainWords } from './naming.js';
import { q, list } from './words.js';
import { sessionOf, loadOf, ordered, withStates, validItem, addDays, STARTER, LIMITS } from './upkeep.js';

export class UpkeepError extends Error {
  /** code: 'invalid' | 'not_found' | 'taken' | 'full' | 'before' | 'future'; status; fields? */
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.status = { invalid: 400, not_found: 404, taken: 409, full: 409, before: 400, future: 400 }[code];
    Object.assign(this, extra);
  }
}

const COLUMNS = 'id, name, every_days, max_days, minutes, note, paused, last_done_at, created_at, updated_at';
const rows = (db) => db.prepare(`SELECT ${COLUMNS} FROM upkeep_items ORDER BY created_at, rowid`).all();
const rowOf = (db, id) => db.prepare(`SELECT ${COLUMNS} FROM upkeep_items WHERE id = ?`).get(id);
const clock = (deps, now) => ({ makeId: deps.makeId, now: () => now });
/** The owner's day of `now`, the daily budget, and the rollover. */
const settingsOf = (db, now) => {
  const profile = profileValues(db);
  return { today: dayOf(now, profile.rollover), budget: profile.upkeep.minutes, rollover: profile.rollover };
};
/** What a client sees of an item: the row, paused as a boolean, and where it stands today. */
const view = (x) => ({
  id: x.id, name: x.name, every_days: x.every_days, max_days: x.max_days, minutes: x.minutes, note: x.note, paused: Boolean(x.paused),
  last_done_at: x.last_done_at, state: x.state, days_since: x.days_since, due_day: x.due_day,
});
const viewOf = (db, now, row) => {
  const { today, rollover } = settingsOf(db, now);
  return view(withStates([row], today, rollover)[0]);
};

/** Today's part (GET /api/today): sessionOf's reading, or null while no item exists. Reads only. */
export function readUpkeep(db, now) {
  const items = rows(db);
  if (!items.length) return null;
  const { today, budget, rollover } = settingsOf(db, now);
  return sessionOf(items, today, budget, rollover);
}

/**
 * The list (GET /api/upkeep): { budget_minutes, load_minutes, items (in the order upkeep.js ordered
 * gives), today: sessionOf, starter? (the starter list, only while no item exists) }. Reads only.
 */
export function listUpkeep(db, now) {
  const items = rows(db);
  const { today, budget, rollover } = settingsOf(db, now);
  return {
    budget_minutes: budget,
    load_minutes: loadOf(items),
    items: ordered(withStates(items, today, rollover)).map(view),
    today: sessionOf(items, today, budget, rollover),
    ...(items.length ? {} : { starter: STARTER.map((x) => ({ ...x })) }),
  };
}

/**
 * The counts GET /api/status gives (no name): items not paused, those due or past their longest gap
 * (`due` includes `past`), and those past it. Reads only. → { items, due, past }
 */
export function upkeepCounts(db, now) {
  const { today, rollover } = settingsOf(db, now);
  const kept = withStates(rows(db), today, rollover).filter((x) => x.state !== 'paused');
  return { items: kept.length, due: kept.filter((x) => x.state === 'due' || x.state === 'over').length, past: kept.filter((x) => x.state === 'over').length };
}

/** The key two names are one by: their words. */
const keyOf = (name) => plainWords(name);

/**
 * Add one item (the body is its fields) or several (`{ items: [fields…] }`, 1 to 20) as one act
 * (upkeep.add). Any refused: none is written, and `fields` names each mistake (by index for several).
 * A name whose words another item has: 409 `taken`. → { items, journal }
 */
export function addItems(db, now, body, who, deps) {
  const many = body !== null && typeof body === 'object' && !Array.isArray(body) && body.items !== undefined;
  const given = many ? body.items : [body];
  if (many && (!Array.isArray(given) || given.length < 1 || given.length > LIMITS.batch)) throw new UpkeepError('invalid', `Give 1 to ${LIMITS.batch} items`, { fields: { items: 'invalid' } });
  const at = (i, field) => (many ? `items.${i}.${field}` : field);
  const fields = {};
  const values = given.map((fieldsOf, i) => {
    const checked = validItem(fieldsOf);
    for (const [k, v] of Object.entries(checked.fields ?? {})) fields[at(i, k)] = v;
    return checked.value;
  });
  if (Object.keys(fields).length) throw new UpkeepError('invalid', 'The items were not added', { fields });
  const existing = rows(db);
  const taken = new Set(existing.map((x) => keyOf(x.name)));
  values.forEach((v, i) => {
    if (taken.has(keyOf(v.name))) fields[at(i, 'name')] = 'taken';
    taken.add(keyOf(v.name));
  });
  if (Object.keys(fields).length) throw new UpkeepError('taken', 'An item of that name is already kept', { fields });
  if (existing.length + values.length > LIMITS.items) throw new UpkeepError('full', `At most ${LIMITS.items} things are kept up at home`, { fields: { items: 'full' } });
  const { today, rollover } = settingsOf(db, now);
  // An item first due in N days is counted from the start of that owner's day, as if made then (review M4).
  const made = values.map(({ due_in_days: dueIn, ...v }) => ({ note: '', paused: false, ...v, id: deps.makeId(), counted: dueIn ? daySpan(addDays(today, dueIn), rollover).from : now }));
  const summary = made.length === 1 ? `${q(made[0].name)} added` : `${made.length} things to keep up at home added`;
  const { journal } = act(db, { actor: who.actor, captureId: who.captureId, verb: 'upkeep.add', summary, entity: made.length === 1 ? { type: 'upkeep', id: made[0].id } : undefined }, () => {
    const insert = db.prepare(`INSERT INTO upkeep_items (${COLUMNS}) VALUES (@id, @name, @every_days, @max_days, @minutes, @note, @paused, NULL, @created_at, @updated_at)`);
    // One moment for all, kept in the order given by rowid.
    for (const { counted, ...x } of made) insert.run({ ...x, paused: x.paused ? 1 : 0, created_at: counted, updated_at: now });
  }, clock(deps, now));
  return { items: made.map((x) => viewOf(db, now, rowOf(db, x.id))), journal };
}

const found = (db, id) => {
  const row = typeof id === 'string' ? rowOf(db, id) : undefined;
  if (!row) throw new UpkeepError('not_found', 'Not found');
  return row;
};

/**
 * Change an item's fields as one act (upkeep.change). The same values again write nothing and
 * answer `journal: null`. → { item, journal }
 */
export function changeItem(db, now, id, body, who, deps) {
  const row = found(db, id);
  const checked = validItem(body, { partial: true, current: row });
  if (checked.fields) throw new UpkeepError('invalid', 'The item was not changed', { fields: checked.fields });
  const value = checked.value;
  if (value.name !== undefined && keyOf(value.name) !== keyOf(row.name) && rows(db).some((x) => x.id !== id && keyOf(x.name) === keyOf(value.name))) {
    throw new UpkeepError('taken', 'An item of that name is already kept', { fields: { name: 'taken' } });
  }
  const next = { ...row, ...value, paused: value.paused === undefined ? row.paused : value.paused ? 1 : 0 };
  const changed = Object.keys(value).filter((k) => next[k] !== row[k]);
  if (!changed.length) return { item: viewOf(db, now, row), journal: null };
  // Resumed, it is counted from now: a long pause does not leave it at once past its gap (review L5).
  const counted = row.paused && !next.paused ? now : row.created_at;
  const { journal } = act(db, { actor: who.actor, captureId: who.captureId, verb: 'upkeep.change', summary: `${q(row.name)} changed`, entity: { type: 'upkeep', id } }, () => {
    db.prepare('UPDATE upkeep_items SET name = @name, every_days = @every_days, max_days = @max_days, minutes = @minutes, note = @note, paused = @paused, created_at = @counted, updated_at = @at WHERE id = @id')
      .run({ ...next, counted, at: now });
  }, clock(deps, now));
  return { item: viewOf(db, now, rowOf(db, id)), journal };
}

/** Delete an item as one act (upkeep.delete). → { journal } */
export function deleteItem(db, now, id, who, deps) {
  const row = found(db, id);
  const { journal } = act(db, { actor: who.actor, captureId: who.captureId, verb: 'upkeep.delete', summary: `${q(row.name)} removed`, entity: { type: 'upkeep', id } }, () => {
    db.prepare('DELETE FROM upkeep_items WHERE id = ?').run(id);
  }, clock(deps, now));
  return { journal };
}

/**
 * Mark `ids` done at `at` (now when not given) as one act (upkeep.done). `at` may not be in the
 * future; an item already done on the day of `at`, or done at or after it, is left as it is:
 * `older: 'refuse'` (the route) refuses a time before the one stored, `'skip'` (a sentence said
 * earlier) leaves that item. When nothing is left to write: `journal: null, already: true`.
 * → { items, today (readUpkeep), journal, already? , skipped: [ids] }
 */
export function markDone(db, now, ids, { at = now, older = 'refuse' } = {}, who, deps) {
  if (!Number.isInteger(at)) throw new UpkeepError('invalid', 'Invalid at', { fields: { at: 'invalid' } });
  if (at > now) throw new UpkeepError('future', 'A time to come is not when it was done', { fields: { at: 'future' } });
  const { rollover } = settingsOf(db, now);
  const items = ids.map((id) => found(db, id));
  const write = [];
  const skipped = [];
  for (const x of items) {
    if (x.last_done_at !== null && at < x.last_done_at && older === 'refuse' && dayOf(at, rollover) !== dayOf(x.last_done_at, rollover)) {
      throw new UpkeepError('before', 'It was done later than that already', { fields: { at: 'before' } });
    }
    if (x.last_done_at !== null && (at <= x.last_done_at || dayOf(at, rollover) === dayOf(x.last_done_at, rollover))) skipped.push(x.id);
    else write.push(x);
  }
  if (!write.length) return { items: items.map((x) => viewOf(db, now, x)), today: readUpkeep(db, now), journal: null, already: true, skipped };
  const summary = `${list(write.map((x) => q(x.name)))} done`;
  const { journal } = act(db, { actor: who.actor, captureId: who.captureId, verb: 'upkeep.done', summary, entity: write.length === 1 ? { type: 'upkeep', id: write[0].id } : undefined }, () => {
    const done = db.prepare('UPDATE upkeep_items SET last_done_at = ?, updated_at = ? WHERE id = ?');
    for (const x of write) done.run(at, now, x.id);
  }, clock(deps, now));
  return { items: items.map((x) => viewOf(db, now, rowOf(db, x.id))), today: readUpkeep(db, now), journal, skipped };
}
