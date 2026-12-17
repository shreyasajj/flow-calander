import { useEffect, useRef, useState } from 'react';
import { post } from '../api.js';
import { noteIdFor } from '../capture.js';
import { describeSession, describeSessionEnded, describeRefusal, costsAHardDate, activeMinutes, fmtMinutes, describeResume, quoted, MIN } from '../utils.js';

const OFFLINE = 'Flow could not reach the server. Nothing was changed.';
const CHANGED = 'That session had already changed.';
/** Session answers that mean the page saw an old session: it is read again, never retried. */
const STALE = new Set(['not_current', 'no_session', 'invalid_transition']);
/** The session last dismissed with OK on this device (Today's `session_ended`). */
const DISMISSED_KEY = 'flow_session_ended_ok';
/** The session this page last stopped or finished (8a: a note may be left on it), and those whose note field was closed or used. */
const STOPPED_KEY = 'flow_session_stopped';
const NOTE_CLOSED_KEY = 'flow_session_note_closed';
/** Words typed in a note field and not yet kept, by session id: { [id]: { subject, text, at } }. */
const DRAFTS_KEY = 'flow_session_note_drafts';
/** How long after a session ends a note is asked for. */
const NOTE_ASKED_MS = 30 * MIN;
const NOT_KEPT = 'Flow could not reach the server. The note was not kept; the words are here to send.';
const KEEP_OFFLINE = 'Offline: Keep comes back with the server. The words stay here.';

const readJson = (key, fallback) => {
  try {
    return JSON.parse(sessionStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
};
const closedNotes = () => readJson(NOTE_CLOSED_KEY, []);
const drafts = () => readJson(DRAFTS_KEY, {});

/**
 * Keep the words of a note field for its session on this device (review M2): typed words outlive
 * going offline, the thirty minutes and OK. Empty words remove the draft.
 */
export function keepDraft(subject, text, sent) {
  const all = drafts();
  if (text.trim()) all[subject.id] = { ...all[subject.id], subject: all[subject.id]?.subject ?? subject, text, at: Date.now(), ...(sent ? { sent } : {}) };
  else delete all[subject.id];
  sessionStorage.setItem(DRAFTS_KEY, JSON.stringify(all));
}
const draftOf = (id) => drafts()[id]?.text ?? '';
/** The session whose words were typed last and not kept → { id, task_id?, title?, ended_at? } | null */
const drafted = () => Object.values(drafts()).sort((a, b) => b.at - a.at)[0]?.subject ?? null;

/**
 * The session a note may be left on now (8a): one with words typed and not kept, whatever its time
 * (review M2); else the one the clock ended (`ended`, Today's `session_ended`) when no note names
 * it, or, with nothing ended, the one this page last stopped or finished (review M7: what ended is the
 * only subject when there is one); either only within thirty minutes of its end and when its field was
 * not closed on this device. → { id, task_id, title, ended_at } | null
 */
export function sessionToNote(ended, now) {
  const words = drafted();
  if (words) return ended?.id === words.id ? { ...words, ...ended } : words;
  const subject = ended ? (ended.noted ? null : ended) : readJson(STOPPED_KEY, null);
  if (!subject || subject.ended_at == null || now - subject.ended_at >= NOTE_ASKED_MS || closedNotes().includes(subject.id)) return null;
  return subject;
}

/**
 * Words for a session's note (the phone's Note that could not be sent): kept as its draft (review M3),
 * with the id the phone sent them with (review M9), so Keep on the same words cannot keep them twice.
 */
export function noteWordsFor(sessionId, text, noteId) {
  if (!sessionId || !text) return;
  const before = draftOf(sessionId);
  keepDraft({ id: sessionId }, before ? `${before}\n${text}` : text, !before && noteId ? { text, id: noteId } : undefined);
}
const closeNote = (id) => sessionStorage.setItem(NOTE_CLOSED_KEY, JSON.stringify([...closedNotes(), id].slice(-20)));

/** Where the session's task was left (8a, `resume`), folded: one line that opens to the whole note. */
export function ResumeLine({ resume, now }) {
  if (!resume) return null;
  return (
    <details className="today-resume">
      <summary>{describeResume(resume, now)}</summary>
      <p className="today-why">{resume.text}</p>
    </details>
  );
}

/**
 * One optional line after a session ended (8a): "Where did you leave “<title>”? (optional)" with
 * Keep, posted as a note on that session; × closes it for that session on this device. A failed save
 * keeps the words in the field and says so. The words are kept on this device as they are typed
 * (review M2); offline Keep waits, and says so.
 */
function NoteAfter({ subject, focus, onKept, offline = false }) {
  const [text, setText] = useState(() => draftOf(subject.id));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const box = useRef(null);
  // Asked for (?do=checkpoint), the field takes the focus, also when it was drawn before the asking.
  useEffect(() => { if (focus) box.current.focus(); }, [focus]);
  const keep = async () => {
    setBusy(true);
    setError(null);
    try {
      // Sent again after a lost reply, the same words go with the same id, kept in the draft (review M9).
      const sent = noteIdFor(drafts()[subject.id]?.sent, text);
      keepDraft(subject, text, sent);
      await post('/checkpoints', { id: sent.id, text, session_id: subject.id, task_id: subject.task_id, source: 'typed' });
      keepDraft(subject, '');
      closeNote(subject.id);
      onKept(true);
    } catch (e) {
      setError(e instanceof TypeError ? NOT_KEPT : `Couldn't keep the note: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="session-note">
      <label>
        Where did you leave {subject.title ? quoted(subject.title) : 'it'}? (optional)
        <textarea ref={box} value={text} onChange={(e) => { setText(e.target.value); keepDraft(subject, e.target.value); }} rows={2} />
      </label>
      <div className="inline-row">
        <button type="button" className="btn small" disabled={busy || offline || !text.trim()} onClick={keep}>Keep</button>
        <button type="button" className="icon-btn" aria-label="Not now" onClick={() => { keepDraft(subject, ''); closeNote(subject.id); onKept(false); }}>×</button>
      </div>
      {offline && <p className="hint">{KEEP_OFFLINE}</p>}
      {error && <p className="hint">{error}</p>}
    </div>
  );
}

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
export default function Session({ session, ended, now, asOf, onChanged, readOnly = false, canProjects = false, focusNote = false }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const [refusal, setRefusal] = useState(null); // { reply, for: until } of a refused extension
  const [discarding, setDiscarding] = useState(false); // the second step of Discard is showing
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(DISMISSED_KEY));
  const [, setNoteDone] = useState(0); // the note field was used or closed: drawn again without it
  // A session this page sees open: the one it last stopped is no longer the subject of a note (review M7).
  const openId = session?.id;
  useEffect(() => { if (openId) sessionStorage.removeItem(STOPPED_KEY); }, [openId]);
  const noteField = (subject) => subject && (
    <NoteAfter key={subject.id} subject={subject} focus={focusNote} offline={readOnly} onKept={(kept) => { setNoteDone((n) => n + 1); if (kept) onChanged(null); }} />
  );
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
    // A session this page stopped or finished: a note may be left on it for thirty minutes (8a).
    if (reply.ended && !reply.session && ['/focus/stop', '/focus/complete'].includes(path)) {
      sessionStorage.setItem(STOPPED_KEY, JSON.stringify({ id: reply.ended.id, task_id: reply.ended.task_id, title: reply.ended.title, ended_at: reply.ended.ended_at ?? Date.now() }));
    }
    onChanged(reply);
    return reply;
  };

  if (!session) {
    // Words typed and not kept are never taken away: not offline, not by OK, not by the clock (review M2).
    const typed = canProjects ? drafted() : null;
    if (readOnly) return noteField(typed && sessionToNote(ended, now)) || null;
    const words = describeSessionEnded(ended, now);
    const shown = words && dismissed !== ended.id;
    // The note field goes with what ended when that is shown (OK hides both, unless words were typed).
    const subject = canProjects && (!ended || shown || typed) ? sessionToNote(ended, now) : null;
    const field = noteField(subject);
    if (!shown) return field || null;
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
        {field}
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
  // Words for a note not yet kept (typed, or the phone's that could not be sent) stay under the session.
  const typed = canProjects ? drafted() : null;
  const field = noteField(typed && (typed.id === session.id ? { ...typed, task_id: session.task_id, title: session.title } : typed));
  return (
    <div className={`session ${words.state ?? ''}`} aria-label="Focus session">
      <p className="session-line"><span className="today-label">Now</span> {words.line}</p>
      {canProjects && <ResumeLine resume={session.resume} now={now} />}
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
      {field}
    </div>
  );
}
