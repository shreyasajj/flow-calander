// "Am I forgetting anything?", read (8b Task 14): the bounded reads of section D, then loops.js
// loopsOf. Writes nothing. Takes `db`, `now` and `deps` (replan's); never imports ./db.js.
import { readFacts } from './today.js';
import { listProjects } from './projects-store.js';
import { profileValues } from './profile.js';
import { notPlannedOf } from './portfolio.js';
import { waitingOf, circularOf } from './waiting.js';
import { loopsOf, ITEMS_MAX } from './loops.js';
import { horizonEndOf } from './plan.js';

/**
 * GET /api/open-loops: one reading of Today's facts (input, stored plan, obligations, unknowns), the
 * open tasks, the projects by aggregate, the open session, and the inbox counted with ITEMS_MAX of
 * its oldest. → loopsOf's answer
 */
export function readOpenLoops(db, now, deps) {
  const { input, plan, obligations, unknowns } = readFacts(db, now, deps);
  const tasks = db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress') ORDER BY created_at, id").all();
  const held = new Set(db.prepare('SELECT task_id FROM focus_sessions WHERE open = 1').all().map((s) => s.task_id));
  const rows = listProjects(db, now);
  const projects = new Map(rows.map((p) => [p.id, p]));
  const waits = waitingOf(tasks);
  const planned = new Set([...held, ...plan.blocks.filter((b) => b.end_ts > now).map((b) => b.task_id)]);
  const notPlanned = new Map(tasks.flatMap((t) => {
    const why = notPlannedOf(t, t.project_id ? projects.get(t.project_id) : undefined, held, waits);
    return why ? [[t.id, why]] : [];
  }));
  const open = new Set(tasks.map((t) => t.id));
  const noRoom = new Map();
  const issued = new Map();
  for (const i of plan.issues ?? []) {
    if (!open.has(i.task_id)) continue;
    if (i.kind === 'no_room_in_horizon') noRoom.set(i.task_id, (noRoom.get(i.task_id) ?? 0) + (i.shortfall_minutes ?? 0));
    else if (!issued.has(i.task_id)) issued.set(i.task_id, { kind: i.kind, shortfall_minutes: i.shortfall_minutes ?? 0 });
  }
  // A block that ended before the plan was made again (the tick makes it at its next turn).
  const ended = new Set(plan.blocks.filter((b) => b.end_ts <= now).map((b) => b.task_id));
  const active = rows.filter((p) => p.status === 'active');
  const limit = profileValues(db).projects.limit;
  return loopsOf({
    now, unknowns, tasks, planned, notPlanned, noRoom, issued, ended, horizonEnd: horizonEndOf(input.settings, now), waits, circular: circularOf(tasks),
    dates: obligations.filter((o) => o.type === 'task' && (o.state === 'behind' || o.state === 'at_risk') && open.has(o.id)).sort((a, b) => a.deadline_ts - b.deadline_ts),
    inbox: {
      count: db.prepare("SELECT COUNT(*) AS n FROM capture_items WHERE status = 'open'").get().n,
      items: db.prepare(`SELECT id, kind, title, created_at FROM capture_items WHERE status = 'open' ORDER BY created_at, id LIMIT ${ITEMS_MAX}`).all(),
    },
    projects: active, over: active.length > limit ? { active: active.length, limit } : null,
  });
}
