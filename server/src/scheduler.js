import { db, uid, getSettings } from './db.js';
import { planSchedule } from './plan.js';
import { refreshSeries } from './series.js';

/** Rebuild the whole schedule from the database and persist the blocks. */
export function rebuildSchedule() {
  const settings = getSettings();
  const now = Date.now();
  refreshSeries(now); // top up repeating events and move flexible ones out of the way first
  const events = db.prepare('SELECT start_ts, end_ts FROM events WHERE all_day = 0').all();
  const tasks = db.prepare("SELECT * FROM tasks WHERE status IN ('todo', 'in_progress')").all();

  const { blocks, health } = planSchedule({ tasks, events, settings, now, makeId: uid });

  const persist = db.transaction(() => {
    db.prepare('DELETE FROM schedule_blocks').run();
    const insert = db.prepare('INSERT INTO schedule_blocks (id, task_id, start_ts, end_ts, seq) VALUES (?, ?, ?, ?, ?)');
    for (const b of blocks) insert.run(b.id, b.task_id, b.start_ts, b.end_ts, b.seq);
  });
  persist();

  return { blocks, health, generatedAt: now };
}
