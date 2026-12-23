// The model call: one structured-output request to Ollama's /api/chat.

/**
 * The most bytes of a reply read: some hundred times the largest valid answer (twelve items). Past
 * it the reply is unreadable and the rest is never asked for (the connection is cancelled).
 */
export const MAX_REPLY_BYTES = 256 * 1024;

/** The body of `res` as text, or null when it is longer than `max` bytes (the read stops there). */
async function readCapped(res, max) {
  const reader = res.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts).toString('utf8');
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
}

/**
 * One structured-output call to Ollama's /api/chat. Returns the parsed JSON object.
 * @param {{base:string, model:string, system:string, messages:{role:string,content:string}[], format:object, timeoutMs?:number}} p
 * @throws Error('Ollama responded <status>[: <first 200 chars>]') with `upstreamStatus`,
 *         Error('Model did not return valid JSON') with `badOutput: true`,
 *         or the fetch/abort error (a timeout surfaces as an error whose name is 'TimeoutError').
 */
export async function chatJson({ base, model, system, messages, format, timeoutMs }) {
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
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  if (!res.ok) {
    const body = (await readCapped(res, MAX_REPLY_BYTES).catch(() => '')) ?? '';
    throw Object.assign(new Error(`Ollama responded ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`), { upstreamStatus: res.status });
  }
  const unreadable = () => Object.assign(new Error('Model did not return valid JSON'), { badOutput: true });
  const text = await readCapped(res, MAX_REPLY_BYTES).catch(() => null);
  if (text === null) throw unreadable();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw unreadable();
  }
  const content = data?.message?.content || '';
  try {
    return JSON.parse(content);
  } catch {
    try {
      return JSON.parse(content.match(/\{[\s\S]*\}/)?.[0]);
    } catch {
      throw unreadable();
    }
  }
}
