import { useEffect, useRef, useState } from 'react';
import { get, post, put } from '../api.js';
import { fmtWhen, describeActor, describeWhyNot, describeLevel, describeLearned } from '../utils.js';

const OFFLINE = 'Flow could not reach the server. Nothing was changed.';
const PAGE = 50;
/** The switches of the table this page has a control for: one in the settings (6a), four in the profile (6b, 7a, Phase 11, 12b). */
const CAPTURE_SWITCH = 'capture.autoCreateTasks';
/** Each profile switch, with what is said once it is turned on and off. */
const PROFILE_SWITCHES = {
  'focus.auto_continue': ['A session goes on by itself while nothing is in the way', 'A session now ends at its time'],
  'nudge.enabled': ['Flow speaks up when something needs you', 'Flow stays silent until asked'],
  'learning.enabled': ['Flow allows more time where work has run over.', 'Flow goes by your own margin before a date.'],
  'signals.start_day': ['Flow starts your day when two of your devices say you are up', 'Flow leaves starting your day to you'],
};
/** The profile key of what Flow learns about how long work takes (Phase 11): its row lists what is learned. */
const LEARNING_SWITCH = 'learning.enabled';
const learns = (c) => c.setting?.where === 'profile' && c.setting.key === LEARNING_SWITCH;
/** Whether a row of GET /autonomy is a switch this page has. */
const switchable = (c) => c.changeable && ((c.setting?.where === 'settings' && c.setting.key === CAPTURE_SWITCH) || (c.setting?.where === 'profile' && Object.hasOwn(PROFILE_SWITCHES, c.setting.key)));

/** One change: when, who (nothing for the owner), what, and Undo, "Taken back" or why not. */
function Change({ line, buddies, busy, note, onUndo }) {
  let action = null;
  if (line.undone_at) action = <span className="hint">Taken back</span>;
  else if (line.kind === 'action' && line.undoable) action = <button type="button" className="link-btn" disabled={busy} onClick={() => onUndo(line)}>Undo</button>;
  else if (describeWhyNot(line.why_not)) action = <span className="hint">{describeWhyNot(line.why_not)}</span>;
  const who = describeActor(line, buddies);
  const parts = [
    <span key="when" className="change-when">{fmtWhen(line.ts)}</span>,
    who && <span key="who" className="change-who">{who}</span>,
    <span key="what" className="change-what">{line.summary}</span>,
    action,
  ].filter(Boolean);
  return (
    <li className={`change${line.undone_at ? ' undone' : ''}`}>
      {parts.flatMap((part, i) => (i ? [' ', part] : [part]))}
      {note && <div className="hint change-note">{note}</div>}
    </li>
  );
}

/** Recent changes, read when the fold is opened (GET /journal), newest first; "Older" reads the next page. */
function Recent({ buddies, refresh, notify }) {
  const [entries, setEntries] = useState(null);
  const [more, setMore] = useState(false);
  const [state, setState] = useState('idle'); // idle | loading | failed | missing
  const [busy, setBusy] = useState(null); // the id being taken back
  const [notes, setNotes] = useState({}); // id → the sentence of a refusal
  // `last`: the last line shown; the next page starts right after it (its time, and its id for lines of the same millisecond).
  const load = async (last) => {
    setState('loading');
    try {
      const page = await get(`/journal?limit=${PAGE}${last ? `&before=${last.ts}&before_id=${encodeURIComponent(last.id)}` : ''}`);
      setEntries((list) => (last ? [...list, ...page.entries] : page.entries));
      setMore(page.more);
      setState('idle');
    } catch (e) {
      setState(e.status === 404 ? 'missing' : 'failed');
    }
  };
  if (state === 'missing') return null;
  const undo = async (line) => {
    setBusy(line.id);
    try {
      await post(`/journal/${line.id}/undo`);
      notify('Taken back');
      refresh().catch(() => {});
      await load();
    } catch (e) {
      setNotes((n) => ({ ...n, [line.id]: e instanceof TypeError ? OFFLINE : e.message }));
    } finally {
      setBusy(null);
    }
  };
  return (
    <details className="changes-fold" onToggle={(e) => e.currentTarget.open && entries === null && state !== 'loading' && load()}>
      <summary>Recent changes</summary>
      {state === 'failed' && <p className="hint">Couldn't load the recent changes</p>}
      {entries?.length === 0 && <p className="hint">Nothing has changed yet.</p>}
      {entries?.length > 0 && (
        <ul className="changes-list">
          {entries.map((line) => <Change key={line.id} line={line} buddies={buddies} busy={busy !== null} note={notes[line.id]} onUndo={undo} />)}
        </ul>
      )}
      {more && <button type="button" className="link-btn" disabled={state === 'loading'} onClick={() => load(entries.at(-1))}>Older</button>}
    </details>
  );
}

/** What Flow never does by itself (the floor classes of GET /autonomy), said once instead of a row each. */
const FLOOR = 'Flow never deletes anything, changes your hours or sends data out by itself.';

/**
 * What Flow learned about how long work takes (GET /learning `values`), under its row: one line each,
 * with **Clear** (no Clear all: trimmed after the review). Nothing learned: nothing shown. There is
 * nothing to type: the number to set is the owner's own margin, in Day shape.
 */
function Learned({ learning, busy, onClear }) {
  const enabled = learning?.enabled !== false;
  // A value not in force while learning is on (from a server before review M2) is not shown.
  const values = (learning?.values ?? []).filter((v) => describeLearned(v, { enabled }));
  if (!values.length) return null;
  const nameOf = (v) => (v.scope === 'project' ? `‘${v.name}’` : v.name);
  return (
    <ul className="learned-list">
      {values.map((v) => (
        <li key={`${v.scope}|${v.key}`} className="learned-line">
          <span>{describeLearned(v, { enabled })}</span>
          {' '}
          <button type="button" className="link-btn" disabled={busy} aria-label={`Clear ${nameOf(v)}`} onClick={() => onClear({ scope: v.scope, key: v.key })}>Clear</button>
        </li>
      ))}
    </ul>
  );
}

/**
 * What Flow does by itself (GET /autonomy): the things it does, each in the server's words with the
 * level in words and the switch this page has; then what it never does, in one sentence. Under the row
 * of what Flow learns (Phase 11), what it learned.
 */
function ByItself({ policy, onSwitch, onOpen, learning, busy, onClear }) {
  const rows = policy.classes.filter((c) => !c.floor && describeLevel(c.level));
  return (
    <details className="changes-fold" onToggle={(e) => e.currentTarget.open && onOpen()}>
      <summary>What Flow does by itself</summary>
      <ul className="changes-list">
        {rows.map((c) => (
          <li key={c.class} className="autonomy-row">
            {c.does} — {describeLevel(c.level)}
            {switchable(c) && (
              <>
                {' '}
                <label className="autonomy-switch">
                  <input type="checkbox" checked={c.level === 'auto'} onChange={(e) => onSwitch(c.setting, e.target.checked)} />
                  Let Flow do this by itself
                </label>
              </>
            )}
            {learns(c) && <Learned learning={learning} busy={busy} onClear={onClear} />}
          </li>
        ))}
      </ul>
      <p className="hint">{FLOOR}</p>
    </details>
  );
}

/**
 * Settings → Changes (a server from 6a on, docs/API.md §4c): Recent changes, each with Undo or why
 * not, and what Flow does by itself. GET /autonomy is asked once when Settings opens; a server that
 * does not answer it (an older one) shows neither fold. On a server whose table has the row of what
 * Flow learns (Phase 11; an older one has none, and nothing is read), opening the fold reads GET
 * /learning, and so do a switch of it, a Clear and an undo (`changed`, the page's count of undos, moves).
 */
export default function Changes({ buddies = [], refresh, notify, changed = 0 }) {
  const [policy, setPolicy] = useState(null);
  // The profile's version, read when the fold opens on a server with a profile switch (6b), and sent with the change.
  const [profileVersion, setProfileVersion] = useState(null);
  const [learning, setLearning] = useState(null); // GET /learning, once the fold was opened
  const [clearing, setClearing] = useState(false);
  const read = () => get('/autonomy').then(setPolicy, () => {});
  useEffect(() => { read(); }, []);
  const learningRead = useRef(false); // whether GET /learning was asked for since the page opened
  const readLearning = () => {
    learningRead.current = true;
    return get('/learning').then(setLearning, () => setLearning(null));
  };
  // An undo (of a Clear, from the undo line) puts values back: read again what was read before.
  useEffect(() => {
    if (learningRead.current) readLearning();
  }, [changed]);
  if (!policy) return null;
  const canLearn = policy.classes.some(learns);
  const readProfile = () => {
    if (canLearn) readLearning();
    if (!policy.classes.some((c) => c.setting?.where === 'profile')) return;
    get('/profile').then((p) => setProfileVersion(p.version), () => {});
  };
  const clear = async (group) => {
    setClearing(true);
    try {
      const reply = await post('/learning/reset', group);
      // Review M3: a project cleared whose kind stays (other work taught it too) says so.
      if (typeof reply?.said === 'string' && reply.said) notify(reply.said);
      await readLearning();
    } catch (e) {
      notify(e instanceof TypeError ? OFFLINE : `Couldn't clear it: ${e.message}`);
    } finally {
      setClearing(false);
    }
  };
  const onSwitch = async (setting, on) => {
    try {
      if (setting.where === 'profile') {
        const saved = await put('/profile', { ...(profileVersion === null ? {} : { version: profileVersion }), values: { [setting.key]: on } });
        setProfileVersion(saved.version);
      } else await put('/settings', { capture: { autoCreateTasks: on } });
    } catch (e) {
      if (e.status === 409 && e.current) setProfileVersion(e.current.version);
      return notify(`Couldn't change it: ${e.message}`);
    }
    await read();
    if (setting.key === LEARNING_SWITCH) readLearning();
    if (setting.where === 'profile') notify(PROFILE_SWITCHES[setting.key][on ? 0 : 1]);
    else notify(on ? 'Flow makes tasks from what you say by itself again' : 'Tasks from what you say now wait in the Inbox');
  };
  return (
    <section className="changes" aria-labelledby="settings-changes">
      <h2 id="settings-changes" tabIndex={-1}>🕘 Changes</h2>
      <Recent buddies={buddies} refresh={refresh} notify={notify} />
      <ByItself policy={policy} onSwitch={onSwitch} onOpen={readProfile} learning={learning} busy={clearing} onClear={clear} />
    </section>
  );
}
