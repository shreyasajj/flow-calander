import { useEffect, useState } from 'react';
import { get, post, del } from '../api.js';
import { fmtWhen, timeAgo } from '../utils.js';

const OFFLINE = 'Flow could not reach the server. Nothing was changed.';
/** At most this many buttons on a nudge: the server orders them, the first is the one it offers first. */
const MAX_BUTTONS = 3;

/** An answer posted from this page (POST /nudges/answer). → the reply; throws as any request does. */
const answer = (nudge, verb) => post('/nudges/answer', { id: nudge.id, verb, via: 'page' });
/** What a refused or failed request says. */
const refusalOf = (e) => (e instanceof TypeError ? OFFLINE : e.message);

/**
 * The buttons of a nudge, in the server's words and order (a verb this page does not know is shown
 * all the same: the server named it). The first is the primary one; `small` for a row of the list.
 */
function Answers({ nudge, disabled, onAnswer, small = false }) {
  return (nudge.actions ?? []).slice(0, MAX_BUTTONS).map((a, i) => (
    <button
      key={a.verb}
      type="button"
      className={`btn small${i === 0 && !small ? ' primary' : ''}`}
      disabled={disabled}
      onClick={() => onAnswer(nudge, a.verb)}
    >
      {a.title}
    </button>
  ));
}

/**
 * Quiet, in one line: "Quiet until 11:30 PM · end" while it lasts, else (with `offer`) one button,
 * "Quiet until tonight". Either posts /nudges/quiet and hands the reply ({ quiet_until, said }) on.
 */
export function Quiet({ until, offer = false, disabled = false, onChanged, now = Date.now() }) {
  const [note, setNote] = useState(null);
  const ask = async (body) => {
    setNote(null);
    try {
      onChanged(await post('/nudges/quiet', body));
    } catch (e) {
      setNote(refusalOf(e));
    }
  };
  if (until == null && !offer) return null;
  return (
    <p className="nudge-quiet">
      {until == null
        ? <button type="button" className="btn small" disabled={disabled} onClick={() => ask({})}>Quiet until tonight</button>
        : <>Quiet until {fmtWhen(until, now)} · <button type="button" className="link-btn" disabled={disabled} onClick={() => ask({ off: true })}>end</button></>}
      {note && <span className="hint"> {note}</span>}
    </p>
  );
}

/**
 * The nudge that waits, at the top of Today (a server from 7a on: `today.coaching`): its sentence,
 * its buttons and, when more wait, "and 1 more" (opens the list). An answer goes to `onAnswered` with
 * the reply ({ said, nudge, session?, schedule?, … }) and the line goes; a refusal is said and the line
 * stays. Offline the buttons are off. Quiet, when on, is one line under it, with "end".
 */
export function NudgeLine({ coaching, offline = false, now = Date.now(), onAnswered, onOpenList, onQuiet }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const [answered, setAnswered] = useState(null); // the id just answered: gone before Today is read again
  const nudge = coaching?.nudge && coaching.nudge.id !== answered ? coaching.nudge : null;
  const more = (coaching?.waiting ?? 0) - 1;
  const respond = async (n, verb) => {
    setBusy(true);
    setNote(null);
    try {
      const reply = await answer(n, verb);
      setAnswered(n.id);
      onAnswered(reply);
    } catch (e) {
      setNote(refusalOf(e));
    } finally {
      setBusy(false);
    }
  };
  if (!nudge && coaching?.quiet_until == null) return null;
  return (
    <div className="nudge-line" role="region" aria-label="Flow says">
      {nudge && (
        <>
          <p className="nudge-detail">{nudge.detail}</p>
          <div className="inline-row nudge-answers">
            <Answers nudge={nudge} disabled={busy || offline} onAnswer={respond} />
            {more > 0 && <button type="button" className="link-btn" onClick={onOpenList}>and {more} more</button>}
          </div>
          {note && <p className="hint">{note}</p>}
        </>
      )}
      <Quiet until={coaching?.quiet_until ?? null} disabled={offline} onChanged={onQuiet} now={now} />
    </div>
  );
}

/**
 * Flow's list (the bell, a server from 7a on): what Flow said, newest first, read when it opens
 * (GET /nudges), each with the buttons that still apply, and "Quiet until tonight" (or until when,
 * with "end") at the top. Clear empties it (DELETE /nudges). An answer updates its row and goes to
 * `onAnswered`; quiet goes to `onQuiet`.
 */
export function NudgeList({ onClose, onCleared, onAnswered, onQuiet }) {
  const [list, setList] = useState(null); // GET /nudges
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(null); // the id being answered
  const [notes, setNotes] = useState({}); // id → the sentence of a refusal
  useEffect(() => {
    get('/nudges').then(setList, () => setFailed(true));
  }, []);
  const respond = async (n, verb) => {
    setBusy(n.id);
    try {
      const reply = await answer(n, verb);
      setList((l) => ({ ...l, nudges: l.nudges.map((row) => (row.id === n.id ? reply.nudge : row)) }));
      setNotes((all) => ({ ...all, [n.id]: null }));
      onAnswered(reply);
    } catch (e) {
      setNotes((all) => ({ ...all, [n.id]: refusalOf(e) }));
    } finally {
      setBusy(null);
    }
  };
  const quiet = (reply) => {
    setList((l) => ({ ...l, quiet_until: reply.quiet_until }));
    onQuiet(reply);
  };
  const clear = async () => {
    await del('/nudges').catch(() => {});
    onCleared();
  };
  const rows = list?.nudges ?? [];
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal notif-panel">
        <div className="modal-header">
          <h2>Notifications</h2>
          <button className="icon-btn" onClick={onClose}>✕</button>
        </div>
        {list && <Quiet until={list.quiet_until} offer onChanged={quiet} />}
        {failed && <div className="hint">Couldn't load what Flow said.</div>}
        {list && rows.length === 0 && <div className="empty">Nothing yet.</div>}
        {rows.map((n) => (
          <div key={n.id} className={`notif-row nudge-row level-${n.level}`}>
            <div>{n.detail}</div>
            <div className="notif-time">{timeAgo(n.sent_at)}</div>
            {n.actions?.length > 0 && (
              <div className="inline-row nudge-answers">
                <Answers nudge={n} small disabled={busy !== null} onAnswer={respond} />
              </div>
            )}
            {notes[n.id] && <p className="hint">{notes[n.id]}</p>}
          </div>
        ))}
        {rows.length > 0 && (
          <div className="modal-actions">
            <span className="spacer" />
            <button className="btn" onClick={clear}>Clear all</button>
          </div>
        )}
      </div>
    </div>
  );
}
