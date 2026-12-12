import { useEffect, useState } from 'react';
import { get, post, del } from '../api.js';
import { fmtWhen, timeAgo, describeIssue } from '../utils.js';

const OFFLINE = 'Flow could not reach the server. Nothing was changed.';
/** At most this many buttons on a nudge: the server orders them, the first is the one it offers first. */
const MAX_BUTTONS = 3;

/** An answer posted from this page (POST /nudges/answer). → the reply; throws as any request does. */
const answer = (nudge, verb) => post('/nudges/answer', { id: nudge.id, verb, via: 'page' });
/** What a refused or failed request says. */
const refusalOf = (e) => (e instanceof TypeError ? OFFLINE : e.message);
/** Said when what was asked about is gone since (the facts changed): the page then reads again. */
const GONE = 'That no longer applies.';

/** Where a nudge was held, in words (GET /explain `held[].why`); a reason this page does not know is said plainly. */
const HELD = {
  session: 'while you were in a session', night: 'at night', time_off: 'during time off', quiet: 'while it was quiet', not_workable: 'until it could be worked on',
};
const heldWords = ({ why, until }, now) => {
  const where = HELD[why];
  if (why === 'not_workable') return `Held ${where}.`;
  const time = until == null ? '' : `until ${fmtWhen(until, now)}`;
  if (!where) return `Held${time ? `, ${time}` : ''}.`;
  return `Held ${where}${time ? `, ${time}` : ''}.`;
};
/** Where a nudge was sent (GET /explain `sent[]`): Flow's own list; a channel of a later version is left out. */
const SENT = { in_app: (at, now) => `Shown in Flow at ${fmtWhen(at, now)}.` };

/**
 * One question asked on asking, shown in place under its button: `label` opens it (GET `path`),
 * asked again it closes. `render(reply)` says the answer; a 404 says the thing is gone since and calls
 * `onGone` (the page reads again); any other failure says so.
 */
function Asked({ label, path, render, onGone, disabled = false }) {
  const [state, setState] = useState(null); // null | { reply } | { note }
  const ask = async () => {
    if (state) return setState(null);
    try {
      setState({ reply: await get(path) });
    } catch (e) {
      if (e.status === 404) {
        setState({ note: GONE });
        return onGone?.();
      }
      setState({ note: `Couldn't say why: ${e instanceof TypeError ? 'Flow could not reach the server.' : e.message}` });
    }
  };
  return (
    <>
      <button type="button" className="link-btn" disabled={disabled} onClick={ask}>{label}</button>
      {state && (
        <div className="nudge-why" role="status">
          {state.note ? <p>{state.note}</p> : render(state.reply)}
        </div>
      )}
    </>
  );
}

/** "Why?" on a nudge (GET /explain?type=nudge): the server's sentence, where it was held and where it was sent. */
export function Why({ nudge, now = Date.now(), onGone, disabled }) {
  return (
    <Asked
      label="Why?"
      path={`/explain?type=nudge&id=${encodeURIComponent(nudge.id)}`}
      onGone={onGone}
      disabled={disabled}
      render={(r) => (
        <>
          <p>{r.because}</p>
          {(r.held ?? []).map((h) => <p key={`${h.why}${h.from}`} className="hint">{heldWords(h, now)}</p>)}
          {(r.sent ?? []).filter((d) => SENT[d.channel]).map((d) => <p key={d.channel} className="hint">{SENT[d.channel](d.at, now)}</p>)}
        </>
      )}
    />
  );
}

/**
 * "What is in the way" of a date that does not fit (GET /explain?type=issue): the plan's own issue in
 * the words the calendar uses for it (its headline, what is in the way, the ways out), and the task's
 * form to take one of them.
 */
export function InTheWay({ taskId, taskMap = {}, onOpenTask, onGone, disabled }) {
  return (
    <Asked
      label="What is in the way"
      path={`/explain?type=issue&id=${encodeURIComponent(taskId)}`}
      onGone={onGone}
      disabled={disabled}
      render={(r) => {
        const words = describeIssue(r.issue, taskMap);
        if (!words) return <p>Flow cannot say this one in words yet.</p>;
        const lines = [...words.reasons, ...words.options.map((o) => o.label)];
        return (
          <>
            <p>{words.headline}</p>
            {lines.length > 0 && <ul>{lines.map((line) => <li key={line}>{line}</li>)}</ul>}
            {onOpenTask && <button type="button" className="link-btn" onClick={() => onOpenTask(taskId)}>Open the task</button>}
          </>
        );
      }}
    />
  );
}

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
 * its buttons, "Why?" (and for a date that no longer fits, what is in the way) and, when more wait,
 * "and 1 more" (opens the list). An answer goes to `onAnswered` with
 * the reply ({ said, nudge, session?, schedule?, … }) and the line goes; a refusal is said and the line
 * stays. Offline the buttons are off. Quiet, when on, is one line under it, with "end".
 */
export function NudgeLine({ coaching, offline = false, now = Date.now(), onAnswered, onOpenList, onQuiet, onGone, onOpenTask, taskMap }) {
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
            <Why nudge={nudge} now={now} onGone={onGone} disabled={offline} />
            {nudge.kind === 'at_risk' && nudge.subject?.type === 'task' && (
              <InTheWay taskId={nudge.subject.id} taskMap={taskMap} onOpenTask={onOpenTask} onGone={onGone} disabled={offline} />
            )}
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
