import { useMemo, useState } from 'react';
import { post, patch, del } from '../api.js';
import {
  toLocalInput, fromLocalInput, fmtDuration, MIN, describeIssues, durationChoices,
  PRIORITY_LABELS, DURATION_OPTIONS, CHUNK_OPTIONS, PROJECT_COLORS,
} from '../utils.js';

function Modal({ title, children, onClose }) {
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-header">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose}>✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

const NEW_PROJECT = '__new__';

/** The form fields an option changes, from the task the server answered with. */
const OPTION_FIELDS = {
  extend_deadline: (t) => ({ deadline: toLocalInput(t.deadline_ts) }),
  reduce_estimate: (t) => ({ duration_minutes: t.duration_minutes }),
  reduce_min_chunk: (t) => ({ min_chunk_minutes: t.min_chunk_minutes }),
};

/**
 * Create or edit a task. `planning` (a server from P3 on) adds "Must be done by then" and, for a task
 * in `issues` that does not fit, why and what would fix it: each option is applied at once with its
 * own request, and the form keeps whatever else was typed.
 */
export function TaskModal({ task, draft, projects, buddies = [], planning = false, issues, taskMap = {}, onClose, onSaved, onChanged }) {
  const src = task || draft;
  const [version, setVersion] = useState(task?.version); // the version of the task this form holds
  const [applied, setApplied] = useState(''); // what the last option did
  const [form, setForm] = useState({
    title: src?.title || '',
    description: src?.description || '',
    // A project the AI proposed but that does not exist yet: created only when the task is saved.
    project_id: src?.project_id || (draft?.new_project ? NEW_PROJECT : ''),
    priority: src?.priority || 'medium',
    duration_minutes: src?.duration_minutes || 30,
    min_chunk_minutes: src?.min_chunk_minutes || 30,
    deadline: toLocalInput(src?.deadline_ts),
    status: task?.status || 'todo',
    category: src?.category || 'work',
    hard: src?.deadline_kind === 'hard',
  });
  const [target, setTarget] = useState('me');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const issue = useMemo(() => task && describeIssues(issues, { ...taskMap, [task.id]: { ...task, version } })
    .find((d) => d.issue.task_id === task.id), [task, issues, taskMap, version]);

  const takeOption = async (option) => {
    setError('');
    setApplied('');
    setBusy(true);
    try {
      const res = await patch(option.request.path, option.request.body);
      if (option.request.path === `/tasks/${task.id}`) {
        setVersion(res.task.version);
        setForm((f) => ({ ...f, ...OPTION_FIELDS[option.action](res.task) }));
      }
      setApplied(option.done);
    } catch (err) {
      setError(`Couldn't do that: ${err.message}`);
    }
    setBusy(false);
    onChanged?.();
  };

  const save = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    const body = {
      title: form.title,
      description: form.description,
      project_id: form.project_id && form.project_id !== NEW_PROJECT ? form.project_id : null,
      priority: form.priority,
      duration_minutes: Number(form.duration_minutes),
      min_chunk_minutes: Number(form.min_chunk_minutes),
      deadline_ts: fromLocalInput(form.deadline),
      status: form.status,
      category: form.category,
    };
    if (planning) body.deadline_kind = form.deadline && form.hard ? 'hard' : 'soft';
    if (task && version !== undefined) body.version = version;
    if (form.project_id === NEW_PROJECT) body.new_project = draft.new_project;
    try {
      if (task) {
        await patch(`/tasks/${task.id}`, body);
        onSaved();
      } else if (target !== 'me') {
        const buddy = buddies.find((b) => b.id === target);
        const res = await post(`/buddies/${target}/propose`, body);
        onSaved(res.ok
          ? `Scheduled on ${buddy?.name}'s calendar ✔`
          : `${buddy?.name} couldn't fit it — check Alerts`);
      } else {
        await post('/tasks', body);
        onSaved();
      }
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  const remove = async () => {
    setError('');
    try {
      await del(`/tasks/${task.id}`);
      onSaved();
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <Modal title={task ? 'Edit task' : draft ? 'Review AI task' : 'New task'} onClose={onClose}>
      <form onSubmit={save} className="form">
        {draft && <div className="hint">✨ Parsed from your request — adjust anything, then schedule it.</div>}
        {issue && (
          <section className="fit-panel" aria-labelledby="fit-heading">
            <h3 id="fit-heading">Why it doesn't fit</h3>
            <p className="fit-headline">⚠ {issue.headline}</p>
            {issue.reasons.length > 0 && <ul className="fit-reasons">{issue.reasons.map((r) => <li key={r}>{r}</li>)}</ul>}
            {issue.options.length > 0 && (
              <div className="fit-options">
                {issue.options.map((o) => (
                  <button key={o.label} type="button" className="btn small" disabled={busy} onClick={() => takeOption(o)}>{o.label}</button>
                ))}
              </div>
            )}
          </section>
        )}
        {applied && <div className="hint ok">✓ {applied}</div>}
        <input
          placeholder="Task name"
          value={form.title}
          onChange={(e) => set('title', e.target.value)}
          // Reviewing an AI draft: don't pop the keyboard over the fields to review.
          autoFocus={!draft}
          required
        />
        <textarea
          placeholder="Notes (optional)"
          rows={2}
          value={form.description}
          onChange={(e) => set('description', e.target.value)}
        />
        <div className="form-grid">
          <label>
            Life area
            <select value={form.category} onChange={(e) => set('category', e.target.value)}>
              <option value="work">💼 Work — scheduled in work hours</option>
              <option value="personal">🏠 Personal — evenings & weekends</option>
            </select>
          </label>
          <label>
            Project
            <select value={form.project_id} onChange={(e) => set('project_id', e.target.value)}>
              <option value="">No project</option>
              {draft?.new_project && <option value={NEW_PROJECT}>＋ New project: {draft.new_project}</option>}
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <label>
            Priority
            <select value={form.priority} onChange={(e) => set('priority', e.target.value)}>
              {Object.entries(PRIORITY_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          <label>
            Duration
            <select value={form.duration_minutes} onChange={(e) => set('duration_minutes', e.target.value)}>
              {durationChoices(DURATION_OPTIONS, form.duration_minutes).map((m) => <option key={m} value={m}>{fmtDuration(m)}</option>)}
            </select>
          </label>
          <label>
            Min block size
            <select value={form.min_chunk_minutes} onChange={(e) => set('min_chunk_minutes', e.target.value)}>
              {durationChoices(CHUNK_OPTIONS, form.min_chunk_minutes).map((m) => <option key={m} value={m}>{fmtDuration(m)}</option>)}
            </select>
          </label>
          <label>
            Deadline
            <input type="datetime-local" value={form.deadline} onChange={(e) => set('deadline', e.target.value)} />
          </label>
          <label>
            Status
            <select value={form.status} onChange={(e) => set('status', e.target.value)}>
              <option value="todo">To do</option>
              <option value="in_progress">In progress</option>
              <option value="done">Done</option>
            </select>
          </label>
        </div>
        {planning && form.deadline && (
          <label className="checkbox-row">
            <input type="checkbox" checked={form.hard} onChange={(e) => set('hard', e.target.checked)} />
            <span>Must be done by then — Flow plans it first and tells you if it can't make it</span>
          </label>
        )}
        {!task && buddies.length > 0 && (
          <label>
            Schedule on
            <select value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="me">My calendar</option>
              {buddies.map((b) => <option key={b.id} value={b.id}>{b.name}'s calendar</option>)}
            </select>
          </label>
        )}
        {error && <div className="error">{error}</div>}
        <div className="modal-actions">
          {task && <button type="button" className="btn danger" onClick={remove}>Delete</button>}
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? 'Scheduling…' : task ? 'Save' : target !== 'me' ? 'Send to buddy' : 'Add & schedule'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * Create or edit an event. `draft` prefills a new event (from the AI);
 * `changes` + `scope` are AI-proposed edits to `event`, shown for review.
 */
export function EventModal({ event, defaults, draft, changes, scope, onClose, onSaved }) {
  if (event?.source_id) return <SyncedEventModal event={event} onClose={onClose} />;
  return <LocalEventModal event={event} defaults={defaults} draft={draft} changes={changes} scope={scope} onClose={onClose} onSaved={onSaved} />;
}

function SyncedEventModal({ event, onClose }) {
  return (
    <Modal title={event.title} onClose={onClose}>
      <div className="form">
        <p className="hint">
          {event.all_day
            ? new Date(event.start_ts).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }) + ' · all day'
            : `${new Date(event.start_ts).toLocaleString()} – ${new Date(event.end_ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`}
        </p>
        <p className="hint">⇅ Imported from a synced calendar — edit it in the source calendar and it will update here on the next sync.</p>
        <div className="modal-actions">
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>Close</button>
        </div>
      </div>
    </Modal>
  );
}

const WEEKDAYS = [['mon', 'Mo'], ['tue', 'Tu'], ['wed', 'We'], ['thu', 'Th'], ['fri', 'Fr'], ['sat', 'Sa'], ['sun', 'Su']];
const REPEAT_UNITS = { daily: ['day', 'days'], weekly: ['week', 'weeks'], monthly: ['month', 'months'] };

function LocalEventModal({ event, defaults, draft, changes, scope: suggestedScope, onClose, onSaved }) {
  const defaultStart = defaults?.start_ts || Date.now() + 60 * MIN;
  const src = { ...event, ...draft, ...changes };
  const repeat = src.repeat;
  const [form, setForm] = useState({
    title: src.title || '',
    start: toLocalInput(src.start_ts ?? defaultStart),
    end: toLocalInput(src.end_ts ?? defaultStart + 60 * MIN),
    color: src.color || '#0984e3',
    freq: repeat?.freq || 'none',
    interval: repeat?.interval || 1,
    days: repeat?.days || [],
    until: repeat?.until || '',
    fixed: Boolean(src.fixed),
  });
  const inSeries = Boolean(event?.series_id);
  const [scope, setScope] = useState(suggestedScope || 'this');
  const [error, setError] = useState('');
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const toggleDay = (d) => set('days', form.days.includes(d) ? form.days.filter((x) => x !== d) : [...form.days, d]);
  // Only this occurrence → it becomes a one-off, so the repeat settings don't apply.
  const showRepeat = !inSeries || scope === 'series';

  const save = async (e) => {
    e.preventDefault();
    setError('');
    const body = {
      title: form.title,
      start_ts: fromLocalInput(form.start),
      end_ts: fromLocalInput(form.end),
      color: form.color,
    };
    if (showRepeat) {
      body.repeat = form.freq === 'none'
        ? null
        : { freq: form.freq, interval: Number(form.interval), days: form.days, until: form.until || null };
      body.fixed = form.fixed;
    }
    if (inSeries) body.scope = scope;
    try {
      const res = event ? await patch(`/events/${event.id}`, body) : await post('/events', body);
      onSaved(res.event);
    } catch (err) {
      setError(err.message);
    }
  };

  const remove = async (all) => {
    setError('');
    try {
      await del(`/events/${event.id}${all ? '?scope=series' : ''}`);
      onSaved();
    } catch (err) {
      setError(err.message);
    }
  };

  const heading = changes ? 'Review AI change' : draft ? 'Review AI event' : event ? 'Edit event' : 'New event';
  return (
    <Modal title={heading} onClose={onClose}>
      <form onSubmit={save} className="form">
        {(draft || changes) && <div className="hint">✨ Suggested by AI — adjust anything, then save.</div>}
        {event?.conflict === 1 && (
          <div className="hint warn">⚠ No free time left that day, so this one overlaps another event.</div>
        )}
        <input
          placeholder="Event name (meeting, appointment…)"
          value={form.title}
          onChange={(e) => set('title', e.target.value)}
          autoFocus={!draft && !changes}
          required
        />
        <div className="form-grid">
          <label>
            Starts
            <input type="datetime-local" value={form.start} onChange={(e) => set('start', e.target.value)} required />
          </label>
          <label>
            Ends
            <input type="datetime-local" value={form.end} onChange={(e) => set('end', e.target.value)} required />
          </label>
        </div>
        {inSeries && (
          <label>
            Apply to
            <select value={scope} onChange={(e) => setScope(e.target.value)}>
              <option value="this">Only this event</option>
              <option value="series">This and all repeats</option>
            </select>
          </label>
        )}
        {showRepeat && (
          <div className="form-grid">
            <label>
              Repeat
              <select value={form.freq} onChange={(e) => set('freq', e.target.value)}>
                <option value="none">Doesn't repeat</option>
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
              </select>
            </label>
            {form.freq !== 'none' && (
              <label>
                Every
                <div className="inline-field">
                  <input type="number" aria-label="Repeat every" min={1} max={52} value={form.interval} onChange={(e) => set('interval', e.target.value)} />
                  <span>{REPEAT_UNITS[form.freq][Number(form.interval) === 1 ? 0 : 1]}</span>
                </div>
              </label>
            )}
          </div>
        )}
        {showRepeat && form.freq === 'weekly' && (
          <div className="day-picker" role="group" aria-label="Repeat on">
            {WEEKDAYS.map(([d, label]) => (
              <button
                key={d}
                type="button"
                className={`day-btn ${form.days.includes(d) ? 'selected' : ''}`}
                aria-pressed={form.days.includes(d)}
                onClick={() => toggleDay(d)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {showRepeat && form.freq !== 'none' && (
          <>
            <label>
              Until (optional)
              <input type="date" value={form.until} onChange={(e) => set('until', e.target.value)} />
            </label>
            <label className="checkbox-row">
              <input type="checkbox" checked={form.fixed} onChange={(e) => set('fixed', e.target.checked)} />
              <span>
                Fixed time — it has to happen at exactly this time. Otherwise a repeat that would clash with
                another event moves to the nearest free time that day.
              </span>
            </label>
          </>
        )}
        <label className="color-row">
          Color
          <div className="swatches">
            {PROJECT_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                className={`swatch ${form.color === c ? 'selected' : ''}`}
                style={{ background: c }}
                onClick={() => set('color', c)}
              />
            ))}
          </div>
        </label>
        {error && <div className="error">{error}</div>}
        <div className="modal-actions">
          {event && <button type="button" className="btn danger" onClick={() => remove(false)}>{inSeries ? 'Delete this one' : 'Delete'}</button>}
          {inSeries && <button type="button" className="btn danger" onClick={() => remove(true)}>Delete all repeats</button>}
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary">{event ? 'Save' : 'Add event'}</button>
        </div>
      </form>
    </Modal>
  );
}

export function ProjectModal({ project, onClose, onSaved }) {
  const [form, setForm] = useState({
    name: project?.name || '',
    color: project?.color || PROJECT_COLORS[0],
  });
  const [error, setError] = useState('');

  const save = async (e) => {
    e.preventDefault();
    setError('');
    try {
      if (project) await patch(`/projects/${project.id}`, form);
      else await post('/projects', form);
      onSaved();
    } catch (err) {
      setError(err.message);
    }
  };

  const remove = async () => {
    setError('');
    try {
      await del(`/projects/${project.id}`);
      onSaved();
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <Modal title={project ? 'Edit project' : 'New project'} onClose={onClose}>
      <form onSubmit={save} className="form">
        <input
          placeholder="Project name"
          value={form.name}
          onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
          autoFocus
          required
        />
        <label className="color-row">
          Color
          <div className="swatches">
            {PROJECT_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                className={`swatch ${form.color === c ? 'selected' : ''}`}
                style={{ background: c }}
                onClick={() => setForm((f) => ({ ...f, color: c }))}
              />
            ))}
          </div>
        </label>
        {error && <div className="error">{error}</div>}
        <div className="modal-actions">
          {project && <button type="button" className="btn danger" onClick={remove}>Delete</button>}
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary">{project ? 'Save' : 'Create'}</button>
        </div>
      </form>
    </Modal>
  );
}
