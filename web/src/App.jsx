import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { get, post, del } from './api.js';
import Calendar from './components/Calendar.jsx';
import Tasks from './components/Tasks.jsx';
import Settings from './components/Settings.jsx';
import VoiceModal from './components/Voice.jsx';
import { TaskModal, EventModal, ProjectModal } from './components/Modals.jsx';

function Login({ onLogin }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const submit = async (e) => {
    e.preventDefault();
    try {
      const res = await post('/auth/login', { password });
      localStorage.setItem('flow_token', res.token);
      onLogin();
    } catch {
      setError('Wrong password');
    }
  };
  return (
    <div className="login-screen">
      <form className="login-card" onSubmit={submit}>
        <div className="logo big">◆ Flow</div>
        <p>This instance is password protected.</p>
        <input
          type="password"
          placeholder="Password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus
        />
        {error && <div className="error">{error}</div>}
        <button type="submit" className="btn primary">Sign in</button>
      </form>
    </div>
  );
}

function timeAgo(ts) {
  const mins = Math.round((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function NotificationsPanel({ notifications, onClose, onClear }) {
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal notif-panel">
        <div className="modal-header">
          <h2>Notifications</h2>
          <button className="icon-btn" onClick={onClose}>✕</button>
        </div>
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
      </div>
    </div>
  );
}

export default function App() {
  const [authState, setAuthState] = useState('loading'); // loading | login | ready | error
  const [view, setView] = useState('calendar');
  const [tasks, setTasks] = useState([]);
  const [projects, setProjects] = useState([]);
  const [events, setEvents] = useState([]);
  const [buddies, setBuddies] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [schedule, setSchedule] = useState({ blocks: [], health: {} });
  const [settings, setSettings] = useState(null);
  const [modal, setModal] = useState(null);
  const [toast, setToast] = useState('');

  const refresh = useCallback(async () => {
    const [t, p, e, s, st, b, n] = await Promise.all([
      get('/tasks'), get('/projects'), get('/events'), get('/schedule'),
      get('/settings'), get('/buddies'), get('/notifications'),
    ]);
    setTasks(t); setProjects(p); setEvents(e); setSchedule(s);
    setSettings(st); setBuddies(b); setNotifications(n);
  }, []);

  useEffect(() => {
    const onUnauthorized = () => setAuthState('login');
    window.addEventListener('flow:unauthorized', onUnauthorized);
    return () => window.removeEventListener('flow:unauthorized', onUnauthorized);
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const { required } = await get('/auth');
        if (required && !localStorage.getItem('flow_token')) {
          setAuthState('login');
          return;
        }
        await refresh();
        setAuthState('ready');
      } catch {
        setAuthState((s) => (s === 'login' ? 'login' : 'error'));
      }
    })();
  }, [refresh]);

  // Refresh every 5 minutes so the plan follows the clock and picks up
  // calendar-feed syncs and incoming buddy proposals.
  useEffect(() => {
    if (authState !== 'ready') return;
    const id = setInterval(() => refresh().catch(() => {}), 5 * 60 * 1000);
    return () => clearInterval(id);
  }, [authState, refresh]);

  const notify = (msg) => {
    setToast(msg);
    setTimeout(() => setToast(''), 3000);
  };

  const projectMap = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p])), [projects]);
  const taskMap = useMemo(() => Object.fromEntries(tasks.map((t) => [t.id, t])), [tasks]);
  const atRiskCount = useMemo(
    () => tasks.filter((t) => t.status !== 'done' && schedule.health[t.id]?.atRisk).length,
    [tasks, schedule],
  );
  const unreadCount = notifications.filter((n) => !n.read).length;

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
  if (authState === 'login') return <Login onLogin={() => window.location.reload()} />;
  if (authState === 'error') return <div className="center-screen">Could not reach the Flow Calendar server.</div>;
  if (!settings) return <div className="center-screen">Loading…</div>;

  const navItems = (
    <>
      <button className={view === 'calendar' ? 'active' : ''} onClick={() => setView('calendar')}>🗓 Calendar</button>
      <button className={view === 'tasks' ? 'active' : ''} onClick={() => setView('tasks')}>
        ☑ Tasks {atRiskCount > 0 && <span className="risk-badge">{atRiskCount}</span>}
      </button>
      <button onClick={openNotifications}>
        🔔 Alerts {unreadCount > 0 && <span className="risk-badge">{unreadCount}</span>}
      </button>
      <button className={view === 'settings' ? 'active' : ''} onClick={() => setView('settings')}>⚙ Settings</button>
    </>
  );

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="logo">◆ Flow</div>
        <nav>{navItems}</nav>
        <div className="sidebar-actions">
          <button className="btn primary block" onClick={() => setModal({ type: 'task' })}>+ New task</button>
          <button className="btn block" onClick={() => setModal({ type: 'voice' })}>🎤 Voice add</button>
          <button className="btn block" onClick={() => setModal({ type: 'event' })}>+ New event</button>
        </div>
        <div className="sidebar-projects">
          <div className="sidebar-heading">
            Projects
            <button className="icon-btn" title="New project" onClick={() => setModal({ type: 'project' })}>+</button>
          </div>
          {projects.map((p) => (
            <button key={p.id} className="project-row" onClick={() => setModal({ type: 'project', project: p })}>
              <span className="dot" style={{ background: p.color }} /> {p.name}
            </button>
          ))}
        </div>
        <div className="sidebar-footer">Auto-scheduled {schedule.blocks.length} blocks</div>
      </aside>

      <main className="main">
        {view === 'calendar' && (
          <Calendar
            events={events}
            blocks={schedule.blocks}
            health={schedule.health}
            taskMap={taskMap}
            projectMap={projectMap}
            onEditTask={(task) => setModal({ type: 'task', task })}
            onEditEvent={(event) => setModal({ type: 'event', event })}
            onCreateEvent={(start_ts) => setModal({ type: 'event', defaults: { start_ts } })}
          />
        )}
        {view === 'tasks' && (
          <Tasks
            tasks={tasks}
            health={schedule.health}
            blocks={schedule.blocks}
            projectMap={projectMap}
            refresh={refresh}
            notify={notify}
            onEdit={(task) => setModal({ type: 'task', task })}
            onNew={() => setModal({ type: 'task' })}
            onNewProject={() => setModal({ type: 'project' })}
          />
        )}
        {view === 'settings' && (
          <Settings settings={settings} buddies={buddies} refresh={refresh} notify={notify} />
        )}
      </main>

      <nav className="bottom-nav">
        <button className={view === 'calendar' ? 'active' : ''} onClick={() => setView('calendar')}>🗓<span>Plan</span></button>
        <button className={view === 'tasks' ? 'active' : ''} onClick={() => setView('tasks')}>
          ☑<span>Tasks</span>{atRiskCount > 0 && <span className="nav-dot" />}
        </button>
        <button className="mic-fab" onClick={() => setModal({ type: 'voice' })}>🎤</button>
        <button onClick={openNotifications}>🔔<span>Alerts</span>{unreadCount > 0 && <span className="nav-dot" />}</button>
        <button className={view === 'settings' ? 'active' : ''} onClick={() => setView('settings')}>⚙<span>Setup</span></button>
      </nav>

      {modal?.type === 'task' && (
        <TaskModal
          task={modal.task}
          draft={modal.draft}
          projects={projects}
          buddies={buddies}
          onClose={() => setModal(null)}
          onSaved={(msg) => { setModal(null); refresh(); notify(msg || 'Schedule updated'); }}
        />
      )}
      {modal?.type === 'event' && (
        <EventModal
          event={modal.event}
          defaults={modal.defaults}
          onClose={() => setModal(null)}
          onSaved={() => { setModal(null); refresh(); notify('Schedule updated'); }}
        />
      )}
      {modal?.type === 'project' && (
        <ProjectModal
          project={modal.project}
          onClose={() => setModal(null)}
          onSaved={() => { setModal(null); refresh(); }}
        />
      )}
      {modal?.type === 'voice' && (
        <VoiceModal
          whisperEnabled={Boolean(settings.whisper?.url)}
          onClose={() => setModal(null)}
          onDraft={(draft) => setModal({ type: 'task', draft })}
        />
      )}
      {modal?.type === 'notifications' && (
        <NotificationsPanel
          notifications={notifications}
          onClose={() => setModal(null)}
          onClear={clearNotifications}
        />
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
