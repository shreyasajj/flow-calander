import { useEffect, useState } from 'react';
import {
  MIN, fmtTime, describeAction, describeCurrent, describeFreedom, describeBoundary, describeUnknown, describeCaution,
  describeCommitment, describeOpen, timeLeft,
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
    return <li className="today-alt">or: {line}{action.minutes ? ` · ${action.minutes} min` : ''}</li>;
  }
  return (
    <>
      <p className="today-action">{line}</p>
      {words.why && <p className="today-why">{words.why}</p>}
    </>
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
  // Offline the answer is as of when it was read; the countdown would pretend otherwise.
  const now = offline ? today.now : clock;
  const current = describeCurrent(today.current, now);
  const alternatives = (today.next_action?.alternatives ?? []).slice(0, 2);
  const freedom = describeFreedom(today.freedom, now);
  const ends = today.freedom?.free && today.freedom.until != null ? describeBoundary(today.freedom.because) : null;
  const left = !offline && today.freedom?.free && today.freedom.until != null ? timeLeft(today.freedom.until, now) : null;
  const unknowns = (today.unknowns ?? []).map(describeUnknown).filter(Boolean);
  const commitment = describeCommitment(today.next_commitment, now);
  const open = describeOpen(today.freedom);
  return (
    <section className="today" aria-label="Today">
      <header className="today-header">
        <h1>Today</h1>
        {offline && <span className="today-asof">as of {fmtTime(today.now)}</span>}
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
      {children}
    </section>
  );
}
