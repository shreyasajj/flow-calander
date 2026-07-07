import React, { useState } from 'react';
import { put } from '../api.js';

const DAYS = [
  ['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'],
  ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday'],
];

export default function Settings({ settings, refresh, notify }) {
  const [workHours, setWorkHours] = useState(settings.workHours);
  const [horizonDays, setHorizonDays] = useState(settings.horizonDays);
  const [saving, setSaving] = useState(false);

  const setDay = (key, patch) => setWorkHours((wh) => ({ ...wh, [key]: { ...wh[key], ...patch } }));

  const save = async () => {
    setSaving(true);
    try {
      await put('/settings', { workHours, horizonDays: Number(horizonDays) });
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
                  <input
                    type="time"
                    value={workHours[key].start}
                    onChange={(e) => setDay(key, { start: e.target.value })}
                  />
                  <span>to</span>
                  <input
                    type="time"
                    value={workHours[key].end}
                    onChange={(e) => setDay(key, { end: e.target.value })}
                  />
                </div>
              ) : (
                <span className="hint">Off</span>
              )}
            </div>
          ))}
        </section>
        <section>
          <h2>Planning horizon</h2>
          <p className="hint">How many days ahead the scheduler plans.</p>
          <label className="horizon-row">
            <input
              type="number"
              min="1"
              max="60"
              value={horizonDays}
              onChange={(e) => setHorizonDays(e.target.value)}
            />
            days
          </label>
        </section>
      </div>
    </div>
  );
}
