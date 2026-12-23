import { useEffect, useState } from 'react';
import { get, put, patch } from '../api.js';
import { CONTEXT_LABELS, clockOf, describeDayShape } from '../utils.js';

// Settings → "Day shape" (a server from P4 on, docs/API.md §4a.6): one switch, one sentence, and the
// numbers behind one "Advanced" fold. The profile is read when the section opens, not on every refresh.

/** How a number is typed: what the field shows for a stored value, and the value a typed text means. */
const AS = {
  minutes: { type: 'number', show: (v) => String(v), read: Number },
  clock: { type: 'time', show: clockOf, read: (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5)) },
  // A bedtime from 18:00 to 06:00: a time before 18:00 is after midnight (1440 and up).
  bedtime: { type: 'time', show: clockOf, read: (s) => { const m = AS.clock.read(s); return m < 1080 ? m + 1440 : m; } },
  hours: { type: 'number', show: (v) => String(v / 60), read: (s) => Math.round(Number(s) * 60), step: 0.25 },
};

const SESSIONS = [
  ['focus.preferred_minutes', 'Preferred session (minutes)', AS.minutes, 15],
  ['focus.min_minutes', 'Shortest session (minutes)', AS.minutes, 15],
  ['focus.max_minutes', 'Longest session (minutes)', AS.minutes, 15],
  ['recovery.minutes', 'Break after a session (minutes)', AS.minutes, 15],
  ['recovery.min_minutes', 'Shortest break (minutes)', AS.minutes, 15],
  ['small_task.minutes', 'Small tasks are up to (minutes)', AS.minutes, 15],
  ['utilisation.percent', 'Share of personal time planned (%)', AS.minutes, 1],
];
const NIGHT = [
  ['sleep.bedtime_minute', 'Bedtime', AS.bedtime],
  ['sleep.minutes', 'Hours of sleep', AS.hours],
  ['day.rollover_minute', 'My day turns over at', AS.clock],
];
const SWITCHING = [
  ['transition.same_context_minutes', 'Between two tasks of the same kind (minutes)', AS.minutes, 5],
  ['transition.default_minutes', 'Between tasks of different kinds (minutes)', AS.minutes, 5],
];
// A server from P5 on: how early Flow wants a dated task started. A server without the key has no row.
const DEADLINES = [
  ['obligation.margin_percent', 'Safety margin before a deadline (%)', AS.minutes, 1],
];
const KINDS = Object.fromEntries([...SESSIONS, ...NIGHT, ...SWITCHING, ...DEADLINES].map(([key, , as]) => [key, as]));

const WEEKDAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];
const pairKey = (t) => `${t.from}>${t.to}`;
const kindName = (kind) => (kind === '*' ? 'anything' : CONTEXT_LABELS[kind] ?? kind);

// A refused field, in words (the server's `fields` messages).
const SHORT_NAMES = { 'focus.preferred_minutes': 'the preferred session', 'focus.max_minutes': 'the longest session', 'recovery.minutes': 'the break after a session' };
const ERROR_WORDS = { 'out of range': 'Out of range', 'off step': 'Use steps of 15 minutes', invalid: 'Not a number Flow can use' };
const errorWords = (message) => {
  const above = /^above (.+)$/.exec(message);
  if (above) return `More than ${SHORT_NAMES[above[1]] ?? above[1]}`;
  return ERROR_WORDS[message] ?? message;
};

function Field({ label, type, step, value, placeholder, onChange, error, onDefault }) {
  return (
    <div className={`shape-field ${error ? 'invalid' : ''}`}>
      <label>
        {label}
        <input type={type} step={step} value={value} placeholder={placeholder} aria-invalid={error ? 'true' : undefined} onChange={(e) => onChange(e.target.value)} />
      </label>
      {onDefault}
      {error && <span className="error" role="alert">{errorWords(error)}</span>}
    </div>
  );
}

export default function DayShape({ refresh, notify }) {
  const [state, setState] = useState('loading'); // loading | ready | missing (older server) | failed
  const [profile, setProfile] = useState(null); // GET /profile
  const [model, setModel] = useState(null); // GET /day-profiles, or null: office days are left out
  const [edits, setEdits] = useState({}); // key → the text typed ('' is the default)
  const [pairs, setPairs] = useState({}); // 'from>to' → the text typed ('' is its seed)
  const [office, setOffice] = useState(null); // the weekdays ticked, once changed
  const [commute, setCommute] = useState({}); // commute_before_minutes / commute_after_minutes, as typed
  const [errors, setErrors] = useState({});
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    get('/profile').then((p) => { setProfile(p); setState('ready'); }, (e) => setState(e.status === 404 ? 'missing' : 'failed'));
    get('/day-profiles').then(setModel, () => setModel(null));
  }, []);

  if (state === 'loading' || state === 'missing') return null;
  if (state === 'failed') {
    return (
      <section aria-labelledby="settings-day-shape">
        <h2 id="settings-day-shape" tabIndex={-1}>Day shape</h2>
        <p className="hint">Couldn't load day shape</p>
      </section>
    );
  }

  const stored = (key) => profile.values[key].value;
  const def = (key) => profile.values[key].default;
  /** The value a key would be saved with: as typed, the default when emptied, else as stored. */
  const effective = (key) => (key in edits ? (edits[key] === '' ? def(key) : KINDS[key].read(edits[key])) : stored(key));
  const on = stored('day_shape') === true;
  const officeProfile = model?.profiles.find((p) => p.id === 'office');
  const officeDays = new Set(Object.entries(model?.weekdays ?? {}).filter(([, id]) => id === 'office').map(([d]) => Number(d)));
  const ticked = office ?? officeDays;

  const fresh = (reply) => {
    const { schedule: _schedule, ...next } = reply;
    setProfile(next);
    setEdits({});
    setPairs({});
  };
  /** A refused or stale write: a change made elsewhere is shown, a refused number is marked. */
  const failed = (e, words, sent = []) => {
    if (e.status === 409 && e.current) {
      fresh(e.current);
      setNotice('Changed on another device — showing the latest');
    } else if (e.status === 400 && e.fields) {
      // `transitions.<i>…` names the i-th pair sent.
      setErrors(Object.fromEntries(Object.entries(e.fields).map(([field, message]) => {
        const pair = /^transitions\.(\d+)/.exec(field);
        return [pair ? pairKey(sent[Number(pair[1])]) : field, message];
      })));
      notify(`${words}: check the marked numbers`);
    } else {
      notify(`${words}: ${e.message}`);
    }
  };

  const toggle = async (value) => {
    setBusy(true);
    setNotice('');
    try {
      fresh(await put('/profile', { version: profile.version, values: { day_shape: value } }));
      refresh();
      notify(value ? 'Day shape is on — plan rebuilt' : 'Day shape is off — plan rebuilt');
    } catch (e) {
      failed(e, "Couldn't change day shape");
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    // Only what differs from what is stored is sent; an emptied field goes back to its default (null).
    const values = Object.fromEntries(Object.keys(edits).filter((k) => effective(k) !== stored(k))
      .map((k) => [k, edits[k] === '' ? null : effective(k)]));
    const transitions = profile.transitions.filter((t) => pairKey(t) in pairs && (pairs[pairKey(t)] === '' ? t.source === 'stated' : Number(pairs[pairKey(t)]) !== t.minutes))
      .map((t) => ({ from: t.from, to: t.to, minutes: pairs[pairKey(t)] === '' ? null : Number(pairs[pairKey(t)]) }));
    const weekdays = Object.fromEntries(WEEKDAYS.filter(([d]) => ticked.has(d) !== officeDays.has(d)).map(([d]) => [d, ticked.has(d) ? 'office' : 'usual']));
    const commuteChanged = Object.keys(commute).some((k) => Number(commute[k]) !== officeProfile[k]);
    const profileChanged = Object.keys(values).length > 0 || transitions.length > 0;
    if (!profileChanged && !Object.keys(weekdays).length && !commuteChanged) return notify('Nothing to save');
    setBusy(true);
    setErrors({});
    setNotice('');
    try {
      if (profileChanged) {
        fresh(await put('/profile', {
          version: profile.version, ...(Object.keys(values).length && { values }), ...(transitions.length && { transitions }),
        }));
      }
      if (Object.keys(weekdays).length) {
        await put('/weekdays', weekdays);
        setModel((m) => ({ ...m, weekdays: { ...m.weekdays, ...weekdays } }));
        setOffice(null);
      }
      if (commuteChanged) {
        const reply = await patch('/day-profiles/office', {
          commute_before_minutes: Number(commute.commute_before_minutes ?? officeProfile.commute_before_minutes),
          commute_after_minutes: Number(commute.commute_after_minutes ?? officeProfile.commute_after_minutes),
        });
        setModel((m) => ({ ...m, profiles: m.profiles.map((p) => (p.id === 'office' ? reply.profile : p)) }));
        setCommute({});
      }
      refresh();
      notify('Day shape saved — plan updated');
    } catch (e) {
      failed(e, "Couldn't save day shape", transitions);
    } finally {
      setBusy(false);
    }
  };

  const field = ([key, label, as, step]) => {
    const shown = key in edits ? edits[key] : as.show(stored(key));
    return (
      <Field
        key={key}
        label={label}
        type={as.type}
        step={as.step ?? step}
        value={shown}
        placeholder={as.show(def(key))}
        error={errors[key]}
        onChange={(text) => setEdits((e) => ({ ...e, [key]: text }))}
        onDefault={effective(key) !== def(key) && (
          <button type="button" className="link-btn" onClick={() => setEdits((e) => ({ ...e, [key]: '' }))}>Default ({as.show(def(key))})</button>
        )}
      />
    );
  };
  const values = Object.fromEntries(Object.keys(profile.values).map((k) => [k, stored(k)]));

  return (
    <section className="day-shape" aria-labelledby="settings-day-shape">
      <h2 id="settings-day-shape" tabIndex={-1}>Day shape</h2>
      <label className="workday-toggle">
        <input type="checkbox" checked={on} disabled={busy} onChange={(e) => toggle(e.target.checked)} />
        Plan my day in sessions with breaks
      </label>
      {notice && <p className="hint warn" role="status">{notice}</p>}
      {on && (
        <>
          <p className="hint">{describeDayShape(values)}</p>
          <details className="advanced">
            <summary>Advanced</summary>
            <div className="form-grid">{SESSIONS.map(field)}</div>
            <div className="form-grid">{NIGHT.map(field)}</div>
            {DEADLINES.some(([key]) => key in profile.values) && (
              <div className="form-grid">{DEADLINES.filter(([key]) => key in profile.values).map(field)}</div>
            )}
            {model && officeProfile && (
              <>
                <div className="day-picker" role="group" aria-label="Office days">
                  <span className="hint">Office days</span>
                  {WEEKDAYS.map(([d, label]) => (
                    <label key={d} className="workday-toggle">
                      <input
                        type="checkbox"
                        checked={ticked.has(d)}
                        onChange={(e) => {
                          const next = new Set(ticked);
                          if (e.target.checked) next.add(d); else next.delete(d);
                          setOffice(next);
                        }}
                      />
                      {label}
                    </label>
                  ))}
                </div>
                <div className="form-grid">
                  {[['commute_before_minutes', 'Commute to the office (minutes)'], ['commute_after_minutes', 'Commute home (minutes)']].map(([key, label]) => (
                    <Field
                      key={key}
                      label={label}
                      type="number"
                      step={5}
                      value={commute[key] ?? String(officeProfile[key])}
                      placeholder="0"
                      error={errors[key]}
                      onChange={(text) => setCommute((c) => ({ ...c, [key]: text }))}
                    />
                  ))}
                </div>
              </>
            )}
            <h3>Switching costs</h3>
            <div className="form-grid">
              {SWITCHING.map(field)}
              {profile.transitions.map((t) => (
                <Field
                  key={pairKey(t)}
                  label={`${kindName(t.from)} → ${kindName(t.to)} (minutes)`}
                  type="number"
                  step={5}
                  value={pairs[pairKey(t)] ?? String(t.minutes)}
                  error={errors[pairKey(t)]}
                  onChange={(text) => setPairs((p) => ({ ...p, [pairKey(t)]: text }))}
                />
              ))}
            </div>
            <div className="inline-row">
              <button type="button" className="btn primary" onClick={save} disabled={busy}>Save</button>
            </div>
          </details>
        </>
      )}
    </section>
  );
}
