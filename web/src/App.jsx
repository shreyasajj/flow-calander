import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { get, post, put, patch, del, apiUrl } from './api.js';
import { zoneToFollow } from './timezone.js';
import { timeAgo, daysToLoad, todayOf, todayValidUntil, describeReset, describeSessionChange } from './utils.js';
import { platform } from './platform.js';
import {
  flushCaptureQueue, unsentCaptures, waitingCaptures, discardUnsent, holdCapture, heldCaptures, releaseHeld, dropHeld, captureOrQueue, KEPT_ON_DEVICE,
} from './capture.js';
import Calendar from './components/Calendar.jsx';
import Tasks from './components/Tasks.jsx';
import Projects from './components/Projects.jsx';
import Settings from './components/Settings.jsx';
import VoiceModal from './components/Voice.jsx';
import Dialog from './components/Dialog.jsx';
import { storedRecording } from './recording.js';
import { TaskModal, EventModal, ProjectModal } from './components/Modals.jsx';
import { InboxPanel } from './components/Inbox.jsx';
import Today from './components/Today.jsx';
import { sessionToNote, noteWordsFor } from './components/Session.jsx';
import UndoBar from './components/UndoBar.jsx';
import Home from './components/Home.jsx';
import { NudgeList } from './components/Nudges.jsx';

/** The inbox as GET /captures returns it, or null when `value` is not one. */
const inboxOf = (value) => (value && Array.isArray(value.captures) && value.counts ? value : null);
/** The days as GET /day returns them (a server from P4 on), or null when `value` is not that. */
const dayInfoOf = (value) => (value && Array.isArray(value.days) && value.shape ? value : null);

function Login({ onLogin, auth }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    try {
      const res = await post('/auth/login', { password });
      localStorage.setItem('flow_token', res.token);
      onLogin();
    } catch (err) {
      // 401 → wrong password; anything else (rate limit, server down) says what happened.
      if (err.message === 'Unauthorized') setError('Wrong password');
      else if (err instanceof TypeError) setError('Can\'t reach the server. Check your connection and try again.');
      else setError(err.message);
    }
  };
  return (
    <div className="login-screen">
      <form className="login-card" onSubmit={submit}>
        <div className="logo big">◆ Flow</div>
        {auth.oidc && (platform.oidcLogin
          ? <button type="button" className="btn primary" onClick={() => platform.oidcLogin().catch((err) => setError(err.message))}>Sign in with Authelia</button>
          : <a className="btn primary" href={apiUrl('/auth/oidc/login')}>Sign in with Authelia</a>)}
        {auth.oidc && !auth.password && error && <div className="error" role="alert">{error}</div>}
        {auth.oidc && !auth.password && <p>Sign in to access your calendar.</p>}
        {(!auth.oidc || auth.password) && <>
          <p>This instance is password protected.</p>
          <input
            type="password"
            aria-label="Password"
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoFocus
          />
          {error && <div className="error" role="alert">{error}</div>}
          <button type="submit" className="btn primary">Sign in</button>
        </>}
      </form>
    </div>
  );
}

const SNAPSHOT_KEY = 'flow_snapshot';
const POLL_MS = 30 * 1000;
const FULL_RELOAD_MS = 60 * 60 * 1000;
const OLD_SERVER_RELOAD_MS = 5 * 60 * 1000;

function loadSnapshot() {
  try {
    return JSON.parse(localStorage.getItem(SNAPSHOT_KEY) || 'null');
  } catch {
    return null;
  }
}

// Text shared into Flow: PWA share target (?share=…) or the Android share sheet.
function takeSharedTextFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const text = [params.get('title'), params.get('text'), params.get('url')].filter(Boolean).join(' ').trim();
  if (!params.has('share') && !text) return null;
  window.history.replaceState(null, '', window.location.pathname);
  return text || params.get('share') || '';
}

function NotificationsPanel({ notifications, onClose, onClear }) {
  return (
    <Dialog title="Notifications" className="notif-panel" onClose={onClose}>
      {notifications.length === 0 && <div className="empty">Nothing yet.</div>}
      {notifications.map((n) => (
        <div key={n.id} className={`notif-row ${n.kind}`}>
          <div>{n.message}</div>
          <div className="notif-time">{timeAgo(n.created_at)}</div>
        </div>
      ))}
      {notifications.length > 0 && (
        <div className="modal-actions">
          <span className="spacer" />
          <button className="btn" onClick={onClear}>Clear all</button>
        </div>
      )}
    </Dialog>
  );
}

export default function App() {
  const [auth, setAuth] = useState({});
  const [authState, setAuthState] = useState('loading'); // loading | login | ready | error
  // The view chosen (null: none yet). Unchosen, a server with Today opens on it, an older one on the calendar.
  const [view, setView] = useState(() => (new URLSearchParams(window.location.search).get('view') === 'today' ? 'today' : null));
  const [tasks, setTasks] = useState([]);
  const [projects, setProjects] = useState([]);
  const [events, setEvents] = useState([]);
  const [buddies, setBuddies] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [inbox, setInbox] = useState(null); // null: this server has no inbox (older version)
  const inboxRef = useRef(null); // the last inbox known, kept when loading it fails for a moment
  const [unsent, setUnsent] = useState(unsentCaptures); // words the server refused, kept to copy
  const [waiting, setWaiting] = useState(waitingCaptures); // captures on this device not sent yet
  // Read again what this device holds, after anything that may have sent, queued or dropped some.
  const syncDevice = useCallback(() => {
    setUnsent(unsentCaptures());
    setWaiting(waitingCaptures());
  }, []);
  const [schedule, setSchedule] = useState({ blocks: [], health: {} });
  // The days from today on, as the owner lives them (GET /day, a server from P4 on); null: an older server.
  const [dayInfo, setDayInfo] = useState(null);
  // What to do now, free or not and until when (GET /today, a server from P5 on); null: an older server.
  const [today, setToday] = useState(null);
  const todayRef = useRef(null); // the last answer known, kept when reading it fails for a moment
  const dataRef = useRef(null); // the last full load, handed to the host again with a newer today
  const [starting, setStarting] = useState(false); // "Start my day" was tapped and has not been answered
  const [startAsked, setStartAsked] = useState(false); // a host or a link asked to start the day
  const [resetAsked, setResetAsked] = useState(false); // the app was launched to reset the day
  const [resetting, setResetting] = useState(false);
  const [resetNote, setResetNote] = useState(null); // what the last reset (or session step) did, shown for a minute
  const [settings, setSettings] = useState(null);
  const [modal, setModal] = useState(null);
  // The tab of Tasks shown (8a, `can.projects`), and a count the sidebar's + moves to ask the Projects tab for a new project.
  const [tasksTab, setTasksTab] = useState('tasks');
  const [projectAsk, setProjectAsk] = useState(0);
  // ?do=checkpoint (the installed web app's "Leave a note"): asked once the app is ready; then whether the field takes the focus.
  const [noteAsked, setNoteAsked] = useState(() => new URLSearchParams(window.location.search).get('do') === 'checkpoint');
  const [noteFocus, setNoteFocus] = useState(false);
  // ?do=loops (the installed web app's "Am I forgetting anything?"): asked once the app is ready; then a count Today's answer reads on.
  const [loopsAsked, setLoopsAsked] = useState(() => new URLSearchParams(window.location.search).get('do') === 'loops');
  const [loopsAsk, setLoopsAsk] = useState(0);
  // ?do=week (Phase 11; a link, or the phone): asked once the app is ready; then a count Today's brief reads the week on.
  const [weekAsked, setWeekAsked] = useState(() => new URLSearchParams(window.location.search).get('do') === 'week');
  const [weekAsk, setWeekAsk] = useState(0);
  // ?do=remember (the installed web app's "Remember…"): asked once the app is ready.
  const [rememberAsked, setRememberAsked] = useState(() => new URLSearchParams(window.location.search).get('do') === 'remember');
  // Moved after every undo, so Remembered reads its list again (an undo there is the undo line's).
  const [undoCount, setUndoCount] = useState(0);
  const [toast, setToast] = useState('');
  // A toast for `ms`: its timer clears only itself, never one shown after it (review L6).
  const toastShown = useRef(0);
  const showToast = useCallback((msg, ms = 3000) => {
    const mine = ++toastShown.current;
    setToast(msg);
    setTimeout(() => { if (toastShown.current === mine) setToast(''); }, ms);
  }, []);
  const [offlineSince, setOfflineSince] = useState(null); // timestamp of the snapshot being shown
  // The last full load: the server's revision then (null: an older server without one), what waits
  // then (`waiting`, 7b; null without it) and when.
  const loaded = useRef({ revision: null, waiting: null, at: 0 });

  const settingsRef = useRef(null); // the settings last loaded, for following the device's zone
  const apply = useCallback((d) => {
    setTasks(d.tasks); setProjects(d.projects); setEvents(d.events); setSchedule(d.schedule);
    setSettings(d.settings); settingsRef.current = d.settings; setBuddies(d.buddies); setNotifications(d.notifications);
    setDayInfo(dayInfoOf(d.day));
    todayRef.current = todayOf(d.today);
    setToday(todayRef.current);
    inboxRef.current = inboxOf(d.captures);
    setInbox(inboxRef.current);
  }, []);

  const refresh = useCallback(async () => {
    // Since P3 one small number says whether anything changed (see the polling below). An older
    // server has none (404), and a failure here is the same as any other: the lists decide. It is
    // read before the lists, so a change landing while they load leaves it behind them and the next
    // check loads again; read after them, it could cover a change the lists do not show.
    const numbers = await get('/revision').catch(() => null);
    const revision = Number.isFinite(numbers?.revision) ? numbers.revision : null;
    const waiting = Number.isFinite(numbers?.waiting) ? numbers.waiting : null;
    const loadDays = daysToLoad(Date.now());
    const [tasks, projects, events, schedule, settings, buddies, notifications, captures, day, today] = await Promise.all([
      get('/tasks'), get('/projects'), get('/events'), get('/schedule'),
      get('/settings'), get('/buddies'), get('/notifications'),
      // An older server has no inbox (404): hide it rather than fail the whole refresh. Any other
      // failure is passing: keep showing the inbox as it was last seen.
      get('/captures').then((c) => inboxOf(c) ?? inboxRef.current, (e) => (e.status === 404 ? null : inboxRef.current)),
      // This week and the next as the owner lives them (a server from P4 on): what the calendar
      // opens on, today included. An older server has none (404) and any failure here is passing:
      // either way the day's controls are hidden, nothing fails.
      get(`/day?day=${loadDays.day}&count=${loadDays.count}`).then(dayInfoOf, () => null),
      // What to do now (a server from P5 on). An older server has none (404): no Today, the calendar
      // comes first. Any other failure is passing: the last answer stays.
      get('/today').then((t) => todayOf(t) ?? todayRef.current, (e) => (e.status === 404 ? null : todayRef.current)),
    ]);
    const data = { tasks, projects, events, schedule, settings, buddies, notifications, captures, day, today };
    // A host (the phone) sets its alarms from what Flow will say (a server from 7a on, `can.nudges`):
    // read for it alone, after the load; a failure hands on null. The server's own page never reads it.
    if (platform.onData && today?.can?.nudges === true) data.nudges = await get('/nudges/pending').catch(() => null);
    apply(data);
    dataRef.current = data;
    loaded.current = { revision, waiting, at: Date.now() };
    setOfflineSince(null);
    try {
      localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({ ...data, saved_at: Date.now() }));
    } catch { /* storage full — offline view just won't be as fresh */ }
    platform.onData?.(data);
    // Captures kept on this device while offline go out now; load again to show them in the inbox.
    if (captures) {
      // What the server answered to a command said while out of reach (a chore done) is said once sent.
      const answers = [];
      flushCaptureQueue((said) => answers.push(said)).then((n) => {
        syncDevice();
        // The last answer, with how many more there were: one toast holds one sentence (review L6).
        if (answers.length) {
          showToast(answers.length > 1 ? `${answers.at(-1)} (and ${answers.length - 1} more)` : answers[0]);
        }
        if (n) refresh().catch(() => {});
      }).catch(() => {});
    }
    return data;
  }, [apply, syncDevice, showToast]);

  // Travelled? Move the plan to this device's time zone (see timezone.js).
  const followDeviceZone = useCallback(async ({ settings }) => {
    const zone = zoneToFollow(settings);
    if (!zone) return;
    try {
      await put('/settings', { timeZone: zone });
      await refresh();
      showToast(`Time zone changed to ${zone.replace(/_/g, ' ')} — plan updated`, 4000);
    } catch { /* offline: try again on the next refresh */ }
  }, [refresh, showToast]);

  // Shared text opens the voice/AI modal prefilled, ready to turn into a task. Before anything
  // else (a sign-in, a reload, a request that fails) it is kept on this device, and it is offered
  // again until it is saved or discarded. A dialog already open is left alone: the text waits.
  useEffect(() => {
    const arrive = (text) => {
      const held = holdCapture(text, 'share');
      const voice = { type: 'voice', initialText: text, shared: true, held };
      setModal((open) => (held && open ? open : voice));
    };
    const shared = takeSharedTextFromUrl();
    // `?share=` with nothing in it is the microphone of the widget or the quick-settings tile.
    if (shared) arrive(shared);
    else if (shared !== null) setModal({ type: 'voice', initialText: '' });
    // ?view=today (the app's "What now?" shortcut) was read when the view was first chosen.
    if (new URLSearchParams(window.location.search).has('view')) window.history.replaceState(null, '', window.location.pathname);
    if (new URLSearchParams(window.location.search).has('do')) window.history.replaceState(null, '', window.location.pathname);
    if (new URLSearchParams(window.location.search).get('new') === 'task') {
      window.history.replaceState(null, '', window.location.pathname);
      setModal({ type: 'task' });
    }
    // The app's widget and its shortcuts launch Flow to start the day (platform.launch, set by the
    // app itself). A link with ?action=start-day from anywhere else starts nothing and is removed;
    // the app's own is removed once acted on.
    // So with 'reset-day' (6a): the app's own launch plans the rest of today again, once.
    if (platform.launch === 'start-day') {
      platform.launch = null;
      setStartAsked(true);
    } else if (platform.launch === 'reset-day') {
      platform.launch = null;
      setResetAsked(true);
    } else if (['start-day', 'reset-day'].includes(new URLSearchParams(window.location.search).get('action'))) {
      window.history.replaceState(null, '', window.location.pathname);
    }
    const onShare = (e) => e.detail && arrive(String(e.detail));
    // Hosts (widget, launcher shortcut, quick-settings tile) open a dialog: { modal: 'voice' | 'task', text? },
    // or ask to start the day: { modal: 'start-day' }, or to plan the rest of it again: { modal: 'reset-day' },
    // or for the note field: { modal: 'checkpoint', session_id?, text?, note_id? }.
    const onOpen = (e) => {
      const { modal: kind, text = '', view: asked, session_id: sessionId, note_id: noteId } = e.detail || {};
      // { view: 'today' } (the app's widget and shortcut): Today, on a server that has it.
      if (asked === 'today') setView('today');
      if (kind === 'voice' && text) arrive(text);
      else if (kind === 'voice') setModal({ type: 'voice', initialText: '' });
      else if (kind === 'task') setModal({ type: 'task' });
      else if (kind === 'start-day') setStartAsked(true);
      else if (kind === 'reset-day') setResetAsked(true);
      // { modal: 'checkpoint' } (8a, the phone's Note with no words): as ?do=checkpoint. With the words
      // of a note the phone could not send and its session (review M3), the field opens holding them.
      else if (kind === 'checkpoint') {
        noteWordsFor(sessionId, text, noteId);
        setNoteAsked(true);
      }
      // { modal: 'remember' } (9a, the phone's "Remember…"): as ?do=remember.
      else if (kind === 'remember') setRememberAsked(true);
      // { modal: 'week' } (Phase 11, the phone): as ?do=week.
      else if (kind === 'week') setWeekAsked(true);
    };
    window.addEventListener('flow:share', onShare);
    window.addEventListener('flow:open', onOpen);
    return () => {
      window.removeEventListener('flow:share', onShare);
      window.removeEventListener('flow:open', onOpen);
    };
  }, []);

  // Shared text still waiting for a choice (after a sign-in, a reload or a restart) is offered as
  // soon as the app is ready and nothing else is open. So is, once per start, a recording the
  // server has not written down yet (the voice dialog shows it).
  const recordingOffered = useRef(false);
  useEffect(() => {
    if (authState !== 'ready' || !settings || modal) return;
    const [next] = heldCaptures();
    if (next) return setModal({ type: 'voice', initialText: next.text, shared: true, held: next.key });
    if (recordingOffered.current) return;
    recordingOffered.current = true;
    if (storedRecording()) setModal({ type: 'voice', initialText: '' });
  }, [authState, settings, modal]);

  // Hosts can ask for a refresh after changing data out-of-band (e.g. "Mark done" on a notification).
  useEffect(() => {
    const onRefresh = () => refresh().catch(() => {});
    window.addEventListener('flow:refresh', onRefresh);
    return () => window.removeEventListener('flow:refresh', onRefresh);
  }, [refresh]);

  useEffect(() => {
    const onUnauthorized = () => setAuthState('login');
    window.addEventListener('flow:unauthorized', onUnauthorized);
    return () => window.removeEventListener('flow:unauthorized', onUnauthorized);
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const info = await get('/auth');
        setAuth(info);
        if (info.required && !info.authenticated && !localStorage.getItem('flow_token')) {
          setAuthState('login');
          return;
        }
        const data = await refresh();
        setAuthState('ready');
        followDeviceZone(data);
      } catch (e) {
        if (e.message === 'Unauthorized') return setAuthState('login');
        // Server unreachable: fall back to the last plan we saw, read-only.
        const snap = loadSnapshot();
        if (snap) {
          apply(snap);
          setOfflineSince(snap.saved_at);
          setAuthState('ready');
        } else {
          setAuthState('error');
        }
      }
    })();
  }, [refresh, apply, followDeviceZone]);

  // Today alone, read again when its answer has run out. The host hears of it with the rest of the last
  // load; so does the saved plan.
  const readToday = useCallback(async () => {
    const fresh = await get('/today').then(todayOf, (e) => {
      if (e.status === 404) return null; // the server was replaced by an older one
      throw e;
    });
    todayRef.current = fresh;
    setToday(fresh);
    const data = { ...dataRef.current, today: fresh };
    dataRef.current = data;
    try {
      localStorage.setItem(SNAPSHOT_KEY, JSON.stringify({ ...data, saved_at: Date.now() }));
    } catch { /* storage full */ }
    platform.onData?.(data);
  }, []);

  // What waits, alone, for a host that sets alarms from it (a server from 7b on moves `waiting` when it
  // changed and nothing was said). Handed on with the data the page has; a list that cannot be read
  // hands nothing on and is asked for at the next check. In a browser with no host, nothing is read.
  const readWaiting = useCallback(async (waiting) => {
    if (!platform.onData || dataRef.current?.today?.can?.nudges !== true) return;
    const nudges = await get('/nudges/pending').catch(() => undefined);
    if (nudges === undefined) return;
    loaded.current = { ...loaded.current, waiting };
    const data = { ...dataRef.current, nudges };
    dataRef.current = data;
    platform.onData(data);
  }, []);

  // Stay in sync while the app is on screen: every 30 seconds, and at once when it comes back into
  // view, ask the server whether anything changed and load everything only when it did (or when the
  // last full load is an hour old, so reminders never run out of plan). An older server without
  // GET /revision is reloaded every five minutes and on coming back, as before. Offline, a full load
  // is tried every 30 seconds. Nothing is asked while the page is hidden. A load replaces the lists
  // only: an open form keeps what was typed into it. A layout effect, so the app is listening by the
  // time the plan is on screen: a passive effect runs a moment later, and a visibility change in
  // between would be missed.
  useLayoutEffect(() => {
    if (authState !== 'ready') return;
    let busy = false;
    // A check asked for while one is in flight runs once when that one ends (its answer may predate
    // what the second was asked for: a connection lost meanwhile). `again` says whether it came back.
    let again = null;
    let live = true;
    const catchUp = async (cameBack) => {
      const { revision, at } = loaded.current;
      const age = Date.now() - at;
      if (offlineSince) return refresh();
      if (revision === null) return (cameBack || age >= OLD_SERVER_RELOAD_MS) && refresh();
      const numbers = await get('/revision').catch((e) => {
        if (e.status === 404) return null; // the server was replaced by an older one
        throw e;
      });
      if (numbers?.revision !== revision || age >= FULL_RELOAD_MS) return refresh();
      // Nothing changed that the page shows, but what waits did (7b): the app's alarms follow it.
      if (Number.isFinite(numbers.waiting) && numbers.waiting !== loaded.current.waiting) await readWaiting(numbers.waiting);
      // Nothing changed, but Today depends on the clock too: once its answer has run out (its
      // recommendation or free time ended), it alone is read again, within this same check.
      if (todayRef.current && Date.now() >= todayValidUntil(todayRef.current)) await readToday();
    };
    const tick = (cameBack = false) => {
      if (document.visibilityState === 'hidden') return;
      if (busy) {
        again = Boolean(again) || cameBack;
        return;
      }
      busy = true;
      catchUp(cameBack)
        .then(() => followDeviceZone({ settings: settingsRef.current }))
        .catch(() => setOfflineSince((s) => s ?? loadSnapshot()?.saved_at ?? Date.now()))
        .finally(() => {
          busy = false;
          const next = again;
          again = null;
          if (live && next !== null) tick(next);
        });
    };
    const id = setInterval(tick, POLL_MS);
    const onVisible = () => document.visibilityState === 'visible' && tick(true);
    document.addEventListener('visibilitychange', onVisible);
    return () => { live = false; clearInterval(id); document.removeEventListener('visibilitychange', onVisible); };
  }, [authState, refresh, offlineSince, followDeviceZone, readToday, readWaiting]);

  const notify = useCallback((msg) => showToast(msg), [showToast]);

  // Today, as the server describes it, and whether it can be started now: day shape on, not started
  // yet, and the server reachable.
  const todayEntry = dayInfo?.days.find((d) => d.day === dayInfo.today);
  const canStart = Boolean(dayInfo?.shape.on && todayEntry && !todayEntry.started_at && !offlineSince);
  // A day two devices started (12b) is the owner's to take over: the app's launch to start the day (the
  // widget, the shortcut) replaces that start with the owner's. The visible button stays hidden once any start exists.
  const sensorStarted = Boolean(todayEntry?.started_at && todayEntry.start_source === 'signals');
  const canLaunchStart = canStart || Boolean(dayInfo?.shape.on && sensorStarted && !offlineSince);
  /** The reply of a change to one day ({ day, schedule }): the plan and that day as the server has them now. */
  const dayChanged = useCallback(({ day, schedule: plan }) => {
    setSchedule(plan);
    setDayInfo((info) => info && { ...info, days: info.days.map((d) => (d.day === day.day ? day : d)) });
    refresh().catch(() => {}); // the host (the phone's widget) hears of it too
  }, [refresh]);
  const startDay = useCallback(async () => {
    setStarting(true);
    try {
      dayChanged(await post('/day/start', { source: 'button' }));
      notify('Good morning — today is planned from now');
    } catch (e) {
      notify(`Couldn't start the day: ${e.message}`);
    } finally {
      setStarting(false);
    }
  }, [dayChanged, notify]);
  // The one offer an upgraded server makes (day shape is off until the owner answers). Either
  // answer is stored on the server and ends the offer on every device.
  const answerOffer = async (on) => {
    try {
      await put('/profile', { values: { day_shape: on } });
    } catch (e) {
      return notify(`${on ? "Couldn't turn on day shape" : "Couldn't save your answer"}: ${e.message}`);
    }
    setDayInfo((info) => ({ ...info, shape: { on, offer: false } }));
    if (on) notify('Day shape is on — plan rebuilt');
    refresh().catch(() => {});
  };
  // Asked to start the day (the app launched for it, or a host asking): done once the app is ready, and only
  // when it can be; otherwise the request is dropped.
  useEffect(() => {
    if (!startAsked || authState !== 'ready' || !settings) return;
    setStartAsked(false);
    if (canLaunchStart) startDay();
    if (new URLSearchParams(window.location.search).get('action') === 'start-day') window.history.replaceState(null, '', window.location.pathname);
  }, [startAsked, authState, settings, canLaunchStart, startDay]);

  // Plan the rest of today again (POST /day/reset, 6a): the answer replaces the link for a minute, and
  // the undo line follows as for any change.
  const resetDay = useCallback(async () => {
    setResetting(true);
    try {
      const reply = await post('/day/reset', {});
      if (Array.isArray(reply.schedule?.blocks)) setSchedule(reply.schedule);
      setResetNote(describeReset(reply, Date.now()));
      refresh().catch(() => {});
    } catch (e) {
      notify(`Couldn't plan the day again: ${e.message}`);
    } finally {
      setResetting(false);
    }
  }, [refresh, notify]);
  useEffect(() => {
    if (!resetNote) return undefined;
    const id = setTimeout(() => setResetNote(null), 60 * 1000);
    return () => clearTimeout(id);
  }, [resetNote]);
  // What this server can do beyond reading (6a), said with Today (GET /today `can`): an older
  // server says nothing, and then no reset link and no Take it are shown.
  const can = today?.can ?? {};
  const canReset = can.reset === true && !offlineSince;
  // Focus sessions (6b, `can.focus`): an older server shows none of it.
  const canFocus = can.focus === true;
  // What Flow says by itself (7a, `can.nudges`): the line on Today, the list with its buttons, quiet.
  const canNudges = can.nudges === true;
  // A session step answered (or null: the session had changed): the plan it made at once, then Today and the rest read again.
  const focusChanged = useCallback((reply) => {
    if (Array.isArray(reply?.schedule?.blocks)) setSchedule(reply.schedule);
    // A session another start stopped, and a date a step made short, are said on Today for a minute.
    const said = describeSessionChange(reply);
    if (said) setResetNote(said);
    refresh().catch(() => {});
  }, [refresh]);
  // A nudge answered (on Today or in the list): what Flow said back passes by, then as a session step
  // (a Start makes the session the top of Today; a Done gives the plan it made) and the page reads again.
  const nudgeAnswered = useCallback((reply) => {
    if (reply.said) notify(reply.said);
    focusChanged(reply);
  }, [notify, focusChanged]);
  // Quiet turned on or off: what Flow said, then Today again (its line says until when).
  const quietChanged = useCallback((reply) => {
    notify(reply.said);
    refresh().catch(() => {});
  }, [notify, refresh]);
  // Projects with a state and notes (8a, `can.projects`): the Projects tab, its question at the limit,
  // the notes left when stopping. An older server shows none of it: the sidebar's list opens the form.
  const canProjects = can.projects === true;
  const openProjects = (ask = false) => {
    setView('tasks');
    setTasksTab('projects');
    if (ask) setProjectAsk((n) => n + 1);
  };
  // Start on a project's next task: started, Today shows the session; refused, the reason passes by.
  const startFromProjects = async (taskId) => {
    try {
      focusChanged(await post('/focus/start', { task_id: taskId }));
      setView('today');
    } catch (e) {
      notify(e instanceof TypeError ? 'Flow could not reach the server. Nothing was changed.' : `Couldn't start it: ${e.message}`);
    }
  };
  // Asked to leave a note (?do=checkpoint): Today with the field focused when a session ended lately
  // and no note names it, else the Projects tab (a note goes on a project's form). An older server: nothing.
  useEffect(() => {
    if (!noteAsked || authState !== 'ready' || !settings) return;
    setNoteAsked(false);
    if (!canProjects) return;
    if (sessionToNote(today.session_ended ?? null, Date.now())) {
      setNoteFocus(true);
      setView('today');
    } else openProjects();
  }, [noteAsked, authState, settings, canProjects, today]);
  // "Am I forgetting anything?" (8b, `can.loops`): asked to by a link (?do=loops), Today with the answer read.
  // An older server: nothing.
  // Asked only once Today has been read (it says whether the server can), and taken back once Today
  // has read it, so that coming back to Today does not read it again (review M6).
  const canLoops = can.loops === true;
  useEffect(() => {
    if (!loopsAsked || authState !== 'ready' || !settings || !today) return;
    setLoopsAsked(false);
    if (!canLoops) return;
    setView('today');
    setLoopsAsk((n) => n + 1);
  }, [loopsAsked, authState, settings, today, canLoops]);
  // The last seven days (Phase 11, `can.week`): asked to by a link (?do=week) or by the phone, Today with
  // the brief open and the week read. An older server: nothing, nothing read.
  const canWeek = can.week === true;
  useEffect(() => {
    if (!weekAsked || authState !== 'ready' || !settings || !today) return;
    setWeekAsked(false);
    if (!canWeek) return;
    setView('today');
    setWeekAsk((n) => n + 1);
  }, [weekAsked, authState, settings, today, canWeek]);
  // What the owner said to remember (9a, `can.memory`): the inbox's Remembered tab, Remember this on
  // shared text and on an inbox item, and a project's form lists what is filed under it. Asked to by a
  // link (?do=remember) or by the phone: the tab with its field focused. An older server: none of it,
  // nothing read; the request opens the dialog, as the microphone does.
  const canMemory = can.memory === true;
  useEffect(() => {
    if (!rememberAsked || authState !== 'ready' || !settings) return;
    setRememberAsked(false);
    const asked = canMemory && inbox ? { type: 'inbox', tab: 'remembered', focusAdd: true } : { type: 'voice', initialText: '' };
    setModal((open) => open ?? asked); // a dialog already open (shared text waiting) is left alone
  }, [rememberAsked, authState, settings, canMemory, inbox]);
  // "Start now" in a task's form: started, the form closes on Today; refused, the form says why (it throws).
  const startFromForm = async (taskId) => {
    focusChanged(await post('/focus/start', { task_id: taskId }));
    setModal(null);
    setView('today');
  };
  // Launched to reset the day: done once the app is loaded, if the server can; otherwise dropped.
  useEffect(() => {
    if (!resetAsked || authState !== 'ready' || !settings) return;
    setResetAsked(false);
    if (new URLSearchParams(window.location.search).get('action') === 'reset-day') window.history.replaceState(null, '', window.location.pathname);
    if (!canReset) return;
    setView('today');
    resetDay();
  }, [resetAsked, authState, settings, canReset, resetDay]);

  // The form the AI made from shared text was closed without saving: the text goes to the inbox
  // (a server without one has nowhere to keep it). Saved, the form replaces it.
  const keepHeld = async (key) => {
    if (!inbox) return dropHeld(key);
    const entry = releaseHeld(key);
    if (!entry) return;
    try {
      const result = await captureOrQueue(entry.text, entry.source, key);
      notify(result.where === 'device' ? KEPT_ON_DEVICE : result.reply.spoken);
      refresh().catch(() => {});
    } catch (e) {
      notify(e.message); // released: the queue sets it aside under "Not sent" to copy
    }
    syncDevice();
  };
  const closeForm = () => {
    setModal(null);
    if (modal.held) keepHeld(modal.held);
  };
  const formSaved = () => {
    if (modal.held) dropHeld(modal.held);
    setModal(null);
  };

  // Pin a planned block where it is, or let Flow move it again (PATCH /blocks/:id, a server from P3 on).
  const togglePin = async (block) => {
    const locked = !block.locked;
    try {
      await patch(`/blocks/${block.id}`, { locked });
    } catch (err) {
      if (err.status !== 404) return notify(`Couldn't pin it: ${err.message}`);
      refresh().catch(() => {});
      return notify('That block has moved — try again');
    }
    refresh().catch(() => {});
    notify(locked ? 'Pinned — Flow will plan around it' : 'Unpinned');
  };

  // A change taken back: the plan the undo made at once, then everything else it put back.
  const undone = (reply) => {
    if (Array.isArray(reply.schedule?.blocks)) setSchedule(reply.schedule);
    setUndoCount((n) => n + 1);
    refresh().catch(() => {});
  };

  const projectMap = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p])), [projects]);
  const taskMap = useMemo(() => Object.fromEntries(tasks.map((t) => [t.id, t])), [tasks]);
  // The kind of activity a capture guessed for the task it became (a server from P4 on): task id → kind.
  const guessedContext = useMemo(() => Object.fromEntries((inbox?.captures ?? []).flatMap((c) => c.items ?? [])
    .filter((i) => i.entity?.type === 'task' && i.fields?.context && i.fields.inferred?.includes('context'))
    .map((i) => [i.entity.id, i.fields.context])), [inbox]);
  // A server from P3 on says what does not fit (and has the controls that go with it).
  const planning = Array.isArray(schedule.issues);
  const atRiskCount = useMemo(
    () => tasks.filter((t) => t.status !== 'done' && schedule.health[t.id]?.atRisk).length,
    [tasks, schedule],
  );
  const unreadCount = notifications.filter((n) => !n.read).length;
  // Everything that needs a look or has not reached the server: what the inbox holds, what the
  // server refused from this device, and what is still waiting on this device.
  const inboxCount = inbox ? inbox.counts.open_items + inbox.counts.pending + unsent.length + waiting.length : 0;
  const waitingNote = waiting.length ? `${waiting.length} waiting on this device, not sent yet` : undefined;

  const openNotifications = async () => {
    setModal({ type: 'notifications' });
    if (unreadCount > 0) {
      await post('/notifications/read').catch(() => {});
      setNotifications((ns) => ns.map((n) => ({ ...n, read: 1 })));
    }
  };

  const clearNotifications = async () => {
    await del('/notifications').catch(() => {});
    setNotifications([]);
    setModal(null);
  };

  if (authState === 'loading') return <div className="center-screen">Loading…</div>;
  if (authState === 'login') return <Login auth={auth} onLogin={() => window.location.reload()} />;
  if (authState === 'error') {
    return (
      <div className="center-screen">
        <div>Could not reach the Flow Calendar server.</div>
        <button className="btn" onClick={() => window.location.reload()}>Retry</button>
        {platform.onSignOut && <button className="btn" onClick={platform.onSignOut}>Change server</button>}
      </div>
    );
  }
  if (!settings) return <div className="center-screen">Loading…</div>;

  // A device holding a token forgets it whatever the server answers (an older server has no
  // sign-out; an unreachable one cannot be told). A browser session lives in a cookie that only the
  // server can end, so a failure there is reported and the session stays.
  const signOut = async () => {
    const held = Boolean(localStorage.getItem('flow_token'));
    try {
      await post('/auth/logout', {});
    } catch (error) {
      if (!held) return notify(error.message);
    }
    localStorage.removeItem('flow_token');
    localStorage.removeItem(SNAPSHOT_KEY);
    setAuthState('login');
  };

  // What is shown: the view chosen, Today first when the server has it, the calendar when it has not.
  const shown = (view === 'today' || view === null) ? (today ? 'today' : 'calendar') : view;
  const navItems = (
    <>
      {today && <button className={shown === 'today' ? 'active' : ''} onClick={() => setView('today')}>☀ Today</button>}
      <button className={shown === 'calendar' ? 'active' : ''} onClick={() => setView('calendar')}>🗓 Calendar</button>
      <button className={shown === 'tasks' ? 'active' : ''} onClick={() => setView('tasks')}>
        ☑ Tasks {atRiskCount > 0 && <span className="risk-badge">{atRiskCount}</span>}
      </button>
      {inbox && (
        <button title={waitingNote} onClick={() => setModal({ type: 'inbox' })}>
          📥 Inbox {inboxCount > 0 && <span className="inbox-badge">{inboxCount}</span>}
        </button>
      )}
      <button onClick={openNotifications}>
        🔔 Alerts {unreadCount > 0 && <span className="risk-badge">{unreadCount}</span>}
      </button>
      <button className={shown === 'settings' ? 'active' : ''} onClick={() => setView('settings')}>⚙ Settings</button>
    </>
  );

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="logo">◆ Flow</div>
        <nav aria-label="Main">{navItems}{auth.required && <button onClick={signOut}>Sign out</button>}</nav>
        <div className="sidebar-actions">
          <button className="btn primary block" onClick={() => setModal({ type: 'task' })}>+ New task</button>
          <button className="btn block" onClick={() => setModal({ type: 'voice' })}>🎤 Voice add</button>
          <button className="btn block" onClick={() => setModal({ type: 'event' })}>+ New event</button>
        </div>
        <div className="sidebar-projects">
          <div className="sidebar-heading">
            {canProjects ? <button type="button" className="link-btn" onClick={() => openProjects()}>Projects</button> : 'Projects'}
            <button className="icon-btn" title="New project" aria-label="New project" onClick={() => (canProjects ? openProjects(true) : setModal({ type: 'project' }))}>+</button>
          </div>
          {projects.map((p) => (
            <button key={p.id} className="project-row" onClick={() => (canProjects ? openProjects() : setModal({ type: 'project', project: p }))}>
              <span className="dot" style={{ background: p.color }} /> {p.name}
            </button>
          ))}
        </div>
        <div className="sidebar-footer">Auto-scheduled {schedule.blocks.length} blocks</div>
      </aside>

      <main className="main" tabIndex={-1}>
        {/* Read once when Flow goes offline: one fixed sentence, not the banner's time or its button. */}
        <div className="visually-hidden" role="status">{offlineSince ? 'Offline. Showing your saved plan. Changes need a connection.' : ''}</div>
        {offlineSince && (
          <div className="offline-banner">
            Offline — showing your plan from {timeAgo(offlineSince)}. Changes need a connection.
            <button className="btn small" onClick={() => refresh().catch(() => notify('Still offline'))}>Retry</button>
          </div>
        )}
        {(shown === 'calendar' || shown === 'today') && dayInfo?.shape.offer && !offlineSince && (
          <div className="offer-card" role="region" aria-label="Day shape">
            <p>Flow can shape your day: 2½-hour sessions, 45-minute breaks, 65% of personal time planned, nothing after 23:30.</p>
            <div className="inline-row">
              <button className="btn primary" onClick={() => answerOffer(true)}>Turn on</button>
              <button className="btn" onClick={() => answerOffer(false)}>Not now</button>
            </div>
          </div>
        )}
        {shown === 'today' && (
          <Today
            today={today}
            offline={Boolean(offlineSince)}
            onOpenTask={(id) => taskMap[id] && setModal({ type: 'task', task: taskMap[id] })}
            onStartDay={canStart ? startDay : undefined}
            starting={starting}
            onReset={canReset ? resetDay : undefined}
            resetting={resetting}
            resetNote={resetNote}
            canTake={can.take === true}
            onChanged={() => refresh().catch(() => {})}
            canFocus={canFocus}
            onFocusChanged={focusChanged}
            canNudges={canNudges}
            onNudgeAnswered={nudgeAnswered}
            onOpenNudges={openNotifications}
            onQuiet={quietChanged}
            taskMap={taskMap}
            canBrief={can.brief === true}
            canProjects={canProjects}
            focusNote={noteFocus}
            canLoops={canLoops}
            loopsAsked={loopsAsk}
            onLoopsRead={() => setLoopsAsk(0)}
            onOpenProject={(id) => projectMap[id] && setModal({ type: 'project', project: projectMap[id] })}
            canUpkeep={can.upkeep === true}
            canEnergy={can.energy === true}
            undone={undoCount}
            canWeek={canWeek}
            weekAsked={weekAsk}
            onWeekRead={() => setWeekAsk(0)}
            canPlaces={can.places === true}
            signalStart={can.signals === true && sensorStarted ? { at: todayEntry.started_at, undo: typeof todayEntry.start_undo === 'string' ? todayEntry.start_undo : null } : null}
            onStartUndone={() => refresh().catch(() => {})}
            onOpenEvent={(id) => {
              const event = events.find((e) => e.id === id);
              if (event) setModal({ type: 'event', event });
            }}
          />
        )}
        {shown === 'calendar' && (
          <Calendar
            events={events}
            blocks={schedule.blocks}
            shape={schedule.shape}
            health={schedule.health}
            issues={schedule.issues}
            taskMap={taskMap}
            projectMap={projectMap}
            onEditTask={(task, block) => setModal({ type: 'task', task, block })}
            firmUntil={today?.firm_until ?? null}
            session={canFocus ? today.session ?? null : null}
            onEditEvent={(event) => setModal({ type: 'event', event })}
            onCreateEvent={(start_ts) => setModal({ type: 'event', defaults: { start_ts } })}
            onTogglePin={togglePin}
            dayInfo={dayInfo}
            onStartDay={canStart ? startDay : undefined}
            starting={starting}
            onDayChanged={dayChanged}
            notify={notify}
          />
        )}
        {shown === 'tasks' && (
          <Tasks
            tasks={tasks}
            health={schedule.health}
            blocks={schedule.blocks}
            issues={schedule.issues}
            relaxed={schedule.relaxed}
            projectMap={projectMap}
            refresh={refresh}
            notify={notify}
            onEdit={(task) => setModal({ type: 'task', task })}
            onNew={() => setModal({ type: 'task' })}
            onNewProject={() => (canProjects ? openProjects(true) : setModal({ type: 'project' }))}
            onInbox={inbox ? () => setModal({ type: 'inbox' }) : undefined}
            inboxCount={inboxCount}
            inboxNote={waitingNote}
            tab={tasksTab}
            onTab={setTasksTab}
            projects={canProjects ? (
              <Projects
                projects={projects}
                limit={today.projects?.limit}
                offline={Boolean(offlineSince)}
                refresh={refresh}
                notify={notify}
                onEdit={(project, opts) => setModal({ type: 'project', project, note: opts?.note === true })}
                onStart={canFocus ? startFromProjects : undefined}
                asked={projectAsk}
                canDated={can.projects_dated === true}
              />
            ) : null}
            home={can.upkeep === true ? <Home refresh={refresh} changed={undoCount} /> : null}
          />
        )}
        {shown === 'settings' && (
          <>
            <Settings settings={settings} buddies={buddies} auth={auth} refresh={refresh} notify={notify} dayInfo={dayInfo} canNudges={canNudges} canAssistant={can.assistant === true} canPlaces={can.places === true} canSignals={can.signals === true} canExport={can.export === true} changed={undoCount} />
            {auth.required && <button className="btn" onClick={signOut}>Sign out</button>}
          </>
        )}
      </main>

      <nav className="bottom-nav" aria-label="Sections">
        {today && <button className={shown === 'today' ? 'active' : ''} onClick={() => setView('today')}>☀<span>Today</span></button>}
        <button className={shown === 'calendar' ? 'active' : ''} onClick={() => setView('calendar')}>🗓<span>Plan</span></button>
        <button className={shown === 'tasks' ? 'active' : ''} onClick={() => setView('tasks')}>
          ☑<span>Tasks</span>{atRiskCount > 0 && <span className="nav-dot" />}
        </button>
        <button className="mic-fab" aria-label="Voice add" onClick={() => setModal({ type: 'voice' })}>🎤</button>
        <button onClick={openNotifications}>🔔<span>Alerts</span>{unreadCount > 0 && <span className="nav-dot" />}</button>
        <button className={shown === 'settings' ? 'active' : ''} onClick={() => setView('settings')}>⚙<span>Setup</span></button>
      </nav>

      {modal?.type === 'task' && (
        <TaskModal
          task={modal.task}
          draft={modal.draft}
          projects={projects}
          buddies={buddies}
          planning={planning}
          dayAware={dayInfo !== null}
          guessedContext={modal.task && guessedContext[modal.task.id]}
          relaxed={schedule.relaxed}
          canProjects={canProjects}
          canWaiting={can.waiting === true}
          canAssistant={can.assistant === true}
          explainBlock={today ? modal.block?.id : undefined}
          onStart={canFocus && !offlineSince && today.session?.task_id !== modal.task?.id ? startFromForm : undefined}
          issues={schedule.issues}
          taskMap={taskMap}
          onClose={closeForm}
          onSaved={(msg) => { formSaved(); refresh(); notify(msg || 'Schedule updated'); }}
          onChanged={() => refresh().catch(() => {})}
        />
      )}
      {modal?.type === 'event' && (
        <EventModal
          event={modal.event}
          defaults={modal.defaults}
          draft={modal.draft}
          changes={modal.changes}
          scope={modal.scope}
          planning={planning}
          dayAware={dayInfo !== null}
          plansOver={canProjects}
          canPlaces={can.places === true}
          onChanged={() => refresh().catch(() => {})}
          onClose={closeForm}
          onSaved={async (event) => {
            // An event reviewed from the inbox is linked to the item it came from.
            if (modal.captureItemId && event) {
              await patch(`/capture-items/${modal.captureItemId}`, { status: 'applied', entity_type: 'event', entity_id: event.id }).catch(() => {});
            }
            formSaved(); refresh(); notify('Schedule updated');
          }}
        />
      )}
      {modal?.type === 'project' && (
        <ProjectModal
          project={modal.project}
          canProjects={canProjects}
          canMemory={canMemory}
          focusNote={modal.note === true}
          onClose={() => setModal(null)}
          onSaved={() => { setModal(null); refresh(); }}
        />
      )}
      {modal?.type === 'voice' && (
        <VoiceModal
          whisperEnabled={Boolean(settings.whisper?.url)}
          initialText={modal.initialText}
          shared={modal.shared}
          held={modal.held}
          canAssistant={can.assistant === true}
          canMemory={canMemory}
          onChanged={() => refresh().catch(() => {})}
          onClose={() => setModal(null)}
          onCaptured={inbox ? (msg) => { setModal(null); syncDevice(); refresh().catch(() => {}); notify(msg); } : undefined}
          onResult={(r) => setModal(r.type === 'update_event'
            ? { type: 'event', event: r.event, changes: r.changes, scope: r.scope, held: modal.held }
            : { type: r.type, draft: r.draft, held: modal.held })}
        />
      )}
      {modal?.type === 'notifications' && canNudges && (
        <NudgeList
          onClose={() => setModal(null)}
          onCleared={() => { setNotifications([]); setModal(null); }}
          onAnswered={(reply) => {
            nudgeAnswered(reply);
            if (reply.session) { setModal(null); setView('today'); }
          }}
          onQuiet={quietChanged}
        />
      )}
      {modal?.type === 'notifications' && !canNudges && (
        <NotificationsPanel
          notifications={notifications}
          onClose={() => setModal(null)}
          onClear={clearNotifications}
        />
      )}
      {modal?.type === 'inbox' && inbox && (
        <InboxPanel
          inbox={inbox}
          onClose={() => setModal(null)}
          refresh={refresh}
          notify={notify}
          unsent={unsent}
          waiting={waiting}
          onDiscardUnsent={(key) => { discardUnsent(key); syncDevice(); }}
          canProjects={canProjects}
          canMemory={canMemory}
          projects={projects}
          tab={modal.tab}
          focusAdd={modal.focusAdd === true}
          changed={undoCount}
          onOpenProject={(id) => projectMap[id] && setModal({ type: 'project', project: projectMap[id] })}
          onReviewEvent={(item) => setModal({
            type: 'event',
            draft: { title: item.title, start_ts: item.fields.start_ts ?? undefined, end_ts: item.fields.end_ts ?? undefined },
            captureItemId: item.id,
          })}
        />
      )}
      {/* After a change this page made that can be taken back (a server from 6a on): "… · Undo". */}
      <UndoBar onUndone={undone} />
      {/* The toast says what happened without a tap asking; its region is there before its words. */}
      <div className="toast-region" role="status">{toast && <div className="toast">{toast}</div>}</div>
    </div>
  );
}
