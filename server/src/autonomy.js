// What Flow does by itself (docs/ARCHITECTURE.md §7.1): one table, in code, of every class of thing
// Flow may do without being asked, at what level, and what the owner can change. Nothing is stored:
// a level that can be switched is read from the setting that already says it. A floor class is
// never done by Flow, whatever is stored. The guard (journal.js GUARDS) holds every act of Flow's
// own, or of a buddy, to this table. Takes db; never imports ./db.js.
import { GUARDS } from './journal.js';
import { profileValues } from './profile.js';

export const LEVELS = ['auto', 'notify', 'confirm'];

export class AutonomyError extends Error {
  constructor(message, cls = null) {
    super(message);
    this.code = 'not_allowed';
    this.class = cls;
  }
}

/**
 * The table: class → { does, level(settings, profile) → level (none on a floor row), owner_can (in words),
 * setting? (the switch, read where it is: never copied), floor }. `floor`: confirm whatever is stored;
 * Flow has no code that does it by itself, so there is nothing to lower.
 */
const NOTHING = 'Nothing to lower: Flow has no code that does this by itself';
const POLICY = [
  { class: 'plan.replan', does: 'Moves blocks that are not pinned, keeps breaks, groups related work, slides a flexible repeat', level: () => 'auto',
    owner_can: 'Pin a block. Not switchable: the plan must follow the clock', floor: false },
  { class: 'capture.create_task', does: 'Makes a task from a clear commitment in something said', level: (s) => (s.capture?.autoCreateTasks === false ? 'confirm' : 'auto'),
    owner_can: 'Switch it', setting: { where: 'settings', key: 'capture.autoCreateTasks' }, floor: false },
  { class: 'buddy.create_task', does: 'Adds a task a buddy proposed', level: () => 'notify', owner_can: 'Remove the buddy', floor: false },
  { class: 'record.delete', does: 'Deletes a task, an event or a project', owner_can: NOTHING, floor: true },
  { class: 'commitment.change', does: 'Moves or cancels a fixed event', owner_can: NOTHING, floor: true },
  { class: 'availability.change', does: 'Changes working hours', owner_can: NOTHING, floor: true },
  { class: 'monitoring.enable', does: 'Turns on a sensor', owner_can: NOTHING, floor: true },
  { class: 'external.share', does: 'Sends data out', owner_can: NOTHING, floor: true },
  { class: 'session.continue', does: 'Lets a running session go on, 30 minutes at a time, while nothing is in the way', level: (s, p) => (p.session.autoContinue ? 'auto' : 'confirm'),
    owner_can: 'Switch it', setting: { where: 'profile', key: 'focus.auto_continue' }, floor: false },
  { class: 'session.close', does: 'Ends a session\'s record when its time is up, and frees a pause\'s time after 15 minutes', level: () => 'auto',
    owner_can: 'Not switchable: the record must follow the clock', floor: false },
  { class: 'nudge.send', does: 'Speaks up when something needs you: when to leave, when owed work begins, when a fixed date is at stake', level: (s, p) => (p.nudge.enabled ? 'auto' : 'confirm'),
    owner_can: 'Switch it', setting: { where: 'profile', key: 'nudge.enabled' }, floor: false },
  { class: 'learning.adjust', does: 'Allows more time before a date where finished work has kept running over its estimates', level: (s, p) => (p.learning.enabled ? 'auto' : 'confirm'),
    owner_can: 'Switch it', setting: { where: 'profile', key: 'learning.enabled' }, floor: false },
  { class: 'day.start_signals', does: 'Starts the day when two of your devices say you are up', level: (s, p) => (p.signals.startDay ? 'auto' : 'confirm'),
    owner_can: 'Switch it', setting: { where: 'profile', key: 'signals.start_day' }, floor: false },
];

const row = (cls) => POLICY.find((p) => p.class === cls);

/**
 * The table as it is now. deps = { getSettings() }
 * → [{ class, level, does, owner_can, changeable (a switch the owner has), setting?: { where, key }, floor }]
 */
export function policyOf(db, deps) {
  const settings = deps.getSettings();
  const profile = profileValues(db);
  return POLICY.map((p) => ({
    class: p.class,
    level: p.floor ? 'confirm' : p.level(settings, profile),
    does: p.does,
    owner_can: p.owner_can,
    changeable: Boolean(p.setting),
    ...(p.setting ? { setting: p.setting } : {}),
    floor: p.floor,
  }));
}

/** The level of class `cls` now. Throws AutonomyError on a class not in the table. */
export function levelOf(db, deps, cls) {
  const p = row(cls);
  if (!p) throw new AutonomyError(`No such class: ${cls}`, cls);
  return p.floor ? 'confirm' : p.level(deps.getSettings(), profileValues(db));
}

/** The tables an act of Flow's own may never delete a row of. */
const RECORDS = new Set(['tasks', 'events', 'projects']);
/** Whose acts the owner made: the owner signed in, or an integration acting for them. */
const owners = (actor) => actor === 'user' || actor.startsWith('integration:');

/**
 * The guard for journal.js act: an act that is not the owner's must name a class of the table, at
 * a level other than confirm (checked before it runs), and may not delete a task, an event or a
 * project (checked after: everything is rolled back). deps = { getSettings() } → the guard
 */
export function autonomyGuard(db, deps) {
  return {
    before(_db, meta) {
      if (owners(meta.actor)) return;
      if (!meta.policy) throw new AutonomyError(`An act of ${meta.actor} names no class`);
      if (levelOf(db, deps, meta.policy) === 'confirm') throw new AutonomyError(`${meta.policy} waits for the owner`, meta.policy);
    },
    after(_db, meta, changes) {
      if (owners(meta.actor)) return;
      if (changes.some((c) => c.op === 'delete' && RECORDS.has(c.tbl))) throw new AutonomyError('Flow never deletes a task, an event or a project by itself', 'record.delete');
    },
  };
}

/** Hold every act to the table from now on (the server installs it once). → the guard, to take away */
export function installGuard(db, deps) {
  const guard = autonomyGuard(db, deps);
  GUARDS.push(guard);
  return guard;
}
