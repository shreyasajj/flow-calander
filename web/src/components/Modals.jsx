import React, { useState } from 'react';
import { post, patch, del } from '../api.js';
import {
  toLocalInput, fromLocalInput, fmtDuration, MIN,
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

export function TaskModal({ task, draft, projects, buddies = [], onClose, onSaved }) {
  const src = task || draft;
  const [form, setForm] = useState({
    title: src?.title || '',
    description: src?.description || '',
    project_id: src?.project_id || '',
    priority: src?.priority || 'medium',
    duration_minutes: src?.duration_minutes || 30,
    min_chunk_minutes: src?.min_chunk_minutes || 30,
    deadline: toLocalInput(src?.deadline_ts),
    status: task?.status || 'todo',
    category: src?.category || 'work',
  });
  const [target, setTarget] = useState('me');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  const save = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    const body = {
      title: form.title,
      description: form.description,
      project_id: form.project_id || null,
      priority: form.priority,
      duration_minutes: Number(form.duration_minutes),
      min_chunk_minutes: Number(form.min_chunk_minutes),
      deadline_ts: fromLocalInput(form.deadline),
      status: form.status,
      category: form.category,
    };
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
              {DURATION_OPTIONS.map((m) => <option key={m} value={m}>{fmtDuration(m)}</option>)}
            </select>
          </label>
          <label>
            Min block size
            <select value={form.min_chunk_minutes} onChange={(e) => set('min_chunk_minutes', e.target.value)}>
              {CHUNK_OPTIONS.map((m) => <option key={m} value={m}>{fmtDuration(m)}</option>)}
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

export function EventModal({ event, defaults, onClose, onSaved }) {
  if (event?.source_id) return <SyncedEventModal event={event} onClose={onClose} />;
  return <LocalEventModal event={event} defaults={defaults} onClose={onClose} onSaved={onSaved} />;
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

function LocalEventModal({ event, defaults, onClose, onSaved }) {
  const defaultStart = defaults?.start_ts || Date.now() + 60 * MIN;
  const [form, setForm] = useState({
    title: event?.title || '',
    start: toLocalInput(event?.start_ts ?? defaultStart),
    end: toLocalInput(event?.end_ts ?? defaultStart + 60 * MIN),
    color: event?.color || '#0984e3',
  });
  const [error, setError] = useState('');
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  const save = async (e) => {
    e.preventDefault();
    setError('');
    const body = {
      title: form.title,
      start_ts: fromLocalInput(form.start),
      end_ts: fromLocalInput(form.end),
      color: form.color,
    };
    try {
      if (event) await patch(`/events/${event.id}`, body);
      else await post('/events', body);
      onSaved();
    } catch (err) {
      setError(err.message);
    }
  };

  const remove = async () => {
    setError('');
    try {
      await del(`/events/${event.id}`);
      onSaved();
    } catch (err) {
      setError(err.message);
    }
  };

  return (
    <Modal title={event ? 'Edit event' : 'New event'} onClose={onClose}>
      <form onSubmit={save} className="form">
        <input
          placeholder="Event name (meeting, appointment…)"
          value={form.title}
          onChange={(e) => set('title', e.target.value)}
          autoFocus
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
          {event && <button type="button" className="btn danger" onClick={remove}>Delete</button>}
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
