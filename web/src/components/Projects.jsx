import { useEffect, useRef, useState } from 'react';
import { post, patch } from '../api.js';
import { fmtWhen, quoted, describeLeft, describeOverLimit, projectGroups, firstLine } from '../utils.js';

const OFFLINE = 'Flow could not reach the server. Nothing was changed.';
/** A state as said on a button that leaves it as it is. */
const STATE_WORDS = { paused: 'paused', done: 'finished', dropped: 'dropped' };

/** "No projects." or "2 active · limit 3": plain words, also over the limit. */
const countWords = (count, limit) => (Number.isInteger(limit) ? `${count} active · limit ${limit}` : `${count} active`);

/**
 * The question asked when one more project would be active past the limit (409 `over_limit`): the
 * server's sentence, the active projects with their facts, what activating would do, and three ways
 * on — keep it as it is (first, the default; for a new project, kept as an idea), activate it instead
 * of one of the active (the one longest untouched chosen first), or activate it anyway.
 */
function LimitQuestion({ asking, busy, onKeep, onInstead, onAnyway }) {
  const words = describeOverLimit(asking.answer);
  const active = asking.answer.active ?? [];
  const [instead, setInstead] = useState(asking.answer.suggest?.pause ?? active[0]?.id ?? '');
  const keep = asking.project && asking.project.status !== 'idea' ? `Leave it ${STATE_WORDS[asking.project.status] ?? 'as it is'}` : 'Keep as an idea';
  return (
    <div className="modal-backdrop">
      <div className="modal limit-question" role="dialog" aria-label="Over the limit">
        <p>{words.said}</p>
        {words.rows.length > 0 && (
          <ul className="limit-active">
            {words.rows.map((r) => <li key={r.id}><span>{quoted(r.name)}</span> {r.line}</li>)}
          </ul>
        )}
        {words.impact.map((line) => <p key={line} className="hint">{line}</p>)}
        <div className="modal-actions limit-ways">
          <button type="button" className="btn primary" autoFocus disabled={busy} onClick={onKeep}>{keep}</button>
          {active.length > 0 && (
            <span className="inline-row">
              <label>Instead of <select value={instead} onChange={(e) => setInstead(e.target.value)}>
                {active.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select></label>
              <button type="button" className="btn" disabled={busy} onClick={() => onInstead(instead)}>Activate instead</button>
            </span>
          )}
          <button type="button" className="link-btn" disabled={busy} onClick={onAnyway}>Activate anyway</button>
        </div>
      </div>
    </div>
  );
}

/** One project's row: its name (opens it), what its state shows, and the acts its state offers. */
function ProjectItem({ project: p, now, offline, busy, onEdit, onStart, setState }) {
  const [finishing, setFinishing] = useState(false); // Finish asked once more: what "done when" says and what stays open
  const status = p.status ?? 'active';
  const note = p.last_checkpoint;
  const off = offline || busy;
  return (
    <div className="project-item">
      <div className="project-head">
        <button type="button" className="link-btn project-name" onClick={() => onEdit(p)}>{p.name}</button>
        {status === 'done' && <span className="hint">Finished</span>}
        {status === 'dropped' && <span className="hint">Dropped</span>}
      </div>
      {status === 'active' && (
        <>
          <div className="project-next">
            {p.next_task ? <span>{p.next_task.title}</span> : <span className="hint">Nothing open</span>}
            {p.next_task && onStart && !offline && (
              <button type="button" className="btn small" onClick={() => onStart(p.next_task.id)} aria-label={`Start ${p.next_task.title}`}>Start</button>
            )}
          </div>
          {note && <p className="project-note hint">{fmtWhen(note.at, now)}: {note.next ?? firstLine(note.text)}</p>}
          <details className="session-more">
            <summary>More</summary>
            <button type="button" className="link-btn" onClick={() => onEdit(p, { note: true })}>Note</button>
            <button type="button" className="link-btn" disabled={off} onClick={() => setState(p, 'paused')}>Pause</button>
            <button type="button" className="link-btn" disabled={off} onClick={() => (p.done_when || p.open_tasks ? setFinishing(true) : setState(p, 'done'))}>Finish</button>
            <button type="button" className="link-btn" disabled={off} onClick={() => setState(p, 'dropped')}>Drop</button>
            <button type="button" className="link-btn" onClick={() => onEdit(p)}>Edit</button>
          </details>
          {finishing && (
            <div className="project-finish" role="group" aria-label="Finish">
              {p.done_when && <p>Done when: {p.done_when}</p>}
              {p.open_tasks > 0 && <p className="hint">{p.open_tasks === 1 ? '1 task stays open. It leaves the plan unless it has a date.' : `${p.open_tasks} tasks stay open. They leave the plan unless they have a date.`}</p>}
              <div className="inline-row">
                <button type="button" className="btn small" disabled={off} onClick={() => { setFinishing(false); setState(p, 'done'); }}>Finish it</button>
                <button type="button" className="link-btn" onClick={() => setFinishing(false)}>Cancel</button>
              </div>
            </div>
          )}
        </>
      )}
      {status === 'paused' && p.dated_tasks > 0 && (
        <p className="hint">{p.dated_tasks === 1 ? '1 task with a date stays planned' : `${p.dated_tasks} tasks with a date stay planned`}</p>
      )}
      {status === 'idea' && p.note && <p className="hint">{firstLine(p.note)}</p>}
      {['paused', 'idea', 'done', 'dropped'].includes(status) && (
        <div className="inline-row">
          <button type="button" className="btn small" disabled={off} onClick={() => setState(p, 'active')}>Activate</button>
          {status === 'idea' && <button type="button" className="link-btn" disabled={off} onClick={() => setState(p, 'dropped')}>Drop</button>}
        </div>
      )}
    </div>
  );
}

/**
 * The Projects tab (a server from 8a on, `can.projects`): Active (with the count against the limit,
 * in plain words), Paused, Ideas and Finished lately, each hidden when empty; a state this page does
 * not know is listed under its own word, with no acts; last, Earlier, folded: what was finished or
 * dropped more than thirty days ago. A new project starts active; past the limit
 * the server asks (LimitQuestion), and so does Activate. A change of state says what left the plan;
 * the undo line follows, as for any change. `asked` changes when the page asks for a new project
 * (the sidebar's +). Offline every act is disabled.
 */
export default function Projects({ projects, limit, offline = false, refresh, notify, onEdit, onStart, asked = 0 }) {
  const [creating, setCreating] = useState(Boolean(asked));
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(null); // { project?, name?, answer } while the limit asks
  const [said, setSaid] = useState(null);
  const seen = useRef(asked);
  useEffect(() => {
    if (asked === seen.current) return;
    seen.current = asked;
    setCreating(true);
  }, [asked]);
  const now = Date.now();
  const groups = projectGroups(projects, now);

  /** Send one write; past the limit the question is asked. → the reply, or null */
  const send = async (request, what, ask) => {
    setBusy(true);
    try {
      const reply = await request();
      setAsking(null);
      setSaid(describeLeft(reply.left));
      refresh().catch(() => {});
      return reply;
    } catch (e) {
      if (e.code === 'over_limit' && e.body) setAsking({ ...ask, answer: e.body });
      else notify(e instanceof TypeError ? OFFLINE : `Couldn't ${what}: ${e.message}`);
      return null;
    } finally {
      setBusy(false);
    }
  };
  const setState = (p, status, extra = {}) => send(() => patch(`/projects/${p.id}`, { status, ...extra }), `change ${quoted(p.name)}`, { project: p });
  const create = async (e) => {
    e?.preventDefault();
    const wanted = name.trim();
    if (!wanted) return;
    if (await send(() => post('/projects', { name: wanted, status: 'active' }), `make ${quoted(wanted)}`, { name: wanted })) {
      setCreating(false);
      setName('');
    }
  };
  const created = () => { setCreating(false); setName(''); };
  // The three ways on from the question, for a new project or one being activated.
  const ways = asking && (asking.project ? {
    onKeep: () => setAsking(null),
    onInstead: (id) => setState(asking.project, 'active', { instead: id }),
    onAnyway: () => setState(asking.project, 'active', { force: true }),
  } : {
    onKeep: async () => (await send(() => post('/projects', { name: asking.name, status: 'idea' }), `make ${quoted(asking.name)}`, asking)) && created(),
    onInstead: async (id) => (await send(() => post('/projects', { name: asking.name, status: 'active', instead: id }), `make ${quoted(asking.name)}`, asking)) && created(),
    onAnyway: async () => (await send(() => post('/projects', { name: asking.name, status: 'active', force: true }), `make ${quoted(asking.name)}`, asking)) && created(),
  });

  return (
    <div className="projects-view">
      <div className="inline-row">
        <button type="button" className="btn" disabled={offline} onClick={() => setCreating(true)}>New project</button>
      </div>
      {creating && (
        <form className="inline-row project-new" onSubmit={create}>
          <label>Name <input value={name} onChange={(e) => setName(e.target.value)} autoFocus /></label>
          <button type="submit" className="btn primary" disabled={busy || offline}>Create</button>
          <button type="button" className="btn" onClick={created}>Cancel</button>
        </form>
      )}
      {said && <p className="hint" role="status">{said}</p>}
      {groups.length === 0 && <div className="empty">No projects. A new one starts active; an idea can wait here without being planned.</div>}
      {groups.map((g) => {
        const items = g.projects.map((p) => (
          <ProjectItem key={p.id} project={p} now={now} offline={offline} busy={busy} onEdit={onEdit} onStart={onStart} setState={setState} />
        ));
        // Finished or dropped more than thirty days ago: folded, closed, and each still opens (review M5).
        if (g.key === 'earlier') {
          return (
            <details key={g.key} className="project-group project-earlier" aria-label={g.title}>
              <summary className="section-heading">{g.title} · {g.projects.length}</summary>
              {items}
            </details>
          );
        }
        return (
          <section key={g.key} className="project-group" aria-label={g.title}>
            <div className="section-heading">{g.title}{g.key === 'active' && <> · <span className="project-count">{countWords(g.projects.length, limit)}</span></>}</div>
            {items}
          </section>
        );
      })}
      {asking && <LimitQuestion key={asking.project?.id ?? asking.name} asking={asking} busy={busy} {...ways} />}
    </div>
  );
}
