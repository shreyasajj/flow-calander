// The model call: one structured-output request to Ollama's /api/chat.

/**
 * One structured-output call to Ollama's /api/chat. Returns the parsed JSON object.
 * @param {{base:string, model:string, system:string, messages:{role:string,content:string}[], format:object, timeoutMs?:number}} p
 * @throws Error('Ollama responded <status>[: <first 200 chars>]'), Error('Model did not return valid JSON'),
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
