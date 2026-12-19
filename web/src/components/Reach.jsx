import { useEffect, useRef, useState } from 'react';
import { get, patch, post, put, serverOrigin } from '../api.js';
import {
  describeReach, describeChannelError, describeChannelTest, describeNotifyRefusal, relayYaml, briefKind, describeWeek,
} from '../utils.js';

/** How often the fold looks again for the test's button, while it waits for it, and for how long. */
export const RELAY_POLL_MS = 5000;
export const RELAY_WAIT_MS = 2 * 60 * 1000;
const OFFLINE = 'Flow could not reach the server. Nothing was changed.';
const NEW_ADDRESS = 'Paste the token again for the new address.';
const STALE = 'Couldn\'t load how Flow reaches you just now. What is shown may be out of date.';
const failure = (e) => (e instanceof TypeError ? OFFLINE : describeNotifyRefusal(e.fields) ?? e.message);
/** A speaker entity Home Assistant announces on by itself; any other needs a voice (a `tts` entity). */
const SATELLITE = /^assist_satellite\./;

/** What the phone holds beside the channel (GET /nudges/channel `phones`), in one sentence, or null. */
function phoneWords(phones) {
  if (phones?.armed > 0) return `${phones.armed === 1 ? '1 is' : `${phones.armed} are`} already set on your phone and ring there. Open Flow on the phone to hand them over.`;
  if (phones?.reporting === 0) return 'If the Flow app is on your phone, update it first: an older one keeps the alarms it set for up to two days, and they ring beside Home Assistant.';
  return null;
}

async function copy(text, notify) {
  try {
    await navigator.clipboard.writeText(text);
    notify('Copied');
  } catch {
    notify('Couldn\'t copy — select it and copy it yourself');
  }
}

/**
 * The one more step in Home Assistant that makes the buttons answer Flow: a token that can only press
 * them (POST /tokens, scope notify; shown once, as its secrets.yaml line), and the YAML to copy with
 * this server's address in it.
 */
function Relay({ notify }) {
  const [made, setMade] = useState(null); // the token, until Done: shown once and kept nowhere else
  const [note, setNote] = useState('');
  const yaml = relayYaml(serverOrigin());
  const make = async () => {
    setNote('');
    try {
      setMade((await post('/tokens', { name: 'Home Assistant buttons', scopes: ['notify'] })).token);
    } catch (e) {
      setNote(e instanceof TypeError ? OFFLINE : `Couldn't make the token: ${e.message}`);
    }
  };
  const line = made && `flow_notify_token: "Bearer ${made}"`;
  return (
    <div className="reach-relay">
      <p className="hint">Buttons on the notification need one more step in Home Assistant: a token that can only press them, and this, to copy.</p>
      {made
        ? (
          <div className="secret-panel">
            <p className="hint">For <code>secrets.yaml</code> (shown once):</p>
            <pre className="secret-line">{line}</pre>
            <div className="inline-row">
              <button type="button" className="btn" onClick={() => copy(line, notify)}>Copy the line</button>
              <button type="button" className="btn primary" onClick={() => setMade(null)}>Done</button>
            </div>
          </div>
        )
        : <button type="button" className="btn" onClick={make}>Make a token for the buttons</button>}
      {note && <p className="error" role="alert">{note}</p>}
      <pre className="secret-line" aria-label="The YAML for Home Assistant">{yaml}</pre>
      <button type="button" className="btn" onClick={() => copy(yaml, notify)}>Copy the YAML</button>
    </div>
  );
}

/**
 * Settings → "When Flow is closed" (a server from 7b on: shown when `canNudges` and GET /nudges/channel
 * answers; an older server answers 404 and nothing is shown). In the order it is met: Home Assistant's
 * address and a token (write-only), then the phone (offered from what Home Assistant lists; a field
 * only when the list cannot be read), a test whose button proves the answers come back, the switch,
 * titles, and a speaker (off). Each part saves by itself (PUT /settings { notify }); the token goes to
 * PUT /nudges/channel-token and is never read back. `pollMs`: how often the fold looks for the test's
 * button while it waits for it.
 */
export function ReachSection({ canNudges = false, notify, pollMs = RELAY_POLL_MS }) {
  const [channel, setChannel] = useState(null); // GET /nudges/channel
  const [state, setState] = useState('loading'); // loading | ready | missing (an older server) | failed
  const [url, setUrl] = useState('');
  const [token, setToken] = useState(''); // typed here; never filled from the server
  const [devices, setDevices] = useState(null); // POST /nudges/channel/devices
  const [typed, setTyped] = useState('');
  const [tested, setTested] = useState(null); // { said, at }
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [speaker, setSpeaker] = useState(null); // the speaker's form while it is open: { entity, tts }
  const [showRelay, setShowRelay] = useState(false); // the YAML again, once the buttons work (a new server address, a new token)
  const [stale, setStale] = useState(false); // a reload failed: what is shown is the last read
  const loaded = useRef(false);

  // Once read, a failed reload keeps the fold and says so (review L4); only a first read that fails replaces it.
  const load = () => get('/nudges/channel').then((c) => {
    setChannel(c);
    setState('ready');
    setStale(false);
    if (!loaded.current) setUrl(c.home_assistant?.url ?? '');
    loaded.current = true;
    return c;
  }, (e) => {
    if (loaded.current) setStale(true);
    else setState(e.status === 404 ? 'missing' : 'failed');
  });
  useEffect(() => {
    if (canNudges) load();
  }, [canNudges]);

  // After a test, the fold looks again now and then until its button was pressed (relay_ok_at), for two minutes.
  const relaySeen = channel?.home_assistant?.relay_ok_at != null;
  useEffect(() => {
    if (!tested || relaySeen) return undefined;
    const id = setInterval(() => {
      if (Date.now() - tested.at > RELAY_WAIT_MS) clearInterval(id);
      else load();
    }, pollMs);
    return () => clearInterval(id);
  }, [tested, relaySeen, pollMs]);

  if (!canNudges || state === 'missing' || state === 'loading') return null;
  if (state === 'failed') {
    return (
      <section aria-labelledby="settings-reach">
        <h2 id="settings-reach" tabIndex={-1}>When Flow is closed</h2>
        <p className="error" role="alert">Couldn't load how Flow reaches you.</p>
      </section>
    );
  }

  const ha = channel.home_assistant ?? {};
  const act = async (fn) => {
    setBusy(true);
    setNote('');
    try {
      await fn();
    } catch (e) {
      setNote(failure(e));
    } finally {
      setBusy(false);
      await load();
    }
  };
  const save = (notifyPatch) => put('/settings', { notify: notifyPatch });

  // One button for the first step: the address and the token saved, then the phones Home Assistant lists.
  // A new origin makes the server forget the token given for the old one: it is asked for again.
  const find = () => act(async () => {
    if (url.trim() !== (ha.url ?? '')) {
      await save({ homeAssistant: { url: url.trim() } });
      if (ha.token_set && !token.trim() && !(await get('/nudges/channel')).home_assistant?.token_set) {
        setNote(NEW_ADDRESS);
        return;
      }
    }
    if (token.trim()) {
      await put('/nudges/channel-token', { token: token.trim() });
      setToken('');
    }
    const found = await post('/nudges/channel/devices', {});
    setDevices(found);
    // One phone and none chosen: it is the one.
    if (found.services?.length === 1 && !ha.service) await save({ homeAssistant: { service: found.services[0] } });
  });
  const choose = (service) => act(() => save({ homeAssistant: { service } }));
  const test = () => act(async () => {
    setTested(null);
    setTested({ said: describeChannelTest(await post('/nudges/test', {})), at: Date.now() });
  });
  const toggle = (patch) => act(() => save(patch));
  // The token and the address removed, the switch off: nothing more is sent to Home Assistant.
  const forget = () => act(async () => {
    await put('/nudges/channel-token', { token: null });
    await save({ homeAssistant: { url: '', service: '', enabled: false } });
    setUrl('');
    setDevices(null);
    setTested(null);
  });

  const services = devices?.services ?? [];
  const listed = services.length > 0;
  const canSwitch = ha.enabled || ha.last_ok_at != null;
  const phones = phoneWords(channel.phones);
  const sp = channel.speaker ?? {};
  const form = speaker ?? (sp.enabled ? { entity: sp.entity ?? '', tts: sp.tts ?? '' } : null);

  return (
    <section className="reach" aria-labelledby="settings-reach">
      <h2 id="settings-reach" tabIndex={-1}>When Flow is closed</h2>
      <p className="reach-state" role="status">Home Assistant: {describeReach(ha)}</p>
      {stale && <p className="error" role="alert">{STALE}</p>}
      <p className="hint">Flow can reach your phone through Home Assistant when Flow itself is closed.</p>
      <div className="form-grid">
        <label>
          Home Assistant's address
          <input value={url} placeholder="http://homeassistant.local:8123" onChange={(e) => setUrl(e.target.value)} />
        </label>
        <label>
          Token {ha.token_set ? '(set)' : '(not set)'}
          <input
            type="password"
            autoComplete="off"
            value={token}
            placeholder={ha.token_set ? 'Set. Paste a new one to replace it' : 'A long-lived access token'}
            onChange={(e) => setToken(e.target.value)}
          />
        </label>
      </div>
      <p className="hint">The token: in Home Assistant, your profile → Security → Long-lived access tokens → Create token.</p>
      <div className="inline-row">
        <button type="button" className="btn" disabled={busy || !url.trim()} onClick={find}>Find my phone</button>
        {(ha.url || ha.token_set) && <button type="button" className="btn danger" disabled={busy} onClick={forget}>Remove the address and the token</button>}
      </div>
      {devices?.error && <p className="hint">{describeChannelError(devices.error)}</p>}
      {listed && (
        <label>
          Your phone
          <select value={ha.service ?? ''} disabled={busy} onChange={(e) => choose(e.target.value)}>
            {!services.includes(ha.service) && <option value={ha.service ?? ''}>{ha.service || 'Choose…'}</option>}
            {services.map((s) => <option key={s} value={s}>{s.replace(/^mobile_app_/, '')}</option>)}
          </select>
        </label>
      )}
      {devices?.error && devices.error !== 'refused' && devices.error !== 'not_set' && (
        <div className="inline-row">
          <label>
            Notify service
            <input value={typed} placeholder={ha.service || 'mobile_app_pixel_9'} onChange={(e) => setTyped(e.target.value)} />
          </label>
          <button type="button" className="btn" disabled={busy || !typed.trim()} onClick={() => choose(typed.trim())}>Save</button>
        </div>
      )}
      {ha.service && !listed && !devices?.error && <p className="hint">Phone: {ha.service.replace(/^mobile_app_/, '')}</p>}
      <div className="inline-row">
        <button type="button" className="btn" disabled={busy || !ha.service || !ha.token_set} onClick={test}>Send a test</button>
        {tested && <span className="hint" role="status">{tested.said}</span>}
      </div>
      {ha.service && !relaySeen && <Relay notify={notify} />}
      {ha.service && relaySeen && (
        <div className="inline-row">
          <p className="hint">The buttons work.</p>
          <button type="button" className="link-btn" aria-expanded={showRelay} onClick={() => setShowRelay(!showRelay)}>The set-up for the buttons</button>
        </div>
      )}
      {ha.service && relaySeen && showRelay && <Relay notify={notify} />}
      <label className="workday-toggle">
        <input type="checkbox" checked={Boolean(ha.enabled)} disabled={busy || !canSwitch} onChange={(e) => toggle({ homeAssistant: { enabled: e.target.checked } })} />
        Send Flow's reminders through Home Assistant
      </label>
      {!canSwitch && <p className="hint">Send a test first.</p>}
      {phones && <p className="hint">{phones}</p>}
      <label className="workday-toggle">
        <input type="checkbox" checked={ha.titles !== false} disabled={busy} onChange={(e) => toggle({ homeAssistant: { titles: e.target.checked } })} />
        Show titles in notifications
      </label>
      <p className="hint">Off: the phone shows ‘Time to leave’ without the name.</p>
      <label className="workday-toggle">
        <input
          type="checkbox"
          checked={Boolean(form)}
          disabled={busy}
          onChange={(e) => {
            if (e.target.checked) return setSpeaker({ entity: sp.entity ?? '', tts: sp.tts ?? '' });
            setSpeaker(null);
            if (sp.enabled) toggle({ speaker: { enabled: false } });
            return undefined;
          }}
        />
        Say it on a speaker (not tried yet)
      </label>
      <p className="hint">Says only that it is time to leave, never a name, never at night or while quiet. Not yet tried on a real speaker: it may say nothing.</p>
      {form && (
        <div className="form-grid">
          <label>
            Speaker
            <input value={form.entity} placeholder="assist_satellite.kitchen" onChange={(e) => setSpeaker({ ...form, entity: e.target.value })} />
          </label>
          {!SATELLITE.test(form.entity) && (
            <label>
              Voice
              <input value={form.tts} placeholder="tts.piper" onChange={(e) => setSpeaker({ ...form, tts: e.target.value })} />
            </label>
          )}
          <button
            type="button"
            className="btn"
            disabled={busy || !form.entity.trim()}
            onClick={() => toggle({ speaker: { enabled: true, entity: form.entity.trim(), tts: SATELLITE.test(form.entity) ? '' : form.tts.trim() } }).then(() => setSpeaker(null))}
          >
            Save the speaker
          </button>
        </div>
      )}
      {note && <p className="error" role="alert">{note}</p>}
    </section>
  );
}

/**
 * The last seven days (GET /briefing?kind=week, a server from Phase 11 on, `can.week`), at the foot of
 * the opened brief: its lines as plain sentences, the one suggestion last. A suggestion to pause has
 * **Pause it** (the project's own act, PATCH /projects/:id; its line goes to the undo line); one about a
 * date opens the task, one about a project opens the project; more to do than time is said plainly.
 */
function Week({ reply, onOpenTask, onOpenProject, onChanged }) {
  const [paused, setPaused] = useState(null); // null | { busy } | { done } | { note }
  if (reply.reading) return <p className="hint">Reading…</p>;
  if (reply.note) return <p className="hint">{reply.note}</p>;
  const words = describeWeek(reply.answer);
  const s = words.suggestion;
  const pause = async () => {
    setPaused({ busy: true });
    try {
      await patch(`/projects/${s.project_id}`, { status: 'paused' });
      setPaused({ done: true });
      onChanged?.();
    } catch (e) {
      setPaused({ note: e instanceof TypeError ? OFFLINE : `Couldn't pause it: ${e.message}` });
    }
  };
  const opens = s?.term === 'suggest_date' ? () => onOpenTask?.(s.task_id) : ['suggest_finish', 'suggest_time'].includes(s?.term) ? () => onOpenProject?.(s.project_id) : null;
  return (
    <section className="today-week" aria-label="The last seven days">
      {words.lines.map((line) => <p key={line}>{line}</p>)}
      {s && (
        <p>
          {opens ? <button type="button" className="link-btn" onClick={opens}>{s.said}</button> : s.said}
          {s.term === 'suggest_pause' && !paused?.done && <> <button type="button" className="btn small" disabled={paused?.busy} onClick={pause}>Pause it</button></>}
        </p>
      )}
      {paused?.done && <p className="hint">Paused.</p>}
      {paused?.note && <p className="hint">{paused.note}</p>}
    </section>
  );
}

/**
 * "Today in brief" before 5 PM by the plan's clock, "The day in review" from then and until the day's
 * rollover (`day`: GET /api/today `day`; a server from 7b on,
 * `can.brief`): a quiet link that reads GET /briefing when opened, each time, and shows the server's
 * words under it; asked again it closes. An answer, never an alert: nothing is read until it is
 * asked for. A server without the route loses the link. From Phase 11 (`canWeek`), at the foot of the
 * opened brief, a quiet link **The last seven days** reads the week each time it is opened; asked from
 * outside (`weekAsked` moves: ?do=week, the phone), the brief opens with the week read, and
 * `onWeekRead` takes the ask back.
 */
export function Brief({ now = Date.now(), day = null, canWeek = false, weekAsked = 0, onWeekRead, onOpenTask, onOpenProject, onChanged }) {
  const kind = briefKind(now, undefined, day);
  const [reply, setReply] = useState(null); // null (closed) | { spoken } | { note } | { reading }
  const [missing, setMissing] = useState(false);
  const [week, setWeek] = useState(null); // null (closed) | { reading } | { note } | { answer }
  // Each read of the week, and each close, takes a number: a reply lands only while its read is the last.
  const lastWeek = useRef(0);
  const read = async () => {
    setReply({ reading: true });
    try {
      setReply(await get(`/briefing?kind=${kind}`));
    } catch (e) {
      if (e.status === 404) return setMissing(true);
      setReply({ note: e instanceof TypeError ? 'Flow could not reach the server.' : `Couldn't read it: ${e.message}` });
    }
    return undefined;
  };
  const readWeek = async () => {
    const mine = ++lastWeek.current;
    setWeek({ reading: true });
    try {
      const answer = await get('/briefing?kind=week');
      if (mine === lastWeek.current) setWeek({ answer });
    } catch (e) {
      if (mine === lastWeek.current) setWeek({ note: e instanceof TypeError ? 'Flow could not reach the server.' : `Couldn't read it: ${e.message}` });
    }
  };
  const closeWeek = () => {
    lastWeek.current += 1;
    setWeek(null);
  };
  useEffect(() => {
    if (!weekAsked || !canWeek) return;
    read();
    readWeek();
    // Read: the ask is taken back, so that Today shown again does not read it again (review M6).
    onWeekRead?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read once each time it is asked from outside, not on every new minute or prop
  }, [weekAsked]);
  if (missing) return null;
  const ask = () => {
    if (!reply) return read();
    closeWeek();
    return setReply(null);
  };
  return (
    <div className="today-brief">
      <button type="button" className="link-btn" aria-expanded={Boolean(reply)} onClick={ask}>{kind === 'morning' ? 'Today in brief' : 'The day in review'}</button>
      {reply?.reading && <p className="hint">Reading…</p>}
      {reply?.note && <p className="hint">{reply.note}</p>}
      {reply?.spoken && <p role="status">{reply.spoken}</p>}
      {canWeek && reply && (
        <div className="today-week-link">
          <button type="button" className="link-btn" aria-expanded={Boolean(week)} onClick={() => (week ? closeWeek() : readWeek())}>The last seven days</button>
          {week && <Week reply={week} onOpenTask={onOpenTask} onOpenProject={onOpenProject} onChanged={onChanged} />}
        </div>
      )}
    </div>
  );
}
