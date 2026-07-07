import React, { useEffect, useState } from 'react';
import { get, post, put, del } from '../api.js';

const DAYS = [
  ['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'],
  ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday'],
];

function WorkHoursSection({ workHours, setDay }) {
  return (
    <section>
      <h2>Work hours</h2>
      <p className="hint">Tasks are only auto-scheduled inside these windows.</p>
      {DAYS.map(([key, label]) => (
        <div key={key} className="workday-row">
          <label className="workday-toggle">
            <input
              type="checkbox"
              checked={workHours[key].enabled}
              onChange={(e) => setDay(key, { enabled: e.target.checked })}
            />
            {label}
          </label>
          {workHours[key].enabled ? (
            <div className="workday-times">
              <input type="time" value={workHours[key].start} onChange={(e) => setDay(key, { start: e.target.value })} />
              <span>to</span>
              <input type="time" value={workHours[key].end} onChange={(e) => setDay(key, { end: e.target.value })} />
            </div>
          ) : (
            <span className="hint">Off</span>
          )}
        </div>
      ))}
    </section>
  );
}

function AiSection({ ollama, setOllama, notify }) {
  const [status, setStatus] = useState('');
  const test = async () => {
    setStatus('Testing…');
    try {
      const res = await post('/ai/test');
      setStatus(`✔ Connected. Models: ${res.models.slice(0, 5).join(', ') || '(none pulled yet)'}`);
    } catch (e) {
      setStatus(`✖ ${e.message}`);
    }
  };
  return (
    <section>
      <h2>AI task capture (Ollama)</h2>
      <p className="hint">
        Voice/text task creation sends your words to your own Ollama server, which extracts the title,
        description, priority, duration, deadline and project. Nothing leaves your machines.
        Save settings before testing.
      </p>
      <div className="form-grid">
        <label>
          Ollama URL
          <input value={ollama.url} placeholder="http://localhost:11434" onChange={(e) => setOllama({ url: e.target.value })} />
        </label>
        <label>
          Model
          <input value={ollama.model} placeholder="llama3.2" onChange={(e) => setOllama({ model: e.target.value })} />
        </label>
      </div>
      <div className="inline-row">
        <button type="button" className="btn" onClick={test}>Test connection</button>
        {status && <span className="hint">{status}</span>}
      </div>
    </section>
  );
}

function SourcesSection({ notify, refresh }) {
  const [sources, setSources] = useState([]);
  const [form, setForm] = useState({ name: '', type: 'ics', url: '', username: '', password: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = () => get('/sources').then(setSources).catch(() => {});
  useEffect(() => { load(); }, []);

  const add = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await post('/sources', {
        ...form,
        username: form.username || null,
        password: form.password || null,
      });
      if (res.sync?.ok) notify(`Imported ${res.sync.imported} events`);
      else if (res.sync?.error) setError(`Added, but first sync failed: ${res.sync.error}`);
      setForm({ name: '', type: 'ics', url: '', username: '', password: '' });
      await load();
      refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const sync = async (id) => {
    const res = await post(`/sources/${id}/sync`);
    notify(res.sync?.ok ? `Synced ${res.sync.imported} events` : `Sync failed: ${res.sync?.error}`);
    await load();
    refresh();
  };

  const remove = async (id) => {
    await del(`/sources/${id}`);
    await load();
    refresh();
  };

  return (
    <section>
      <h2>Calendar feeds</h2>
      <p className="hint">
        Import busy time from other calendars so Flow schedules around it. Feeds re-sync every 15 minutes
        and imported events are read-only. For Google Calendar: Settings → your calendar →
        “Integrate calendar” → copy the <b>Secret address in iCal format</b> and paste it here as an ICS feed.
        CalDAV works with Nextcloud, Radicale, Baïkal, Fastmail and others (username/password usually required).
      </p>
      {sources.map((s) => (
        <div key={s.id} className="list-row">
          <div className="list-main">
            <b>{s.name}</b> <span className="pill-tag">{s.type.toUpperCase()}</span>
            <div className="hint ellipsis">{s.url}</div>
            {s.last_error
              ? <div className="error">Last sync failed: {s.last_error}</div>
              : s.last_sync_ts && <div className="hint">Synced {new Date(s.last_sync_ts).toLocaleTimeString()}</div>}
          </div>
          <button className="btn" onClick={() => sync(s.id)}>Sync</button>
          <button className="btn danger" onClick={() => remove(s.id)}>Remove</button>
        </div>
      ))}
      <form onSubmit={add} className="form">
        <div className="form-grid">
          <label>
            Name
            <input value={form.name} placeholder="Work Google Calendar" onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          </label>
          <label>
            Type
            <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
              <option value="ics">ICS feed URL (Google secret address, .ics)</option>
              <option value="caldav">CalDAV calendar</option>
            </select>
          </label>
        </div>
        <label>
          URL
          <input value={form.url} placeholder="https://calendar.google.com/calendar/ical/…/basic.ics" onChange={(e) => setForm({ ...form, url: e.target.value })} required />
        </label>
        {form.type === 'caldav' && (
          <div className="form-grid">
            <label>
              Username
              <input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
            </label>
            <label>
              Password / app token
              <input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
            </label>
          </div>
        )}
        {error && <div className="error">{error}</div>}
        <div className="inline-row">
          <button type="submit" className="btn primary" disabled={busy}>{busy ? 'Importing…' : 'Add & import'}</button>
        </div>
      </form>
    </section>
  );
}

function BuddiesSection({ buddies, refresh, notify }) {
  const [form, setForm] = useState({ name: '', url: '', secret: '' });
  const [error, setError] = useState('');

  const add = async (e) => {
    e.preventDefault();
    setError('');
    try {
      const buddy = await post('/buddies', form);
      setForm({ name: '', url: '', secret: '' });
      notify(`Buddy added — share the secret with ${buddy.name}`);
      refresh();
    } catch (err) {
      setError(err.message);
    }
  };

  const remove = async (id) => {
    await del(`/buddies/${id}`);
    refresh();
  };

  return (
    <section>
      <h2>Buddies</h2>
      <p className="hint">
        Link a friend's Flow instance. When you create a task you can send it to their calendar instead —
        their instance finds time for it automatically, and both of you get notified if it doesn't fit.
        Setup: add them here (leave secret empty to generate one), then have them add you on their instance
        with <b>your instance's URL</b> and the <b>same secret</b>.
      </p>
      {buddies.map((b) => (
        <div key={b.id} className="list-row">
          <div className="list-main">
            <b>{b.name}</b>
            <div className="hint ellipsis">{b.url}</div>
            <div className="hint">Shared secret: <code>{b.secret}</code></div>
          </div>
          <button className="btn danger" onClick={() => remove(b.id)}>Remove</button>
        </div>
      ))}
      <form onSubmit={add} className="form">
        <div className="form-grid">
          <label>
            Name
            <input value={form.name} placeholder="Sam" onChange={(e) => setForm({ ...form, name: e.target.value })} required />
          </label>
          <label>
            Their Flow URL
            <input value={form.url} placeholder="https://flow.sam.example" onChange={(e) => setForm({ ...form, url: e.target.value })} required />
          </label>
        </div>
        <label>
          Shared secret (leave empty to generate)
          <input value={form.secret} onChange={(e) => setForm({ ...form, secret: e.target.value })} />
        </label>
        {error && <div className="error">{error}</div>}
        <div className="inline-row">
          <button type="submit" className="btn primary">Add buddy</button>
        </div>
      </form>
    </section>
  );
}

export default function Settings({ settings, buddies, refresh, notify }) {
  const [workHours, setWorkHours] = useState(settings.workHours);
  const [horizonDays, setHorizonDays] = useState(settings.horizonDays);
  const [ollama, setOllamaState] = useState(settings.ollama || { url: '', model: '' });
  const [saving, setSaving] = useState(false);

  const setDay = (key, patch) => setWorkHours((wh) => ({ ...wh, [key]: { ...wh[key], ...patch } }));
  const setOllama = (patch) => setOllamaState((o) => ({ ...o, ...patch }));

  const save = async () => {
    setSaving(true);
    try {
      await put('/settings', { workHours, horizonDays: Number(horizonDays), ollama });
      await refresh();
      notify('Settings saved — schedule replanned');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="settings-view">
      <header className="cal-header">
        <h1>Settings</h1>
        <button className="btn primary" onClick={save} disabled={saving}>
          {saving ? 'Saving…' : 'Save & replan'}
        </button>
      </header>
      <div className="settings-body">
        <WorkHoursSection workHours={workHours} setDay={setDay} />
        <section>
          <h2>Planning horizon</h2>
          <p className="hint">How many days ahead the scheduler plans.</p>
          <label className="horizon-row">
            <input type="number" min="1" max="60" value={horizonDays} onChange={(e) => setHorizonDays(e.target.value)} />
            days
          </label>
        </section>
        <AiSection ollama={ollama} setOllama={setOllama} notify={notify} />
        <SourcesSection notify={notify} refresh={refresh} />
        <BuddiesSection buddies={buddies} refresh={refresh} notify={notify} />
      </div>
    </div>
  );
}
