process.env.TZ = process.env.NUDGE_TZ ?? 'UTC';
// Unit: what Flow says, outside Flow (docs/superpowers/plans/2026-12-12-phase-7.md, "Phase 7b
// addendum", B and F): the real pass and the real deliver over generated weeks on an in-memory
// database, against a recording fetch that answers as Home Assistant is assumed to (accept, fail,
// refuse) or hangs in the middle of a request while the database is closed and opened (a restart).
// Ops: the clock, an event added, moved or removed, a task done or given a date, an answer in the
// page, a button pressed on the phone (the same answer, via home_assistant), the channel switched off
// and on, titles off and on, the token removed and entered again, nudge.send off and on, Home
// Assistant failing, refusing or hanging, a phone's report, and the database closed and opened.
// Judged through the ledger after each tick: N20 decided once, N25 one nudge one sound, N26 nothing
// with the switch off or the channel removed, N27 withdrawn on every channel it reached, N28 no
// repeats, N29 a speaker at most once and only a departure, N30 no title where it may not go, N31 no day_clear row; N24 for the
// channel: `pending.alarms` never changes unless the revision or `waiting` moved (a tick or a test that
// blocks or unblocks the channel moves `waiting`); and N32 a relayed answer is the same answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { reuseStatements } from '../support/statements.js';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { bumpRevision, revision } from '../../src/plan-store.js';
import { undo } from '../../src/undo.js';
import { writeProfile, profileValues } from '../../src/profile.js';
import { pass, passOwed, answerNudge, pendingNudges, reportAlarms, setQuiet, waitingOf } from '../../src/nudge-store.js';
import { deliver, setChannelToken, channelOf, stateOf, sendTest, BLOCKED } from '../../src/nudge-channels.js';
import { ANSWERS } from '../../src/nudges.js';
import { seeded, checkRuleCounts } from '../support/plan-corpus.js';
import { ledger, NOT_JUDGED } from '../support/ledger.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 2030-01-07 at 00:00 local. */
const MONDAY = new Date(2030, 0, 7).getTime();
const SEEDS = Number(process.env.NUDGE_SEEDS ?? 60);
const STEPS = 40;
const URL_ = 'http://ha.lan:8123';
const TOKEN = 'eyJhbGciOiJIUzI1NiJ9.channel-properties';
const OPS = ['clock', 'clock', 'clock', 'clock', 'clock', 'clock', 'clock', 'clock', 'event', 'event', 'event', 'move', 'unevent', 'done', 'date', 'answer', 'button', 'button',
  'channel', 'titles', 'token', 'switch', 'fail', 'refuse', 'missing', 'hang', 'phone', 'reopen', 'speaker', 'quiet', 'test'];
/** Words no template of Flow's says: a title found in a request is a title, not a word of Flow's own. */
const NAMES = ['Zephyrine', 'Quokkaball', 'Marrowgate', 'Tulipwick', 'Brindlemoss', 'Oxtonbury', 'Fennimore', 'Larkspurrow'];
const L = ledger();

let n = 0;
const uid = () => `id${++n}`;

function world(rnd, now) {
  const db = reuseStatements(new Database(':memory:'));
  db.pragma('foreign_keys = ON');
  migrate(db, MIGRATIONS);
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const task = db.prepare(`INSERT INTO tasks (id, title, category, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, priority, created_at, updated_at, version)
    VALUES (?, ?, ?, ?, 30, ?, ?, ?, 0, 0, 1)`);
  for (let i = int(2, 6); i > 0; i--) {
    const dated = rnd() < 0.8;
    task.run(uid(), `${NAMES[int(0, NAMES.length - 1)]} ${i}`, rnd() < 0.6 ? 'work' : 'personal', int(1, 8) * 30, dated ? now + int(1, 48) * H : null, dated && rnd() < 0.7 ? 'hard' : 'soft', 'medium');
  }
  for (let i = int(2, 6); i > 0; i--) addEvent(db, rnd, now);
  return db;
}
function addEvent(db, rnd, now) {
  const start = now + (1 + Math.floor(rnd() * 48)) * 15 * MIN;
  // Half the meetings have a way there: their time to leave is a departure a speaker may say.
  db.prepare('INSERT INTO events (id, title, start_ts, end_ts, travel_before_minutes, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 0, 0, 1)')
    .run(uid(), `${NAMES[Math.floor(rnd() * NAMES.length)]} meeting`, start, start + (1 + Math.floor(rnd() * 3)) * 30 * MIN, rnd() < 0.5 ? 15 * (1 + Math.floor(rnd() * 2)) : 0);
}
const nextDue = (db, now) => db.prepare("SELECT MIN(CASE WHEN status = 'pending' THEN due_at ELSE held_until END) AS t FROM nudges WHERE (status = 'pending' AND due_at > ?) OR (status = 'held' AND held_until > ?)").get(now, now).t;
const stands = (r, now) => r && r.status === 'sent' && now < r.expires_at;
const haRows = (db) => db.prepare("SELECT d.*, n.status AS nudge_status, n.expires_at, n.quiet, n.level, n.kind, n.sent_at AS said_at FROM nudge_deliveries d JOIN nudges n ON n.id = d.nudge_id WHERE d.channel = 'home_assistant'").all();
const nudgesJson = (db) => JSON.stringify(db.prepare('SELECT * FROM nudges ORDER BY id').all());
const speakerRows = (db) => db.prepare("SELECT d.*, n.kind, n.level, n.quiet, n.reason FROM nudge_deliveries d JOIN nudges n ON n.id = d.nudge_id WHERE d.channel = 'speaker'").all();

test(`what Flow says outside Flow (${SEEDS} seeds × ${STEPS} steps)`, async () => {
  for (let s = 1; s <= SEEDS; s++) await walk(s);
  for (const name of L.names()) L.expect(name);
});

async function walk(seed) {
  const rnd = seeded(9100 + seed * 17);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  let now = MONDAY + Math.floor(rnd() * 5) * DAY + (7 + Math.floor(rnd() * 12)) * H;
  let db = world(rnd, now);
  // The channel as the owner set it, and Home Assistant as it answers.
  const notify = { homeAssistant: { enabled: true, url: URL_, service: 'mobile_app_pixel_9', titles: rnd() < 0.5 }, speaker: { enabled: rnd() < 0.6, entity: 'assist_satellite.kitchen', tts: '' } };
  let answer = 'ok';
  const logs = [];
  // Every request: { at, kind: notify | clear, tag, outcome (ok | failed | refused | unrecorded), standing, state }.
  const calls = [];
  const breaches = [];
  let hung = null;
  const fetch = (url, init) => {
    const body = init.body ? JSON.parse(init.body) : {};
    const tag = body.data?.tag;
    const id = tag?.slice('flow-'.length);
    const row = db.prepare('SELECT * FROM nudges WHERE id = ?').get(id);
    const ch = channelOf(db, deps);
    const kind = init.method === 'GET' ? (url.endsWith('/api/services') ? 'list' : 'probe') : !url.includes('/notify/') ? 'speak' : body.message === 'clear_notification' ? 'clear' : 'notify';
    const call = { at: now, kind, tag, id, body: init.body ?? '', standing: stands(row, now), expires_at: row?.expires_at, level: row?.level, nudgeKind: row?.kind, said_at: row?.sent_at,
      on: ch.on, refused: BLOCKED.has(ch.record.state), titles: notify.homeAssistant.titles, configured: ch.configured, url, outcome: 'unrecorded' };
    calls.push(call);
    if (!ch.configured) breaches.push(`a request with no address or token: ${url}`);
    if (answer === 'hang') {
      answer = 'ok';
      return new Promise(() => { hung.resolve(); });
    }
    // Home Assistant that no longer knows the phone: the ping answers, the list lacks it, a notify is 404.
    const status = answer === 'missing' ? (kind === 'notify' || kind === 'clear' ? 404 : 200) : { ok: 200, down: 502, refuse: 401 }[answer];
    call.outcome = status === 200 ? 'ok' : status === 401 ? 'refused' : status === 404 ? 'no_service' : 'failed';
    const listed = answer === 'missing' ? {} : { mobile_app_pixel_9: {} };
    return Promise.resolve({ status, json: async () => (kind === 'list' ? [{ domain: 'notify', services: listed }] : []) });
  };
  const deps = {
    getSettings: () => ({ horizonDays: 7, notify }), refreshSeries: () => 0, makeId: uid, emit: () => bumpRevision(db), actor: 'user',
    fetch, log: (line) => logs.push(line), notify: (message) => told.push(message),
  };
  const told = [];
  let lastReading = null;
  setChannelToken(db, now, TOKEN);
  replan(db, 'test', now, deps, { inputsChanged: true });
  const changed = () => {
    try {
      replan(db, 'test', now, deps, { inputsChanged: true });
    } catch { /* a plan that fails is the tick's to retry */ }
    bumpRevision(db);
  };
  const titlesOf = () => [...db.prepare('SELECT title FROM tasks').all(), ...db.prepare('SELECT title FROM events').all()].map((x) => x.title);

  for (let k = 0; k < STEPS; k++) {
    const label = `seed ${seed} step ${k}`;
    const op = k === 0 ? 'clock' : pick(OPS);
    let reported = null;
    try {
      switch (op) {
        case 'clock': {
          const next = nextDue(db, now);
          const roll = rnd();
          now = next != null && roll < 0.6 ? next : roll < 0.8 ? now + (10 + Math.floor(rnd() * 60)) * 1000 : now + (1 + Math.floor(rnd() * 90)) * MIN;
          break;
        }
        case 'event': addEvent(db, rnd, now); changed(); break;
        case 'move': case 'unevent': {
          const e = pick(db.prepare('SELECT * FROM events WHERE start_ts > ?').all(now));
          if (!e) break;
          if (op === 'move') db.prepare('UPDATE events SET start_ts = start_ts + ?, end_ts = end_ts + ? WHERE id = ?').run(30 * MIN, 30 * MIN, e.id);
          else db.prepare('DELETE FROM events WHERE id = ?').run(e.id);
          changed();
          break;
        }
        case 'done': case 'date': {
          const t = pick(db.prepare("SELECT * FROM tasks WHERE status = 'todo'").all());
          if (!t) break;
          if (op === 'done') db.prepare("UPDATE tasks SET status = 'done', completed_at = ? WHERE id = ?").run(now, t.id);
          else db.prepare("UPDATE tasks SET deadline_ts = ?, deadline_kind = 'hard' WHERE id = ?").run(now + Math.floor(rnd() * 24) * H, t.id);
          changed();
          break;
        }
        case 'answer': case 'button': {
          // The page answers any open row; the phone's button only one sent through Home Assistant.
          const rows = op === 'answer' ? db.prepare("SELECT * FROM nudges WHERE kind <> 'message' AND status = 'sent'").all()
            : db.prepare("SELECT n.* FROM nudges n JOIN nudge_deliveries d ON d.nudge_id = n.id AND d.channel = 'home_assistant' WHERE n.status = 'sent'").all();
          const row = pick(rows);
          if (!row || !ANSWERS[row.kind].length) break;
          try {
            answerNudge(db, now, deps, { id: row.id, verb: pick(ANSWERS[row.kind]), via: op === 'button' ? 'home_assistant' : 'page', actor: op === 'button' ? 'integration:t1' : 'user' });
            L.tally(`answered from the ${op === 'button' ? 'phone' : 'page'}`);
          } catch (e) {
            if (!e.code) throw e;
          }
          bumpRevision(db);
          break;
        }
        // As PUT /api/settings: a write that moves the revision.
        case 'channel': notify.homeAssistant.enabled = !notify.homeAssistant.enabled; bumpRevision(db); L.tally(notify.homeAssistant.enabled ? 'channel on' : 'channel off'); break;
        case 'titles': notify.homeAssistant.titles = !notify.homeAssistant.titles; break;
        case 'speaker': notify.speaker.enabled = !notify.speaker.enabled; break;
        case 'quiet': setQuiet(db, now, deps, rnd() < 0.5 ? { minutes: 60 } : { off: true }); bumpRevision(db); break;
        case 'token': {
          const had = channelOf(db, deps).token !== null;
          setChannelToken(db, now, had ? null : TOKEN);
          bumpRevision(db);
          L.tally(had ? 'token removed' : 'token entered');
          break;
        }
        case 'switch': {
          const on = profileValues(db).nudge.enabled;
          writeProfile(db, { values: { 'nudge.enabled': !on } }, { now });
          bumpRevision(db);
          break;
        }
        case 'test': {
          // POST /api/nudges/test: a request, and no revision (the route counts no write). (A hang is a deliver's.)
          if (answer === 'hang') break;
          const reply = await sendTest(db, now, deps);
          if (reply.error === 'refused') L.tally('a test is refused');
          break;
        }
        case 'fail': answer = answer === 'down' ? 'ok' : 'down'; L.tally('the channel fails'); break;
        case 'refuse': answer = 'refuse'; L.tally('the channel refuses'); break;
        case 'missing': answer = 'missing'; L.tally('the phone is not listed'); break;
        case 'hang': answer = 'hang'; break;
        case 'phone': {
          const ids = pendingNudges(db, now, deps).nudges.map((x) => x.id);
          reported = reportAlarms(db, now, { device: 'phone0001', ids });
          L.tally('the phone reported');
          break;
        }
        case 'reopen': {
          const copy = reuseStatements(new Database(db.serialize()));
          copy.pragma('foreign_keys = ON');
          db.close();
          db = copy;
          break;
        }
        default: throw new Error(op);
      }
    } catch (e) {
      L.check('no step throws', `${label} ${op}`, () => { throw e; });
      continue;
    }
    // A refusal is answered by a new token, as the owner would: the next op may enter one; a phone not
    // listed comes back (the companion app signed in again), and the probe finds it.
    if (answer === 'refuse' && stateOf(db).state === 'refused' && rnd() < 0.5) {
      answer = 'ok';
      setChannelToken(db, now, TOKEN);
      bumpRevision(db);
    }
    if (answer === 'missing' && rnd() < 0.1) answer = 'ok';

    // The tick: the pass, then deliver.
    const ch = channelOf(db, deps);
    const before = new Set(haRows(db).map((r) => r.nudge_id));
    const speakersBefore = new Set(speakerRows(db).map((r) => r.nudge_id));
    const quietNow = Number(db.prepare("SELECT value FROM kv WHERE key = 'nudges_quiet_until'").get()?.value ?? 0) > now;
    if (passOwed(db, now)) pass(db, now, deps);
    const made = haRows(db).filter((r) => !before.has(r.nudge_id));
    const madeSpeakers = speakerRows(db).filter((r) => !speakersBefore.has(r.nudge_id));
    const pendingSpeakers = speakerRows(db).filter((r) => r.status === 'pending').length;
    const nudgesBefore = nudgesJson(db);
    const from = calls.length;
    let p;
    hung = {};
    const crashed = new Promise((resolve) => { hung.resolve = resolve; });
    let restarted = false;
    try {
      p = deliver(db, now, deps);
      const done = await Promise.race([p.then(() => 'done'), crashed.then(() => 'crashed')]);
      if (done === 'crashed') {
        // The server stopped in the middle of the request: what was committed is all there is.
        const copy = reuseStatements(new Database(db.serialize()));
        copy.pragma('foreign_keys = ON');
        db.close();
        db = copy;
        restarted = true;
        L.tally('stopped in the middle of a request');
      }
    } catch (e) {
      L.check('no step throws', `${label} deliver`, () => { throw e; });
      continue;
    }
    const mine = calls.slice(from);
    const rows = haRows(db);
    const toldNow = told.splice(0);

    L.check('N20 decided once: a home_assistant row only for a nudge said with a sound, level 1 or more, not a message; deliver changes no column of nudges', label, () => {
      for (const r of rows) assert.ok(r.quiet === 0 && r.level >= 1 && r.kind !== 'message' && r.said_at != null, `${label}: ${r.nudge_id} given to Home Assistant (${r.kind}, level ${r.level}, quiet ${r.quiet})`);
      if (!restarted) assert.equal(nudgesJson(db), nudgesBefore, `${label}: deliver changed nudges`);
      // N1 over what reached Home Assistant: at most six in any hour.
      const sent = rows.filter((r) => r.sent_at != null).map((r) => r.said_at).sort((a, b) => a - b);
      for (let i = 6; i < sent.length; i++) assert.ok(sent[i] - sent[i - 6] >= H, `${label}: seven delivered within the hour`);
    });
    L.check('N25 one nudge, one sound: never a home_assistant row beside an armed phone row; while active the phone is told to set no alarm', label, () => {
      const both = db.prepare("SELECT p.nudge_id FROM nudge_deliveries p JOIN nudge_deliveries h ON h.nudge_id = p.nudge_id AND h.channel = 'home_assistant' WHERE p.channel LIKE 'phone:%' AND p.status = 'armed'").all();
      assert.deepEqual(both, [], `${label}: rung by both`);
      if (reported) L.tally('judged after a report');
      if (!channelOf(db, deps).active) return NOT_JUDGED;
      const pending = pendingNudges(db, now, deps);
      assert.equal(pending.alarms, false, `${label}: alarms while active`);
      assert.ok(pending.nudges.every((x) => x.alarm === null), `${label}: an alarm while active`);
    });
    L.check('N26 nothing delivered with the switch off or the channel removed: no row made, no message sent; no request at all without an address and a token', label, () => {
      assert.deepEqual(breaches, [], `${label}: ${breaches[0]}`);
      if (!ch.active) assert.deepEqual(made.map((r) => r.nudge_id), [], `${label}: a row made while the channel was not active`);
      for (const c of mine.filter((x) => x.kind === 'notify')) assert.ok(c.on && !c.refused, `${label}: a message sent with the switch off or refused`);
    });
    L.check('N27 withdrawn on every channel it reached: a clear only once it stopped standing, only for what may have reached it, tried again no sooner than 30 seconds, past three only before its time, one success', label, () => {
      for (const c of mine.filter((x) => x.kind === 'clear')) {
        assert.ok(!c.standing, `${label}: ${c.tag} cleared while it stands`);
        assert.ok(calls.some((x) => x.kind === 'notify' && x.tag === c.tag), `${label}: ${c.tag} cleared though never sent`);
      }
      const tags = new Set(calls.filter((x) => x.kind === 'clear').map((x) => x.tag));
      for (const tag of tags) {
        const clears = calls.filter((x) => x.kind === 'clear' && x.tag === tag);
        for (const c of clears.slice(3)) assert.ok(c.at < c.expires_at, `${label}: ${tag} cleared a fourth time after its time`);
        for (let i = 1; i < clears.length; i++) assert.ok(clears[i].at - clears[i - 1].at >= 30 * 1000, `${label}: ${tag} cleared again within 30 seconds`);
        assert.ok(clears.filter((x) => x.outcome === 'ok').length <= 1, `${label}: ${tag} cleared twice`);
      }
      if (restarted) return;
      for (const r of rows.filter((x) => !stands({ status: x.nudge_status, expires_at: x.expires_at }, now))) {
        assert.ok(!['sent', 'pending', 'failed', 'refused'].includes(r.status), `${label}: ${r.nudge_id} no longer stands and is ${r.status}`);
        if (r.status === 'cancelled') assert.ok(!calls.some((x) => x.kind === 'notify' && x.id === r.nudge_id && ['ok', 'unrecorded'].includes(x.outcome)), `${label}: ${r.nudge_id} shown, or maybe shown, and cancelled without a clear`);
      }
    });
    L.check('N28 no repeats: per nudge, requests at most one plus the failures and the unrecorded, one tag, none after a success, none when it does not stand', label, () => {
      for (const c of mine.filter((x) => x.kind === 'notify')) {
        assert.ok(c.standing && c.at < c.expires_at, `${label}: ${c.tag} sent when it did not stand`);
        if (c.level < 3 && c.nudgeKind !== 'leave' && c.nudgeKind !== 'last_call') assert.ok(c.at - c.said_at <= 15 * MIN, `${label}: ${c.tag} (gentle) sent ${(c.at - c.said_at) / MIN} minutes after it was said`);
        assert.equal(c.tag, `flow-${c.id}`);
      }
      const ids = new Set(mine.filter((x) => x.kind === 'notify').map((x) => x.id));
      for (const id of ids) {
        const sends = calls.filter((x) => x.kind === 'notify' && x.id === id);
        const first = sends.findIndex((x) => x.outcome === 'ok');
        assert.ok(first === -1 || first === sends.length - 1, `${label}: ${id} sent again after a success`);
        assert.ok(sends.length <= 1 + sends.filter((x) => x.outcome !== 'ok').length, `${label}: ${id} sent ${sends.length} times`);
      }
      if (!mine.length) return NOT_JUDGED;
    });
    L.check('N30 titles: none in a request with titles off, none in a log line; no address or token in a log', label, () => {
      const titles = titlesOf().flatMap((t) => t.toLowerCase().split(' ')).filter((w) => w.length >= 3 && !/^\d+$/.test(w) && w !== 'meeting');
      for (const c of mine.filter((x) => !x.titles)) {
        const body = c.body.toLowerCase();
        for (const t of titles) assert.ok(!body.includes(t), `${label}: "${t}" sent with titles off`);
      }
      const text = logs.join('\n').toLowerCase();
      for (const t of [...titles, URL_.toLowerCase(), TOKEN.toLowerCase()]) assert.ok(!text.includes(t), `${label}: "${t}" in a log line`);
      if (!mine.length) return NOT_JUDGED;
    });
    L.check('N29 a speaker speaks at most once, and only a departure said with sound beside a Home Assistant delivery, outside quiet', label, () => {
      for (const r of madeSpeakers) {
        assert.ok(r.kind === 'leave' && r.level < 3 && r.quiet === 0 && JSON.parse(r.reason).some((t) => t.term === 'leave_by'), `${label}: ${r.nudge_id} given to the speaker (${r.kind}, level ${r.level})`);
        assert.ok(rows.some((h) => h.nudge_id === r.nudge_id), `${label}: ${r.nudge_id} spoken without a Home Assistant delivery`);
        assert.ok(!quietNow, `${label}: ${r.nudge_id} spoken while quiet`);
      }
      const spoken = mine.filter((c) => c.kind === 'speak').length;
      const left = speakerRows(db).filter((r) => r.status === 'pending').length;
      const cancelled = speakerRows(db).filter((r) => r.status === 'cancelled').length;
      assert.ok(spoken <= pendingSpeakers - left, `${label}: ${spoken} said for ${pendingSpeakers - left} rows`);
      const said = speakerRows(db).filter((r) => r.status === 'sent' || r.status === 'failed').length;
      assert.ok(calls.filter((c) => c.kind === 'speak').length === said, `${label}: ${calls.filter((c) => c.kind === 'speak').length} spoken for ${said} rows (${cancelled} cancelled)`);
      for (const c of mine.filter((x) => x.kind === 'speak')) {
        const text = c.body.toLowerCase();
        for (const t of titlesOf().flatMap((x) => x.toLowerCase().split(' ')).filter((w) => w.length >= 3 && !/^\d+$/.test(w) && w !== 'meeting')) assert.ok(!text.includes(t), `${label}: "${t}" said on a speaker`);
      }
      if (!madeSpeakers.length && !spoken) return NOT_JUDGED;
      L.tally('said on a speaker', spoken);
    });
    L.check('H2 a phone not listed is asked again every 15 minutes while the channel is on, and only a 401 or 403 is said to be the token', label, () => {
      for (const m of toldNow.filter((x) => /token/i.test(x))) assert.ok(mine.some((c) => c.outcome === 'refused'), `${label}: "${m}" said with no 401 or 403`);
      const after = channelOf(db, deps);
      if (restarted || after.record.state !== 'no_service' || !after.on || !after.configured) return NOT_JUDGED;
      assert.ok(now - (after.record.probed_at ?? after.record.since) < 15 * MIN, `${label}: no_service and not asked since ${after.record.probed_at}`);
    });
    L.check('H3 while the state is refused no request is made until the owner changes the channel or tests it', label, () => {
      if (ch.record.state !== 'refused') return NOT_JUDGED;
      assert.deepEqual(mine.map((c) => `${c.kind} ${c.outcome}`), [], `${label}: refused, and asked by itself`);
    });
    L.check('N24 pending.alarms never changes without the revision or waiting changing (the channel refusing, a test refused, the phone not listed, a probe answered)', label, () => {
      const reading = { revision: revision(db), waiting: waitingOf(db), alarms: pendingNudges(db, now, deps).alarms };
      const last = lastReading;
      lastReading = reading;
      if (!last || last.revision !== reading.revision || last.waiting !== reading.waiting) return NOT_JUDGED;
      assert.equal(reading.alarms, last.alarms, `${label}: alarms ${last.alarms} → ${reading.alarms} after ${op}, and neither number moved`);
    });
    L.check('N31 answers, never alerts: no row of kind day_clear, and no delivery names one', label, () => {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM nudges WHERE kind = 'day_clear'").get().n, 0, `${label}: a day_clear row`);
    });
    for (const c of mine) L.tally(`${c.kind} ${c.outcome}`);
  }
  db.close();
}

test('the walk is not trivial', (t) => {
  const names = ['said on a speaker', 'notify ok', 'notify failed', 'notify refused', 'notify unrecorded', 'clear ok', 'clear failed', 'channel on', 'channel off', 'token removed', 'token entered',
    'the channel fails', 'the channel refuses', 'a test is refused', 'the phone is not listed', 'probe ok', 'list ok', 'notify no_service', 'stopped in the middle of a request', 'answered from the page', 'answered from the phone', 'the phone reported', 'judged after a report'];
  t.diagnostic(names.map((x) => `${x}: ${L.count(x)}`).join(', '));
  for (const name of names) assert.ok(L.count(name) >= 3, `${name}: ${L.count(name)}`);
});

// N32: the same ops on two databases; in one a page's answer, in the other the button relayed.
test('N32 a relayed answer is the same answer: every table equal but for answered_via and the actor; idempotent; the same undo', async () => {
  let judged = 0;
  for (let seed = 1; seed <= 30 && judged < 12; seed++) {
    const rnd = seeded(5300 + seed * 7);
    let now = MONDAY + Math.floor(rnd() * 5) * DAY + (8 + Math.floor(rnd() * 8)) * H;
    const db = world(rnd, now);
    const notify = { homeAssistant: { enabled: true, url: URL_, service: 'mobile_app_pixel_9', titles: true }, speaker: { enabled: false, entity: '', tts: '' } };
    const deps = (target) => ({
      getSettings: () => ({ horizonDays: 7, notify }), refreshSeries: () => 0, makeId: uid, emit: () => bumpRevision(target), actor: 'user',
      fetch: async () => ({ status: 200, json: async () => [] }), log: () => {}, notify: () => {},
    });
    setChannelToken(db, now, TOKEN);
    replan(db, 'test', now, deps(db), { inputsChanged: true });
    // Walk the clock until something is said through Home Assistant.
    let row = null;
    for (let i = 0; i < 40 && !row; i++) {
      now = nextDue(db, now) ?? now + 30 * MIN;
      if (passOwed(db, now)) pass(db, now, deps(db));
      await deliver(db, now, deps(db));
      row = db.prepare("SELECT n.* FROM nudges n JOIN nudge_deliveries d ON d.nudge_id = n.id AND d.channel = 'home_assistant' AND d.status = 'sent' WHERE n.status = 'sent'").get();
    }
    if (!row) continue;
    const verbs = [...ANSWERS[row.kind], pick(rnd, ['start', 'done', 'ack', 'not_now', 'let_slip'].filter((v) => !ANSWERS[row.kind].includes(v)))];
    for (const verb of verbs) {
      const page = reuseStatements(new Database(db.serialize()));
      const relayed = reuseStatements(new Database(db.serialize()));
      const results = [];
      for (const [target, via, actor] of [[page, 'page', 'user'], [relayed, 'home_assistant', 'integration:t1']]) {
        let k = 0;
        const d = { ...deps(target), makeId: () => `made${++k}` };
        const call = () => {
          try {
            return answerNudge(target, now + 1000, d, { id: row.id, verb, via, actor });
          } catch (e) {
            return { error: e.code };
          }
        };
        const first = call();
        const counts = dump(target);
        const second = call();
        results.push({ first, second, after: dump(target), counts, d, target });
      }
      const [a, b] = results;
      assert.deepEqual(norm(a.after), norm(b.after), `seed ${seed} ${row.kind} ${verb}: the tables differ`);
      assert.deepEqual(a.first.error ?? null, b.first.error ?? null);
      if (!a.first.error) {
        assert.equal(b.second.already, true, `seed ${seed} ${verb}: not idempotent`);
        assert.deepEqual(JSON.stringify(b.counts), JSON.stringify(b.after), `seed ${seed} ${verb}: the second call wrote`);
        const line = (x) => x.target.prepare('SELECT id FROM journal ORDER BY rowid DESC LIMIT 1').get()?.id;
        if (a.first.journal) {
          undo(a.target, line(a), now + 2000, a.d);
          undo(b.target, line(b), now + 2000, b.d);
          assert.deepEqual(norm(dump(a.target)), norm(dump(b.target)), `seed ${seed} ${verb}: the undo differs`);
        }
      }
      page.close();
      relayed.close();
    }
    judged += 1;
    db.close();
  }
  assert.ok(judged >= 8, `only ${judged} seeds said something through Home Assistant`);
});

const pick = (rnd, list) => list[Math.floor(rnd() * list.length)];
/** Every table, row by row. */
function dump(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => t.name);
  return Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT * FROM "${t}"`).all()]));
}
/** What may differ: answered_via, the journal line's actor, and how long a write or a plan took (duration_ms, wherever it is kept). */
function norm(tables) {
  const out = structuredClone(tables);
  for (const r of out.nudges) delete r.answered_via;
  for (const r of out.journal) delete r.actor;
  for (const rows of Object.values(out)) {
    for (const r of rows) {
      delete r.duration_ms;
      for (const [k, v] of Object.entries(r)) {
        if (typeof v !== 'string' || !v.includes('duration_ms')) continue;
        const parsed = JSON.parse(v);
        delete parsed.duration_ms;
        r[k] = JSON.stringify(parsed);
      }
    }
  }
  return out;
}

// Each rule of this walk (the 7b rules among them) is judged on the same cases as when recorded
// (test/unit/fixtures/plan-rule-counts.json): a change that makes a rule judge less fails here.
// Recorded for the default walk only; UPDATE_RULE_COUNTS=1 records it (one file at a time).
test('every rule is judged on the cases it was judged on before', (t) => {
  if (process.env.NUDGE_SEEDS) return t.skip('a walk of other than the default seeds is not recorded');
  checkRuleCounts('nudge-channel', L, []);
});
