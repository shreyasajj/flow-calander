import { post, patch, del } from '../api.js';
import { timeAgo } from '../utils.js';

const KIND_LABELS = { task: 'Task', event: 'Event', idea: 'Idea', note: 'Note', question: 'Question' };
// How guessed fields are named on screen. The chunk size follows from the duration, so it is not listed.
const FIELD_WORDS = {
  priority: 'priority', duration_minutes: 'duration', category: 'work or personal', deadline_ts: 'deadline',
  project_id: 'project', start_ts: 'start time', end_ts: 'end time', context: 'kind of activity',
};
const PREVIEW = 140;
/** The kinds of item that may be kept as a project idea (a server from 8a on). */
const PROJECT_KINDS = new Set(['idea', 'note', 'question']);

/** The fields the AI filled in by itself, in plain words. An empty field was not guessed. */
function guessed(fields) {
  return (fields.inferred || []).filter((name) => FIELD_WORDS[name] && fields[name] != null).map((name) => FIELD_WORDS[name]);
}

function Outcome({ item, onOpenProject }) {
  const { type, exists, id } = item.entity || {};
  // Kept as a project idea (8a): Open shows the project, where the page can (`onOpenProject`).
  if (type === 'project') {
    if (!exists) return <span className="inbox-done">Project was deleted</span>;
    return <span className="inbox-done">✓ Kept as a project idea{onOpenProject && <> <button className="link-btn" onClick={() => onOpenProject(id)}>Open</button></>}</span>;
  }
  if (type === 'event') return <span className="inbox-done">{exists ? '✓ Added to the calendar' : 'Event was deleted'}</span>;
  return <span className="inbox-done">{exists ? '✓ Added to tasks' : 'Task was deleted'}</span>;
}

/** A name already used (409 with the project as it is): said with that project's name. */
const KEEP_REFUSED = (e) => (e.status === 409 && e.current?.name ? `There is a project called “${e.current.name}” already. Nothing was changed.` : e.message);

function Item({ item, act, onReviewEvent, canProjects, onOpenProject }) {
  const guesses = guessed(item.fields || {});
  return (
    <div className={`inbox-item ${item.status}`}>
      <div className="inbox-item-main">
        <span className={`inbox-kind ${item.kind}`}>{KIND_LABELS[item.kind] || 'Note'}</span>
        <span className="inbox-title">{item.title}</span>
        {guesses.length > 0 && <div className="inbox-guessed">guessed: {guesses.join(', ')}</div>}
      </div>
      <div className="inbox-actions">
        {item.status === 'applied' && <Outcome item={item} onOpenProject={canProjects ? onOpenProject : undefined} />}
        {item.status === 'open' && item.kind === 'event' && (
          <button className="btn small" onClick={() => onReviewEvent(item)}>Review</button>
        )}
        {item.status === 'open' && item.kind !== 'event' && (
          <button className="btn small" onClick={() => act(() => post(`/capture-items/${item.id}/apply`, {}))}>Make it a task</button>
        )}
        {item.status === 'open' && canProjects && PROJECT_KINDS.has(item.kind) && (
          <button className="btn small" onClick={() => act(() => post(`/capture-items/${item.id}/apply`, { as: 'project' }), KEEP_REFUSED)}>Keep as project idea</button>
        )}
        {item.status === 'open' && (
          <button className="btn small" onClick={() => act(() => patch(`/capture-items/${item.id}`, { status: 'dismissed' }))}>Dismiss</button>
        )}
        {item.status === 'dismissed' && (
          <button className="btn small" onClick={() => act(() => patch(`/capture-items/${item.id}`, { status: 'open' }))}>Restore</button>
        )}
      </div>
    </div>
  );
}

function Capture({ capture, act, onReviewEvent, canProjects, onOpenProject }) {
  const waiting = capture.status !== 'processed';
  const text = capture.text.length > PREVIEW ? `${capture.text.slice(0, PREVIEW)}…` : capture.text;
  return (
    <div className="inbox-capture">
      <div className="inbox-said" title={capture.text}>{text}</div>
      <div className="notif-time">{timeAgo(capture.created_at)}</div>
      {waiting && (
        <div className="inbox-waiting">
          <div>Waiting for the AI</div>
          {capture.last_error && <div className="inbox-error">{capture.last_error}</div>}
        </div>
      )}
      {capture.items.map((item) => <Item key={item.id} item={item} act={act} onReviewEvent={onReviewEvent} canProjects={canProjects} onOpenProject={onOpenProject} />)}
      <div className="inbox-actions">
        {waiting && <button className="btn small" onClick={() => act(() => post(`/captures/${capture.id}/retry`, {}))}>Try now</button>}
        <button className="btn small" onClick={() => act(() => del(`/captures/${capture.id}`))}>Delete</button>
      </div>
    </div>
  );
}

/** Words the server refused when they were sent from this device: shown in full, to copy or discard. */
function Unsent({ entry, notify, onDiscard }) {
  const copy = () => Promise.resolve()
    .then(() => navigator.clipboard.writeText(entry.text))
    .then(() => notify('Copied'), () => notify('Could not copy. Select the text and copy it yourself.'));
  return (
    <div className="inbox-capture inbox-unsent">
      <div className="inbox-said">{entry.text}</div>
      <div className="inbox-error">{entry.error}</div>
      <div className="inbox-actions">
        <button className="btn small" onClick={copy}>Copy</button>
        <button className="btn small" onClick={() => onDiscard(entry.key)}>Discard</button>
      </div>
    </div>
  );
}

/** A capture kept on this device until Flow can send it. */
function Waiting({ entry }) {
  return (
    <div className="inbox-capture inbox-unsent">
      <div className="inbox-said">{entry.text}</div>
      <div className="notif-time">{timeAgo(entry.queued_at)}</div>
    </div>
  );
}

/**
 * Everything said or typed into Flow, and what became of it. `unsent`: captures kept on this
 * device that the server refused (see capture.js), discarded through `onDiscardUnsent(key)`.
 * `waiting`: captures on this device that have not been sent yet. `canProjects` (a server from 8a on):
 * an idea, a note or a question can be kept as a project idea, and one kept opens through `onOpenProject(id)`.
 */
export function InboxPanel({ inbox, onClose, refresh, notify, onReviewEvent, unsent = [], onDiscardUnsent, waiting = [], canProjects = false, onOpenProject }) {
  const act = async (request, said = (error) => error.message) => {
    try {
      await request();
      await refresh();
    } catch (error) {
      notify(said(error));
    }
  };
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal notif-panel inbox-panel">
        <div className="modal-header">
          <h2>Inbox</h2>
          <button className="icon-btn" onClick={onClose}>✕</button>
        </div>
        {unsent.length > 0 && (
          <>
            <h3>Not sent</h3>
            <p className="hint">The server would not take these from this device. Copy the words to keep them, then discard.</p>
            {unsent.map((u) => <Unsent key={u.key} entry={u} notify={notify} onDiscard={onDiscardUnsent} />)}
          </>
        )}
        {waiting.length > 0 && (
          <>
            <h3>Waiting on this device ({waiting.length})</h3>
            <p className="hint">Not sent to your server yet. Flow sends them while it is open and can reach the server.</p>
            {waiting.map((w) => <Waiting key={w.key} entry={w} />)}
          </>
        )}
        {inbox.captures.length === 0 && unsent.length === 0 && waiting.length === 0 && <div className="empty">Nothing here. Say or type anything and Flow will keep it.</div>}
        {inbox.captures.map((c) => <Capture key={c.id} capture={c} act={act} onReviewEvent={onReviewEvent} canProjects={canProjects} onOpenProject={onOpenProject} />)}
      </div>
    </div>
  );
}
