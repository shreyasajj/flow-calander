// Where the Flow server lives. Empty = same origin (the UI served by the server
// itself). The standalone app stores the server the user connected to.
const SERVER_KEY = 'flow_server_url';

export function getServerUrl() {
  return (localStorage.getItem(SERVER_KEY) || '').replace(/\/+$/, '');
}

export function setServerUrl(url) {
  if (url) localStorage.setItem(SERVER_KEY, url.replace(/\/+$/, ''));
  else localStorage.removeItem(SERVER_KEY);
}

/** Absolute (or same-origin) URL for an API path like "/tasks". */
export function apiUrl(path) {
  return `${getServerUrl()}/api${path}`;
}

/** Public origin of the server, for links shown to the user (feed URLs etc). */
export function serverOrigin() {
  return getServerUrl() || window.location.origin;
}

export function authHeaders(extra = {}) {
  const h = { ...extra };
  const token = localStorage.getItem('flow_token');
  if (token) h['x-auth-token'] = token;
  return h;
}

/** The server refused the session: forget the token and let the app ask to sign in again. */
export function sessionEnded() {
  localStorage.removeItem('flow_token');
  window.dispatchEvent(new Event('flow:unauthorized'));
}

// The undo line (components/UndoBar.jsx) hears of every write this page makes that can be taken
// back: a server from 6a on answers a write with `journal: { id, summary, undoable }`. An older
// server sends none, and then nothing is heard.
let journalListener = null;
export function setJournalListener(listener) {
  journalListener = listener;
}

export async function api(path, options = {}) {
  const res = await fetch(apiUrl(path), {
    ...options,
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (res.status === 401) {
    sessionEnded();
    throw Object.assign(new Error('Unauthorized'), { status: 401 });
  }
  const data = await res.json().catch(() => ({}));
  // A 409 conflict carries the row as the server has it now (`current`), so the edit can be shown against it;
  // a question the server asks (8a, `over_limit`) carries its facts in the whole body (`body`).
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, code: data.code, fields: data.fields, current: data.current, body: data });
  if (options.method && data?.journal?.undoable) journalListener?.(data.journal);
  return data;
}

export const get = (path) => api(path);
export const post = (path, body) => api(path, { method: 'POST', body });
export const patch = (path, body) => api(path, { method: 'PATCH', body });
export const put = (path, body) => api(path, { method: 'PUT', body });
export const del = (path) => api(path, { method: 'DELETE' });
