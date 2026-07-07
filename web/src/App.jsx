import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { get, post } from './api.js';
import Calendar from './components/Calendar.jsx';
import Tasks from './components/Tasks.jsx';
import Settings from './components/Settings.jsx';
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

export default function App() {
  const [authState, setAuthState] = useState('loading'); // loading | login | ready
  const [view, setView] = useState('calendar');
  const [tasks, setTasks] = useState([]);
  const [projects, setProjects] = useState([]);
  const [events, setEvents] = useState([]);
  const [schedule, setSchedule] = useState({ blocks: [], health: {} });
  const [settings, setSettings] = useState(null);
  const [modal, setModal] = useState(null);
  const [toast, setToast] = useState('');

  const refresh = useCallback(async () => {
    const [t, p, e, s, st] = await Promise.all([
      get('/tasks'), get('/projects'), get('/events'), get('/schedule'), get('/settings'),
    ]);
    setTasks(t); setProjects(p); setEvents(e); setSchedule(s); setSettings(st);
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
  }, [refresh, authState === 'login' ? 'login' : 'boot']);

  // Refresh the schedule every 5 minutes so the plan follows the clock.
  useEffect(() => {
    if (authState !== 'ready') return;
    const id = setInterval(() => refresh().catch(() => {}), 5 * 60 * 1000);
    return () => clearInterval(id);
  }, [authState, refresh]);

  const notify = (msg) => {
    setToast(msg);
    setTimeout(() => setToast(''), 2500);
  };

  const projectMap = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p])), [projects]);
  const taskMap = useMemo(() => Object.fromEntries(tasks.map((t) => [t.id, t])), [tasks]);
  const atRiskCount = useMemo(
    () => tasks.filter((t) => t.status !== 'done' && schedule.health[t.id]?.atRisk).length,
    [tasks, schedule],
  );

  if (authState === 'loading') return <div className="center-screen">Loading…</div>;
  if (authState === 'login') return <Login onLogin={() => setAuthState('loading') || window.location.reload()} />;
  if (authState === 'error') return <div className="center-screen">Could not reach the Flow Calendar server.</div>;
  if (!settings) return <div className="center-screen">Loading…</div>;

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="logo">◆ Flow</div>
        <nav>
          <button className={view === 'calendar' ? 'active' : ''} onClick={() => setView('calendar')}>🗓 Calendar</button>
          <button className={view === 'tasks' ? 'active' : ''} onClick={() => setView('tasks')}>
            ☑ Tasks {atRiskCount > 0 && <span className="risk-badge">{atRiskCount}</span>}
          </button>
          <button className={view === 'settings' ? 'active' : ''} onClick={() => setView('settings')}>⚙ Settings</button>
        </nav>
        <div className="sidebar-actions">
          <button className="btn primary block" onClick={() => setModal({ type: 'task' })}>+ New task</button>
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
          />
        )}
        {view === 'settings' && <Settings settings={settings} refresh={refresh} notify={notify} />}
      </main>

      {modal?.type === 'task' && (
        <TaskModal
          task={modal.task}
          projects={projects}
          onClose={() => setModal(null)}
          onSaved={() => { setModal(null); refresh(); notify('Schedule updated'); }}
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
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
