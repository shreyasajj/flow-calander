import { db, uid, getSettings, defaultSettings } from './db.js';
import { trimTrailingSlashes } from './url.js';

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
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const local = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const weekday = now.toLocaleDateString('en-US', { weekday: 'long' });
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
  };
}

export async function parseTaskFromText(text) {
  const { ollamaBase: base, ollamaModel: model } = aiSettings();
  const projects = db.prepare('SELECT * FROM projects ORDER BY created_at').all();

  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      stream: false,
      format: SCHEMA,
      options: { temperature: 0 },
      messages: [
        { role: 'system', content: systemPrompt(projects) },
        { role: 'user', content: text },
      ],
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Ollama responded ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`);
  }
  const data = await res.json();
  const content = data?.message?.content || '';
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    const m = content.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('Model did not return valid JSON');
    parsed = JSON.parse(m[0]);
  }

  // Small models sometimes answer "a while" or -1; fall back to the 30-minute default.
  const minutes = Number(parsed.duration_minutes);
  const duration = Number.isFinite(minutes) && minutes > 0 ? Math.max(15, Math.round(minutes / 15) * 15) : 30;
  let deadline_ts = null;
  if (parsed.deadline) {
    const d = new Date(parsed.deadline);
    if (!Number.isNaN(d.getTime())) deadline_ts = d.getTime();
  }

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
    deadline_ts,
    project_id,
    category: parsed.category === 'personal' ? 'personal' : 'work',
  };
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
