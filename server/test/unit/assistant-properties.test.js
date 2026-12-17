process.env.TZ = 'UTC';
// Unit: the walk of Phase 9a (docs/superpowers/plans/2026-12-17-phase-9.md, Task 14, "Properties"):
// the naming rule, the question and its answer, "that", the three changes by voice, and what is
// remembered, by the real say(), stores, undo and scheduler on a database file (reopened for a
// restart), driven by random sequences of: a task made (titles drawn so that one, two, three and five
// share a whole name, and two share one word only); a project made, paused, activated; a sentence of
// each new form naming a task whole, by two content words, by one word, by none, or by a reference,
// from each source; an answer to the question (an ordinal, a name, "never mind", an unrelated
// sentence, a late one); a memory added by each path, found, changed, deleted, forgotten; a note said
// with and without a session; the clock moved by seconds, by more than 2 minutes and by more than 15;
// a session started and stopped; the journal's undo of the newest line; "undo that"; a restart.
// Judged after every step: AS1–AS10 as far as a store shows them, AS12 for a search by voice, and AS16.
// ASSISTANT_SEEDS=n walks other seeds (not recorded); ASSISTANT_SEED=n walks one and prints its failures whole;
// ASSISTANT_SHOW=1 prints every rule's first failures whole.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { migrate } from '../../src/migrate.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { replan } from '../../src/scheduler.js';
import { revision, getKv } from '../../src/plan-store.js';
import { applyHours } from '../../src/day-profiles.js';
import { writeProfile } from '../../src/profile.js';
import { say } from '../../src/say.js';
import { undo, UndoError } from '../../src/undo.js';
import { startSession, changeSession, extendSession } from '../../src/focus-sessions.js';
import { addCheckpoint, changeProject, createProject, ProjectError } from '../../src/projects-store.js';
import { changeTaskBy } from '../../src/tasks-store.js';
import { addMemory, findMemories, changeMemory, deleteMemory, forgetMemory } from '../../src/memory-store.js';
import { subjectOf, pendingOf, PENDING_MS, SUBJECT_MS } from '../../src/said-context.js';
import { plainWords } from '../../src/naming.js';
import { seeded, checkRuleCounts } from '../support/plan-corpus.js';
import { ledger } from '../support/ledger.js';

const MIN = 60 * 1000;
const H = 60 * MIN;
const DAY = 24 * H;
/** Monday 2030-01-07 at 00:00 UTC. */
const MONDAY = Date.UTC(2030, 0, 7);
const SEEDS = Number(process.env.ASSISTANT_SEEDS ?? 80);
const STEPS = 80;
const L = ledger();
const OPEN = "status IN ('todo', 'in_progress')";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-assistant-walk-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Titles: one alone, two, three and five of one name, one more that a name of two words also fits, and two that share one word only. */
const TITLES = [['Paint the fence', 1], ['Book flights', 2], ['Book flights to Rome', 1], ['Book flights to Oslo', 1], ['Water the plants', 3], ['File the taxes', 5], ['Fix the gate', 1], ['Fix the shed', 1], ['Clean the oven', 1]];
const PROJECTS = ['Garden', 'Kitchen', 'Kitchen', 'Garage', 'Attic'];
/** The forms that name a task, X a name or a reference, P a project's name. */
const FORMS = [
  ['task_defer', (x) => `move ${x} to tomorrow`], ['task_defer', (x) => `push ${x} to next week`], ['task_defer', (x) => `do ${x} in 3 days`],
  ['task_file', (x, p) => `file ${x} under ${p}`], ['task_done', (x) => `mark ${x} as done`], ['focus_start', (x) => `start working on ${x}`],
];
const REFS = ['that', 'it', 'this'];
const NEAR = ['the boat trailer', 'the invoice', 'the garden hose'];
const ANSWERS = ['the first one', 'the second one', 'the first one', 'number three', '2', '1', 'never mind', 'cancel', 'buy some milk'];
const WORDS = ['stopcock', 'plumber', 'meter', 'boiler', 'hinges', 'paint', 'gate', 'code', 'shelf', 'wifi', 'router', 'tiles'];
const OPS = ['task', 'task', 'project', 'project_state', 'say', 'say', 'say', 'say', 'ref', 'ref', 'answer', 'answer', 'near',
  'remember', 'remember', 'note', 'find', 'find', 'change', 'delete', 'forget', 'seconds', 'minutes', 'quarter', 'session', 'undo', 'undo_that', 'restart', 'replan', 'nudge'];
const TALLIES = ['acted on a name said whole', 'asked about two or three', 'four or more named', 'one-word near misses kept', 'answered by ordinal', 'answered by name',
  'answered by never mind', 'questions left to lapse', 'references that acted', 'references with no subject', 'references after 15 minutes', 'memories added',
  'memories added by a note with nowhere', 'recalls', 'recalls by a word said otherwise', 'overdue tasks put off', 'recalls that found nothing', 'deletes', 'forgets', 'undos', 'restarts', 'shared and kept as a thought',
  'answers to a live question', 'references after a nudge', 'filings of a title holding a connective'];

let n = 0;
const uid = () => `id${++n}`;
const TABLES = ['tasks', 'projects', 'events', 'memories', 'checkpoints', 'schedule_blocks', 'journal'];
/** Every row of the tables a write may touch, as one string. */
const rowsOf = (db, tables = TABLES) => JSON.stringify(tables.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
/** The words of a recall query, stemmed as the contract says (recomputed here, not imported). */
const SMALLWORDS = new Set(['the', 'a', 'an', 'my', 'our', 'your', 'his', 'her', 'their', 'its', 'this', 'that', 'some', 'to', 'for', 'with', 'of', 'on', 'in', 'at', 'by', 'and', 'or', 'from', 'about', 'up', 'me', 'i', 'it']);
/**
 * The walk's own reading of "named whole" (the rule of naming.js, written again so that a change to
 * the rule cannot change the judge): the title itself; or at least two of its content words, in
 * order, as whole words of the title; or (a decision taken by default after the 9a review) the content
 * words said, at least two or all of the title's, standing next to each other among the title's
 * content words ("paint fence" names "Paint the fence"). Both as words (plainWords); a leading "the"
 * or "my" is dropped.
 */
const namedWhole = (title, name) => {
  const n = name.replace(/^(?:the|my) /, '');
  const content = (w) => w.split(' ').filter((x) => x && !SMALLWORDS.has(x));
  const [said, own] = [content(n), content(title)];
  const adjacent = own.some((_, i) => said.every((w, k) => own[i + k] === w));
  if ((said.length >= 2 || (said.length > 0 && said.length === own.length)) && adjacent) return true;
  if (title !== n && !` ${title} `.includes(` ${n} `)) return false;
  return said.join(' ') === own.join(' ') || said.length >= 2;
};
/**
 * The stem as the contract says it (review M5), written again for the judge: one ending off ("ing" or
 * "ed" with a vowel before it, "es" after ss, x, z, ch or sh, or "s" not after s) when three letters
 * stay; after "ing"/"ed" an e back on "at", "bl", "iz" and on a short stem of one syllable, or a doubled
 * consonant (not l, s, z) made single; then a final e off a stem it does not keep short.
 */
const ownStem = (w) => {
  const x = w.toLowerCase().replace(/['’`]/g, '');
  const vowel = (t, i) => /[aeiou]/.test(t[i]) || (t[i] === 'y' && i > 0 && !vowel(t, i - 1));
  const shape = (t) => [...t].map((_, i) => (vowel(t, i) ? 'v' : 'c')).join('');
  const syllables = (t) => (shape(t).match(/vc/g) ?? []).length;
  const short = (t) => /cvc$/.test(shape(t)) && !/[wxy]$/.test(t);
  let stem = x;
  const verb = /^(.{3,})(ing|ed)$/.exec(x);
  if (verb && /v/.test(shape(verb[1]))) {
    stem = verb[1];
    if (/(at|bl|iz)$/.test(stem)) stem = `${stem}e`;
    else if (stem.at(-1) === stem.at(-2) && !/[aeioulsz]/.test(stem.at(-1))) stem = stem.slice(0, -1);
    else if (syllables(stem) === 1 && short(stem)) stem = `${stem}e`;
  } else if (/(ss|x|z|ch|sh)es$/.test(x) && x.length >= 5) stem = x.slice(0, -2);
  else if (/[^s]s$/.test(x) && x.length >= 4) stem = x.slice(0, -1);
  if (stem.endsWith('e') && stem.length >= 4) {
    const less = stem.slice(0, -1);
    if (syllables(less) > 1 || (syllables(less) === 1 && !short(less))) stem = less;
  }
  return stem;
};
const wordsOf = (text) => String(text).toLowerCase().replace(/['’`]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);

test(`the assistant, as a service (${SEEDS} seeds × ${STEPS} steps)`, async () => {
  // ASSISTANT_SEED=n walks that seed alone (to read one failure whole).
  for (let s = 1; s <= SEEDS; s++) if (!process.env.ASSISTANT_SEED || Number(process.env.ASSISTANT_SEED) === s) await walk(s);
  if (process.env.ASSISTANT_SEED || process.env.ASSISTANT_SHOW) for (const name of L.names()) for (const f of L.failures(name)) console.log(`FAIL ${name}\n${f}`);
  const broken = L.broken();
  assert.equal(broken.length, 0, `${broken.length} rules break:\n${broken.join('\n')}`);
  for (const name of L.names()) L.expect(name);
  console.log(`tallies: ${JSON.stringify(Object.fromEntries(TALLIES.map((t) => [t, L.count(t)])))}`);
});

async function walk(seed) {
  const rnd = seeded(91000 + seed * 53);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const file = path.join(dir, `walk-${seed}.db`);
  let now = MONDAY + Math.floor(rnd() * 4) * DAY + (9 + Math.floor(rnd() * 6)) * H;
  let db;
  const planDeps = { getSettings: () => ({ horizonDays: 7 }), refreshSeries: () => 0, makeId: uid, emit: () => {} };
  const open = () => {
    db = new Database(file);
    db.pragma('foreign_keys = ON');
    migrate(db, MIGRATIONS);
  };
  open();
  const week = (start, end) => Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, { enabled: true, start, end }]));
  applyHours(db, 'work', week('08:00', '20:00'), { now: 0, makeId: uid });
  writeProfile(db, { values: { 'projects.active_limit': 3 } }, { now: 0 });
  const deps = {
    makeId: uid, now: () => now, interpret: async () => {},
    undo: (id, at, who) => undo(db, id, at, { ...planDeps, ...who }),
    focus: (at, verb, options, who) => (verb === 'start' ? startSession(db, at, planDeps, { ...options, ...who })
      : verb === 'extend' ? extendSession(db, at, planDeps, { ...options, ...who }) : changeSession(db, at, planDeps, verb, who)),
    checkpoint: (at, body, who) => addCheckpoint(db, at, planDeps, body, who),
    projectState: (at, id, body, who) => changeProject(db, at, planDeps, id, body, who),
    changeTask: (at, task, body, who, edit) => changeTaskBy(db, at, planDeps, task, body, who, edit),
    memoryAdd: (at, body, who) => addMemory(db, at, body, who, { makeId: uid }),
    memories: (at, query, filters) => findMemories(db, query, filters),
  };
  const who = { actor: 'user' };
  const openTasks = () => db.prepare(`SELECT * FROM tasks WHERE ${OPEN} ORDER BY created_at, rowid`).all();
  const projects = () => db.prepare("SELECT * FROM projects WHERE status NOT IN ('done', 'dropped') ORDER BY created_at, rowid").all();
  const memories = () => db.prepare('SELECT * FROM memories ORDER BY rowid').all();
  const session = () => db.prepare('SELECT * FROM focus_sessions WHERE open = 1').get();
  const forgotten = new Map();
  let marker = 0;
  /** The newest act (a line that can be undone) and the rows before it, for AS5. */
  let lastAct = null;
  /** When the newest question was asked and how it was answered, for AS3. */
  let asked = null;
  let answeredText = null;
  /** The options of the question that answer was to (a filing asks a second question, for the project). */
  let answeredFor = null;
  let answeredLine = null;
  /** The device the answer came from: the same words from it within two minutes are one capture (capture.js). */
  let answeredSource = null;

  for (const [title, copies] of TITLES) for (let i = 0; i < copies; i++) if (rnd() < 0.7) insertTask(title);
  for (const name of PROJECTS.slice(0, 2 + Math.floor(rnd() * 3))) db.prepare('INSERT INTO projects (id, name, color, created_at, status) VALUES (?, ?, ?, ?, ?)').run(uid(), name, '#123456', now - DAY, 'active');
  replan(db, 'test', now, planDeps, { inputsChanged: true });

  function insertTask(title) {
    const dated = rnd() < 0.3;
    // Some wait on someone: a change by voice never touches the wait (AS6).
    const waits = rnd() < 0.2;
    db.prepare(`INSERT INTO tasks (id, title, duration_minutes, min_chunk_minutes, deadline_ts, deadline_kind, priority, waiting_on, waiting_since, created_at, updated_at, version)
      VALUES (?, ?, ?, 30, ?, ?, 'medium', ?, ?, ?, ?, 1)`).run(uid(), title, (1 + Math.floor(rnd() * 4)) * 30, dated ? now + (Math.floor(rnd() * 6) - 1) * DAY : null, dated ? 'hard' : 'soft',
      waits ? 'Sam' : null, waits ? now : null, now, now);
  }
  const markerWord = () => `zq${seed}x${++marker}`;

  /** One sentence said, judged by AS1–AS7 as they apply. → the reply */
  async function sayIt(label, text, { form = null, name = null, ref = false, source = pick(['voice', 'app', 'home_assistant']), token = rnd() < 0.2 } = {}) {
    const before = { open: openTasks(), rows: rowsOf(db), rev: revision(db), subject: subjectOf(db, now), pending: pendingOf(db, now), session: session(),
      line: db.prepare('SELECT COALESCE(MAX(rowid), 0) AS n FROM journal').get().n };
    const principal = token ? { kind: 'token', id: 'tok1', scopes: ['say'] } : { kind: 'session' };
    const reply = await say(db, { text, source }, undefined, principal, deps);
    return Object.assign(judge(label, text, { form, name, ref, before, principal, reply }), { source });
  }

  function judge(label, text, { form, name, ref, before, principal, reply }) {
    const capture = reply.body.capture;
    // The lines this sentence wrote now (a repeat within two minutes is answered from the first one's).
    const lines = capture ? db.prepare("SELECT * FROM journal WHERE capture_id = ? AND kind = 'action' AND undone_at IS NULL AND rowid > ? ORDER BY rowid").all(capture.id, before.line) : [];
    const fits = name ? before.open.filter((t) => namedWhole(plainWords(t.title), name)) : [];
    // AS5: every line is an act of whoever said it.
    L.check('AS5 every write is one act, the owner\'s', label, () => {
      for (const l of lines) assert.equal(l.actor, principal.kind === 'token' ? 'integration:tok1' : 'user', `${label}: ${l.verb}`);
    });
    if (form) {
      L.check('AS1 one naming rule: an act changed only the record named whole and alone, the subject of a reference, or the option chosen', label, () => {
        const allowed = new Set();
        if (ref && before.subject) allowed.add(before.subject.id);
        if (!ref && fits.length === 1) allowed.add(fits[0].id);
        // A start by name closes the session that was open, as the page's start does (its line names that task).
        if (form === 'focus_start' && before.session) allowed.add(before.session.task_id);
        for (const l of lines.filter((x) => x.entity_type === 'task')) assert.ok(allowed.has(l.entity_id), `${label}: "${text}" changed ${l.entity_id} (${l.verb}); allowed ${[...allowed]}`);
        if (lines.length && !ref && fits.length === 1) L.tally('acted on a name said whole');
      });
      // A name holding a word of the form ("file book flights to rome under …") is read where the task and the project are named whole (review, flagged 5).
      if (form === 'task_file' && !ref && fits.length === 1 && !before.pending && /\b(?:to|under|in|into)\b/.test(name)) {
        L.check('AS2 a filing is read where the task and the project are named whole', label, () => {
          assert.equal(db.prepare('SELECT kind FROM captures WHERE id = ?').get(capture.id).kind, 'command', `${label}: "${text}"`);
          L.tally('filings of a title holding a connective');
        });
      }
      if (!ref && fits.length >= 2 && !before.session && !before.pending) {
        L.check('AS2 unsure writes nothing: two or three are asked about, oldest first; four or more are not', label, () => {
          assert.equal(rowsOf(db), before.rows, `${label}: "${text}" wrote`);
          assert.equal(revision(db), before.rev, label);
          const want = [...fits].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1)).map((t) => t.id);
          if (fits.length <= 3) {
            assert.deepEqual(reply.body.follow_up?.options.map((o) => o.id), want, `${label}: "${text}"`);
            L.tally('asked about two or three');
            asked = { at: now, options: reply.body.follow_up.options, form };
            answeredText = null;
          } else {
            assert.equal(reply.body.follow_up ?? null, null, label);
            L.tally('four or more named');
          }
        });
      }
      if (ref && !before.subject && !before.pending) {
        L.check('AS4 a reference with no subject changes nothing and stores no thought', label, () => {
          assert.deepEqual(lines, [], label);
          assert.equal(db.prepare('SELECT kind FROM captures WHERE id = ?').get(capture.id).kind, 'command', label);
          L.tally('references with no subject');
        });
      }
      if (ref && before.subject && lines.length) L.tally('references that acted');
      for (const l of lines.filter((x) => ['task.defer', 'task.file', 'task.done'].includes(x.verb))) {
        const was = before.open.find((t) => t.id === l.entity_id);
        const is = db.prepare('SELECT * FROM tasks WHERE id = ?').get(l.entity_id);
        L.check('AS6 nothing is set that was not said', label, () => {
          const own = { 'task.defer': ['earliest_start_ts'], 'task.file': ['project_id'], 'task.done': ['status', 'completed_at', 'done_minutes', 'done_at'] }[l.verb];
          const changed = Object.keys(is).filter((k) => JSON.stringify(is[k]) !== JSON.stringify(was[k]));
          for (const k of changed) assert.ok([...own, 'updated_at', 'version'].includes(k), `${label}: ${l.verb} changed ${k}`);
        });
        // A date still to come is not passed; a task whose date has passed may be put off (review M8).
        if (l.verb === 'task.defer' && was.deadline_ts != null && was.deadline_ts <= now) L.tally('overdue tasks put off');
        if (l.verb === 'task.defer' && was.deadline_ts != null && was.deadline_ts > now) {
          L.check('AS7 a date is not passed', label, () => {
            const day = (ts) => new Date(ts).setUTCHours(0, 0, 0, 0);
            assert.ok(day(is.earliest_start_ts) <= day(was.deadline_ts), `${label}: moved past its date`);
          });
        }
      }
      if (reply.body.results?.[0]?.data?.code === 'past_date') {
        L.check('AS7 a task whose date has passed may be put off', label, () => {
          const t = db.prepare('SELECT deadline_ts FROM tasks WHERE id = ?').get(reply.body.results[0].data.task_id);
          assert.ok(t.deadline_ts > now, `${label}: "${text}" refused, its date passed`);
        });
      }
      const acted = lines.find((l) => l.entity_type === 'task' && ['task.defer', 'task.file', 'task.done', 'focus.start'].includes(l.verb));
      if (acted) {
        L.check('AS4 "that" is the one task Flow just named', label, () => {
          const open1 = db.prepare(`SELECT 1 FROM tasks WHERE id = ? AND ${OPEN}`).get(acted.entity_id);
          assert.deepEqual(subjectOf(db, now)?.id ?? null, open1 ? acted.entity_id : null, label);
        });
      }
    }
    // A question asked anew: no answer is given to it yet.
    if (reply.body.follow_up) {
      asked = { at: now, options: reply.body.follow_up.options, form };
      answeredText = null;
      answeredFor = null;
    }
    // One line in the step: its undo gives back the rows as they were before the sentence (a start that
    // closed another session, or settled one that lapsed, wrote that session's line too, so the rows are not judged then).
    const all = db.prepare('SELECT COUNT(*) AS n FROM journal WHERE rowid > ?').get(before.line).n;
    if (lines.length) lastAct = { id: lines.at(-1).id, rows: lines.length === 1 && all === 1 ? before.rows : null, verb: lines.at(-1).verb };
    return reply;
  }

  for (let k = 0; k < STEPS; k++) {
    const label = `seed ${seed} step ${k}`;
    const op = pick(OPS);
    try {
      await step(label, op);
    } catch (e) {
      L.check('no step throws', `${label} ${op}`, () => { throw e; });
    }
  }
  db.close();

  async function step(label, op) {
    // The undo below is of the step just before it, and nothing else.
    const previous = lastAct;
    lastAct = null;
    switch (op) {
      case 'task': {
        insertTask(pick(TITLES)[0]);
        replan(db, 'test', now, planDeps, { inputsChanged: true });
        lastAct = null;
        break;
      }
      case 'project': {
        try {
          createProject(db, now, planDeps, { name: pick(PROJECTS), status: rnd() < 0.5 ? 'idea' : 'active', force: true }, who);
        } catch (e) {
          if (!(e instanceof ProjectError)) throw e;
        }
        lastAct = null;
        break;
      }
      case 'project_state': {
        const p = pick(projects());
        if (!p) break;
        try {
          const r = changeProject(db, now, planDeps, p.id, { status: p.status === 'active' ? 'paused' : 'active', force: true }, who);
          lastAct = r.journal?.undoable ? { id: r.journal.id, rows: null } : null;
        } catch (e) {
          if (!(e instanceof ProjectError)) throw e;
        }
        break;
      }
      case 'say': {
        const [form, make] = pick(FORMS);
        const all = openTasks();
        const alone = all.filter((t) => all.filter((x) => x.title === t.title).length === 1);
        const target = rnd() < 0.5 && alone.length ? pick(alone) : pick(all);
        if (!target) break;
        const words = plainWords(target.title).split(' ');
        const content = words.filter((w) => !SMALLWORDS.has(w));
        const name = rnd() < 0.6 || content.length < 2 ? plainWords(target.title) : content.slice(0, 2).join(' ');
        const p = pick(projects());
        if (form === 'task_file' && !p) break;
        const r = await sayIt(label, make(name, p && plainWords(p.name)), { form, name });
        // What is said next is most often about this: an answer to the question, or "that".
        if (r.body.follow_up && rnd() < 0.9) await step(`${label} then`, 'answer');
        else if (lastAct && rnd() < 0.3) await step(`${label} then`, 'undo');
        else if (rnd() < 0.6) await step(`${label} then`, 'ref');
        break;
      }
      case 'ref': {
        const [form, make] = pick(FORMS.filter(([f]) => f !== 'focus_start'));
        const p = pick(projects());
        if (form === 'task_file' && !p) break;
        const late = asked === null && db.prepare('SELECT 1 FROM kv WHERE key = ?').get('said_context') && rnd() < 0.2;
        if (late) {
          now += SUBJECT_MS + MIN;
          L.check('AS4 after 15 minutes there is no subject', label, () => assert.equal(subjectOf(db, now), null, label));
          L.tally('references after 15 minutes');
        }
        await sayIt(label, make(pick(REFS), p && plainWords(p.name)), { form, ref: true });
        break;
      }
      case 'near': {
        // One word of a title, or no title at all: what it did before Phase 9 (a thought), never an act.
        const t = pick(openTasks());
        const one = t && rnd() < 0.7 ? plainWords(t.title).split(' ').filter((w) => !SMALLWORDS.has(w))[0] : pick(NEAR);
        const fitsWhole = openTasks().filter((x) => namedWhole(plainWords(x.title), one));
        if (fitsWhole.length) break;
        const before = rowsOf(db, ['tasks', 'projects', 'memories', 'checkpoints']);
        const r = await sayIt(label, `move ${one} to tomorrow`, { form: 'task_defer', name: one });
        L.check('AS1 a name that fits no title whole changes nothing', label, () => {
          assert.equal(rowsOf(db, ['tasks', 'projects', 'memories', 'checkpoints']), before, `${label}: ${one}`);
          if (!r.body.follow_up) L.tally('one-word near misses kept');
        });
        // A filing under a name no project has: a thought, no project made.
        const whole = openTasks().filter((x) => openTasks().filter((y) => y.title === x.title).length === 1);
        if (whole.length && rnd() < 0.5) {
          const rows = rowsOf(db, ['tasks', 'projects']);
          await sayIt(label, `file ${plainWords(pick(whole).title)} under ${pick(['the boat', 'the loft', 'the van'])}`, { form: 'task_file', name: null });
          L.check('AS1 a filing under no project named whole makes none and moves nothing', label, () => assert.equal(rowsOf(db, ['tasks', 'projects']), rows, label));
        }
        break;
      }
      case 'answer': {
        // The task a standing answer deferred, moved back on the page (most times): a second act would show as a line.
        const moveChosen = () => {
          const chosen = answeredLine ? db.prepare('SELECT entity_id AS id, verb FROM journal WHERE id = ? AND undone_at IS NULL').get(answeredLine) : null;
          if (chosen?.verb !== 'task.defer' || rnd() >= 0.7) return;
          const moved = deps.changeTask(now, db.prepare('SELECT * FROM tasks WHERE id = ?').get(chosen.id), { earliest_start_ts: null }, who, null);
          lastAct = moved.journal ? { id: moved.journal.id, rows: null } : lastAct;
        };
        const pending = pendingOf(db, now);
        // A name: a word of one option's title that no other option holds.
        const own = (o) => plainWords(o.title).split(' ').filter((w) => !SMALLWORDS.has(w) && pending.options.every((x) => x === o || !plainWords(x.title).split(' ').includes(w)));
        const named = pending && !answeredText ? pending.options.map(own).find((w) => w.length)?.[0] : null;
        const again = asked && answeredText && rnd() < 0.3;
        const text = again ? answeredText : named && rnd() < 0.85 ? named : pick(ANSWERS);
        // Said again from the same device (a phone's retry: one capture) after the chosen task was moved
        // on the page: acting again would move it back, so a second act shows as a line.
        if (again) moveChosen();
        const linesBefore = db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'action'").get().n;
        // Lapsed by the walk's own clock: the question was asked more than PENDING_MS ago.
        const lapsed = asked && now > asked.at + PENDING_MS;
        const r = await sayIt(label, text, again && answeredSource ? { source: answeredSource } : {});
        const acted = db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'action'").get().n - linesBefore;
        // Liveness: an answer to a question that lives and has no answer yet acts on the option it chose,
        // whatever was said before it (the same words to another question just now included): a line, a
        // second question (the filing's project), or the act's own refusal; never "done a moment ago".
        const at = /first|^1$/.test(text) ? 0 : /second|^2$/.test(text) ? 1 : /three|third|^3$/.test(text) ? 2 : text === named ? pending.options.findIndex((o) => own(o).includes(text)) : -1;
        if (pending && !pending.answered && !lapsed && !again && at >= 0 && at < pending.options.length) {
          L.check('AS3 an answer to a live question acts', label, () => {
            assert.equal(r.status, 200, `${label}: "${text}" was a thought`);
            assert.doesNotMatch(r.body.spoken, /a moment ago|^OK\./, `${label}: "${text}"`);
            const option = pending.options[at];
            const gone = r.body.results[0]?.data?.gone;
            assert.ok(acted > 0 || r.body.follow_up || (gone && gone.id === option.id) || r.body.results[0]?.data?.code || r.body.results[0]?.data?.many || r.body.results[0]?.data?.journal === null || r.body.results[0]?.data?.already_running,
              `${label}: "${text}" for ${option.title}: ${r.body.spoken}`);
          });
          L.tally('answers to a live question');
        }
        if (lapsed && /first|second|third|^\d$|number/.test(text)) {
          L.check('AS3 after the question lapses an ordinal is no answer', label, () => assert.equal(acted, 0, label));
          L.tally('questions left to lapse');
          asked = null;
        }
        // An act taken back since is done again when asked again (say.js ONCE): judged only while it stands.
        const stands = answeredLine && db.prepare('SELECT undone_at FROM journal WHERE id = ?').get(answeredLine)?.undone_at === null;
        if (pending && text === answeredText && answeredFor === JSON.stringify(pending.options) && stands) {
          L.check('AS3 a chosen act happens once: the same answer again writes nothing', label, () => assert.equal(acted, 0, label));
        }
        if (pending && !answeredText) {
          const answered = () => {
            answeredSource = r.source;
            answeredText = text;
            answeredFor = JSON.stringify(pending.options);
            answeredLine = db.prepare("SELECT id FROM journal WHERE kind = 'action' ORDER BY rowid DESC LIMIT 1").get().id;
          };
          if (/first|second|number|^\d$/.test(text) && acted) { L.tally('answered by ordinal'); answered(); }
          if (text === named && acted) { L.tally('answered by name'); answered(); }
          // The phone sends the answer again at once (one capture: the same words from the same device).
          if (answeredText === text && rnd() < 0.5) {
            moveChosen();
            const linesThen = db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'action'").get().n;
            await sayIt(`${label} again`, text, { source: r.source });
            const twice = db.prepare("SELECT COUNT(*) AS n FROM journal WHERE kind = 'action'").get().n - linesThen;
            L.check('AS3 a chosen act happens once: the same answer again writes nothing', label, () => assert.equal(twice, 0, label));
          }
          if (/never mind|cancel/.test(text)) {
            L.check('AS3 never mind writes nothing', label, () => assert.equal(acted, 0, label));
            L.tally('answered by never mind');
            answeredText = text;
          }
        }
        if (pending && !answeredText && text === 'buy some milk') {
          L.check('AS3 a sentence that is not an answer clears the question', label, () => assert.equal(pendingOf(db, now), null, label));
          asked = null;
        }
        void r;
        break;
      }
      case 'remember': {
        const word = markerWord();
        const text = `The ${pick(WORDS)} ${word} is ${pick(['under the sink', 'in the shed', 'on the shelf', 'with Ann'])}.`;
        const way = pick(['voice', 'app', 'share', 'typed', 'decided']);
        const before = memories().length;
        if (way === 'typed') {
          const r = addMemory(db, now, { text: `  ${text}  ` }, who, { makeId: uid });
          lastAct = { id: r.journal.id, rows: null };
          L.check('AS8 a memory is the owner\'s words', label, () => assert.equal(r.memory.text, text, label));
          L.tally('memories added');
          break;
        }
        const said = way === 'decided' ? `I decided that ${text}` : `Remember that ${text}`;
        await sayIt(label, said, { source: way === 'share' ? 'share' : way === 'decided' ? 'voice' : way });
        const added = memories().slice(before);
        if (way === 'share') {
          L.check('a shared sentence is never a memory', label, () => assert.deepEqual(added, [], label));
          L.tally('shared and kept as a thought');
          break;
        }
        L.check('AS8 a memory is the owner\'s words', label, () => {
          assert.equal(added.length, 1, label);
          assert.equal(added[0].text, text, label);
          assert.equal(added[0].kind, way === 'decided' ? 'decision' : 'note', label);
        });
        L.tally('memories added');
        break;
      }
      case 'note': {
        // A note said, with or without a session: the session's, or remembered.
        const held = session();
        const before = memories().length;
        const words = `the ${pick(WORDS)} ${markerWord()} is half done`;
        await sayIt(label, `checkpoint: ${words}`, {});
        const added = memories().slice(before);
        const recent = db.prepare('SELECT 1 FROM focus_sessions WHERE open IS NULL AND ended_at IS NOT NULL AND ended_at >= ?').get(now - 30 * MIN);
        if (!held && !recent) {
          L.check('a note with nowhere to go is remembered, word for word', label, () => {
            assert.equal(added.length, 1, label);
            assert.deepEqual([added[0].text, added[0].source], [words, 'checkpoint'], label);
          });
          L.tally('memories added');
          L.tally('memories added by a note with nowhere');
        } else {
          L.check('a note said in a session is the session\'s', label, () => assert.equal(added.length, 0, label));
        }
        break;
      }
      case 'find': {
        const all = memories();
        const own = all.length && rnd() < 0.7 ? wordsOf(pick(all).text).filter((w) => !SMALLWORDS.has(w)).slice(0, 1 + Math.floor(rnd() * 3)) : [`nothing${markerWord()}`];
        // A word that ends in e or es is sometimes asked for as said in the past or going on (review M5).
        const query = own.map((w) => (/[^aeiou]es?$/.test(w) && rnd() < 0.5 ? `${w.replace(/es?$/, '')}${rnd() < 0.5 ? 'ing' : 'ed'}` : w)).join(' ');
        const limit = 1 + Math.floor(rnd() * 6);
        const found = findMemories(db, query, { limit });
        L.check('AS9 recall is relevant, bounded and current', label, () => {
          const want = [...new Set(wordsOf(query).filter((w) => !SMALLWORDS.has(w)).map(ownStem))];
          assert.ok(found.memories.length <= limit, label);
          for (const m of found.memories) {
            const has = new Set(wordsOf(m.text).map(ownStem));
            assert.ok(want.filter((w) => has.has(w)).length >= Math.ceil(want.length / 2), `${label}: ${m.text} for ${query}`);
            assert.ok(db.prepare('SELECT 1 FROM memories WHERE id = ?').get(m.id), `${label}: a gone row`);
            assert.ok(!forgotten.has(m.id), `${label}: a forgotten row`);
          }
          const recount = all.filter((m) => {
            const has = new Set(wordsOf(m.text).map(ownStem));
            return want.length && want.filter((w) => has.has(w)).length >= Math.ceil(want.length / 2);
          }).length;
          assert.equal(found.count, recount, label);
        });
        L.tally('recalls');
        if (/(ing|ed)( |$)/.test(query) && found.count) L.tally('recalls by a word said otherwise');
        if (!found.count) L.tally('recalls that found nothing');
        const rows = rowsOf(db);
        const rev = revision(db);
        const r = await sayIt(label, `what do I know about ${query}`, {});
        L.check('AS12 a search by voice writes its command row and nothing else', label, () => {
          assert.equal(rowsOf(db), rows, label);
          assert.equal(revision(db), rev, label);
          assert.equal(r.body.results[0].data.count, findMemories(db, query).count, label);
        });
        break;
      }
      case 'change': {
        const m = pick(memories());
        if (!m) break;
        const oldWord = wordsOf(m.text).find((w) => w.startsWith('zq'));
        const word = markerWord();
        const r = changeMemory(db, now, m.id, { text: `the ${pick(WORDS)} ${word} moved` }, who, { makeId: uid });
        lastAct = r.journal ? { id: r.journal.id, rows: null } : lastAct;
        L.check('AS9 after a change only the new words match', label, () => {
          assert.ok(findMemories(db, word).memories.some((x) => x.id === m.id), label);
          if (oldWord) assert.ok(!findMemories(db, oldWord).memories.some((x) => x.id === m.id), label);
        });
        break;
      }
      case 'delete': {
        const m = pick(memories());
        if (!m) break;
        const before = rowsOf(db, ['memories']);
        const r = deleteMemory(db, now, m.id, who, { makeId: uid });
        lastAct = { id: r.journal.id, rows: before, memories: true };
        L.tally('deletes');
        break;
      }
      case 'forget': {
        const m = pick(memories());
        if (!m) break;
        const word = wordsOf(m.text).find((w) => w.startsWith('zq'));
        const lines = db.prepare("SELECT DISTINCT entry_id FROM journal_changes WHERE tbl = 'memories' AND row_id = ?").all(m.id).map((x) => x.entry_id);
        forgetMemory(db, now, m.id, who, { makeId: uid });
        forgotten.set(m.id, word);
        lastAct = null;
        L.tally('forgets');
        if (word) {
          L.check('AS10 forgotten is gone: no row of memories, journal, journal_changes, kv or a command holds its words; its lines stay and say forgotten', label, () => {
            const holds = (sql) => db.prepare(sql).all().some((row) => new RegExp(`${word}(?!\\d)`).test(JSON.stringify(row)));
            // A question that named the word ("what do I know about …") is another sentence of the owner's, kept as any.
            for (const sql of ['SELECT * FROM memories', 'SELECT * FROM journal', 'SELECT * FROM journal_changes', 'SELECT * FROM kv', "SELECT * FROM captures WHERE kind = 'command' AND text NOT LIKE 'what do I know about %'"]) assert.ok(!holds(sql), `${label}: ${sql}`);
            if (m.capture_id) assert.equal(db.prepare('SELECT 1 FROM captures WHERE id = ?').get(m.capture_id), undefined, `${label}: the sentence that made it`);
            for (const id of lines) assert.equal(db.prepare('SELECT why_not FROM journal WHERE id = ?').get(id)?.why_not, 'forgotten', `${label}: ${id}`);
          });
        }
        break;
      }
      case 'seconds': now += (1 + Math.floor(rnd() * 50)) * 1000; break;
      case 'minutes': now += PENDING_MS + Math.floor(rnd() * 5) * MIN; break;
      case 'quarter': {
        now += SUBJECT_MS + 1000 + Math.floor(rnd() * 30) * MIN;
        L.check('AS4 after 15 minutes there is no subject', label, () => assert.equal(subjectOf(db, now), null, label));
        break;
      }
      case 'session': {
        const s = session();
        try {
          if (s) changeSession(db, now, planDeps, 'stop', who);
          else {
            const t = pick(openTasks());
            if (t) startSession(db, now, planDeps, { taskId: t.id, ...who });
          }
        } catch (e) {
          if (!/Session|Focus/.test(e?.constructor?.name ?? '')) throw e;
        }
        lastAct = null;
        break;
      }
      case 'undo': {
        if (!previous) break;
        const act = previous;
        try {
          undo(db, act.id, now, { ...planDeps, ...who });
        } catch (e) {
          if (!(e instanceof UndoError)) throw e;
          break;
        }
        L.tally('undos');
        if (act.rows) {
          L.check('AS5 an undo gives every row back as it was', label, () => {
            const tables = act.memories ? ['memories'] : ['tasks', 'projects', 'memories', 'checkpoints'];
            const was = JSON.parse(act.rows);
            const keep = act.memories ? was : was.filter((_, i) => ['tasks', 'projects', 'memories', 'checkpoints'].includes(TABLES[i]));
            // An undo stamps version and updated_at anew (undo.js: an older copy is then stale); every other column is the image's.
            const plain = (r) => JSON.stringify({ ...r, version: null, updated_at: null });
            // A row put back is a new rowid: compared by id.
            const byId = (rows) => [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
            const now1 = byId(JSON.parse(rowsOf(db, tables)).flat());
            const was1 = byId(keep.flat());
            const diff = now1.map((r, i) => [r, was1[i]]).filter(([r, w]) => plain(r) !== plain(w))
              .map(([r, w]) => [r?.id, w?.id, ...Object.keys({ ...r, ...w }).filter((k) => !['version', 'updated_at'].includes(k) && JSON.stringify(r?.[k]) !== JSON.stringify(w?.[k])).map((k) => `${k}: ${w?.[k]} -> ${r?.[k]}`)]);
            assert.deepEqual(diff, [], `${label} (${act.verb})`);
            assert.equal(now1.length, was1.length, label);
            assert.equal(now1.length, was1.length, label);
          });
        }
        L.check('AS5 a second undo is refused', label, () => assert.throws(() => undo(db, act.id, now, { ...planDeps, ...who }), UndoError, label));
        break;
      }
      case 'nudge': {
        // A nudge said with sound about one open task (or about nothing), after the newest sentence: a
        // reference then means its task, or nothing (review H2), whatever was named before it.
        now += 1000;
        const t = rnd() < 0.8 ? pick(openTasks()) : null;
        const id = uid();
        db.prepare(`INSERT INTO nudges (id, key, kind, subject_type, subject_id, level, due_at, expires_at, title, body, detail, reason, status, quiet, sent_at, created_at, updated_at)
          VALUES (?, ?, 'up_next', ?, ?, 1, ?, ?, 'T', 'B', 'D', '[]', 'sent', 0, ?, ?, ?)`).run(id, `up_next:${id}`, t ? 'task' : null, t?.id ?? null, now, now + H, now, now, now);
        now += 1000;
        const [form, make] = pick(FORMS.filter(([f]) => f !== 'focus_start' && f !== 'task_file'));
        const linesBefore = db.prepare('SELECT COALESCE(MAX(rowid), 0) AS n FROM journal').get().n;
        const r = await sayIt(label, make(pick(REFS)), { form, ref: true });
        L.check('AS4 after a nudge said, "that" is its task, or nothing', label, () => {
          const lines = db.prepare("SELECT entity_id FROM journal WHERE kind = 'action' AND rowid > ? AND entity_type = 'task'").all(linesBefore);
          for (const l of lines) assert.equal(l.entity_id, t?.id, `${label}: "${r.body.spoken}"`);
          if (!t) assert.deepEqual([lines.length, r.body.results[0]?.data?.code], [0, 'no_subject'], label);
        });
        L.tally('references after a nudge');
        break;
      }
      case 'undo_that': await sayIt(label, 'undo that', {}); lastAct = null; break;
      case 'restart': {
        db.close();
        open();
        L.tally('restarts');
        break;
      }
      case 'replan': {
        const ctx = getKv(db, 'said_context');
        const mem = rowsOf(db, ['memories']);
        replan(db, 'tick', now, planDeps);
        L.check('AS16 nothing new acts by itself: a plan made writes no context and no memory', label, () => {
          assert.equal(getKv(db, 'said_context'), ctx, label);
          assert.equal(rowsOf(db, ['memories']), mem, label);
        });
        break;
      }
      default: throw new Error(op);
    }
  }
}

test('the walk is not trivial', () => {
  // Floors a little under the measured walk (80 seeds × 80 steps, 2026-12-17, peak 555 MB at the 384 MB
  // heap cap: 120 seeds reached 644 MB). The plan's floors, where this is under them: 80 asked about
  // (measured 79), 60 answered by ordinal (52) and 30 by name (20): more seeds do not fit under 600 MB.
  // Re-measured after an answer to a second question was no longer taken for the first (review H1) and
  // a question is answered nine times in ten (was seven), with a nudge said among the steps (review H2):
  // 62 by ordinal, 32 by name (the plan's 60 and 30 reached), 113 answers to a live question, 201
  // references after a nudge; peak 574 MB, 10.5 s.
  const floors = {
    'acted on a name said whole': 190, 'asked about two or three': 70, 'four or more named': 30, 'one-word near misses kept': 60, 'answered by ordinal': 60,
    'answered by name': 30, 'answers to a live question': 100, 'references after a nudge': 180, 'answered by never mind': 20, 'questions left to lapse': 30, 'references that acted': 80, 'references with no subject': 40,
    'references after 15 minutes': 30, 'memories added': 150, 'memories added by a note with nowhere': 40, 'recalls': 80, 'recalls by a word said otherwise': 15, 'overdue tasks put off': 20, 'recalls that found nothing': 30,
    'deletes': 40, 'forgets': 20, 'undos': 60, 'restarts': 20, 'shared and kept as a thought': 20, 'filings of a title holding a connective': 12,
  };
  for (const [name, floor] of Object.entries(floors)) assert.ok(L.count(name) >= floor, `${name}: ${L.count(name)}`);
});

// Each rule is judged on the same cases as when recorded (key "assistant"). UPDATE_RULE_COUNTS=1 records it.
test('every rule is judged on the cases it was judged on before', (t) => {
  if (process.env.ASSISTANT_SEEDS || process.env.ASSISTANT_SEED) return t.skip('a walk of other than the default seeds is not recorded');
  checkRuleCounts('assistant', L, TALLIES);
});
