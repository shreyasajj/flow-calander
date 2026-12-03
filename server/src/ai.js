import { db, uid, getSettings, defaultSettings } from './db.js';
import { trimTrailingSlashes } from './url.js';
import { listEvents } from './series.js';
import { dayKey } from './recurrence.js';

const SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Short imperative task name' },
    description: { type: 'string', description: 'Extra details from the request, empty string if none' },
    priority: { type: 'string', enum: ['asap', 'high', 'medium', 'low'] },
    duration_minutes: { type: 'integer', description: 'Estimated working time in minutes' },
    deadline: {
      type: ['string', 'null'],
      description: "Deadline as local time 'YYYY-MM-DDTHH:MM', or null if none was mentioned",
    },
    project: { type: ['string', 'null'], description: 'Project/sprint name this belongs to, or null' },
    category: { type: 'string', enum: ['work', 'personal'], description: 'Life area this task belongs to' },
  },
  required: ['title', 'description', 'priority', 'duration_minutes', 'deadline', 'project', 'category'],
};

function systemPrompt(projects) {
  const { local, weekday } = localNow();
  return `You turn a spoken or typed request into a structured task for a scheduling calendar.
Current local date and time: ${local} (${weekday}).
Existing projects (also called sprints): ${projects.length ? projects.map((p) => p.name).join(', ') : '(none)'}.

Rules:
- title: short and imperative (e.g. "Write quarterly report").
- description: any extra context worth keeping; empty string if none.
- priority: "asap" only if clearly urgent; otherwise infer high/medium/low; default "medium".
- duration_minutes: estimate realistically if not stated (simple errand 15-30, focused work 60-120). Round to a multiple of 15, minimum 15.
- deadline: resolve relative phrases ("by Friday", "tomorrow evening", "end of month") against the current date above. Use 17:00 when only a day is given. null if no deadline is implied.
- project: match one of the existing projects case-insensitively if the request refers to it; if the user names a new project/sprint, return that new name; otherwise null.
- category: "personal" for home, family, errands, chores, health, hobbies and social life (these get scheduled into evenings/weekends); "work" for job and professional tasks (scheduled into work hours). Default "work" only when clearly job-related, otherwise judge from context.
Respond with JSON only.`;
}

/** Ollama and Whisper settings; empty values fall back to the server's defaults (OLLAMA_URL etc.). */
function aiSettings() {
  const s = getSettings();
  const d = defaultSettings();
  return {
    ollamaBase: trimTrailingSlashes(s.ollama.url || d.ollama.url),
    ollamaModel: s.ollama.model || d.ollama.model,
    whisperBase: trimTrailingSlashes(s.whisper.url),
    whisperModel: s.whisper.model || d.whisper.model,
    ttsModel: s.whisper.ttsModel || d.whisper.ttsModel,
    ttsVoice: s.whisper.ttsVoice || d.whisper.ttsVoice,
  };
}

function localNow() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return {
    local: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`,
    weekday: now.toLocaleDateString('en-US', { weekday: 'long' }),
  };
}

/** One structured-output call to Ollama; returns the parsed JSON object. */
async function chat(system, messages, format) {
  const { ollamaBase: base, ollamaModel: model } = aiSettings();
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      format,
      options: { temperature: 0 },
      messages: [{ role: 'system', content: system }, ...messages],
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Ollama responded ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
  const data = await res.json();
  const content = data?.message?.content || '';
  try {
    return JSON.parse(content);
  } catch {
    const m = content.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('Model did not return valid JSON');
    return JSON.parse(m[0]);
  }
}

/** 'YYYY-MM-DDTHH:MM' local time → epoch ms, or null. */
function parseLocal(value) {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : t;
}

/** Turn the model's task fields into a draft the task form understands. */
function toTaskDraft(parsed, text, projects) {
  // Small models sometimes answer "a while" or -1; fall back to the 30-minute default.
  const minutes = Number(parsed.duration_minutes);
  const duration = Number.isFinite(minutes) && minutes > 0 ? Math.max(15, Math.round(minutes / 15) * 15) : 30;

  let project_id = null;
  if (parsed.project) {
    const name = String(parsed.project).trim();
    const existing = projects.find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (existing) {
      project_id = existing.id;
    } else if (name) {
      const colors = ['#6c5ce7', '#00b894', '#e17055', '#0984e3', '#e84393', '#fdcb6e', '#00cec9', '#a29bfe'];
      project_id = uid();
      db.prepare('INSERT INTO projects (id, name, color, created_at) VALUES (?, ?, ?, ?)')
        .run(project_id, name, colors[Math.floor(Math.random() * colors.length)], Date.now());
    }
  }

  return {
    title: String(parsed.title || '').trim() || text.slice(0, 80),
    description: String(parsed.description || '').trim(),
    priority: ['asap', 'high', 'medium', 'low'].includes(parsed.priority) ? parsed.priority : 'medium',
    duration_minutes: duration,
    min_chunk_minutes: Math.min(60, duration),
    deadline_ts: parseLocal(parsed.deadline),
    project_id,
    category: parsed.category === 'personal' ? 'personal' : 'work',
  };
}

export async function parseTaskFromText(text) {
  const projects = db.prepare('SELECT * FROM projects ORDER BY created_at').all();
  const parsed = await chat(systemPrompt(projects), [{ role: 'user', content: text }], SCHEMA);
  return toTaskDraft(parsed, text, projects);
}

// ---------- Assistant: create tasks or events, change events, or ask ----------

/** How many follow-up questions the assistant may ask before it must decide. */
export const MAX_QUESTIONS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAY_NAMES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

const ASSIST_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['create_task', 'create_event', 'update_event', 'ask', 'answer'] },
    question: { type: 'string', description: 'The follow-up question when action is "ask", otherwise empty' },
    spoken: { type: 'string', description: 'What to say out loud to the user: one to three short, natural sentences' },
    title: { type: 'string', description: 'Task/event name; for update_event empty to keep the current one' },
    description: { type: 'string' },
    priority: { type: 'string', enum: ['asap', 'high', 'medium', 'low'] },
    duration_minutes: { type: 'integer' },
    deadline: { type: ['string', 'null'], description: "Task deadline 'YYYY-MM-DDTHH:MM' or null" },
    project: { type: ['string', 'null'] },
    category: { type: 'string', enum: ['work', 'personal'] },
    event_ref: { type: ['string', 'null'], description: 'For update_event: the ref (like "E2") of the event to change' },
    start: { type: ['string', 'null'], description: "Event start 'YYYY-MM-DDTHH:MM'; for update_event null to keep it" },
    end: { type: ['string', 'null'], description: "Event end 'YYYY-MM-DDTHH:MM'; null to keep the duration" },
    repeat: { type: 'string', enum: ['none', 'daily', 'weekdays', 'weekly', 'monthly', 'unchanged'] },
    repeat_days: { type: 'array', items: { type: 'string', enum: WEEKDAY_NAMES } },
    repeat_interval: { type: 'integer', description: '1 = every day/week/month, 2 = every other, …' },
    repeat_until: { type: ['string', 'null'], description: "Last day 'YYYY-MM-DD', or null to repeat indefinitely" },
    fixed_time: { type: 'boolean', description: 'true only if the event must happen at exactly that time even if it clashes' },
    apply_to_series: { type: 'boolean', description: 'For update_event on a repeating event: true = all occurrences, false = just this one' },
  },
  required: ['action', 'question', 'spoken', 'title', 'description', 'priority', 'duration_minutes', 'deadline', 'project',
    'category', 'event_ref', 'start', 'end', 'repeat', 'repeat_days', 'repeat_interval', 'repeat_until', 'fixed_time',
    'apply_to_series'],
};

function fmtEvent(e) {
  const d = new Date(e.start_ts);
  const hm = (ts) => new Date(ts).toTimeString().slice(0, 5);
  const day = `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${dayKey(e.start_ts)}`;
  const notes = [];
  if (e.repeat) notes.push(`repeats ${e.repeat.freq}${e.repeat.days.length ? ` on ${e.repeat.days.join(',')}` : ''}${e.fixed ? ', fixed time' : ''}`);
  if (e.source_id) notes.push('synced from another calendar, read-only');
  return `"${e.title}" ${day} ${hm(e.start_ts)}–${hm(e.end_ts)}${notes.length ? ` (${notes.join('; ')})` : ''}`;
}

/** Events the assistant may refer to: the last day and the next 30, at most 60. */
function eventContext(now) {
  return listEvents()
    .filter((e) => !e.all_day && e.end_ts > now - DAY_MS && e.start_ts < now + 30 * DAY_MS)
    .slice(0, 60)
    .map((e, i) => ({ ref: `E${i + 1}`, event: e }));
}

/** Planned work blocks for the next 7 days, as lines for the prompt (at most 60). */
function planContext(now) {
  const hm = (ts) => new Date(ts).toTimeString().slice(0, 5);
  const day = (ts) => `${new Date(ts).toLocaleDateString('en-US', { weekday: 'short' })} ${dayKey(ts)}`;
  return db.prepare(`SELECT b.start_ts, b.end_ts, t.title, t.priority, t.deadline_ts FROM schedule_blocks b
    JOIN tasks t ON t.id = b.task_id WHERE b.end_ts > ? AND b.start_ts < ? ORDER BY b.start_ts LIMIT 60`)
    .all(now, now + 7 * DAY_MS)
    .map((b) => `${day(b.start_ts)} ${hm(b.start_ts)}–${hm(b.end_ts)} ${b.title} (${b.priority} priority${b.deadline_ts ? `, due ${day(b.deadline_ts)} ${hm(b.deadline_ts)}` : ''})`);
}

function assistPrompt(projects, refs, plan, mustDecide) {
  const { local, weekday } = localNow();
  return `You are the assistant of a scheduling calendar. Read the conversation and decide what to do.
Current local date and time: ${local} (${weekday}).
Existing projects (also called sprints): ${projects.length ? projects.map((p) => p.name).join(', ') : '(none)'}.
Calendar events (ref: details):
${refs.length ? refs.map((r) => `${r.ref}: ${fmtEvent(r.event)}`).join('\n') : '(none)'}
Work the calendar has planned for tasks, next 7 days:
${plan.length ? plan.join('\n') : '(none)'}

Actions:
- "create_task": work with no fixed time that the calendar should fit in by itself ("finish the report by Friday", "mow the lawn"). Fill title, description, priority ("asap" only if clearly urgent, default "medium"), duration_minutes (estimate if not said: errands 15-30, focused work 60-120, multiple of 15), deadline (resolve relative dates against today, 17:00 when only a day is given, null if none), project (match an existing one case-insensitively, a new name if one is named, else null) and category ("personal" for home, family, errands, chores, health, hobbies, social; "work" for job tasks).
- "create_event": something that happens at a set time (meetings, appointments, classes, workouts, "every day at 7am"). Fill title, start, and end (or duration_minutes, default 60). For repeating events set repeat ("daily", "weekdays" for Monday–Friday, "weekly" with repeat_days, "monthly"), repeat_interval (2 = every other) and repeat_until (null if no end was given); otherwise repeat "none". Repeating events move to a nearby free time when they would clash with something; set fixed_time true only if the user says it has to be at exactly that time (a class, a standing meeting, "it must be at 7"), otherwise false.
- "update_event": the user wants to change, move, rename, lengthen or shorten an existing event above. Set event_ref to its ref, and only the fields that change: title (empty to keep), start and end (null to keep; when only the start moves, end may be null to keep the length), repeat ("unchanged" unless the user changes how it repeats). For a repeating event set apply_to_series true when the change is for every occurrence ("move my gym to 8am"), false for one occurrence ("move tomorrow's gym").
- "ask": ask ONE short, specific question when something essential is missing and can't be sensibly assumed: which event they mean when several match, the day or time of an event they want created, or what to change. Don't ask about things with sensible defaults (priority, duration, category, color, whether to repeat).
- "answer": the user asks about their plan or calendar ("what's my day like?", "when am I free tomorrow?", "what's next?"). Answer from the events and planned work above, in "spoken".
Always fill "spoken": what to say out loud, since the user may be driving and can't read the screen. Keep it to one to three short, natural sentences, with times like "9:30" or "2 PM", no lists or symbols. For "ask" repeat the question; for "answer" give the answer (summarise a busy day: the first things, the important ones, and free time); otherwise say what you're about to create or change, e.g. "I'll add gym every weekday at 7 AM. Check it and save."
${mustDecide ? 'You have already asked enough questions: do NOT use "ask". Decide now, filling gaps with sensible defaults.\n' : ''}Unused fields: empty strings, null, [] or false; repeat "none" ("unchanged" for update_event); duration_minutes 30 and repeat_interval 1 if unused.
Respond with JSON only.`;
}

function repeatFromModel(parsed) {
  const freq = parsed.repeat;
  if (freq === 'weekdays') return { freq: 'weekly', interval: 1, days: ['mon', 'tue', 'wed', 'thu', 'fri'], until: null };
  if (!['daily', 'weekly', 'monthly'].includes(freq)) return null;
  const until = typeof parsed.repeat_until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.repeat_until) ? parsed.repeat_until : null;
  const days = Array.isArray(parsed.repeat_days) ? parsed.repeat_days.filter((d) => WEEKDAY_NAMES.includes(d)) : [];
  return { freq, interval: Math.max(1, Number(parsed.repeat_interval) || 1), days, until };
}

const question = (text) => ({ type: 'question', question: text, spoken: text });

/**
 * One turn of the assistant. `messages` is the conversation so far:
 * [{ role: 'user' | 'assistant', content, kind? }], ending with the user;
 * assistant turns that answered a question about the plan have kind 'answer'.
 * Returns one of the following, each with `spoken`: what to read out loud.
 *   { type: 'question', question }
 *   { type: 'answer', answer }              — an answer about the plan
 *   { type: 'task', draft }                 — a task draft for the task form
 *   { type: 'event', draft }                — a new (maybe repeating) event
 *   { type: 'update_event', event, changes, scope } — changes to an existing event
 */
export async function assist(messages) {
  const now = Date.now();
  const projects = db.prepare('SELECT * FROM projects ORDER BY created_at').all();
  const refs = eventContext(now);
  // Only follow-up questions count towards the limit, not answers about the plan.
  const asked = messages.filter((m) => m.role === 'assistant' && m.kind !== 'answer').length;
  const mustDecide = asked >= MAX_QUESTIONS;
  const parsed = await chat(
    assistPrompt(projects, refs, planContext(now), mustDecide),
    messages.map(({ role, content }) => ({ role, content })),
    ASSIST_SCHEMA,
  );
  const said = String(parsed.spoken || '').trim();
  const text = messages.filter((m) => m.role === 'user').map((m) => m.content).join(' ');
  // When the AI can't ask any more, a missing detail becomes an error rather than a question.
  const ask = (q) => {
    if (mustDecide) {
      throw Object.assign(new Error(`The AI still needs more details (${q}) — try again saying what, when and how often`), { status: 422 });
    }
    return question(q);
  };

  if (parsed.action === 'ask') {
    const q = String(parsed.question || '').trim();
    return ask(q || 'Could you tell me a bit more?');
  }

  if (parsed.action === 'answer') {
    const answer = said || 'I couldn\'t work that out from your calendar.';
    return { type: 'answer', answer, spoken: answer };
  }

  if (parsed.action === 'create_event') {
    const start_ts = parseLocal(parsed.start);
    if (start_ts === null) return ask('When should it happen?');
    let end_ts = parseLocal(parsed.end);
    if (end_ts === null || end_ts <= start_ts) {
      const minutes = Number(parsed.duration_minutes);
      end_ts = start_ts + (Number.isFinite(minutes) && minutes > 0 ? minutes : 60) * 60 * 1000;
    }
    const title = String(parsed.title || '').trim() || text.slice(0, 80);
    return {
      type: 'event',
      draft: { title, start_ts, end_ts, repeat: repeatFromModel(parsed), fixed: parsed.fixed_time === true },
      spoken: said || `I'll add “${title}”. Check it and save.`,
    };
  }

  if (parsed.action === 'update_event') {
    const ref = refs.find((r) => r.ref.toLowerCase() === String(parsed.event_ref || '').trim().toLowerCase());
    if (!ref) return ask('Which event do you want to change?');
    const { event } = ref;
    if (event.source_id) {
      return question(`“${event.title}” comes from a synced calendar — change it there and it will update here.`);
    }
    const changes = {};
    const title = String(parsed.title || '').trim();
    if (title && title !== event.title) changes.title = title;
    const start_ts = parseLocal(parsed.start);
    const end_ts = parseLocal(parsed.end);
    if (start_ts !== null) {
      changes.start_ts = start_ts;
      changes.end_ts = end_ts !== null && end_ts > start_ts ? end_ts : start_ts + (event.end_ts - event.start_ts);
    } else if (end_ts !== null && end_ts > event.start_ts) {
      changes.end_ts = end_ts;
    }
    // "none" stops a repeating event; on a one-off event it is just the unused value.
    if (parsed.repeat === 'none') {
      if (event.repeat) changes.repeat = null;
    } else if (parsed.repeat !== 'unchanged') {
      const repeat = repeatFromModel(parsed);
      if (repeat) changes.repeat = repeat;
    }
    if (typeof parsed.fixed_time === 'boolean' && Boolean(event.fixed) !== parsed.fixed_time && event.repeat) {
      changes.fixed = parsed.fixed_time;
    }
    if (!Object.keys(changes).length) return ask(`What would you like to change about “${event.title}”?`);
    const scope = event.series_id && (parsed.apply_to_series === true || 'repeat' in changes || 'fixed' in changes) ? 'series' : 'this';
    return { type: 'update_event', event, changes, scope, spoken: said || `I'll change “${event.title}”. Check it and save.` };
  }

  const draft = toTaskDraft(parsed, text, projects);
  return { type: 'task', draft, spoken: said || `I'll add the task “${draft.title}”. Check it and save.` };
}

// Forwards audio to any OpenAI-compatible transcription server
// (speaches / faster-whisper-server, LocalAI, whisper.cpp with OAI routes, …).
export async function transcribeAudio(buffer, mime, filename) {
  const { whisperBase: base, whisperModel } = aiSettings();
  if (!base) throw new Error('No Whisper server configured (Settings → AI task capture)');
  const fd = new FormData();
  fd.append('file', new Blob([buffer], { type: mime }), filename);
  fd.append('model', whisperModel);
  fd.append('response_format', 'json');
  const res = await fetch(`${base}/v1/audio/transcriptions`, { method: 'POST', body: fd });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Whisper server responded ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
  const data = await res.json();
  const text = (data.text ?? data.transcription ?? '').trim();
  if (!text) throw new Error('Whisper returned an empty transcript');
  return text;
}

/** Read `text` aloud with the Whisper server's text-to-speech. Returns { audio: Buffer, type }. */
export async function synthesizeSpeech(text) {
  const { whisperBase: base, ttsModel, ttsVoice } = aiSettings();
  if (!base) throw new Error('No Whisper server configured (Settings → Local speech)');
  const res = await fetch(`${base}/v1/audio/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: ttsModel, voice: ttsVoice, input: text, response_format: 'mp3' }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Text-to-speech responded ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
  return { audio: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') || 'audio/mpeg' };
}

export async function testWhisper() {
  const { whisperBase: base } = aiSettings();
  if (!base) throw new Error('No Whisper URL set');
  const res = await fetch(`${base}/v1/models`).catch((e) => {
    throw new Error(`Could not reach ${base}: ${e.message}`);
  });
  if (res.ok) {
    const data = await res.json().catch(() => ({}));
    const models = (data.data || data.models || []).map((m) => m.id || m.name).filter(Boolean);
    return { ok: true, models };
  }
  // Server is reachable but has no /v1/models — most transcription-only servers still work.
  return { ok: true, models: [] };
}

export async function testOllama() {
  const { ollamaBase: base } = aiSettings();
  const res = await fetch(`${base}/api/tags`);
  if (!res.ok) throw new Error(`Ollama responded ${res.status}`);
  const data = await res.json();
  return { ok: true, models: (data.models || []).map((m) => m.name) };
}
