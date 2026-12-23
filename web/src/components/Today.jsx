import { useEffect, useState } from 'react';
import { get, patch, post } from '../api.js';
import Session, { ResumeLine } from './Session.jsx';
import { NudgeLine, InTheWay } from './Nudges.jsx';
import { Brief } from './Reach.jsx';
import Loops from './Loops.jsx';
import { platform } from '../platform.js';
import {
  MIN, fmtWhen, describeAction, describeCurrent, describeFreedom, describeBoundary, describeUnknown, describeCaution,
  describeCommitment, describeOpen, describeObligation, describeOverload, describeCheck, describeTaken, timeLeft, setWhenZone, freeCountsDown, describeWaiting, arrivedWords,
  describeUpkeep, fmtMinutes, navigateHref, describeSignalsStart,
} from '../utils.js';

const OFFLINE = 'Flow could not reach the server. Nothing was changed.';

/** The countdown and the "until" words follow the clock: once a minute, on this device only (no request). */
function useMinute() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), MIN);
    return () => clearInterval(id);
  }, []);
  return now;
}

/**
 * One recommendation: its line (a task opens its form) and its one sentence of why. With `onStart`
 * (a server with focus sessions, none running) a task has Start: the button of the view for the
 * recommendation (quiet while "Start my day" is offered), a quiet link for an alternative.
 */
function Action({ action, now, onOpenTask, onStart, quiet = false, small = false }) {
  const words = describeAction(action, now);
  if (!words) return null;
  const task = action.kind === 'task';
  const line = task
    ? <button type="button" className="link-btn" onClick={() => onOpenTask(action.task_id)}>{words.line}</button>
    : words.line;
  if (small) {
    // `minutes` is the time it could take before it must stop, not its length: said as "until".
    return (
      <li className="today-alt">
        or: {line}{action.until ? ` · until ${fmtWhen(action.until, now)}` : ''}
        {task && onStart && <> · <button type="button" className="link-btn" onClick={() => onStart(action.task_id)} aria-label={`Start ${action.title}`}>Start</button></>}
      </li>
    );
  }
  return (
    <>
      <p className="today-action">
        {line}
        {task && onStart && <> <button type="button" className={`btn${quiet ? '' : ' primary'} small`} onClick={() => onStart(action.task_id)} aria-label={`Start ${action.title}`}>Start</button></>}
      </p>
      {words.why && <p className="today-why">{words.why}</p>}
    </>
  );
}

/** The line under a row whose start what Flow learned made earlier: the short form, else the sentence; or null. */
const learnedLine = (learned) => [learned?.short, learned?.said].find((x) => typeof x === 'string' && x) ?? null;

/**
 * The dates owed, behind a fold: the first three from Today, all of them on asking (GET /obligations;
 * a server without it loses the button), and the overload sentence when there is one. A row whose
 * start Flow worked out with a learned margin (`margin_learned`, Phase 11) has its one sentence of why under it.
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
          {rows.map(([o, words]) => (
            <li key={o.id} className={`obligation ${o.state}`}>
              {words}
              {/* Phase 11: a start made earlier by what Flow learned says why, in the server's words, and nothing more:
                  its short form (review H2), or the whole sentence from a server before it. */}
              {learnedLine(o.margin_learned) && <p className="today-why">{learnedLine(o.margin_learned)}</p>}
            </li>
          ))}
        </ul>
      )}
      {!all && !offline && state !== 'missing' && (
        <button type="button" className="link-btn" onClick={loadAll} disabled={state === 'loading'}>All deadlines</button>
      )}
      {state === 'failed' && <p className="hint">Couldn't load the deadlines</p>}
    </details>
  );
}

/** Each question: its label, the check's query, and what taking it asks for (POST /freedom/take, from now). */
const CHECKS = [['The next hour', 'minutes=60', { minutes: 60 }], ['The next two hours', 'minutes=120', { minutes: 120 }], ['Tonight', 'span=tonight', { span: 'tonight' }]];

/**
 * "Could I take … off?" (GET /freedom/check): a question first. The answer says what would happen and
 * that nothing was changed or reserved. On a server that can hold the time (6a, `canTake`), a yes or a
 * yes-but has **Take it** and a no has **Take it anyway** (POST /freedom/take, with `force` only then):
 * the time becomes an event, "Time off", and what it cost is said; the undo line follows, as for any
 * change. A server without the check loses the fold; once tonight has ended, "Tonight" goes.
 */
function TakeOff({ now, canTake = false, onChanged }) {
  const [asked, setAsked] = useState(null); // { label, body, answer? | taken? | note?, busy? }
  const [missing, setMissing] = useState(false);
  const [tonightOver, setTonightOver] = useState(false);
  if (missing) return null;
  const refused = (label, e, what) => {
    if (e.status === 400 && e.fields?.span === 'over') {
      setTonightOver(true);
      return setAsked({ label, note: 'Tonight has already ended.' });
    }
    if (e.status === 400 && e.fields?.span === 'none') {
      setTonightOver(true);
      return setAsked({ label, note: 'Your hours today have no evening after work.' });
    }
    return setAsked({ label, note: `Couldn't ${what}: ${e.message}` });
  };
  const ask = async (label, query, body) => {
    setAsked({ label, body, busy: true });
    try {
      setAsked({ label, body, answer: await get(`/freedom/check?${query}`) });
    } catch (e) {
      if (e.status === 404) return setMissing(true);
      refused(label, e, 'check');
    }
  };
  const take = async (force) => {
    const { label, body } = asked;
    setAsked({ ...asked, busy: true });
    try {
      const reply = await post('/freedom/take', force ? { ...body, force: true } : body);
      // The plan may have changed since the check: a no is shown as the new answer, with nothing written.
      if (reply.ok === false) return setAsked({ label, body, answer: reply });
      setAsked({ label, body, taken: reply });
      if (!reply.already) onChanged();
    } catch (e) {
      refused(label, e, 'take it');
    }
  };
  const words = asked?.answer && describeCheck(asked.answer, now);
  const taken = asked?.taken && describeTaken(asked.taken, now);
  const span = asked?.answer?.span;
  return (
    <details className="today-more">
      <summary>Could I take time off?</summary>
      <div className="inline-row">
        {CHECKS.filter(([label]) => !(tonightOver && label === 'Tonight')).map(([label, query, body]) => (
          <button key={label} type="button" className="btn" disabled={asked?.busy} onClick={() => ask(label, query, body)}>{label}</button>
        ))}
      </div>
      {asked?.busy && <p className="hint">{asked.answer ? 'Taking it…' : 'Checking…'}</p>}
      {asked?.note && <p className="hint">{asked.note}</p>}
      {words && (
        <div className="today-check" role="status">
          {span.name === 'tonight'
            ? <p><strong>{words.verdict}</strong></p>
            : <p><strong>{asked.label}, {fmtWhen(span.from, now)}–{fmtWhen(span.to, now)}:</strong> {words.verdict}</p>}
          {words.lines.map((line) => <p key={line} className="today-why">{line}</p>)}
          {canTake && !asked.busy && (asked.answer.verdict === 'no'
            ? <button type="button" className="link-btn" onClick={() => take(true)}>Take it anyway</button>
            : <button type="button" className="btn" onClick={() => take(false)}>Take it</button>)}
        </div>
      )}
      {taken && (
        <div className="today-check" role="status">
          <p><strong>{taken.verdict}</strong></p>
          {taken.lines.map((line) => <p key={line} className="today-why">{line}</p>)}
        </div>
      )}
    </details>
  );
}

/** How many items past their longest gap are named on Today; the rest are counted (review M4). */
const PAST_NAMED = 2;

/** One thing kept up at home, as a tick: its name and minutes. Ticked, it is done (POST /upkeep/:id/done). */
function Tick({ item, disabled, onDone }) {
  return (
    <label className="home-tick">
      <input type="checkbox" checked={false} disabled={disabled} onChange={() => onDone(item.id)} />
      {`${item.name} · ${fmtMinutes(item.minutes)}`}
    </label>
  );
}

/** The ids of what is due at home in a reading: today's few and what is past its longest gap. */
const homeIds = (upkeep) => [...(upkeep?.session ?? []), ...(upkeep?.past ?? [])].map((x) => x.id);

/**
 * What is due at home today (a server from Phase 10 on, `can.upkeep`), under the next action: one line,
 * "At home", a tick for each of today's few and their minutes; beside it, plainly, what is past its
 * longest gap (two named, then "and N more"). Nothing due and something done: "At home: done for today."; nothing at all: no line. A
 * tick shows the server's reading at once. The page remembers what it ticked until it sees a reading
 * without any of it: a reading that still holds one was read before that tick (two ticks close
 * together, the first reading answered late), and the newest reply stays shown (Phase 11, E2). An undo
 * (`undone`, the page's count of undos, moves) forgets them first, so what it gives back is shown at
 * once; the undo line offers a tick back. Offline the ticks are off, with no line about it (review L10).
 */
function HomeLine({ upkeep, offline, onChanged, undone }) {
  // { ids: ticked here since a reading without them was seen, upkeep: the newest reply, undone: the count it was ticked under }
  const [ticked, setTicked] = useState(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const older = ticked !== null && ticked.undone === undone && homeIds(upkeep).some((id) => ticked.ids.includes(id));
  // A reading without any of them, or an undo since: they are forgotten (state set while rendering, React's way to follow a prop).
  if (ticked !== null && !older) setTicked(null);
  const shown = older ? ticked.upkeep : upkeep;
  const words = describeUpkeep(shown);
  if (!words) return null;
  if (words.done) return <p className="today-home">At home: done for today.</p>;
  const done = async (id) => {
    setBusy(true);
    setNote(null);
    try {
      const reply = await post(`/upkeep/${id}/done`, {});
      setTicked((was) => ({ ids: [...(was?.undone === undone ? was.ids : []), id], upkeep: reply.today, undone }));
      onChanged?.();
    } catch (e) {
      setNote(e instanceof TypeError ? OFFLINE : `Couldn't mark it done: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };
  const tick = (item) => <Tick key={item.id} item={item} disabled={offline || busy} onDone={done} />;
  return (
    <>
      {words.session.length > 0 && (
        <div className="today-home" role="group" aria-label="At home">
          <span className="today-label">At home</span> {words.session.map(tick)} <span className="hint">· {fmtMinutes(words.minutes)}</span>
        </div>
      )}
      {words.past.length > 0 && (
        <div className="today-home" role="group" aria-label="Past its longest gap">
          <span className="hint">Past its longest gap:</span> {words.past.slice(0, PAST_NAMED).map(tick)}
          {words.past.length > PAST_NAMED && <span className="hint"> and {words.past.length - PAST_NAMED} more</span>}
        </div>
      )}
      {note && <p className="hint" role="status">{note}</p>}
    </>
  );
}

/**
 * The quiet line of a day two devices started (a server from 12b on): "Day started at 7:42 AM, from two
 * signals", in the place the start button had, with **Undo** while the server says the start can be
 * taken back (`start.undo`, the journal line). Undo posts that line's undo and `onUndone` reads the day
 * again, so the button comes back. No badge, no banner, no sound. Offline: the line alone.
 */
function SignalsStart({ start, now, offline, onUndone }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const undo = async () => {
    setBusy(true);
    setNote(null);
    try {
      await post(`/journal/${encodeURIComponent(start.undo)}/undo`);
      onUndone?.();
    } catch (e) {
      setNote(e instanceof TypeError ? OFFLINE : `Couldn't take it back: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <p className="today-started">
      <span role="status">{describeSignalsStart(start.at, now)}</span>
      {start.undo && !offline && <> · <button type="button" className="link-btn" onClick={undo} disabled={busy}>Undo</button></>}
      {note && <span className="hint"> {note}</span>}
    </p>
  );
}

/**
 * Today (a server from P5 on, GET /api/today): what covers now, the one thing to do with one sentence
 * of why and at most two alternatives, whether this is free time and until when, the next commitment,
 * and the open time left today. Nothing on it changes the plan except "Start my day", "Plan the rest
 * of today again" and "Take it" (6a), and from 6b (`canFocus`) Start and the session's buttons, whose
 * replies go to `onFocusChanged` (null: read Today again), and from 7a (`canNudges`) the answers to
 * what Flow said (`onNudgeAnswered`) and quiet (`onQuiet`), and from 7b (`canBrief`) the day in brief
 * on asking, and from 8a (`canProjects`) where work was left, under the next action and in the session,
 * with one optional line after a session ends (`focusNote`: asked for, it takes the focus), and from 8b (`canLoops`)
 * "Am I forgetting anything?" beside the brief (`loopsAsked`: Flow was opened to ask it), and from Phase 10 what is due at
 * home with a tick each (`canUpkeep`; `undone`, the page's count of undos, lets a tick taken back show at once) and a tired day said with one tap, "Something easier" under a task recommended (`canEnergy`), and from
 * Phase 11 the last seven days at the foot of the opened brief (`canWeek`; `weekAsked`: Flow was opened to ask it), and from Phase 12a (`canPlaces`)
 * the next commitment's way "as last time", **Add the way there** while its place has no number (`onOpenEvent` opens its
 * travel), and **Navigate** where the host can hand a place to a maps app (`platform.navigate`), and from Phase 12b (`signalStart`, given
 * only on a server with `can.signals` on a day two devices started) one quiet line with Undo (`onStartUndone` reads the day again).
 * Offline it shows the last answer and since when, without a countdown and without buttons.
 */
export default function Today({
  today, offline = false, onOpenTask, onStartDay, starting = false, onReset, resetting = false, resetNote = null, canTake = false, onChanged, children,
  canFocus = false, onFocusChanged, canNudges = false, onNudgeAnswered, onOpenNudges, onQuiet, taskMap, canBrief = false, canProjects = false, focusNote = false,
  canLoops = false, loopsAsked = 0, onLoopsRead, onOpenProject, canUpkeep = false, canEnergy = false, undone = 0, canWeek = false, weekAsked = 0, onWeekRead,
  canPlaces = false, onOpenEvent, signalStart = null, onStartUndone,
}) {
  const [startNote, setStartNote] = useState(null);
  const [energyNote, setEnergyNote] = useState(null);
  const [hereNote, setHereNote] = useState(null);
  const clock = useMinute();
  // Every time is said on the clock the server plans by (`zone`, a newer server; else this device's).
  setWhenZone(today.zone);
  // Offline the answer is as of when it was read; the countdown would pretend otherwise.
  const now = offline ? today.now : clock;
  // The task recommended, when it is the one planned now, is said once: as the recommendation.
  const action = today.next_action;
  const taskNow = action?.kind === 'task' ? action.task_id : null;
  // A focus session (a server from 6b on): its line is what covers now, and its task is not said again.
  const session = canFocus ? today.session ?? null : null;
  const sessionTask = session ? session.task_id : null;
  const current = session || (today.current?.kind === 'task' && today.current.id === taskNow) ? null : describeCurrent(today.current, now);
  // While a session runs, its line and buttons are the view: no alternatives to weigh.
  const alternatives = session ? [] : (today.next_action?.alternatives ?? []).slice(0, 2);
  const start = canFocus && !session && !offline ? async (taskId) => {
    setStartNote(null);
    try {
      onFocusChanged(await post('/focus/start', { task_id: taskId }));
    } catch (e) {
      setStartNote(e instanceof TypeError ? 'Flow could not reach the server. Nothing was changed.' : `Couldn't start it: ${e.message}`);
      onFocusChanged(null);
    }
  } : undefined;
  const freedom = describeFreedom(today.freedom, now, { taskNow });
  // A countdown and what ends free time only while it ends today (or at bedtime).
  const counts = freeCountsDown(today.freedom, now);
  const ends = counts ? describeBoundary(today.freedom.because) : null;
  const left = !offline && counts ? timeLeft(today.freedom.until, now) : null;
  const unknowns = (today.unknowns ?? []).map(describeUnknown).filter(Boolean);
  const commitment = describeCommitment(today.next_commitment, now, { places: canPlaces });
  // 12a: at most one link, only on the next commitment, only while its place has no number; Navigate where it has a place.
  const nextEvent = canPlaces ? today.next_commitment : null;
  const addWay = nextEvent?.way_unknown === true && !offline && onOpenEvent;
  const navigate = nextEvent?.location && platform.navigate ? navigateHref(nextEvent.location) : null;
  const open = describeOpen(today.freedom);
  const waits = (!session || taskNow !== sessionTask) ? describeWaiting(action?.waiting, { now, deadline: taskMap?.[taskNow]?.deadline_ts }) : null;
  // It's here (8b): what the recommended task waits on arrived; the reply says what it waits on still, if anything.
  const here = waits && action.waiting.on && !action.waiting.circular && !offline ? async () => {
    setHereNote(null);
    try {
      const reply = await patch(`/tasks/${taskNow}`, { waiting_on: null });
      setHereNote(arrivedWords(action.title, action.waiting.on, reply?.task));
      onChanged?.();
    } catch (e) {
      setHereNote(e instanceof TypeError ? 'Flow could not reach the server. Nothing was changed.' : `Couldn't update it: ${e.message}`);
    }
  } : undefined;
  // A tired day (Phase 10, `can.energy`): said or ended with one tap; Today is read again. Over at
  // its `until` (the rollover) on the page's own minute, with no new read of Today (review probe).
  const low = canEnergy && today.energy?.low === true && !(today.energy.until && now >= today.energy.until);
  const setEnergy = canEnergy && !offline ? async (level) => {
    setEnergyNote(null);
    try {
      await post('/day/energy', { level });
      onChanged?.();
    } catch (e) {
      setEnergyNote(e instanceof TypeError ? OFFLINE : `Couldn't change it: ${e.message}`);
    }
  } : undefined;
  return (
    <section className="today" aria-label="Today">
      <header className="today-header">
        <h1>Today</h1>
        {offline && <span className="today-asof">as of {fmtWhen(today.now, today.now)}</span>}
        {/* One slot, two names: a day that can be started offers that; once started (or with day shape
            off) a quiet link plans the rest of today again (a server from 6a on). */}
        {onStartDay && <button className="btn primary" onClick={onStartDay} disabled={starting}>{starting ? 'Starting…' : 'Start my day'}</button>}
        {/* 12b: a day two devices started says so, quietly, where the button was. */}
        {!onStartDay && signalStart && <SignalsStart start={signalStart} now={now} offline={offline} onUndone={onStartUndone} />}
        {!onStartDay && onReset && !resetNote && (
          <button type="button" className="link-btn today-reset" onClick={onReset} disabled={resetting}>{resetting ? 'Planning again…' : 'Plan the rest of today again'}</button>
        )}
      </header>
      {resetNote && (
        <div className="today-reset-said" role="status">
          {resetNote.said && <p>{resetNote.said}</p>}
          {resetNote.cautions.map((c) => <p key={c} className="today-caution">⚠ {c}</p>)}
        </div>
      )}
      {/* From 7a: the one thing Flow said that waits for an answer, above what covers now. */}
      {canNudges && (
        <NudgeLine
          coaching={today.coaching} offline={offline} now={now} onAnswered={onNudgeAnswered} onOpenList={onOpenNudges} onQuiet={onQuiet}
          onGone={onChanged} onOpenTask={onOpenTask} taskMap={taskMap}
        />
      )}
      {current && <p className="today-now"><span className="today-label">Now</span> {current}</p>}
      {canFocus && (
        <Session
          session={session} ended={today.session_ended ?? null} now={now} asOf={today.now} onChanged={onFocusChanged} readOnly={offline}
          canProjects={canProjects} focusNote={focusNote}
        />
      )}
      {low && (
        <p className="today-easy">
          Taking it easy today
          {setEnergy && <> <button type="button" className="link-btn" onClick={() => setEnergy('normal')}>Back to normal</button></>}
        </p>
      )}
      {energyNote && <p className="hint" role="status">{energyNote}</p>}
      <div className="today-next">
        {(!session || taskNow !== sessionTask) && <Action action={today.next_action} now={now} onOpenTask={onOpenTask} onStart={start} quiet={Boolean(onStartDay)} />}
        {/* From 8a (`canProjects`): where the next action's task was left, folded, under it. */}
        {canProjects && (!session || taskNow !== sessionTask) && <ResumeLine resume={today.next_action?.resume} now={now} />}
        {/* A tired day, said where the work is (review Decision 5): under a task recommended, while the day is not low. */}
        {setEnergy && !low && taskNow && (!session || taskNow !== sessionTask) && (
          <p><button type="button" className="link-btn" onClick={() => setEnergy('low')}>Something easier</button></p>
        )}
        {/* From 8b: the recommended task waits (it has a date, or its session is open): said under it. */}
        {waits && (
          <p className="hint waiting-hint">
            {waits}
            {here && <> <button type="button" className="btn small" onClick={here}>It's here</button></>}
          </p>
        )}
        {hereNote && <p className="hint" role="status">{hereNote}</p>}
        {startNote && <p className="hint">{startNote}</p>}
        {alternatives.length > 0 && (
          <ul className="today-alts">
            {alternatives.map((a) => <Action key={`${a.kind}${a.task_id ?? a.event_id ?? ''}`} action={a} now={now} onOpenTask={onOpenTask} onStart={start} small />)}
          </ul>
        )}
      </div>
      {canUpkeep && <HomeLine upkeep={today.upkeep ?? null} offline={offline} onChanged={onChanged} undone={undone} />}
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
      {/* From 7a a date that does not fit says, on asking, what is in the way (the plan's own issue). */}
      {(today.freedom?.caution ?? []).map((c) => (
        <div key={c.task_id} className="today-caution">
          ⚠ {describeCaution(c, now)}
          {canNudges && !offline && <> <InTheWay taskId={c.task_id} taskMap={taskMap} onOpenTask={onOpenTask} onGone={onChanged} /></>}
        </div>
      ))}
      {commitment && (
        <p className="today-commitment">
          <span className="today-label">Next</span> <span>{commitment}</span>
          {addWay && <> · <button type="button" className="link-btn" onClick={() => onOpenEvent(nextEvent.id)}>Add the way there</button></>}
          {navigate && <> · <a className="link-btn" href={navigate}>Navigate</a></>}
        </p>
      )}
      {open && <p className="today-open">{open}</p>}
      {/* From 7b the day in brief (or in review), on asking: an answer, never an alert. */}
      {canBrief && !offline && (
        <Brief now={now} day={today.day ?? null} canWeek={canWeek} weekAsked={weekAsked} onWeekRead={onWeekRead} onOpenTask={onOpenTask} onOpenProject={onOpenProject} onChanged={onChanged} />
      )}
      {/* From 8b, beside the brief: "Am I forgetting anything?", read only when asked. */}
      {canLoops && !offline && <Loops now={now} asked={loopsAsked} onRead={onLoopsRead} seen={today.now} onOpenTask={onOpenTask} onOpenProject={onOpenProject} />}
      <Deadlines today={today} now={now} offline={offline} />
      {!offline && <TakeOff now={now} canTake={canTake} onChanged={onChanged} />}
      {children}
    </section>
  );
}
