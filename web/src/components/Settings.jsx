import { useEffect, useRef, useState } from 'react';
import { speak } from '../speech.js';
import { get, getFile, post, put, patch, del, serverOrigin } from '../api.js';
import { deviceTimeZone, allTimeZones } from '../timezone.js';
import { timeAgo, describeReading, localDay } from '../utils.js';
import { platform } from '../platform.js';
import DayShape from './DayShape.jsx';
import Changes from './Changes.jsx';
import { ReachSection } from './Reach.jsx';

const DAYS = [
  ['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'],
  ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday'],
];

/** Whether an hours day ends the next morning: an end at or before its start (a server from P4 on). */
const endsNextDay = (day) => day.enabled && day.end <= day.start;

/**
 * `overnight`: a server from P4 on, where an end at or before the start means the next day. `refused`:
 * the weekdays the server named in a refused save.
 */
function HoursSection({ id, title, hint, hours, setDay, overnight = false, refused = [] }) {
  return (
    <section aria-labelledby={id}>
      <h2 id={id} tabIndex={-1}>{title}</h2>
      <p className="hint">{hint}</p>
      {DAYS.map(([key, label]) => (
        <div key={key} className={`workday-row ${refused.includes(key) ? 'invalid' : ''}`}>
          <label className="workday-toggle">
            <input
              type="checkbox"
              checked={hours[key].enabled}
              onChange={(e) => setDay(key, { enabled: e.target.checked })}
            />
            {label}
          </label>
          {hours[key].enabled ? (
            <div className="workday-times">
              <input type="time" aria-label={`${label} from`} value={hours[key].start} onChange={(e) => setDay(key, { start: e.target.value })} />
              <span>to</span>
              <input type="time" aria-label={`${label} to`} value={hours[key].end} onChange={(e) => setDay(key, { end: e.target.value })} />
              {overnight && endsNextDay(hours[key]) && <span className="hint">ends the next day</span>}
            </div>
          ) : (
            <span className="hint">Off</span>
          )}
          {refused.includes(key) && <span className="error" role="alert">Flow can't use these times</span>}
        </div>
      ))}
    </section>
  );
}

const OUTSIDE = 'This address is not on your network. What you say, your projects\' names and the titles of your events and planned work are sent there.';
const SPEECH_OUTSIDE = 'This address is not on your network. What you say is sent there to be written down.';

/**
 * What the model is sent (a server from 9a on, GET /ai/sent), in the server's words: one sentence a
 * prompt and what no prompt holds, folded closed; only the line about an address outside the network
 * stays in view. `sent` null: not read, or not readable; nothing is shown.
 */
function ModelSent({ sent }) {
  if (!sent) return null;
  return (
    <div className="model-sent">
      {sent.address_local === false && <p className="warning">{OUTSIDE}</p>}
      <details>
        <summary>What the model is sent</summary>
        {sent.prompts.map((p) => <p key={p.id} className="hint">{p.said}</p>)}
        <p className="hint">It is never sent:</p>
        <ul className="hint">{sent.never.map((line) => <li key={line}>{line}</li>)}</ul>
      </details>
    </div>
  );
}

/** `saved` counts the saves: each reads again what is sent, so an address just saved is judged (review M7). */
function AiSection({ ollama, setOllama, whisper, setWhisper, canAssistant = false, saved = 0 }) {
  const [sent, setSent] = useState(null);
  useEffect(() => {
    if (canAssistant) get('/ai/sent').then(setSent, () => {});
  }, [canAssistant, saved]);
  // A server before review M7 sends no speech_local: only the model's address is judged, as before.
  const leaves = sent?.address_local === false || sent?.speech_local === false;
  const [status, setStatus] = useState('');
  const [whisperStatus, setWhisperStatus] = useState('');
  const [voiceStatus, setVoiceStatus] = useState('');
  const test = async () => {
    setStatus('Testing…');
    try {
      const res = await post('/ai/test');
      setStatus(`✔ Connected. Models: ${res.models.slice(0, 5).join(', ') || '(none pulled yet)'}`);
    } catch (e) {
      setStatus(`✖ ${e.message}`);
    }
  };
  const testW = async () => {
    setWhisperStatus('Testing…');
    try {
      const res = await post('/ai/whisper-test');
      setWhisperStatus(`✔ Reachable${res.models?.length ? `. Models: ${res.models.slice(0, 3).join(', ')}` : ''}`);
    } catch (e) {
      setWhisperStatus(`✖ ${e.message}`);
    }
  };
  const testVoice = async () => {
    setVoiceStatus('Speaking…');
    try {
      await speak('Hi! This is how Flow will read your plan to you.', { fallback: false });
      setVoiceStatus('✔ Done');
    } catch (e) {
      setVoiceStatus(`✖ ${e.message}`);
    }
  };
  return (
    <section aria-labelledby="settings-ai">
      <h2 id="settings-ai" tabIndex={-1}>AI task capture (Ollama)</h2>
      <p className="hint">
        Voice/text task creation sends your words to your own Ollama server, which extracts the title,
        description, priority, duration, deadline, project and whether it's work or personal.
        {leaves ? '' : ' Nothing leaves your machines.'} Save settings before testing.
      </p>
      <div role="group" aria-label="Ollama">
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
      </div>
      <ModelSent sent={sent} />
      <div role="group" aria-labelledby="settings-whisper">
        <h2 id="settings-whisper" style={{ marginTop: 20 }}>Local speech-to-text (Whisper)</h2>
        <p className="hint">
          Optional: point Flow at a self-hosted Whisper server with an OpenAI-compatible
          <code> /v1/audio/transcriptions</code> endpoint (e.g. speaches / faster-whisper-server, LocalAI).
          When set, the mic records audio and transcribes it on <b>your</b> server instead of the browser's
          built-in speech recognition. Leave the URL empty to keep using the browser.
        </p>
        {sent?.speech_local === false && <p className="warning">{SPEECH_OUTSIDE}</p>}
        <div className="form-grid">
          <label>
            Whisper URL
            <input value={whisper.url} placeholder="http://localhost:8000" onChange={(e) => setWhisper({ url: e.target.value })} />
          </label>
          <label>
            Model
            <input value={whisper.model} placeholder="whisper-1 or Systran/faster-whisper-small" onChange={(e) => setWhisper({ model: e.target.value })} />
          </label>
        </div>
        <div className="inline-row">
          <button type="button" className="btn" onClick={testW}>Test connection</button>
          {whisperStatus && <span className="hint">{whisperStatus}</span>}
        </div>
      </div>
      <h2 style={{ marginTop: 20 }}>Spoken replies (text-to-speech)</h2>
      <p className="hint">
        Turn on <b>🔈 Speak replies</b> in the AI dialog and Flow reads its answers and your plan out loud, using the
        same server's <code>/v1/audio/speech</code> (speaches with Kokoro, LocalAI…). Without a server it falls back to
        the device's own voice. Leave these empty for speaches' defaults.
      </p>
      <div className="form-grid">
        <label>
          Voice model
          <input value={whisper.ttsModel || ''} placeholder="speaches-ai/Kokoro-82M-v1.0-ONNX" onChange={(e) => setWhisper({ ttsModel: e.target.value })} />
        </label>
        <label>
          Voice
          <input value={whisper.ttsVoice || ''} placeholder="af_heart" onChange={(e) => setWhisper({ ttsVoice: e.target.value })} />
        </label>
      </div>
      <div className="inline-row">
        <button type="button" className="btn" onClick={testVoice}>Test voice</button>
        {voiceStatus && <span className="hint">{voiceStatus}</span>}
      </div>
    </section>
  );
}

function TimeZoneSection({ timeZone, setTimeZone, auto, setAuto }) {
  const device = deviceTimeZone();
  return (
    <section aria-labelledby="settings-time-zone">
      <h2 id="settings-time-zone" tabIndex={-1}>🌍 Time zone</h2>
      <p className="hint">
        Flow plans your work hours and repeating events in this zone. Following your device, it switches when you
        travel: “gym at 7 AM” stays at 7 AM local time, and fixed appointments keep their real time.
      </p>
      <label className="workday-toggle">
        <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
        Follow this device's time zone ({device.replace(/_/g, ' ')})
      </label>
      <label className="horizon-row">
        Time zone
        <input
          list="time-zones"
          value={timeZone}
          disabled={auto}
          onChange={(e) => setTimeZone(e.target.value)}
        />
        <datalist id="time-zones">
          {allTimeZones().map((z) => <option key={z} value={z} />)}
        </datalist>
      </label>
    </section>
  );
}

function PublishSection({ notify }) {
  const [token, setToken] = useState(null);
  useEffect(() => { get('/feed-info').then((d) => setToken(d.token)).catch(() => {}); }, []);
  const url = token ? `${serverOrigin()}/api/feed/${token}.ics` : '';
  const copy = async () => {
    try {
      // No clipboard API on plain-http origins; the browser may also refuse.
      await navigator.clipboard.writeText(url);
      notify('Feed URL copied');
    } catch {
      notify('Couldn\'t copy — select the URL and copy it yourself');
    }
  };
  const rotate = async () => {
    try {
      const d = await post('/feed-info/rotate');
      setToken(d.token);
      notify('New feed URL generated — re-subscribe anywhere you used the old one');
    } catch (e) {
      notify(`Couldn't regenerate the feed URL: ${e.message}`);
    }
  };
  return (
    <section aria-labelledby="settings-publish">
      <h2 id="settings-publish" tabIndex={-1}>Publish your Flow schedule</h2>
      <p className="hint">
        A secret read-only iCal feed of your scheduled blocks and events. Subscribe to it from Google Calendar
        (Other calendars → + → <b>From URL</b>), Apple Calendar, or Outlook to see your Flow plan everywhere.
        Anyone with the link can read it — regenerate it if it leaks.
      </p>
      {token && (
        <>
          <label>
            Feed URL
            <input readOnly value={url} onFocus={(e) => e.target.select()} />
          </label>
          <div className="inline-row">
            <button type="button" className="btn" onClick={copy}>Copy URL</button>
            <button type="button" className="btn danger" onClick={rotate}>Regenerate secret</button>
          </div>
        </>
      )}
    </section>
  );
}

/** Put `text` on the clipboard and say how it went. There is no clipboard API on plain-http origins. */
async function copyText(text, what, notify) {
  try {
    await navigator.clipboard.writeText(text);
    notify(`${what[0].toUpperCase()}${what.slice(1)} copied`);
  } catch {
    notify(`Couldn't copy — select the ${what} and copy it yourself`);
  }
}

/** A secret the server shows only once. It lives in the caller's state until Done is pressed. */
function SecretPanel({ label, value, children, what, notify, onDone }) {
  return (
    <div className="secret-panel">
      <label>
        {label}
        <input readOnly value={value} onFocus={(e) => e.target.select()} />
      </label>
      {children}
      <div className="inline-row">
        <button type="button" className="btn" onClick={() => copyText(value, what, notify)}>Copy {what}</button>
        <button type="button" className="btn primary" onClick={onDone}>Done</button>
      </div>
    </div>
  );
}

const OPEN_SERVER = 'This server has no sign-in, so anyone who can reach it can read and change everything. '
  + 'Set APP_PASSWORD or Authelia on the server; tokens for Home Assistant can be created after that.';

// The scopes docs/HOME_ASSISTANT.md §3 names. The API accepts any subset for those who script it.
const VOICE_SCOPES = ['say', 'read', 'signals', 'notify'];

const KNOWS = 'What Flow knows right now';
const KNOWS_EXPLAINED = 'Two of bed, phone and computer within 20 minutes start your day. Away keeps the speaker quiet.';
const CLEAR_SIGNALS = 'This removes what your sensors told Flow. Flow follows each one from its next change.';

/**
 * Settings → Home Assistant → What Flow knows right now (a server from 12b on, `can.signals`): each
 * reading read from GET /signals, one line in the server's sentence with where it came from and why Flow
 * goes by nothing when it does; **That's wrong** on a line Flow believes (POST /signals/doubt); one
 * **Clear** for every reading (asks once; POST /signals/clear); and one sentence of what they do. No
 * field, no switch, no Add. With no reading, or a list that cannot be read: nothing.
 */
function SignalsKnown() {
  const [readings, setReadings] = useState([]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const read = () => get('/signals').then(
    (r) => setReadings((Array.isArray(r?.readings) ? r.readings : []).filter((x) => describeReading(x))),
    () => setReadings([]),
  );
  useEffect(() => { read(); }, []);
  if (!readings.length) return null;
  const act = async (request) => {
    setBusy(true);
    setNote(null);
    try {
      await request();
    } catch (e) {
      setNote(e instanceof TypeError ? UNREACHED : `Couldn't change it: ${e.message}`);
    }
    await read();
    setBusy(false);
  };
  const clear = () => (window.confirm(CLEAR_SIGNALS) ? act(() => post('/signals/clear', {})) : undefined);
  const now = Date.now();
  return (
    <div className="signals-known" role="group" aria-labelledby="signals-known">
      <h3 id="signals-known">{KNOWS}</h3>
      <ul className="signals-list">
        {readings.map((r) => (
          <li key={r.key}>
            <span>{describeReading(r, now)}</span>
            {r.doubted !== true && (
              <> <button type="button" className="link-btn" disabled={busy} aria-label={`That's wrong: ${r.said}`} onClick={() => act(() => post('/signals/doubt', { key: r.key }))}>That's wrong</button></>
            )}
          </li>
        ))}
      </ul>
      <p className="hint">{KNOWS_EXPLAINED}</p>
      <button type="button" className="btn small" disabled={busy} onClick={clear}>Clear</button>
      {note && <p className="hint" role="status">{note}</p>}
    </div>
  );
}

function IntegrationsSection({ auth, notify, canSignals = false }) {
  const [tokens, setTokens] = useState(null); // null: still loading
  const [state, setState] = useState('loading'); // loading | ready | missing (older server) | failed
  const [name, setName] = useState('Home Assistant');
  const [created, setCreated] = useState(null); // { name, token } until Done: never stored anywhere else
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => get('/tokens').then(
    (list) => { setTokens(list); setState('ready'); },
    (e) => setState(e.status === 404 ? 'missing' : 'failed'),
  );
  useEffect(() => { load(); }, []);

  if (state === 'missing' || state === 'loading') return null;

  const create = async (e) => {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      const res = await post('/tokens', { name, scopes: VOICE_SCOPES });
      setCreated({ name: res.name, token: res.token });
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id) => {
    if (!window.confirm('Home Assistant will stop working with Flow until you give it a new token.')) return;
    try {
      await del(`/tokens/${id}`);
    } catch (err) {
      notify(`Couldn't revoke the token: ${err.message}`);
      return;
    }
    await load();
  };

  return (
    <section aria-labelledby="settings-integrations">
      <h2 id="settings-integrations" tabIndex={-1}>Home Assistant and other voice devices</h2>
      {state === 'failed' && <p className="error" role="alert">Couldn't load tokens</p>}
      {state === 'ready' && auth?.required === false && <p className="hint warn">{OPEN_SERVER}</p>}
      {state === 'ready' && auth?.required !== false && (
        <>
          <p className="hint">
            A token lets a voice assistant tell Flow things and ask what is planned. It can do nothing else.
            See docs/HOME_ASSISTANT.md for the configuration.
          </p>
          {created && (
            <SecretPanel label="Token" value={created.token} what="token" notify={notify} onDone={() => setCreated(null)}>
              <p className="hint">For <code>secrets.yaml</code>:</p>
              <pre className="secret-line">{`flow_token: "Bearer ${created.token}"`}</pre>
              <p className="hint">This is shown once. Flow keeps only a fingerprint of it.</p>
            </SecretPanel>
          )}
          {tokens.filter((t) => !t.revoked_at).map((t) => (
            <div key={t.id} className="list-row">
              <div className="list-main">
                <b>{t.name}</b>
                <div className="hint">{t.last_used_at ? `last used ${timeAgo(t.last_used_at)}` : 'never used'}</div>
              </div>
              <button className="btn danger" onClick={() => revoke(t.id)}>Revoke</button>
            </div>
          ))}
          <form onSubmit={create} className="form">
            <label>
              Name
              <input value={name} onChange={(e) => setName(e.target.value)} required />
            </label>
            {error && <div className="error" role="alert">{error}</div>}
            <div className="inline-row">
              <button type="submit" className="btn primary" disabled={busy}>Create token</button>
            </div>
          </form>
        </>
      )}
      {canSignals && <SignalsKnown />}
    </section>
  );
}

/** What the owner's address in a calendar is said as (review M9). */
export function ownAddressLine(source) {
  if (source.own_address_given === 'none') return 'Your address in this calendar: none. Nothing from it is treated as declined.';
  if (source.own_address_given) return `Your address in this calendar: ${source.own_address_given}.`;
  if (source.own_address) return `Your address in this calendar: ${source.own_address}, found from the calendar. If it is not yours, give yours.`;
  return 'Your address in this calendar: not known. Nothing from it is treated as declined.';
}

/**
 * The calendar's own address, given by the owner (PATCH /api/sources/:id): an address, "none", or
 * empty to find it from the calendar again. What is found is shown, so a partner's address taken for
 * the owner's can be seen.
 */
function OwnAddress({ source, notify, saved }) {
  const [value, setValue] = useState(source.own_address_given ?? '');
  const [error, setError] = useState('');
  const save = async (e) => {
    e.preventDefault();
    setError('');
    try {
      await patch(`/sources/${source.id}`, { own_address: value.trim() === '' ? null : value.trim() });
      notify(`Saved the address for ${source.name}`);
      await saved();
    } catch (err) {
      setError(err.message);
    }
  };
  return (
    <form className="inline-row" onSubmit={save}>
      <div className="hint">{ownAddressLine(source)}</div>
      <label>
        Your address in {source.name}
        <input value={value} placeholder="found from the calendar; or none" onChange={(e) => setValue(e.target.value)} />
      </label>
      <button type="submit" className="btn">Save address</button>
      {error && <div className="error" role="alert">{error}</div>}
    </form>
  );
}

function SourcesSection({ notify, refresh }) {
  const [sources, setSources] = useState([]);
  const [form, setForm] = useState({ name: '', type: 'ics', url: '', username: '', password: '', push_enabled: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = () => get('/sources').then(setSources).catch(() => {});
  useEffect(() => { load(); }, []);
  // How many events ahead hold no time (a server from 8a on, E2): marked free or declined.
  const [notHeld, setNotHeld] = useState(0);
  useEffect(() => { get('/status').then((s) => setNotHeld(s.plan?.events_not_held ?? 0), () => {}); }, []);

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
      if (res.sync.ok) notify(`Imported ${res.sync.imported} events${res.push?.pushed ? `, pushed ${res.push.pushed} blocks` : ''}`);
      else setError(`Added, but first sync failed: ${res.sync.error}`);
      setForm({ name: '', type: 'ics', url: '', username: '', password: '', push_enabled: false });
      await load();
      refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const sync = async (id) => {
    try {
      const res = await post(`/sources/${id}/sync`);
      notify(res.sync.ok ? `Synced ${res.sync.imported} events` : `Sync failed: ${res.sync.error}`);
    } catch (e) {
      notify(`Sync failed: ${e.message}`);
    }
    await load();
    refresh();
  };

  const remove = async (id) => {
    try {
      await del(`/sources/${id}`);
    } catch (e) {
      notify(`Couldn't remove the feed: ${e.message}`);
      return;
    }
    await load();
    refresh();
  };

  return (
    <section aria-labelledby="settings-feeds">
      <h2 id="settings-feeds" tabIndex={-1}>Calendar feeds</h2>
      <p className="hint">
        Import busy time from other calendars so Flow schedules around it. Feeds re-sync every 15 minutes
        and imported events are read-only. For Google Calendar: Settings → your calendar →
        “Integrate calendar” → copy the <b>Secret address in iCal format</b> and paste it here as an ICS feed.
        CalDAV works with Nextcloud, Radicale, Baïkal, Fastmail and others (username/password usually required).
      </p>
      {notHeld > 0 && (
        <p className="hint">
          {notHeld === 1
            ? '1 event ahead is marked free or declined: it is not announced, and Flow plans over it.'
            : `${notHeld} events ahead are marked free or declined: they are not announced, and Flow plans over them.`}
        </p>
      )}
      {sources.map((s) => (
        <div key={s.id} className="list-row">
          <div className="list-main">
            <b>{s.name}</b> <span className="pill-tag">{s.type.toUpperCase()}</span>
            {Boolean(s.push_enabled) && <span className="pill-tag">TWO-WAY</span>}
            <div className="hint ellipsis">{s.url}</div>
            {s.last_error
              ? <div className="error">Last sync failed: {s.last_error}</div>
              : s.last_sync_ts && <div className="hint">Synced {new Date(s.last_sync_ts).toLocaleTimeString()}</div>}
            <OwnAddress source={s} notify={notify} saved={async () => { await load(); refresh(); }} />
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
          <>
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
            <label className="workday-toggle">
              <input
                type="checkbox"
                checked={form.push_enabled}
                onChange={(e) => setForm({ ...form, push_enabled: e.target.checked })}
              />
              Two-way: also push my Flow schedule blocks to this calendar
            </label>
          </>
        )}
        {error && <div className="error" role="alert">{error}</div>}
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
  const [added, setAdded] = useState(null); // { name, secret } until Done: the server shows it only now

  const add = async (e) => {
    e.preventDefault();
    setError('');
    try {
      const buddy = await post('/buddies', form);
      setForm({ name: '', url: '', secret: '' });
      setAdded({ name: buddy.name, secret: buddy.secret });
      notify(`Buddy added — share the secret with ${buddy.name}`);
      refresh();
    } catch (err) {
      setError(err.message);
    }
  };

  const remove = async (id) => {
    try {
      await del(`/buddies/${id}`);
    } catch (e) {
      notify(`Couldn't remove the buddy: ${e.message}`);
      return;
    }
    refresh();
  };

  return (
    <section aria-labelledby="settings-buddies">
      <h2 id="settings-buddies" tabIndex={-1}>Buddies</h2>
      <p className="hint">
        Link a friend's Flow instance. When you create a task you can send it to their calendar instead —
        their instance finds time for it automatically, and both of you get notified if it doesn't fit.
        Setup: add them here (leave secret empty to generate one), then have them add you on their instance
        with <b>your instance's URL</b> and the <b>same secret</b>. The secret is shown only when you add
        a buddy. Lost the secret? Remove the buddy and add them again.
      </p>
      {added && (
        <SecretPanel label="Shared secret" value={added.secret} what="secret" notify={notify} onDone={() => setAdded(null)}>
          <p className="hint">Share this secret with {added.name}. It is shown once.</p>
        </SecretPanel>
      )}
      {buddies.map((b) => (
        <div key={b.id} className="list-row">
          <div className="list-main">
            <b>{b.name}</b>
            <div className="hint ellipsis">{b.url}</div>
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
        {error && <div className="error" role="alert">{error}</div>}
        <div className="inline-row">
          <button type="submit" className="btn primary">Add buddy</button>
        </div>
      </form>
    </section>
  );
}

// ---------- Ways there (Phase 12a, `can.places`) ----------

const NO_WAYS = 'Flow remembers how long it takes to get to a place the first time you say. None so far.';
const SWITCH_OFF = 'This removes every stored location and remembered way. It cannot be undone.';
const UNREACHED = 'Flow could not reach the server. Nothing was changed.';
const CLEAR_ALL = (n) => `This removes all ${n} remembered ways. It cannot be undone.`;
/** After one Clear: how many events ahead went by the place (a server that says it), else just "Cleared.". */
const clearedWords = (n) => (Number.isInteger(n) ? `Cleared. ${n === 1 ? '1 event ahead no longer has' : `${n} events ahead no longer have`} a way there.` : 'Cleared.');

/**
 * One remembered way: its label, two numbers saved once when focus leaves the row (tabbing from one
 * field to the other saves nothing), and Clear. An emptied field is no change: it shows the number again.
 */
function WayRow({ place, busy, onSet, onClear }) {
  const [before, setBefore] = useState(String(place.before_minutes));
  const [after, setAfter] = useState(String(place.after_minutes));
  const leave = (e) => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    const b = before === '' ? place.before_minutes : Number(before);
    const a = after === '' ? place.after_minutes : Number(after);
    setBefore(String(b));
    setAfter(String(a));
    if (b === place.before_minutes && a === place.after_minutes) return;
    onSet(place, b, a);
  };
  // The fields stay usable while a save is out: disabling them would drop the focus that moved on.
  const field = (label, value, setValue) => (
    <input type="number" min={0} max={240} step={5} aria-label={label} value={value} onChange={(e) => setValue(e.target.value)} />
  );
  return (
    <li className="way-row" onBlur={leave}>
      <span className="way-label">{place.label}</span>
      <span className="inline-row">
        {field(`Minutes to get to ‘${place.label}’`, before, setBefore)} there,
        {field(`Minutes to get back from ‘${place.label}’`, after, setAfter)} back
        <button type="button" className="link-btn danger" disabled={busy} onClick={() => onClear({ key: place.key })}>Clear</button>
      </span>
    </li>
  );
}

/**
 * Settings → Ways there (a server from 12a on): what Flow remembers of how long it takes to get to each
 * place, read from GET /places, each changed in place (PUT /places: one act, undoable through the undo
 * line) or cleared for real (POST /places/clear), and one switch, "Keep where my events are": off asks
 * once, then clears every stored location and remembered way (`all` and `locations`); on again, the
 * next sync keeps them (PUT /profile). There is no Add: a way is remembered the first time it is given.
 * Read again after an undo (`changed`). A list that cannot be read: no section.
 */
function WaysThere({ refresh, changed }) {
  const [list, setList] = useState(null); // GET /places
  // Moves after a change that was not made, so the rows start again from what is stored; a reading
  // that changed nothing keeps each row (and the focus in it).
  const [resets, setResets] = useState(0);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const read = () => get('/places').then(setList, () => setList(null));
  useEffect(() => { read(); }, [changed]);
  if (!list) return null;
  const act = async (request, said) => {
    setBusy(true);
    setNote(null);
    try {
      const reply = await request();
      refresh?.().catch(() => {});
      if (said) setNote(said(reply));
    } catch (e) {
      setNote(e instanceof TypeError ? UNREACHED : `Couldn't change it: ${e.message}`);
      setResets((n) => n + 1);
    }
    await read();
    setBusy(false);
  };
  const set = (place, before, after) => act(() => put('/places', { key: place.key, before_minutes: before, after_minutes: after }));
  const clear = (body) => act(() => post('/places/clear', body), body.key ? (reply) => clearedWords(reply?.changed_events) : undefined);
  const clearAll = () => (window.confirm(CLEAR_ALL(list.places.length)) ? clear({ all: true }) : undefined);
  const keep = (on) => {
    if (on) return act(() => put('/profile', { values: { 'places.enabled': true } }));
    if (!window.confirm(SWITCH_OFF)) return undefined;
    return clear({ all: true, locations: true });
  };
  return (
    <section aria-labelledby="settings-ways">
      <h2 id="settings-ways" tabIndex={-1}>Ways there</h2>
      {list.places.length === 0 ? <p className="hint">{NO_WAYS}</p> : (
        <ul className="ways-list">
          {list.places.map((p) => <WayRow key={`${p.key}:${p.before_minutes}:${p.after_minutes}:${resets}`} place={p} busy={busy} onSet={set} onClear={clear} />)}
        </ul>
      )}
      {list.places.length > 1 && <button type="button" className="btn small" disabled={busy} onClick={clearAll}>Clear all</button>}
      <label className="checkbox-row">
        <input type="checkbox" checked={list.enabled} disabled={busy} onChange={(e) => keep(e.target.checked)} />
        <span>Keep where my events are</span>
      </label>
      {note && <p className="hint" role="status">{note}</p>}
    </section>
  );
}

/** Hours as a server from P4 on takes them: a day that ends at or before its start is `overnight`. */
const withOvernight = (hours) => Object.fromEntries(Object.entries(hours).map(([key, day]) => {
  const { overnight: _overnight, ...rest } = day;
  return [key, endsNextDay(rest) ? { ...rest, overnight: true } : rest];
}));

/** Hands a file to the browser to save as `name`; its address is let go a minute later, not while the browser may still read it. */
function save(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60 * 1000);
}

/** "Saturday 5 January" of a day 'YYYY-MM-DD'. */
const dayWords = (day) => {
  const [y, m, d] = day.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return `${date.toLocaleDateString([], { weekday: 'long' })} ${d} ${date.toLocaleDateString([], { month: 'long' })}`;
};

/**
 * Settings → Your data (a server from 14a on, `can.export`): where the daily copies are, what a copy
 * holds, and one button that takes everything away in one file (GET /api/export). While the last
 * daily copy could not be written (GET /api/status `database.backup.ok` false, from the day it says),
 * one sentence says so; nothing is said when all is well. Not the button inside the app's shell.
 */
function YourData() {
  const [failingSince, setFailingSince] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    get('/status').then((s) => {
      const backup = s.database?.backup;
      setFailingSince(backup?.ok === false && backup.failing_since ? backup.failing_since : null);
    }, () => {});
  }, []);
  const download = async () => {
    setBusy(true);
    setError('');
    try {
      const { blob, name } = await getFile('/export');
      save(blob, name ?? `flow-export-${localDay(Date.now())}.json`);
    } catch (e) {
      setError(`Couldn't download your data: ${e instanceof TypeError ? 'Flow could not reach the server.' : e.message}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-labelledby="settings-your-data">
      <h2 id="settings-your-data" tabIndex={-1}>Your data</h2>
      <p className="hint">
        Flow keeps a copy of its database every day for a week, in the <code>backups</code> folder beside it,
        {' '}and one from before each upgrade (the five newest).
        {' '}What you remove stays in those copies until they are replaced.
      </p>
      {failingSince && <p className="hint warn" role="status">Flow has not been able to write its daily copy since {dayWords(failingSince)}. Check the room on the disk.</p>}
      {!platform.shell && (
        <>
          <div className="inline-row">
            <button type="button" className="btn" disabled={busy} onClick={download}>{busy ? 'Preparing…' : 'Download my data'}</button>
          </div>
          <p className="hint">One file you can read. Passwords and tokens are not in it.</p>
        </>
      )}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  );
}

/** A block's name for its link: its heading without the picture it starts with. */
const blockName = (heading) => heading.textContent.replace(/^[^\p{L}]+/u, '');

/**
 * The links at the top of Settings, one to each block on the page (each a section named by its
 * heading), read from the page itself so a block a server does not have gets no link. A link moves
 * the focus to its block's heading.
 */
function JumpLinks({ body }) {
  const [blocks, setBlocks] = useState([]);
  useEffect(() => {
    const read = () => {
      const found = [...body.current.querySelectorAll('section[aria-labelledby]')]
        .map((s) => document.getElementById(s.getAttribute('aria-labelledby')))
        .filter(Boolean)
        .map((h) => [h.id, blockName(h)]);
      setBlocks((was) => (JSON.stringify(was) === JSON.stringify(found) ? was : found));
    };
    read();
    const watch = new MutationObserver(read);
    watch.observe(body.current, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, [body]);
  const jump = (e, id) => {
    e.preventDefault();
    const heading = document.getElementById(id);
    heading.scrollIntoView?.({ block: 'start' });
    heading.focus();
  };
  return (
    <nav className="jump-links" aria-label="On this page">
      {blocks.map(([id, name]) => <a key={id} href={`#${id}`} onClick={(e) => jump(e, id)}>{name}</a>)}
    </nav>
  );
}

export default function Settings({ settings, buddies, auth, refresh, notify, dayInfo = null, canNudges = false, canAssistant = false, canPlaces = false, canSignals = false, canExport = false, changed = 0 }) {
  // A server from P4 on (it describes its days): hours may pass midnight, and day shape has a section.
  const p4 = dayInfo !== null;
  const body = useRef(null);
  const [refused, setRefused] = useState({}); // { workHours: ['mon'], … } named by a refused save
  const [workHours, setWorkHours] = useState(settings.workHours);
  const [personalHours, setPersonalHours] = useState(settings.personalHours);
  const [horizonDays, setHorizonDays] = useState(settings.horizonDays);
  const [ollama, setOllamaState] = useState(settings.ollama || { url: '', model: '' });
  const [whisper, setWhisperState] = useState(settings.whisper || { url: '', model: '' });
  const [timeZone, setTimeZone] = useState(settings.timeZone || deviceTimeZone());
  const [autoTimeZone, setAutoTimeZone] = useState(settings.autoTimeZone !== false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(0);

  const setWorkDay = (key, patch) => setWorkHours((wh) => ({ ...wh, [key]: { ...wh[key], ...patch } }));
  const setPersonalDay = (key, patch) => setPersonalHours((wh) => ({ ...wh, [key]: { ...wh[key], ...patch } }));
  const setOllama = (patch) => setOllamaState((o) => ({ ...o, ...patch }));
  const setWhisper = (patch) => setWhisperState((o) => ({ ...o, ...patch }));

  const save = async () => {
    setSaving(true);
    setRefused({});
    const hours = (h) => (p4 ? withOvernight(h) : h);
    try {
      await put('/settings', { workHours: hours(workHours), personalHours: hours(personalHours), horizonDays: Number(horizonDays), ollama, whisper, timeZone, autoTimeZone });
      await refresh();
      setSaved((n) => n + 1);
      notify('Settings saved — schedule replanned');
    } catch (e) {
      // A refused hours day is marked where it is (fields such as "workHours.mon.end").
      const named = Object.keys(e.fields ?? {}).map((f) => f.split('.'));
      setRefused(Object.fromEntries(['workHours', 'personalHours'].map((area) => [area, named.filter(([a]) => a === area).map(([, day]) => day)])));
      notify(`Couldn't save settings: ${e.message}`);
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
      <div className="settings-body" ref={body}>
        <JumpLinks body={body} />
        {auth?.required === false && <div className="offline-banner">{OPEN_SERVER}</div>}
        {platform.SettingsExtra && <platform.SettingsExtra notify={notify} />}
        <HoursSection
          id="settings-work-hours"
          title="💼 Work hours"
          hint="Work tasks are auto-scheduled inside these windows."
          hours={workHours}
          setDay={setWorkDay}
          overnight={p4}
          refused={refused.workHours}
        />
        <HoursSection
          id="settings-personal-hours"
          title="🏠 Personal hours"
          hint="Home, family, errands and hobby tasks land here — evenings and weekends by default. Work and personal windows may overlap; Flow never double-books a moment."
          hours={personalHours}
          setDay={setPersonalDay}
          overnight={p4}
          refused={refused.personalHours}
        />
        {p4 && <DayShape refresh={refresh} notify={notify} />}
        {canPlaces && <WaysThere refresh={refresh} changed={changed} />}
        <TimeZoneSection
          timeZone={timeZone}
          setTimeZone={setTimeZone}
          auto={autoTimeZone}
          setAuto={(on) => { setAutoTimeZone(on); if (on) setTimeZone(deviceTimeZone()); }}
        />
        <section aria-labelledby="settings-horizon">
          <h2 id="settings-horizon" tabIndex={-1}>Planning horizon</h2>
          <p className="hint">How many days ahead the scheduler plans.</p>
          <label className="horizon-row">
            <input type="number" min="1" max="60" value={horizonDays} onChange={(e) => setHorizonDays(e.target.value)} />
            days
          </label>
        </section>
        <AiSection ollama={ollama} setOllama={setOllama} whisper={whisper} setWhisper={setWhisper} canAssistant={canAssistant} saved={saved} />
        <SourcesSection notify={notify} refresh={refresh} />
        <PublishSection notify={notify} />
        <IntegrationsSection auth={auth} notify={notify} canSignals={canSignals} />
        <ReachSection canNudges={canNudges} notify={notify} />
        <BuddiesSection buddies={buddies} refresh={refresh} notify={notify} />
        <Changes buddies={buddies} refresh={refresh} notify={notify} changed={changed} />
        {canExport && <YourData />}
      </div>
    </div>
  );
}
