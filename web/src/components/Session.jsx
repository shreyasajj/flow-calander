import { useState } from 'react';
import { post } from '../api.js';
import { describeSession, describeSessionEnded, describeRefusal, costsAHardDate, activeMinutes, fmtMinutes } from '../utils.js';

const OFFLINE = 'Flow could not reach the server. Nothing was changed.';
const CHANGED = 'That session had already changed.';
/** Session answers that mean the page saw an old session: it is read again, never retried. */
const STALE = new Set(['not_current', 'no_session', 'invalid_transition']);
/** The session last dismissed with OK on this device (Today's `session_ended`). */
const DISMISSED_KEY = 'flow_session_ended_ok';

/**
 * Ask the server for one session step (docs/API.md §4d.2). A reply goes to `onChanged`; a session
 * changed elsewhere is read again (`onChanged(null)`) and said; anything else is said as it came.
 * → the reply, or null when there is none to use.
 */
async function ask(path, body, { onChanged, setNote }) {
  try {
    return await post(path, body);
  } catch (e) {
    if (e instanceof TypeError) setNote(OFFLINE);
    else if (STALE.has(e.code)) {
      setNote(CHANGED);
      onChanged(null);
    } else setNote(e.message);
    return null;
  }
}

/**
 * The focus session on Today (a server from 6b on, `can.focus`): one line that counts up by this
 * device's clock, and three buttons — Done, +30 min, Pause (paused: Resume, Done) — with "Stop for
 * now" and "Discard this session" behind More (Discard asks a second time, naming the minutes it takes
 * back: "Discard 1 h 20 min?"). A refused extension says why under the buttons, with
 * the extension that fits, and "Extend anyway" as a quiet second step only when what it would cost
 * is a hard date. Every request names the session; +30 min also the `until` it saw. A session the
 * clock ended is said with "I kept working" and OK. A state this UI does not know shows the title
 * and no buttons; so does every session offline (`readOnly`).
 */
export default function Session({ session, ended, now, asOf, onChanged, readOnly = false }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const [refusal, setRefusal] = useState(null); // { reply, for: until } of a refused extension
  const [discarding, setDiscarding] = useState(false); // the second step of Discard is showing
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(DISMISSED_KEY));
  const run = async (path, body) => {
    setBusy(true);
    setNote(null);
    const reply = await ask(path, body, { onChanged, setNote });
    setBusy(false);
    if (!reply) return null;
    if (reply.ok === false) {
      setRefusal({ reply, until: session.until });
      return reply;
    }
    setRefusal(null);
    onChanged(reply);
    return reply;
  };

  if (!session) {
    const words = describeSessionEnded(ended, now);
    if (!words || readOnly || dismissed === ended.id) return null;
    const ok = () => {
      localStorage.setItem(DISMISSED_KEY, ended.id);
      setDismissed(ended.id);
    };
    return (
      <div className="session ended" role="status">
        <p>{words}</p>
        <div className="inline-row">
          <button type="button" className="btn" disabled={busy} onClick={() => run('/focus/start', { task_id: ended.task_id, since: ended.id })}>I kept working</button>
          <button type="button" className="link-btn" onClick={ok}>OK</button>
        </div>
        {note && <p className="hint">{note}</p>}
      </div>
    );
  }

  const words = describeSession(session, now, asOf);
  const id = { session_id: session.id };
  const extend = (minutes, force = false) => run('/focus/extend', { ...id, until: session.until, minutes, ...(force ? { force: true } : {}) });
  // A refusal holds until the session changes (another until) or anything else is done.
  const refused = refusal && refusal.until === session.until ? refusal.reply : null;
  const why = refused && describeRefusal(refused, now);
  const ran = activeMinutes(session, now, asOf);
  return (
    <div className={`session ${words.state ?? ''}`} aria-label="Focus session">
      <p className="session-line"><span className="today-label">Now</span> {words.line}</p>
      {words.state && !readOnly && (
        <div className="inline-row session-buttons">
          {words.state === 'paused' && <button type="button" className="btn primary" disabled={busy} onClick={() => run('/focus/resume', id)}>Resume</button>}
          <button type="button" className={`btn${words.state === 'running' ? ' primary' : ''}`} disabled={busy} onClick={() => run('/focus/complete', id)}>Done</button>
          {words.state === 'running' && (
            <>
              <button type="button" className="btn" disabled={busy} onClick={() => extend(session.step_minutes)}>+{session.step_minutes} min</button>
              <button type="button" className="btn" disabled={busy} onClick={() => run('/focus/pause', id)}>Pause</button>
            </>
          )}
          <details className="session-more">
            <summary>More</summary>
            <button type="button" className="link-btn" disabled={busy} onClick={() => run('/focus/stop', id)}>Stop for now</button>
            {discarding ? (
              <>
                <button type="button" className="link-btn danger" disabled={busy} onClick={() => { setDiscarding(false); run('/focus/abandon', id); }}>{ran ? `Discard ${fmtMinutes(ran)}?` : 'Discard it? Nothing is counted yet'}</button>
                <button type="button" className="link-btn" onClick={() => setDiscarding(false)}>Keep it</button>
              </>
            ) : <button type="button" className="link-btn danger" disabled={busy} onClick={() => setDiscarding(true)}>Discard this session</button>}
          </details>
        </div>
      )}
      {why && (
        <div className="session-refusal" role="status">
          <p>{why.said}</p>
          {why.fits && <button type="button" className="btn small" disabled={busy} onClick={() => extend(why.fits)}>+{why.fits} min</button>}
          {costsAHardDate(refused) && <button type="button" className="link-btn" disabled={busy} onClick={() => extend(session.step_minutes, true)}>Extend anyway</button>}
        </div>
      )}
      {note && <p className="hint">{note}</p>}
    </div>
  );
}
