import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { get, put } from '../api.js';
import { startOfWeek, addDays, fmtTime, MIN, DAY, fmtDuration, describeIssues, localDay } from '../utils.js';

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
 * "Back to usual" when the day has its own. A choice asks the server and hands its reply on.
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
    try {
      const reply = await put(`/day/${entry.day}/profile`, { day_profile_id: id });
      onDayChanged(reply);
      const name = types?.find((t) => t.id === id)?.name;
      notify(id ? `${weekday} is now ${aDayType(name)} — plan updated` : `${weekday} is back to usual — plan updated`);
    } catch (e) {
      notify(`Couldn't change the day: ${e.message}`);
    }
  };
  const close = (e) => {
    if (e.key !== 'Escape') return;
    onClose();
    trigger.current?.focus();
  };
  return (
    <div className="day-type-menu" role="menu" aria-label={label} ref={menu} onKeyDown={close}>
      {failed && <div className="hint">Couldn't load the day types</div>}
      {types?.map((t) => (
        <button key={t.id} type="button" role="menuitemradio" aria-checked={t.id === entry.profile.id} onClick={() => choose(t.id)}>
          {t.name}
        </button>
      ))}
      {entry.override && <button type="button" role="menuitem" onClick={() => choose(null)}>Back to usual</button>}
    </div>
  );
}

/** One day's header: as before, and on a day the server describes from today on, its day type and menu. */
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
  onEditTask, onEditEvent, onCreateEvent, onTogglePin,
  dayInfo = null, onStartDay, starting = false, onDayChanged, notify,
}) {
  // A server from P4 on describes the days from today on (dayInfo); an older one does not (null).
  const dayByDate = useMemo(() => Object.fromEntries((dayInfo?.days ?? []).map((d) => [d.day, d])), [dayInfo]);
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
  const rangeEnd = addDays(anchor, dayCount);
  const columns = { gridTemplateColumns: `48px repeat(${dayCount}, 1fr)` };

  const { timedByDay, allDayByDay } = useMemo(() => {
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
    return {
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
  }, [events, blocks, taskMap, days, anchor, rangeEnd]);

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
          <button className="btn" onClick={() => move(-1)}>‹</button>
          <button className="btn" onClick={goToday}>Today</button>
          <button className="btn" onClick={() => move(1)}>›</button>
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
              <NowLine dayStart={dayStart} />
              {timedByDay[i].map((it) => {
                const top = ((it.start - dayStart) / (60 * MIN)) * HOUR_PX;
                const height = Math.max(14, ((it.end - it.start) / (60 * MIN)) * HOUR_PX - 2);
                const width = 100 / it.ncols;
                const style = { top, height, left: `${it.col * width}%`, width: `calc(${width}% - 4px)` };
                if (it.kind === 'event') {
                  return (
                    <div
                      key={it.id}
                      className={`cal-item event ${it.data.conflict ? 'at-risk' : ''}`}
                      style={{ ...style, background: it.data.color }}
                      onClick={() => onEditEvent(it.data)}
                      title={`${it.data.title}${it.data.conflict ? ' — no free time that day, overlaps another event' : ''}`}
                    >
                      <span className="item-title">
                        {it.data.conflict ? '⚠ ' : ''}{it.data.source_id ? '⇅ ' : ''}{it.data.series_id ? '↻ ' : ''}{it.data.title}
                      </span>
                      {height > 30 && <span className="item-time">{fmtTime(it.start)} – {fmtTime(it.end)}</span>}
                    </div>
                  );
                }
                const project = it.task.project_id ? projectMap[it.task.project_id] : null;
                const color = project?.color || '#6c5ce7';
                const conflict = conflictByBlock[it.id];
                const atRisk = health[it.task.id]?.missesDeadline || Boolean(conflict);
                // A block from a server that can pin (P3 on) has `locked`; an older one has no pin.
                const pinnable = it.data.locked !== undefined;
                const pinned = Boolean(it.data.locked);
                const note = conflict || (atRisk ? 'misses deadline' : pinned ? 'pinned' : '');
                return (
                  <div
                    key={it.id}
                    className={`cal-item block ${atRisk ? 'at-risk' : ''} ${pinned ? 'pinned' : ''}`}
                    style={{ ...style, borderLeftColor: color, background: `${color}2e` }}
                    onClick={() => onEditTask(it.task)}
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
                    <span className="item-title">{atRisk ? '⚠ ' : ''}{pinned ? '▣ ' : ''}{it.task.title}</span>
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
