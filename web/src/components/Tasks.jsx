import { useMemo } from 'react';
import { patch } from '../api.js';
import { fmtDuration, fmtDateTime, describeIssues, describeRelaxed, describeNotPlanned, describeWaiting, arrivedWords, quoted, PRIORITY_LABELS, PRIORITY_COLORS } from '../utils.js';

function TaskRow({ task, project, health, issue, relaxed, nextBlock, onEdit, refresh, notify }) {
  const done = task.status === 'done';
  const toggle = async (e) => {
    e.stopPropagation();
    try {
      await patch(`/tasks/${task.id}`, { status: done ? 'todo' : 'done' });
    } catch (err) {
      notify(`Couldn't update “${task.title}”: ${err.message}`);
      return;
    }
    refresh();
    notify(done ? 'Task reopened' : 'Task completed 🎉');
  };
  // It's here (8b): the thing waited for arrived; the task is planned in the same reply, and the undo line follows.
  const arrived = async (e) => {
    e.stopPropagation();
    let reply;
    try {
      reply = await patch(`/tasks/${task.id}`, { waiting_on: null });
    } catch (err) {
      notify(`Couldn't update ${quoted(task.title)}: ${err.message}`);
      return;
    }
    refresh();
    // What it waits for now is the reply's: it may still come after another task.
    notify(arrivedWords(task.title, task.waiting.on, reply?.task));
  };
  const wait = done ? null : task.waiting;
  const risk = !done && health?.atRisk;
  return (
    // The title is the row's button: drawn over the whole row (.row-open), so a tap anywhere on the row
    // opens the task as before, and Tab and Enter reach it. The row is named by its task, so its
    // Complete is told apart from another row's.
    <div className={`task-row ${done ? 'done' : ''}`} role="group" aria-label={task.title}>
      <button className={`check ${done ? 'checked' : ''}`} onClick={toggle} title={done ? 'Reopen' : 'Complete'} aria-label={done ? 'Reopen' : 'Complete'}>
        {done ? '✓' : ''}
      </button>
      <div className="task-main">
        <button type="button" className="task-title row-open" onClick={() => onEdit(task)}>
          {project && <span className="dot" style={{ background: project.color }} />}
          {task.title}
        </button>
        <div className="task-meta">
          <span>{task.category === 'personal' ? '🏠' : '💼'}</span>
          <span className="pill" style={{ color: PRIORITY_COLORS[task.priority] }}>
            {PRIORITY_LABELS[task.priority]}
          </span>
          <span>{fmtDuration(task.duration_minutes)}</span>
          {task.deadline_ts && (
            <span className={risk && health?.missesDeadline ? 'danger' : ''}>
              Due {fmtDateTime(task.deadline_ts)}
            </span>
          )}
          {!done && nextBlock && <span className="scheduled">▸ {fmtDateTime(nextBlock.start_ts)}</span>}
          {!done && issue && (
            <span className="danger">
              ⚠ {[issue.headline, issue.reasons.slice(0, 2).join(', ')].filter(Boolean).join(' — ')}
            </span>
          )}
          {!done && relaxed && <span className="hint relaxed-note">{relaxed.join('. ')}</span>}
          {wait && <span className="hint waiting-hint">{describeWaiting(wait, { deadline: task.deadline_ts })}</span>}
          {!done && task.not_planned && <span className="hint">{describeNotPlanned(task.not_planned)}</span>}
          {wait?.on && !wait.circular && <button type="button" className="btn small" onClick={arrived}>It's here</button>}
          {risk && !issue && (
            <span className="danger">
              ⚠ {health.unscheduledMinutes > 0
                ? `${fmtDuration(health.unscheduledMinutes)} doesn't fit`
                : 'misses deadline'}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The task list. With `projects` (the Projects tab, a server from 8a on) and `home` (the Home tab, a
 * server from Phase 10 on, `can.upkeep`) a tab each beside Tasks: `tab` says which is shown and `onTab`
 * hears a choice; a tab the server cannot give shows the list. Without either, the list alone, as before.
 */
export default function Tasks({
  tasks, health, blocks, issues, relaxed, projectMap, refresh, notify, onEdit, onNew, onNewProject, onInbox, inboxCount = 0, inboxNote, projects = null, home = null, tab = 'tasks', onTab,
}) {
  // What the plan relaxed to meet a deadline (a server from P4 on): one quiet line on the task.
  const relaxedByTask = useMemo(() => describeRelaxed(relaxed, Object.fromEntries(tasks.map((t) => [t.id, t]))), [relaxed, tasks]);
  // What the plan could not fit (a server from P3 on): the first issue of each task, in words.
  const issueByTask = useMemo(() => {
    const taskMap = Object.fromEntries(tasks.map((t) => [t.id, t]));
    const map = {};
    for (const d of describeIssues(issues, taskMap)) map[d.issue.task_id] ??= d;
    return map;
  }, [issues, tasks]);

  const nextBlockByTask = useMemo(() => {
    const map = {};
    for (const b of [...blocks].sort((a, b2) => a.start_ts - b2.start_ts)) {
      if (!map[b.task_id]) map[b.task_id] = b;
    }
    return map;
  }, [blocks]);

  const open = tasks.filter((t) => t.status !== 'done');
  const done = tasks.filter((t) => t.status === 'done');
  const sortKey = (t) => nextBlockByTask[t.id]?.start_ts ?? t.deadline_ts ?? Infinity;
  const sortedOpen = [...open].sort((a, b) => sortKey(a) - sortKey(b));
  const tabs = [['tasks', 'Tasks'], ...(projects ? [['projects', 'Projects']] : []), ...(home ? [['home', 'Home']] : [])];
  const shownTab = tabs.some(([key]) => key === tab) ? tab : 'tasks';

  return (
    <div className="tasks-view">
      <header className="cal-header">
        <h1>Tasks</h1>
        <div className="cal-nav">
          {onInbox && <button className="btn" title={inboxNote} onClick={onInbox}>Inbox · {inboxCount}</button>}
          <button className="btn" onClick={onNewProject}>+ Project</button>
          <button className="btn primary" onClick={onNew}>+ New task</button>
        </div>
      </header>
      {tabs.length > 1 && (
        <div className="tabs" role="tablist">
          {tabs.map(([key, label]) => (
            <button key={key} type="button" role="tab" aria-selected={shownTab === key} className={shownTab === key ? 'active' : ''} onClick={() => onTab(key)}>{label}</button>
          ))}
        </div>
      )}
      {shownTab === 'projects' ? projects : shownTab === 'home' ? home : (
        <div className="task-list">
          <div className="section-heading">Up next · {open.length}</div>
          {sortedOpen.length === 0 && <div className="empty">Nothing to do. Add a task and Flow will schedule it.</div>}
          {sortedOpen.map((t) => (
            <TaskRow
              key={t.id}
              task={t}
              project={t.project_id ? projectMap[t.project_id] : null}
              health={health[t.id]}
              issue={issueByTask[t.id]}
              relaxed={relaxedByTask[t.id]}
              nextBlock={nextBlockByTask[t.id]}
              onEdit={onEdit}
              refresh={refresh}
              notify={notify}
            />
          ))}
          {done.length > 0 && (
            <>
              <div className="section-heading">Completed · {done.length}</div>
              {done.map((t) => (
                <TaskRow
                  key={t.id}
                  task={t}
                  project={t.project_id ? projectMap[t.project_id] : null}
                  health={health[t.id]}
                  nextBlock={null}
                  onEdit={onEdit}
                  refresh={refresh}
                  notify={notify}
                />
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
