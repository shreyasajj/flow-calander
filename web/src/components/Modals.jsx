import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { get, post, patch, put, del } from '../api.js';
import { noteIdFor } from '../capture.js';
import { memoryDay } from './Remembered.jsx';
import { LimitQuestion } from './Projects.jsx';
import Dialog from './Dialog.jsx';
import {
  toLocalInput, fromLocalInput, fmtDuration, fmtDateTime, MIN, describeIssues, durationChoices, mergeEdit,
  PRIORITY_LABELS, DURATION_OPTIONS, CHUNK_OPTIONS, PROJECT_COLORS, COLOR_NAMES, CONTEXT_LABELS, describeRelaxed, describeBlockWhy, describePlaced,
  fmtWhen, noteParts, projectLabel, notPlannedWords, quoted, waitRefusalWords, describeLeft,
} from '../utils.js';

function Modal({ title, children, onClose }) {
  return <Dialog title={title} onClose={onClose}>{children}</Dialog>;
}

const NEW_PROJECT = '__new__';

/**
 * Another device changed what this form is editing (a 409 with `current`). The form already holds the
 * latest details merged with what was typed (mergeEdit); this says what changed there and, where both
 * changed the same thing and the typed value was kept, offers theirs instead. `fields` names a form
 * key and shows a value: { key: [label, (value) => text] }.
 */
function ConflictNotice({ clash, fields, onUseTheirs }) {
  const shown = clash.changed.filter((c) => fields[c.key]);
  const kept = shown.some((c) => c.kept);
  return (
    <div className="conflict-notice" role="alert">
      <p>
        This was changed on another device while you had it open. The latest details are filled in
        {kept ? '; where you changed the same thing, yours is kept' : ''}. Check them and save again.
      </p>
      {shown.length > 0 && (
        <ul>
          {shown.map(({ key, kept: mine }) => (
            <li key={key}>{fields[key][0]}: {fields[key][1](clash.theirs[key])}{mine ? ' (yours is kept)' : ''}</li>
          ))}
        </ul>
      )}
      {kept && <button type="button" className="btn small" onClick={onUseTheirs}>Use theirs instead</button>}
    </div>
  );
}

/** A 409 conflict's merge: { form, base, clash } from the form and the version it was made from. */
function mergeConflict(base, form, theirs) {
  const { form: merged, changed } = mergeEdit(base, form, theirs);
  return { form: merged, base: theirs, clash: { changed, theirs } };
}

/** For a clash: the typed value of every field both devices changed is replaced by theirs. */
const takeTheirs = (form, clash) => ({ ...form, ...Object.fromEntries(clash.changed.filter((c) => c.kept).map((c) => [c.key, clash.theirs[c.key]])) });

const STATUS_LABELS = { todo: 'To do', in_progress: 'In progress', done: 'Done' };

/** Minutes typed in a field (5-minute steps), as a whole number. */
const minutesOf = (value) => Number(value) || 0;

/** A minutes field of a "More" fold; `placeholder`: the number an empty field stands for. */
function MinutesField({ label, value, onChange, placeholder }) {
  return (
    <label>
      {label}
      <input type="number" min={0} max={240} step={5} value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

/** The task form's fields, from a task (or an AI draft). */
const taskForm = (src, draft) => ({
  title: src?.title || '',
  description: src?.description || '',
  // A project the AI proposed but that does not exist yet: created only when the task is saved.
  project_id: src?.project_id || (draft?.new_project ? NEW_PROJECT : ''),
  priority: src?.priority || 'medium',
  duration_minutes: src?.duration_minutes || 30,
  min_chunk_minutes: src?.min_chunk_minutes || 30,
  deadline: toLocalInput(src?.deadline_ts),
  status: src?.status || 'todo',
  category: src?.category || 'work',
  hard: src?.deadline_kind === 'hard',
  // A server from P4 on: the kind of activity and the time to get there and back.
  context: src?.context || '',
  travel_before: src?.travel_before_minutes || 0,
  travel_after: src?.travel_after_minutes || 0,
  // A server from 8b on: who or what it waits on, when to ask, and the task it comes after.
  waiting_on: src?.waiting_on || '',
  follow_up: toLocalInput(src?.follow_up_ts),
  after_task_id: src?.after_task_id || '',
});

/** The fields of a wait a refusal can name (400 `fields`). */
const WAIT_FIELDS = ['waiting_on', 'follow_up_ts', 'after_task_id'];
const OPEN = new Set(['todo', 'in_progress']);

/**
 * The tasks a task can come after: the open ones but itself, those of its project first, each by
 * title; and the one it is after now when that is not open (done since, or not held here), so that
 * saving the form keeps it as it is. → [[id, label]]
 */
function afterChoices(taskMap, self, projectId, current) {
  const open = Object.values(taskMap).filter((t) => t.id !== self && OPEN.has(t.status))
    .sort((a, b) => (b.project_id === projectId && projectId ? 1 : 0) - (a.project_id === projectId && projectId ? 1 : 0) || a.title.localeCompare(b.title));
  const choices = open.map((t) => [t.id, t.title]);
  if (current && !open.some((t) => t.id === current)) choices.push([current, taskMap[current]?.title ?? 'Another task']);
  return choices;
}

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
/**
 * `dayAware` (a server from P4 on) adds a "More" fold: the kind of activity and the time to get started
 * or get there and back. `guessedContext` is the kind a capture guessed for this task, if it did.
 */
export function TaskModal({
  task, draft, projects, buddies = [], planning = false, issues, taskMap = {}, onClose, onSaved, onChanged, dayAware = false, guessedContext, relaxed,
  explainBlock, onStart, canProjects = false, canWaiting = false, canAssistant = false,
}) {
  const [version, setVersion] = useState(task?.version); // the version of the task this form holds
  const [base, setBase] = useState(() => task && taskForm(task)); // the task as that version has it
  const [clash, setClash] = useState(null); // what another device changed, after a 409
  const [applied, setApplied] = useState(''); // what the last option did
  const [form, setForm] = useState(() => ({ ...taskForm(task || draft, draft), status: task?.status || 'todo' }));
  const [target, setTarget] = useState('me');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // The limit's question for a new project (9a): { body, answer } while it is asked.
  const [limitAsked, setLimitAsked] = useState(null);
  // "More" opens by itself for a task that has any of its fields set, and when a wait is asked for or refused.
  const [moreOpen, setMoreOpen] = useState(() => Boolean(form.context || form.travel_before || form.travel_after || (canWaiting && (form.waiting_on || form.after_task_id))));
  const [fieldErrors, setFieldErrors] = useState({}); // a refusal of a wait, at its field
  const waitingRef = useRef(null);
  const [waitAsked, setWaitAsked] = useState(0); // "Mark as waiting": the field takes the focus
  useEffect(() => {
    if (waitAsked) waitingRef.current?.focus();
  }, [waitAsked]);
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  // A task in a project that is not active, with no date, is not planned (review H2): said under the
  // fields, from the project's state (a server from 8a on; an older one sends no state).
  const chosen = projects.find((p) => p.id === form.project_id);
  const notPlanned = chosen?.status && chosen.status !== 'active' && !form.deadline && form.status !== 'done' ? notPlannedWords(chosen.name, chosen.status) : null;
  const issue = useMemo(() => task && describeIssues(issues, { ...taskMap, [task.id]: { ...task, version } })
    .find((d) => d.issue.task_id === task.id), [task, issues, taskMap, version]);
  // What the plan relaxed so that this task meets its deadline (a server from P4 on).
  const relaxedNote = useMemo(() => task && describeRelaxed(relaxed, { ...taskMap, [task.id]: task })[task.id], [task, relaxed, taskMap]);
  // Opened from a block of the calendar (a server from P5 on): why the block is where it is, read once.
  const [whyHere, setWhyHere] = useState(null);
  useEffect(() => {
    if (!explainBlock) return undefined;
    let live = true;
    get(`/explain?type=block&id=${encodeURIComponent(explainBlock)}`)
      // Since when it is there (`placed`, a server from 6a on), after the why; neither known: nothing is said.
      .then((r) => live && setWhyHere([describeBlockWhy(r.reasons, Date.now(), taskMap), describePlaced(r.placed)].filter(Boolean).join(' ') || null), () => {});
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read once per block, not on every refresh of the lists
  }, [explainBlock]);

  // Start now (6b): a session on this task; the form closes and Today shows it. A refusal is said here.
  const startNow = async () => {
    setError('');
    try {
      await onStart(task.id);
    } catch (e) {
      setError(e instanceof TypeError ? 'Flow could not reach the server. Nothing was changed.' : `Couldn't start it: ${e.message}`);
    }
  };

  const fields = {
    title: ['Title', (v) => `“${v}”`],
    description: ['Notes', (v) => (v ? `“${v}”` : 'none')],
    project_id: ['Project', (v) => (v ? projects.find((p) => p.id === v)?.name ?? 'another project' : 'none')],
    priority: ['Priority', (v) => PRIORITY_LABELS[v]],
    duration_minutes: ['Duration', (v) => fmtDuration(Number(v))],
    min_chunk_minutes: ['Min block size', (v) => fmtDuration(Number(v))],
    deadline: ['Deadline', (v) => (v ? fmtDateTime(fromLocalInput(v)) : 'none')],
    status: ['Status', (v) => STATUS_LABELS[v]],
    category: ['Life area', (v) => (v === 'personal' ? 'Personal' : 'Work')],
    ...(planning && { hard: ['Must be done by then', (v) => (v ? 'yes' : 'no')] }),
    ...(dayAware && {
      context: ['Kind of activity', (v) => CONTEXT_LABELS[v] ?? 'not set'],
      travel_before: ['Time to get started or get there', (v) => `${minutesOf(v)} min`],
      travel_after: ['Time to get back', (v) => `${minutesOf(v)} min`],
    }),
    ...(canWaiting && {
      waiting_on: ['Waiting on', (v) => v || 'nobody'],
      follow_up: ['Ask me on', (v) => (v ? fmtDateTime(fromLocalInput(v)) : 'none')],
      after_task_id: ['After', (v) => (v ? quoted(taskMap[v]?.title ?? 'another task') : 'none')],
    }),
  };

  // Another device saved this task since the form opened: show the latest, keep what was typed.
  const showLatest = (current) => {
    const merged = mergeConflict(base, form, taskForm(current));
    setForm(merged.form);
    setBase(merged.base);
    setClash(merged.clash);
    setVersion(current.version);
    onChanged?.();
  };
  const conflictOf = (err) => err.status === 409 && err.current;

  const takeOption = async (option) => {
    setError('');
    setApplied('');
    setBusy(true);
    const own = option.request.path === `/tasks/${task.id}`;
    try {
      const res = await (option.request.method === 'POST' ? post : patch)(option.request.path, option.request.body);
      if (own) {
        const changed = OPTION_FIELDS[option.action](res.task);
        setVersion(res.task.version);
        setBase((b) => ({ ...b, ...changed }));
        setForm((f) => ({ ...f, ...changed }));
      }
      setApplied(option.done);
    } catch (err) {
      setBusy(false);
      if (own && conflictOf(err)) return showLatest(err.current);
      setError(`Couldn't do that: ${err.message}`);
    }
    setBusy(false);
    onChanged?.();
  };

  // Beside an issue (8b): mark it as waiting (the fold opens on the field), or pause its project.
  const pausable = canProjects && task?.project_id ? projects.find((p) => p.id === task.project_id && p.status === 'active') : null;
  const markWaiting = () => {
    setMoreOpen(true);
    setWaitAsked((n) => n + 1);
  };
  const pauseProject = async () => {
    setError('');
    setApplied('');
    setBusy(true);
    try {
      const reply = await patch(`/projects/${pausable.id}`, { status: 'paused' });
      setApplied(describeLeft(reply.left) ?? `${quoted(pausable.name)} is paused.`);
    } catch (err) {
      setError(failed(err, `pause ${quoted(pausable.name)}`));
    }
    setBusy(false);
    onChanged?.();
  };

  const save = async (e) => {
    e.preventDefault();
    setError('');
    setFieldErrors({});
    setClash(null);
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
    // Sent only when the form showed them.
    if (dayAware) {
      body.context = form.context || null;
      body.travel_before_minutes = minutesOf(form.travel_before);
      body.travel_after_minutes = minutesOf(form.travel_after);
    }
    // A server from 8b on: the wait as the form holds it (a value sent as stored changes nothing there).
    if (canWaiting) {
      const on = form.waiting_on.trim();
      body.waiting_on = on || null;
      body.follow_up_ts = on && form.follow_up ? fromLocalInput(form.follow_up) : null;
      body.after_task_id = form.after_task_id || null;
    }
    if (task && version !== undefined) body.version = version;
    if (form.project_id === NEW_PROJECT) body.new_project = draft.new_project;
    // A server from 9a on asks before a new project goes past the limit (the question below).
    if (form.project_id === NEW_PROJECT && canAssistant && !task && target === 'me') body.ask_limit = true;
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
      setBusy(false);
      if (task && conflictOf(err)) return showLatest(err.current);
      if (body.ask_limit && err.code === 'over_limit' && err.body) return setLimitAsked({ body, answer: err.body });
      // A wait refused is said at its field, with the fold open; anything else as the server said it.
      const atField = canWaiting && err.status === 400 ? Object.fromEntries(WAIT_FIELDS.filter((k) => err.fields?.[k]).map((k) => [k, waitRefusalWords(k, err.fields[k])])) : {};
      setFieldErrors(atField);
      if (Object.keys(atField).length) setMoreOpen(true);
      if (Object.keys(err.fields ?? {}).some((k) => !atField[k]) || !Object.keys(atField).length) setError(err.message);
    }
  };

  // One of the limit's three ways on: the task is saved that way, or the form says why not.
  const answerLimit = async (body, said) => {
    setBusy(true);
    try {
      await post('/tasks', body);
      onSaved(said);
    } catch (err) {
      setBusy(false);
      setError(err.message);
    }
    setLimitAsked(null);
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
            {/* Not options of the plan: plain acts, labelled apart (8b). */}
            {(canWaiting || pausable) && (
              <div className="fit-other inline-row" role="group" aria-label="Other ways">
                <span className="hint">Or:</span>
                {canWaiting && <button type="button" className="link-btn" onClick={markWaiting}>Mark as waiting</button>}
                {pausable && <button type="button" className="link-btn" disabled={busy} onClick={pauseProject}>Pause {quoted(pausable.name)}</button>}
              </div>
            )}
          </section>
        )}
        {whyHere && <div className="hint why-here">{whyHere}</div>}
        {relaxedNote && <div className="hint relaxed-note">{relaxedNote.join('. ')}</div>}
        {applied && <div className="hint ok">✓ {applied}</div>}
        {clash && (
          <ConflictNotice clash={clash} fields={fields} onUseTheirs={() => { setForm((f) => takeTheirs(f, clash)); setClash(null); }} />
        )}
        <input
          aria-label="Task name"
          placeholder="Task name"
          value={form.title}
          onChange={(e) => set('title', e.target.value)}
          // Reviewing an AI draft: don't pop the keyboard over the fields to review.
          autoFocus={!draft}
          required
        />
        <textarea
          aria-label="Notes"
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
              {projects.map((p) => <option key={p.id} value={p.id}>{projectLabel(p)}</option>)}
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
            <select value={form.duration_minutes} onChange={(e) => set('duration_minutes', Number(e.target.value))}>
              {durationChoices(DURATION_OPTIONS, form.duration_minutes).map((m) => <option key={m} value={m}>{fmtDuration(m)}</option>)}
            </select>
          </label>
          <label>
            Min block size
            <select value={form.min_chunk_minutes} onChange={(e) => set('min_chunk_minutes', Number(e.target.value))}>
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
        {notPlanned && <p className="hint">{notPlanned}</p>}
        {planning && form.deadline && (
          <label className="checkbox-row">
            <input type="checkbox" checked={form.hard} onChange={(e) => set('hard', e.target.checked)} />
            <span>Must be done by then — Flow plans it first and tells you if it can't make it</span>
          </label>
        )}
        {(dayAware || canWaiting) && (
          <details className="more" open={moreOpen} onToggle={(e) => setMoreOpen(e.currentTarget.open)}>
            <summary>More</summary>
            {dayAware && (
              <div className="form-grid">
                <label>
                  <span>Kind of activity {guessedContext && form.context === guessedContext && <span className="hint">(guessed)</span>}</span>
                  <select aria-label="Kind of activity" value={form.context} onChange={(e) => set('context', e.target.value)}>
                    <option value="">Not set</option>
                    {Object.entries(CONTEXT_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  </select>
                </label>
                <MinutesField label="Time to get started or get there (minutes)" value={form.travel_before} onChange={(v) => set('travel_before', v)} />
                <MinutesField label="Time to get back (minutes)" value={form.travel_after} onChange={(v) => set('travel_after', v)} />
              </div>
            )}
            {/* A server from 8b on: a task waiting on someone, or on another task, asks for no time until it is here. */}
            {canWaiting && (
              <div className="form-grid waiting-fields">
                <label>
                  Waiting on
                  <input ref={waitingRef} aria-label="Waiting on" value={form.waiting_on} maxLength={120} placeholder="Who or what" onChange={(e) => set('waiting_on', e.target.value)} />
                  {fieldErrors.waiting_on && <span className="error" role="alert">{fieldErrors.waiting_on}</span>}
                </label>
                {form.waiting_on.trim() && (
                  <label>
                    Ask me on
                    <input type="datetime-local" aria-label="Ask me on" value={form.follow_up} onChange={(e) => set('follow_up', e.target.value)} />
                    {fieldErrors.follow_up_ts && <span className="error" role="alert">{fieldErrors.follow_up_ts}</span>}
                  </label>
                )}
                <label>
                  After
                  <select aria-label="After" value={form.after_task_id} onChange={(e) => set('after_task_id', e.target.value)}>
                    <option value="">–</option>
                    {afterChoices(taskMap, task?.id, task?.project_id ?? form.project_id, form.after_task_id).map(([id, title]) => <option key={id} value={id}>{title}</option>)}
                  </select>
                  {fieldErrors.after_task_id && <span className="error" role="alert">{fieldErrors.after_task_id}</span>}
                </label>
              </div>
            )}
          </details>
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
        {error && <div className="error" role="alert">{error}</div>}
        <div className="modal-actions">
          {task && <button type="button" className="btn danger" onClick={remove}>Delete</button>}
          {/* A server with focus sessions (6b): an open task not already running can be started from here. */}
          {task && onStart && ['todo', 'in_progress'].includes(task.status) && (
            <button type="button" className="btn" disabled={busy} onClick={startNow}>Start now</button>
          )}
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? 'Scheduling…' : task ? 'Save' : target !== 'me' ? 'Send to buddy' : 'Add & schedule'}
          </button>
        </div>
      </form>
      {/* A server from 8a on: the notes left on this task, read, changed and deleted here. */}
      {canProjects && task && <Notes subject={{ task_id: task.id }} />}
      {limitAsked && (
        <LimitQuestion
          asking={{ name: limitAsked.body.new_project, answer: limitAsked.answer }}
          busy={busy}
          keepWords={`Keep ${quoted(limitAsked.body.new_project)} as an idea`}
          onKeep={() => answerLimit({ ...limitAsked.body, as_idea: true },
            `${quoted(limitAsked.body.title)} is saved under ${quoted(limitAsked.body.new_project)}, an idea for now, so it is not planned.`)}
          onAnyway={() => answerLimit({ ...limitAsked.body, force: true })}
          onNone={() => {
            const { new_project: _project, ...alone } = limitAsked.body;
            return answerLimit(alone);
          }}
        />
      )}
    </Modal>
  );
}

/**
 * Create or edit an event. `draft` prefills a new event (from the AI);
 * `changes` + `scope` are AI-proposed edits to `event`, shown for review.
 */
export function EventModal({ event, onClose, ...rest }) {
  if (event?.source_id) return <SyncedEventModal event={event} onClose={onClose} {...rest} />;
  return <LocalEventModal event={event} onClose={onClose} {...rest} />;
}

/**
 * Travel before and after an event, in a "More" fold (a server from P4 on). On a server that remembers
 * places (12a, `places`): an event that goes by its place's way shows those numbers as the fields'
 * placeholders, with one line saying so; `onNone` offers **None needed** (only where the way is not
 * known), `onRemembered` **Use the remembered way** (the event has its own, and its place has one).
 */
function TravelFields({ form, set, places = false, way, onNone, onRemembered }) {
  const remembered = places && way?.from === 'place';
  return (
    <>
      <div className="form-grid">
        <MinutesField label="Travel before (minutes)" value={form.travel_before} placeholder={remembered ? String(way.before_minutes) : undefined} onChange={(v) => set('travel_before', v)} />
        <MinutesField label="Travel after (minutes)" value={form.travel_after} placeholder={remembered ? String(way.after_minutes) : undefined} onChange={(v) => set('travel_after', v)} />
      </div>
      {remembered && <p className="hint">{`As last time for ‘${way.label}’. Type a number to use another for this event.`}</p>}
      {(onNone || onRemembered) && (
        <div className="inline-row">
          {onNone && <button type="button" className="link-btn" onClick={onNone}>None needed</button>}
          {onRemembered && <button type="button" className="link-btn" onClick={onRemembered}>Use the remembered way</button>}
        </div>
      )}
    </>
  );
}

const travelOf = (form) => ({ travel_before_minutes: minutesOf(form.travel_before), travel_after_minutes: minutesOf(form.travel_after) });

/**
 * The travel fields of a form, from an event: on a server that remembers places (12a) an event going by
 * its place's way starts empty (the remembered numbers are the placeholders), else its own numbers.
 */
const travelFormOf = (src, places) => (places && src.way?.from === 'place'
  ? { travel_before: '', travel_after: '' }
  : { travel_before: src.travel_before_minutes || 0, travel_after: src.travel_after_minutes || 0 });

/**
 * What a form sends of an event's travel to a server that remembers places (12a): nothing unless the
 * owner changed a number or said None needed (`form.stated`); then both, stated, an empty field
 * standing for the remembered number. An older page sent both on every save; this one says only what was meant.
 */
function statedOf(form, base, way) {
  // Going by its place, an empty field is the remembered number: the text is compared. Otherwise an
  // empty field is 0, as the field was: "0" emptied, or left empty, states nothing.
  const same = way?.from === 'place' ? (k) => String(form[k]) === String(base[k]) : (k) => minutesOf(form[k]) === minutesOf(base[k]);
  if (!form.stated && same('travel_before') && same('travel_after')) return {};
  const fallback = way?.from === 'place' ? way : { before_minutes: 0, after_minutes: 0 };
  const minutes = (value, otherwise) => (value === '' ? otherwise : minutesOf(value));
  return {
    travel_before_minutes: minutes(form.travel_before, fallback.before_minutes),
    travel_after_minutes: minutes(form.travel_after, fallback.after_minutes),
    travel_set: true,
  };
}

/** None needed: both numbers 0, stated. */
const noneNeeded = (f) => ({ ...f, travel_before: 0, travel_after: 0, stated: true });

/**
 * After a save that taught a place, or whose number differs from its place's (12a): the server's
 * sentence, or its offer to use the event's numbers for every event there (PUT /places; the undo line
 * offers it back). A save that taught offers **Only this event**: the place is cleared (POST
 * /places/clear, for good) and the event keeps its own number, which is how an imported event's
 * teaching is taken back. Done, or either link taken, closes the form with the event saved.
 */
function PlaceNotice({ title, place, event, onDone }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const act = (what, request) => async () => {
    setError('');
    setBusy(true);
    try {
      await request();
      onDone();
    } catch (e) {
      setBusy(false);
      setError(failed(e, what));
    }
  };
  const useForEvery = act('change it', () => put('/places', { key: place.key, before_minutes: event.travel_before_minutes, after_minutes: event.travel_after_minutes }));
  const onlyThis = act('clear it', () => post('/places/clear', { key: place.key }));
  return (
    <Modal title={title} onClose={onDone}>
      <div className="form">
        {place.said && <p className="hint ok">{place.said}</p>}
        {place.offer && <p><button type="button" className="link-btn" disabled={busy} onClick={useForEvery}>{place.offer}</button></p>}
        {place.learned && <p><button type="button" className="link-btn" disabled={busy} onClick={onlyThis}>Only this event</button></p>}
        {error && <div className="error" role="alert">{error}</div>}
        <div className="modal-actions">
          <span className="spacer" />
          <button type="button" className="btn primary" onClick={onDone}>Done</button>
        </div>
      </div>
    </Modal>
  );
}

/** A save's reply that has something to say about the event's place (12a), or null. */
const placeSaid = (res) => (res?.place?.said || res?.place?.offer ? { place: res.place, event: res.event } : null);

/**
 * An imported event is read-only: its calendar manages it. On a server from P4 on (`dayAware`) its
 * travel time is Flow's own and can be set here.
 */
/**
 * Why an imported event is not announced, said where it is shown (review M9), or null. On a server
 * from 8a on (`plansOver`, E2) such an event holds no time either: that is said too.
 */
export function notAnnounced(event, plansOver = false) {
  const why = event.transparent ? 'marked free' : event.own_partstat === 'DECLINED' ? 'declined' : null;
  if (!why) return null;
  return plansOver ? `Not announced, and Flow plans over it: ${why}.` : `Not announced: ${why}.`;
}

function SyncedEventModal({ event, onClose, onSaved, onChanged, dayAware = false, plansOver = false, canPlaces = false }) {
  const quiet = notAnnounced(event, plansOver);
  // A server that remembers places (12a): where it is, the remembered way, and only what was changed sent.
  const places = canPlaces && dayAware;
  const [base] = useState(() => travelFormOf(event, places));
  const [form, setForm] = useState(base);
  const [error, setError] = useState('');
  const [said, setSaid] = useState(null); // what the save said of the event's place
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const send = async (body) => {
    setError('');
    try {
      const res = await patch(`/events/${event.id}`, { ...body, ...(event.version !== undefined && { version: event.version }) });
      const about = places && placeSaid(res);
      if (!about) return onSaved(res.event);
      setSaid(about);
      onChanged?.();
    } catch (err) {
      setError(err.message);
    }
  };
  const save = (e) => {
    e.preventDefault();
    if (!places) return send(travelOf(form));
    const body = statedOf(form, base, event.way);
    // Nothing changed: an imported event takes no other field, so nothing is sent.
    return Object.keys(body).length ? send(body) : onClose();
  };
  if (said) return <PlaceNotice title={event.title} {...said} onDone={() => onSaved(said.event)} />;
  if (dayAware) {
    const ownWay = places && event.way?.label && event.way.from !== 'place';
    return (
      <Modal title={event.title} onClose={onClose}>
        <form className="form" onSubmit={save}>
          <p className="hint">⇅ Imported from a synced calendar — edit it in the source calendar and it will update here on the next sync.</p>
          {quiet && <p className="hint">{quiet}</p>}
          {places && event.location && <p className="event-where">{event.location}</p>}
          <TravelFields
            form={form} set={set} places={places} way={event.way}
            onNone={places && event.way?.known === false ? () => setForm(noneNeeded) : undefined}
            onRemembered={ownWay ? () => send({ travel_set: false }) : undefined}
          />
          <p className="hint">Flow keeps this for this event even when the calendar it comes from updates it</p>
          {error && <div className="error" role="alert">{error}</div>}
          <div className="modal-actions">
            <span className="spacer" />
            <button type="button" className="btn" onClick={onClose}>Close</button>
            <button type="submit" className="btn primary">Save</button>
          </div>
        </form>
      </Modal>
    );
  }
  return (
    <Modal title={event.title} onClose={onClose}>
      <div className="form">
        <p className="hint">
          {event.all_day
            ? new Date(event.start_ts).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }) + ' · all day'
            : `${new Date(event.start_ts).toLocaleString()} – ${new Date(event.end_ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`}
        </p>
        <p className="hint">⇅ Imported from a synced calendar — edit it in the source calendar and it will update here on the next sync.</p>
        {quiet && <p className="hint">{quiet}</p>}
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

const FREQ_LABELS = { none: "Doesn't repeat", daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' };

/** The event form's fields, from an event (an occurrence carries its series' rule). */
const eventForm = (src, defaultStart, places = false) => ({
  title: src.title || '',
  start: toLocalInput(src.start_ts ?? defaultStart),
  end: toLocalInput(src.end_ts ?? defaultStart + 60 * MIN),
  color: src.color || '#0984e3',
  freq: src.repeat?.freq || 'none',
  interval: src.repeat?.interval || 1,
  days: src.repeat?.days || [],
  until: src.repeat?.until || '',
  fixed: Boolean(src.fixed),
  keepZone: Boolean(src.keep_zone),
  ...travelFormOf(src, places),
  // A server from 12a on: where it is (a one-off event), and whether None needed was said.
  where: src.location || '',
  stated: false,
});

/** How each event field is named when another device changed it. */
const EVENT_FIELDS = {
  title: ['Title', (v) => `“${v}”`],
  start: ['Starts', (v) => fmtDateTime(fromLocalInput(v))],
  end: ['Ends', (v) => fmtDateTime(fromLocalInput(v))],
  color: ['Color', () => 'a different colour'],
  freq: ['Repeat', (v) => FREQ_LABELS[v]],
  interval: ['Every', (v) => String(v)],
  days: ['Repeat on', (v) => (v.length ? WEEKDAYS.filter(([d]) => v.includes(d)).map(([, l]) => l).join(', ') : 'none')],
  until: ['Until', (v) => v || 'no end'],
  fixed: ['Fixed time', (v) => (v ? 'yes' : 'no')],
  keepZone: ['Stays in its original time zone', (v) => (v ? 'yes' : 'no')],
  travel_before: ['Travel before', (v) => `${minutesOf(v)} min`],
  travel_after: ['Travel after', (v) => `${minutesOf(v)} min`],
  where: ['Where', (v) => v || 'nowhere given'],
};

function LocalEventModal({ event, defaults, draft, changes, scope: suggestedScope, planning = false, dayAware = false, canPlaces = false, onClose, onSaved, onChanged }) {
  const defaultStart = defaults?.start_ts || Date.now() + 60 * MIN;
  // A server that remembers places (12a): Where, the remembered way, and only what was changed sent.
  const places = canPlaces && dayAware;
  const [form, setForm] = useState(() => eventForm({ ...event, ...draft, ...changes }, defaultStart, places));
  // The event as the version this form holds has it (what an AI change proposes counts as typed).
  const [held, setHeld] = useState(() => ({ version: event?.version, base: event && eventForm(event, defaultStart, places) }));
  const [clash, setClash] = useState(null); // what another device changed, after a 409
  const inSeries = Boolean(event?.series_id);
  const [scope, setScope] = useState(suggestedScope || 'this');
  const [error, setError] = useState('');
  const [said, setSaid] = useState(null); // what the save said of the event's place
  const [moreOpen] = useState(() => Boolean(form.travel_before || form.travel_after || (places && form.where)));
  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const toggleDay = (d) => set('days', form.days.includes(d) ? form.days.filter((x) => x !== d) : [...form.days, d]);
  // Only this occurrence → it becomes a one-off, so the repeat settings don't apply.
  const showRepeat = !inSeries || scope === 'series';
  // Where: a one-off event only (a repeat keeps no location, 12a Decision 8), with the places known as suggestions.
  const showWhere = places && !inSeries && form.freq === 'none';
  const whereList = useId();
  const [known, setKnown] = useState([]);
  useEffect(() => {
    if (!places || inSeries) return undefined;
    let live = true;
    get('/places').then((r) => live && setKnown(r.places.map((p) => p.label)), () => {});
    return () => { live = false; };
  }, [places, inSeries]);

  const save = async (e) => {
    e.preventDefault();
    setError('');
    setClash(null);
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
      // A server from P3 on: a fixed repeat may keep the zone it is made in (docs/API.md §4.4).
      if (planning && form.freq !== 'none') body.keep_zone = form.fixed && form.keepZone;
    }
    if (inSeries) body.scope = scope;
    // A server from P4 on: travel time, following the scope like every other field. From 12a only
    // when the owner changed it, and where it is only when that changed.
    const from = held.base ?? eventForm({}, defaultStart, places);
    if (dayAware) Object.assign(body, places ? statedOf(form, from, event?.way) : travelOf(form));
    if (showWhere && form.where !== from.where) body.location = form.where.trim() || null;
    if (event && held.version !== undefined) body.version = held.version;
    try {
      const res = event ? await patch(`/events/${event.id}`, body) : await post('/events', body);
      const about = places && placeSaid(res);
      if (!about) return onSaved(res.event);
      setSaid(about);
      onChanged?.();
    } catch (err) {
      if (!(event && err.status === 409 && err.current)) return setError(err.message);
      // Another device saved this event since the form opened: show the latest, keep what was typed.
      const merged = mergeConflict(held.base, form, eventForm(err.current, defaultStart, places));
      setForm(merged.form);
      setHeld({ version: err.current.version, base: merged.base });
      setClash(merged.clash);
      onChanged?.();
    }
  };

  // An event with its own way at a place that has one (12a): give it back to its place, at once.
  const ownWay = places && event?.way?.label && event.way.from !== 'place';
  const giveBack = async () => {
    setError('');
    try {
      const res = await patch(`/events/${event.id}`, { travel_set: false, ...(held.version !== undefined && { version: held.version }) });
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
  if (said) return <PlaceNotice title={form.title} {...said} onDone={() => onSaved(said.event)} />;
  return (
    <Modal title={heading} onClose={onClose}>
      <form onSubmit={save} className="form">
        {(draft || changes) && <div className="hint">✨ Suggested by AI — adjust anything, then save.</div>}
        {clash && (
          <ConflictNotice clash={clash} fields={EVENT_FIELDS} onUseTheirs={() => { setForm((f) => takeTheirs(f, clash)); setClash(null); }} />
        )}
        {event?.conflict === 1 && (
          <div className="hint warn">⚠ No free time left that day, so this one overlaps another event.</div>
        )}
        <input
          aria-label="Event name"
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
            {planning && form.fixed && (
              <label className="checkbox-row">
                <input type="checkbox" checked={form.keepZone} onChange={(e) => set('keepZone', e.target.checked)} />
                <span>
                  Stays in its original time zone — for an appointment with other people. If you travel, it keeps its
                  real moment; a routine like the gym moves with you.
                </span>
              </label>
            )}
          </>
        )}
        {dayAware && (
          <details className="more" open={moreOpen}>
            <summary>More</summary>
            {showWhere && (
              <label>
                Where
                <input aria-label="Where" value={form.where} maxLength={200} placeholder="Optional" list={whereList} onChange={(e) => set('where', e.target.value)} />
                <datalist id={whereList}>{known.map((label) => <option key={label} value={label} />)}</datalist>
              </label>
            )}
            <TravelFields
              form={form} set={set} places={places} way={event?.way}
              onNone={places && event?.way?.known === false ? () => setForm(noneNeeded) : undefined}
              onRemembered={ownWay ? giveBack : undefined}
            />
          </details>
        )}
        <label className="color-row">
          Color
          <div className="swatches">
            {PROJECT_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                className={`swatch ${form.color === c ? 'selected' : ''}`}
                aria-label={COLOR_NAMES[c]}
                aria-pressed={form.color === c}
                style={{ background: c }}
                onClick={() => set('color', c)}
              />
            ))}
          </div>
        </label>
        {error && <div className="error" role="alert">{error}</div>}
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

const OFFLINE = 'Flow could not reach the server. Nothing was changed.';
const failed = (e, what) => (e instanceof TypeError ? OFFLINE : `Couldn't ${what}: ${e.message}`);

/** A note's words, with its http and https addresses drawn as links that open apart from Flow. */
function NoteText({ text }) {
  return (
    <span className="note-text">
      {noteParts(text).map((part, i) => (part.link
        ? <a key={i} href={part.link} target="_blank" rel="noreferrer noopener">{part.link}</a>
        : <span key={i}>{part.text}</span>))}
    </span>
  );
}

/** One note of the list: its day and words, Edit (in place) and Delete. */
function NoteRow({ note, onChanged }) {
  const [editing, setEditing] = useState(null); // the words being changed, or null
  const [error, setError] = useState('');
  const act = async (request, what) => {
    setError('');
    try {
      await request();
      setEditing(null);
      onChanged();
    } catch (e) {
      setError(failed(e, what));
    }
  };
  return (
    <li>
      <span className="hint">{fmtWhen(note.created_at)}</span>{' '}
      {editing === null ? <NoteText text={note.text} /> : (
        <textarea aria-label="Change the note" value={editing} onChange={(e) => setEditing(e.target.value)} rows={3} />
      )}
      <span className="inline-row">
        {editing === null ? (
          <>
            <button type="button" className="link-btn" onClick={() => setEditing(note.text)}>Edit</button>
            <button type="button" className="link-btn danger" onClick={() => act(() => del(`/checkpoints/${note.id}`), 'delete the note')}>Delete</button>
          </>
        ) : (
          <>
            <button type="button" className="btn small" onClick={() => act(() => patch(`/checkpoints/${note.id}`, { text: editing }), 'change the note')}>Save note</button>
            <button type="button" className="link-btn" onClick={() => { setEditing(null); setError(''); }}>Cancel</button>
          </>
        )}
      </span>
      {error && <div className="error" role="alert">{error}</div>}
    </li>
  );
}

/**
 * The notes left on a project or a task (a server from 8a on), newest first: one field to leave
 * another, and each note with Edit and Delete. Every change is one act the undo line can take back.
 * `subject`: { project_id } or { task_id } (a task's own notes, review: task-only notes).
 */
function Notes({ subject, focus }) {
  const [[key, id]] = Object.entries(subject);
  const [notes, setNotes] = useState(null); // null: not read yet
  const [failedToLoad, setFailedToLoad] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sent = useRef(null); // { text, id } of the last sending (review M9)
  const load = useCallback(() => get(`/checkpoints?${key}=${encodeURIComponent(id)}&limit=20`)
    .then((r) => setNotes(r.checkpoints), () => setFailedToLoad(true)), [key, id]);
  useEffect(() => { load(); }, [load]);
  // One sending at a time, and the same words again after a lost reply carry the same id (review M9).
  const keep = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    sent.current = noteIdFor(sent.current, text);
    try {
      await post('/checkpoints', { id: sent.current.id, [key]: id, text });
      setText('');
      load();
    } catch (e) {
      setError(failed(e, 'keep the note'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="project-notes">
      <h3>Notes</h3>
      <label className="note-new">
        Leave a note
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} autoFocus={focus} />
      </label>
      <div className="inline-row">
        <button type="button" className="btn small" disabled={busy || !text.trim()} onClick={keep}>Keep</button>
      </div>
      {error && <div className="error" role="alert">{error}</div>}
      {failedToLoad && <p className="hint">Couldn't load the notes</p>}
      {notes?.length === 0 && <p className="hint">No notes. A note left when stopping is kept here word for word.</p>}
      {notes?.length > 0 && <ul>{notes.map((n) => <NoteRow key={`${n.id}:${n.text}`} note={n} onChanged={load} />)}</ul>}
    </div>
  );
}

/**
 * What is remembered under a project (a server from 9a on), newest first, to read: changed in
 * Remembered. Nothing remembered, or a list that cannot be read: no such part.
 */
function RememberedUnder({ projectId }) {
  const [memories, setMemories] = useState([]);
  useEffect(() => {
    get(`/memories?project_id=${encodeURIComponent(projectId)}&limit=20`).then((r) => setMemories(r.memories), () => {});
  }, [projectId]);
  if (!memories.length) return null;
  return (
    <div className="project-notes">
      <h3>Remembered</h3>
      <ul>
        {memories.map((m) => (
          <li key={m.id}>
            <span className="hint">{memoryDay(m.created_at)}{m.kind === 'decision' ? ' · Decision' : ''}</span>{' '}
            <NoteText text={m.text} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * A project's form: its name and colour, and against a server from 8a on (`canProjects`) its note,
 * "done when" (optional) and the notes left on it. An older server's form has name and colour only,
 * and sends only those. `focusNote`: opened to leave a note (the Projects tab's Note). `canMemory` (a
 * server from 9a on): what is remembered under it is listed with its notes.
 */
export function ProjectModal({ project, onClose, onSaved, canProjects = false, focusNote = false, canMemory = false }) {
  const [form, setForm] = useState({
    name: project?.name || '',
    color: project?.color || PROJECT_COLORS[0],
    ...(canProjects ? { note: project?.note ?? '', done_when: project?.done_when ?? '' } : {}),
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
          aria-label="Project name"
          placeholder="Project name"
          value={form.name}
          onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
          autoFocus={!focusNote}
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
                aria-label={COLOR_NAMES[c]}
                aria-pressed={form.color === c}
                style={{ background: c }}
                onClick={() => setForm((f) => ({ ...f, color: c }))}
              />
            ))}
          </div>
        </label>
        {canProjects && (
          <>
            <label>
              Note
              <textarea value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} rows={2} />
            </label>
            <label>
              Done when (optional)
              <input value={form.done_when} onChange={(e) => setForm((f) => ({ ...f, done_when: e.target.value }))} />
            </label>
          </>
        )}
        {error && <div className="error" role="alert">{error}</div>}
        <div className="modal-actions">
          {project && <button type="button" className="btn danger" onClick={remove}>Delete</button>}
          <span className="spacer" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary">{project ? 'Save' : 'Create'}</button>
        </div>
      </form>
      {canProjects && project && <Notes subject={{ project_id: project.id }} focus={focusNote} />}
      {canMemory && project && <RememberedUnder projectId={project.id} />}
    </Modal>
  );
}
