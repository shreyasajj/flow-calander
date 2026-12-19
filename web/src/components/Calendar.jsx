import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { get, put, del } from '../api.js';
import {
  startOfWeek, addDays, fmtTime, MIN, DAY, fmtDuration, describeIssues, localDay, streaksOf, describeShape, isTentative, clockOf, textOn } from '../utils.js';

const HOUR_PX = 48;

function visibleDayCount() {
  const w = window.innerWidth;
  if (w < 640) return 1;
  if (w < 1000) return 3;
  return 7;
}

function startOfDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function layoutDay(items) {
  const sorted = [...items].sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  let cluster = [];
  let clusterEnd = -Infinity;
  const flush = () => {
    if (!cluster.length) return;
    const colEnds = [];
    const placed = cluster.map((it) => {
      let col = colEnds.findIndex((end) => end <= it.start);
      if (col === -1) { col = colEnds.length; colEnds.push(0); }
      colEnds[col] = it.end;
      return { ...it, col };
    });
    for (const p of placed) out.push({ ...p, ncols: colEnds.length });
    cluster = [];
  };
  for (const it of sorted) {
    if (it.start >= clusterEnd) { flush(); clusterEnd = it.end; }
    else clusterEnd = Math.max(clusterEnd, it.end);
    cluster.push(it);
  }
  flush();
  return out;
}

const longDate = (ts) => {
  const d = new Date(ts);
  return `${d.toLocaleDateString([], { weekday: 'long' })} ${d.getDate()} ${d.toLocaleDateString([], { month: 'long' })}`;
};
/** "a day off", "an office day": a day type's name inside a sentence. */
const aDayType = (name) => `${/^[aeiou]/i.test(name) ? 'an' : 'a'} ${name.toLowerCase()}`;

/**
 * The menu of one day's header (a server from P4 on): the day types, the current one marked, and
 * "Back to usual" when the day has its own. A choice asks the server and hands its reply on; the
 * type the day already has asks nothing.
 */
function DayTypeMenu({ entry, label, trigger, loadDayTypes, onClose, onDayChanged, notify }) {
  const [types, setTypes] = useState(null); // null while loading
  const [failed, setFailed] = useState(false);
  const menu = useRef(null);
  useEffect(() => {
    let live = true;
    loadDayTypes().then((list) => live && setTypes(list), () => live && setFailed(true));
    return () => { live = false; };
  }, [loadDayTypes]);
  useEffect(() => {
    (menu.current.querySelector('[aria-checked="true"]') ?? menu.current.querySelector('button'))?.focus();
  }, [types]);
  const weekday = new Date(entry.from).toLocaleDateString([], { weekday: 'long' });
  const choose = async (id) => {
    onClose();
    // The type the day already has: nothing to change.
    if (id === entry.profile.id) return;
    try {
      const reply = await put(`/day/${entry.day}/profile`, { day_profile_id: id });
      onDayChanged(reply);
      const name = types?.find((t) => t.id === id)?.name;
      notify(id ? `${weekday} is now ${aDayType(name)} — plan updated` : `${weekday} is back to usual — plan updated`);
    } catch (e) {
      notify(`Couldn't change the day: ${e.message}`);
    }
  };
  // Extra hours (P5), taken from an option: removing them gives their work back to the plan.
  const removeExtra = async (w) => {
    onClose();
    try {
      onDayChanged(await del(`/day/${entry.day}/windows/${w.id}`));
      notify(`${weekday}'s extra hours are removed — plan updated`);
    } catch (e) {
      notify(`Couldn't remove the extra hours: ${e.message}`);
    }
  };
  // A menu's keys: the arrows walk its items (round from the last to the first), Home and End go to
  // either end, Escape closes it and gives focus back to the day.
  const keys = (e) => {
    if (e.key === 'Escape') {
      onClose();
      trigger.current?.focus();
      return;
    }
    const items = [...menu.current.querySelectorAll('[role^="menuitem"]')];
    const at = items.indexOf(document.activeElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[e.key];
    if (to === undefined || items.length === 0) return;
    e.preventDefault();
    items[(to + items.length) % items.length].focus();
  };
  return (
    <div className="day-type-menu" role="menu" aria-label={label} ref={menu} onKeyDown={keys}>
      {failed && <div className="hint">Couldn't load the day types</div>}
      {types?.map((t) => (
        <button key={t.id} type="button" role="menuitemradio" aria-checked={t.id === entry.profile.id} onClick={() => choose(t.id)}>
          {t.name}
        </button>
      ))}
      {entry.override && <button type="button" role="menuitem" onClick={() => choose(null)}>Back to usual</button>}
      {(entry.extra_windows ?? []).map((w) => (
        <div key={w.id} className="extra-hours">
          <span>Extra hours {clockOf(w.start_minute)}–{clockOf(w.end_minute)}</span>
          <button type="button" role="menuitem" aria-label={`Remove the extra hours ${clockOf(w.start_minute)}–${clockOf(w.end_minute)}`} onClick={() => removeExtra(w)}>Remove</button>
        </div>
      ))}
    </div>
  );
}

/** One day's header: as before, and on a day the server describes, its day type and (today and later) its menu. */
function DayHeader({ dayStart, today, entry, past, open, onOpen, onClose, loadDayTypes, onDayChanged, notify }) {
  const trigger = useRef(null);
  const date = new Date(dayStart);
  const face = (
    <>
      <span className="dow">{date.toLocaleDateString([], { weekday: 'short' })}</span>
      <span className="dom">{date.getDate()}</span>
      {entry && entry.profile.id !== 'usual' && <span className="day-type">{entry.profile.name}</span>}
    </>
  );
  const label = `Day type for ${longDate(dayStart)}`;
  return (
    <div className={`cal-day-header ${today ? 'today' : ''}`}>
      {entry && !past ? (
        <button
          type="button"
          ref={trigger}
          className="day-type-btn"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`${label}: ${entry.profile.name}`}
          onClick={open ? onClose : onOpen}
        >
          {face}
        </button>
      ) : face}
      {open && (
        <DayTypeMenu entry={entry} label={label} trigger={trigger} loadDayTypes={loadDayTypes} onClose={onClose} onDayChanged={onDayChanged} notify={notify} />
      )}
    </div>
  );
}

/** Where something from `start` to `end` sits in a day's column. */
const place = ({ start, end }, dayStart) => ({ top: ((start - dayStart) / (60 * MIN)) * HOUR_PX, height: ((end - start) / (60 * MIN)) * HOUR_PX });

function NowLine({ dayStart }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60 * 1000);
    return () => clearInterval(id);
  }, []);
  if (now < dayStart || now >= dayStart + DAY) return null;
  const top = ((now - dayStart) / (60 * MIN)) * HOUR_PX;
  return <div className="now-line" style={{ top }} />;
}

export default function Calendar({
  events, blocks, health, issues, taskMap, projectMap,
  onEditTask, onEditEvent, onCreateEvent, onTogglePin, firmUntil = null,
  dayInfo = null, onStartDay, starting = false, onDayChanged, notify, shape = [], session = null,
}) {
  // With day shape on, working hours are tinted and the blocks of one session are drawn joined.
  const shaped = Boolean(dayInfo?.shape.on);
  // A server from P4 on describes the days of the full load (dayInfo: this week and the next); an
  // older one does not (null). Days shown outside them are read once per range (`more`, by date)
  // and kept until the next full load (a new dayInfo) drops them.
  const [more, setMore] = useState({ of: dayInfo, byDate: {} });
  const asked = useRef({ of: dayInfo, ranges: new Set() });
  const dayByDate = useMemo(() => ({
    ...(more.of === dayInfo ? more.byDate : {}),
    ...Object.fromEntries((dayInfo?.days ?? []).map((d) => [d.day, d])),
  }), [dayInfo, more]);
  const [menuDay, setMenuDay] = useState(null); // the day whose type menu is open
  // The day types are the same for every day: loaded when a menu is first opened, again after a failure.
  const dayTypes = useRef(null);
  const loadDayTypes = useCallback(() => {
    dayTypes.current ??= get('/day-profiles').then((model) => model.profiles, (e) => {
      dayTypes.current = null;
      throw e;
    });
    return dayTypes.current;
  }, []);
  // A pinned block that an event now covers (a server from P3 on): flagged, with the reason.
  const conflictByBlock = useMemo(() => Object.fromEntries(describeIssues(issues, taskMap)
    .filter((d) => d.issue.kind === 'locked_conflict')
    .map((d) => [d.issue.block_id, d.headline])), [issues, taskMap]);
  const [dayCount, setDayCount] = useState(visibleDayCount);
  const [anchor, setAnchor] = useState(() =>
    visibleDayCount() === 7 ? startOfWeek(Date.now()) : startOfDay(Date.now()));
  const scrollRef = useRef(null);

  useEffect(() => {
    const onResize = () => {
      const n = visibleDayCount();
      setDayCount((prev) => {
        if (prev !== n) setAnchor(n === 7 ? startOfWeek(Date.now()) : startOfDay(Date.now()));
        return n;
      });
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    scrollRef.current.scrollTop = 7 * HOUR_PX; // the scroll area always renders
  }, []);

  const days = useMemo(() => Array.from({ length: dayCount }, (_, i) => addDays(anchor, i)), [anchor, dayCount]);

  // The days shown that the full load did not cover: read once for this range. A failure leaves
  // them without a day type, as an older server does.
  useEffect(() => {
    if (!dayInfo) return;
    const shown = days.map(localDay);
    if (shown.every((d) => dayByDate[d])) return;
    if (asked.current.of !== dayInfo) asked.current = { of: dayInfo, ranges: new Set() };
    const range = `${shown[0]} ${shown.length}`;
    if (asked.current.ranges.has(range)) return;
    asked.current.ranges.add(range);
    get(`/day?day=${shown[0]}&count=${shown.length}`).then((reply) => {
      const entries = Object.fromEntries((reply?.days ?? []).map((d) => [d.day, d]));
      setMore((prev) => ({ of: dayInfo, byDate: { ...(prev.of === dayInfo ? prev.byDate : {}), ...entries } }));
    }, () => {});
  }, [days, dayInfo, dayByDate]);
  const rangeEnd = addDays(anchor, dayCount);
  const columns = { gridTemplateColumns: `48px repeat(${dayCount}, 1fr)` };

  const { timedByDay, allDayByDay, shapeByDay, availByDay } = useMemo(() => {
    const items = [];
    const allDay = events.filter((e) => e.all_day);
    for (const e of events) {
      if (!e.all_day && e.end_ts > anchor && e.start_ts < rangeEnd) {
        items.push({ kind: 'event', id: e.id, start: e.start_ts, end: e.end_ts, data: e });
      }
    }
    for (const b of blocks) {
      if (b.end_ts > anchor && b.start_ts < rangeEnd) {
        const task = taskMap[b.task_id];
        if (task) items.push({ kind: 'block', id: b.id, start: b.start_ts, end: b.end_ts, data: b, task });
      }
    }
    const eventTitle = Object.fromEntries(events.map((e) => [e.id, e.title]));
    const shapeItems = shape.flatMap((row) => {
      const words = describeShape(row, row.event_id ? eventTitle[row.event_id] : taskMap[row.task_id]?.title);
      return words ? [{ start: row.start_ts, end: row.end_ts, words, relaxed: Boolean(row.relaxed) }] : [];
    });
    const availability = !shaped ? [] : Object.values(dayByDate).flatMap((d) => [
      ...d.windows.filter((w) => w.area === 'work' || w.discretionary)
        .map((w) => ({ start: w.start_ts, end: w.end_ts, kind: w.discretionary ? 'discretionary' : 'work' })),
      ...d.busy.filter((b) => b.type === 'sleep').map((b) => ({ start: b.start_ts, end: b.end_ts, kind: 'sleep' })),
    ]);
    // Each item that overlaps a day, cut to it.
    const clip = (list, dayStart) => list
      .filter((it) => it.end > dayStart && it.start < dayStart + DAY)
      .map((it) => ({ ...it, start: Math.max(it.start, dayStart), end: Math.min(it.end, dayStart + DAY) }));
    return {
      // What is not work (breaks, switching, travel) is drawn behind, in no column, never as a task.
      shapeByDay: days.map((dayStart) => clip(shapeItems, dayStart)),
      // Working hours, discretionary time and the night, from the days the server describes.
      availByDay: days.map((dayStart) => clip(availability, dayStart)),
      timedByDay: days.map((dayStart) => {
        const dayEnd = dayStart + DAY;
        const inDay = items
          .filter((it) => it.end > dayStart && it.start < dayEnd)
          .map((it) => ({ ...it, start: Math.max(it.start, dayStart), end: Math.min(it.end, dayEnd) }));
        return layoutDay(inDay);
      }),
      allDayByDay: days.map((dayStart) =>
        allDay.filter((e) => e.end_ts > dayStart && e.start_ts < dayStart + DAY)),
    };
  }, [events, blocks, taskMap, days, anchor, rangeEnd, shape, shaped, dayByDate]);
  // Blocks of one session (gaps under 15 minutes), drawn as one: id → the classes of its place in it.
  const joined = useMemo(() => {
    const out = {};
    if (!shaped) return out;
    for (const streak of streaksOf(blocks.filter((b) => taskMap[b.task_id]))) {
      if (streak.length < 2) continue;
      streak.forEach((b, i) => { out[b.id] = `joined${i === 0 ? ' joined-first' : i === streak.length - 1 ? ' joined-last' : ''}`; });
    }
    return out;
  }, [blocks, taskMap, shaped]);

  const hasAllDay = allDayByDay.some((list) => list.length > 0);
  const monthLabel = new Date(anchor).toLocaleDateString([], { month: 'long', year: 'numeric' });
  const todayTs = startOfDay(Date.now());

  const goToday = () => setAnchor(dayCount === 7 ? startOfWeek(Date.now()) : todayTs);
  const move = (dir) => setAnchor(addDays(anchor, dir * dayCount));

  const handleColumnClick = (e, dayStart) => {
    if (e.target !== e.currentTarget) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const minutes = Math.round(((e.clientY - rect.top) / HOUR_PX) * 60 / 30) * 30;
    onCreateEvent(dayStart + minutes * MIN);
  };

  return (
    <div className="calendar">
      <header className="cal-header">
        <h1>{monthLabel}</h1>
        <div className="cal-nav">
          {onStartDay && (
            <button className="btn primary" onClick={onStartDay} disabled={starting}>{starting ? 'Starting…' : 'Start my day'}</button>
          )}
          <button className="btn" aria-label="Earlier" onClick={() => move(-1)}>‹</button>
          <button className="btn" onClick={goToday}>Today</button>
          <button className="btn" aria-label="Later" onClick={() => move(1)}>›</button>
        </div>
      </header>

      <div className="cal-day-headers" style={columns}>
        <div />
        {days.map((d) => {
          const day = localDay(d);
          return (
            <DayHeader
              key={d}
              dayStart={d}
              today={d === todayTs}
              entry={dayByDate[day]}
              past={day < dayInfo?.today}
              open={menuDay === day}
              onOpen={() => setMenuDay(day)}
              onClose={() => setMenuDay(null)}
              loadDayTypes={loadDayTypes}
              onDayChanged={onDayChanged}
              notify={notify}
            />
          );
        })}
      </div>

      {hasAllDay && (
        <div className="allday-row" style={columns}>
          <div className="allday-label">all-day</div>
          {allDayByDay.map((list, i) => (
            <div key={days[i]} className="allday-cell">
              {list.map((e) => (
                <button key={e.id} className="allday-chip" onClick={() => onEditEvent(e)} title={e.title}>
                  {e.title}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}

      <div className="cal-scroll" ref={scrollRef}>
        <div className="cal-grid" style={columns}>
          <div className="cal-gutter">
            {Array.from({ length: 24 }, (_, h) => (
              <div key={h} className="hour-label" style={{ top: h * HOUR_PX }}>
                {h === 0 ? '' : new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' })}
              </div>
            ))}
          </div>
          {days.map((dayStart, i) => (
            <div
              key={dayStart}
              className="cal-col"
              style={{ height: 24 * HOUR_PX }}
              onClick={(e) => handleColumnClick(e, dayStart)}
            >
              {Array.from({ length: 24 }, (_, h) => (
                <div key={h} className="hour-line" style={{ top: h * HOUR_PX }} />
              ))}
              {availByDay[i].map((it) => (
                <div key={`${it.kind}${it.start}`} className={`avail ${it.kind}`} aria-hidden="true" style={place(it, dayStart)} />
              ))}
              {shapeByDay[i].map((it) => (
                <div
                  key={`${it.words.kind}${it.start}`}
                  className={`shape-item ${it.words.kind} ${it.relaxed ? 'relaxed' : ''}`}
                  role="img"
                  aria-label={it.words.label}
                  title={it.words.label}
                  style={place(it, dayStart)}
                >
                  {it.words.text}
                </div>
              ))}
              <NowLine dayStart={dayStart} />
              {timedByDay[i].map((it) => {
                const top = ((it.start - dayStart) / (60 * MIN)) * HOUR_PX;
                const height = Math.max(14, ((it.end - it.start) / (60 * MIN)) * HOUR_PX - 2);
                const width = 100 / it.ncols;
                const style = { top, height, left: `${it.col * width}%`, width: `calc(${width}% - 4px)` };
                if (it.kind === 'event') {
                  // Travel time a server from P4 on keeps around it; from 12a its way, which may be its place's.
                  const way = it.data.way;
                  const travel = [[way?.before_minutes ?? it.data.travel_before_minutes, 'before'], [way?.after_minutes ?? it.data.travel_after_minutes, 'after']]
                    .filter(([m]) => m > 0).map(([m, when]) => ` · +${m} min ${when}`).join('');
                  const asLastTime = travel && way?.from === 'place' ? ' (as last time)' : '';
                  return (
                    <button
                      type="button"
                      key={it.id}
                      className={`cal-item event ${it.data.conflict ? 'at-risk' : ''}`}
                      style={{ ...style, background: it.data.color, color: textOn(it.data.color) }}
                      onClick={() => onEditEvent(it.data)}
                      title={`${it.data.title}${travel}${asLastTime}${it.data.conflict ? ' — no free time that day, overlaps another event' : ''}`}
                    >
                      <span className="item-title">
                        {it.data.conflict ? '⚠ ' : ''}{it.data.source_id ? '⇅ ' : ''}{it.data.series_id ? '↻ ' : ''}{it.data.title}
                      </span>
                      {height > 30 && <span className="item-time">{fmtTime(it.start)} – {fmtTime(it.end)}</span>}
                    </button>
                  );
                }
                const project = it.task.project_id ? projectMap[it.task.project_id] : null;
                const color = project?.color || '#6c5ce7';
                const conflict = conflictByBlock[it.id];
                const atRisk = health[it.task.id]?.missesDeadline || Boolean(conflict);
                // A block from a server that can pin (P3 on) has `locked`; an older one has no pin.
                const pinnable = it.data.locked !== undefined;
                const pinned = Boolean(it.data.locked);
                // The block a focus session holds (6b: it ends at the session's until) is running, never tentative.
                const running = Boolean(session?.until) && session.task_id === it.task.id && it.data.end_ts === session.until;
                // Past the next two hours, not pinned and without a hard date, it may still move (P5).
                const tentative = !running && isTentative(it.data, it.task, firmUntil);
                const note = conflict || (atRisk ? 'misses deadline' : running ? `running until ${fmtTime(session.until)}` : pinned ? 'pinned' : tentative ? 'may still move' : '');
                return (
                  <div
                    key={it.id}
                    className={`cal-item block ${atRisk ? 'at-risk' : ''} ${pinned ? 'pinned' : ''} ${tentative ? 'tentative' : ''} ${running ? 'running' : ''} ${joined[it.id] ?? ''}`}
                    style={{ ...style, borderLeftColor: color, background: `${color}2e` }}
                    title={`${it.task.title} (${fmtDuration(it.task.duration_minutes)})${note ? ` — ${note}` : ''}`}
                  >
                    {pinnable && (
                      <button
                        type="button"
                        className="pin-btn"
                        aria-pressed={pinned}
                        aria-label={pinned ? 'Let Flow move it' : 'Keep here'}
                        title={pinned ? 'Let Flow move it' : 'Keep here'}
                        onClick={(e) => { e.stopPropagation(); onTogglePin(it.data); }}
                      >
                        📌
                      </button>
                    )}
                    {/* The title is the block's button, drawn over the whole block (.row-open): a tap anywhere opens it, as before. */}
                    <button
                      type="button"
                      className="item-title row-open"
                      onClick={() => onEditTask(it.task, it.data)}
                    >
                      {atRisk ? '⚠ ' : ''}{pinned ? '▣ ' : ''}{it.task.title}
                    </button>
                    {height > 30 && <span className="item-time">{fmtTime(it.start)} – {fmtTime(it.end)}</span>}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
