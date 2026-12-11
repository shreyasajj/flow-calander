import { useEffect, useState } from 'react';
import { get } from '../api.js';
import {
  MIN, fmtWhen, describeAction, describeCurrent, describeFreedom, describeBoundary, describeUnknown, describeCaution,
  describeCommitment, describeOpen, describeObligation, describeOverload, describeCheck, timeLeft, setWhenZone, freeCountsDown,
} from '../utils.js';

/** The countdown and the "until" words follow the clock: once a minute, on this device only (no request). */
function useMinute() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), MIN);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** One recommendation: its line (a task opens its form) and its one sentence of why. */
function Action({ action, now, onOpenTask, small = false }) {
  const words = describeAction(action, now);
  if (!words) return null;
  const line = action.kind === 'task'
    ? <button type="button" className="link-btn" onClick={() => onOpenTask(action.task_id)}>{words.line}</button>
    : words.line;
  if (small) {
    // `minutes` is the time it could take before it must stop, not its length: said as "until".
    return <li className="today-alt">or: {line}{action.until ? ` · until ${fmtWhen(action.until, now)}` : ''}</li>;
  }
  return (
    <>
      <p className="today-action">{line}</p>
      {words.why && <p className="today-why">{words.why}</p>}
    </>
  );
}

/**
 * The dates owed, behind a fold: the first three from Today, all of them on asking (GET /obligations;
 * a server without it loses the button), and the overload sentence when there is one.
 */
function Deadlines({ today, now, offline }) {
  const [all, setAll] = useState(null); // GET /obligations, once asked
  const [state, setState] = useState('idle'); // idle | loading | missing | failed
  const overload = describeOverload(today.overload);
  const rows = (all ?? today.obligations ?? []).map((o) => [o, describeObligation(o, now)]).filter(([, words]) => words);
  if (!rows.length && !overload) return null;
  const loadAll = async () => {
    setState('loading');
    try {
      setAll((await get('/obligations')).obligations);
      setState('idle');
    } catch (e) {
      setState(e.status === 404 ? 'missing' : 'failed');
    }
  };
  return (
    <details className="today-more">
      <summary>Deadlines</summary>
      {overload && <p className="today-overload">{overload}</p>}
      {rows.length > 0 && (
        <ul className="today-deadlines">
          {rows.map(([o, words]) => <li key={o.id} className={`obligation ${o.state}`}>{words}</li>)}
        </ul>
      )}
      {!all && !offline && state !== 'missing' && (
        <button type="button" className="link-btn" onClick={loadAll} disabled={state === 'loading'}>All deadlines</button>
      )}
      {state === 'failed' && <p className="hint">Couldn't load the deadlines</p>}
    </details>
  );
}

const CHECKS = [['The next hour', 'minutes=60'], ['The next two hours', 'minutes=120'], ['Tonight', 'span=tonight']];

/**
 * "Could I take … off?" (GET /freedom/check): a question only. The answer says what would happen and
 * that nothing was changed or reserved. A server without the check loses the fold; once tonight has
 * ended, "Tonight" goes.
 */
function TakeOff({ now }) {
  const [asked, setAsked] = useState(null); // { label, answer?, note?, busy? }
  const [missing, setMissing] = useState(false);
  const [tonightOver, setTonightOver] = useState(false);
  if (missing) return null;
  const ask = async (label, query) => {
    setAsked({ label, busy: true });
    try {
      setAsked({ label, answer: await get(`/freedom/check?${query}`) });
    } catch (e) {
      if (e.status === 404) return setMissing(true);
      if (e.status === 400 && e.fields?.span === 'over') {
        setTonightOver(true);
        return setAsked({ label, note: 'Tonight has already ended.' });
      }
      setAsked({ label, note: `Couldn't check: ${e.message}` });
    }
  };
  const words = asked?.answer && describeCheck(asked.answer, now);
  const span = asked?.answer?.span;
  return (
    <details className="today-more">
      <summary>Could I take time off?</summary>
      <div className="inline-row">
        {CHECKS.filter(([label]) => !(tonightOver && label === 'Tonight')).map(([label, query]) => (
          <button key={label} type="button" className="btn" disabled={asked?.busy} onClick={() => ask(label, query)}>{label}</button>
        ))}
      </div>
      {asked?.busy && <p className="hint">Checking…</p>}
      {asked?.note && <p className="hint">{asked.note}</p>}
      {words && (
        <div className="today-check" role="status">
          {span.name === 'tonight'
            ? <p><strong>{words.verdict}</strong></p>
            : <p><strong>{asked.label}, {fmtWhen(span.from, now)}–{fmtWhen(span.to, now)}:</strong> {words.verdict}</p>}
          {words.lines.map((line) => <p key={line} className="today-why">{line}</p>)}
        </div>
      )}
    </details>
  );
}

/**
 * Today (a server from P5 on, GET /api/today): what covers now, the one thing to do with one sentence
 * of why and at most two alternatives, whether this is free time and until when, the next commitment,
 * and the open time left today. Nothing on it changes the plan except "Start my day". Offline it
 * shows the last answer and since when, without a countdown.
 */
export default function Today({ today, offline = false, onOpenTask, onStartDay, starting = false, children }) {
  const clock = useMinute();
  // Every time is said on the clock the server plans by (`zone`, a newer server; else this device's).
  setWhenZone(today.zone);
  // Offline the answer is as of when it was read; the countdown would pretend otherwise.
  const now = offline ? today.now : clock;
  // The task recommended, when it is the one planned now, is said once: as the recommendation.
  const action = today.next_action;
  const taskNow = action?.kind === 'task' ? action.task_id : null;
  const current = today.current?.kind === 'task' && today.current.id === taskNow ? null : describeCurrent(today.current, now);
  const alternatives = (today.next_action?.alternatives ?? []).slice(0, 2);
  const freedom = describeFreedom(today.freedom, now, { taskNow });
  // A countdown and what ends free time only while it ends today (or at bedtime).
  const counts = freeCountsDown(today.freedom, now);
  const ends = counts ? describeBoundary(today.freedom.because) : null;
  const left = !offline && counts ? timeLeft(today.freedom.until, now) : null;
  const unknowns = (today.unknowns ?? []).map(describeUnknown).filter(Boolean);
  const commitment = describeCommitment(today.next_commitment, now);
  const open = describeOpen(today.freedom);
  return (
    <section className="today" aria-label="Today">
      <header className="today-header">
        <h1>Today</h1>
        {offline && <span className="today-asof">as of {fmtWhen(today.now, today.now)}</span>}
        {onStartDay && <button className="btn primary" onClick={onStartDay} disabled={starting}>{starting ? 'Starting…' : 'Start my day'}</button>}
      </header>
      {current && <p className="today-now"><span className="today-label">Now</span> {current}</p>}
      <div className="today-next">
        <Action action={today.next_action} now={now} onOpenTask={onOpenTask} />
        {alternatives.length > 0 && (
          <ul className="today-alts">
            {alternatives.map((a) => <Action key={`${a.kind}${a.task_id ?? a.event_id ?? ''}`} action={a} now={now} onOpenTask={onOpenTask} small />)}
          </ul>
        )}
      </div>
      {freedom && (
        <div className={`today-free ${freedom.free ? 'free' : 'busy'}`}>
          {freedom.text}{left ? ` · ${left}` : ''}{ends ? ` — ${ends}` : ''}
          {today.status === 'estimated' && (
            <details className="today-estimate">
              <summary>Estimate</summary>
              {unknowns.length > 0
                ? <span>Flow is missing something: {unknowns.join('; ')}.</span>
                : <span>Flow is missing something it cannot name yet.</span>}
            </details>
          )}
        </div>
      )}
      {(today.freedom?.caution ?? []).map((c) => <p key={c.task_id} className="today-caution">⚠ {describeCaution(c, now)}</p>)}
      {commitment && <p className="today-commitment"><span className="today-label">Next</span> {commitment}</p>}
      {open && <p className="today-open">{open}</p>}
      <Deadlines today={today} now={now} offline={offline} />
      {!offline && <TakeOff now={now} />}
      {children}
    </section>
  );
}
