import { useCallback, useEffect, useRef, useState } from 'react';
import { get, post, patch, del } from '../api.js';

/** How long typing rests before the server is asked (each letter does not ask). */
export const SEARCH_PAUSE_MS = 300;
const OFFLINE = 'Flow could not reach the server. Nothing was changed.';
const failed = (e, what) => (e instanceof TypeError ? OFFLINE : `Couldn't ${what}: ${e.message}`);
/** A project that is finished or dropped is not offered to file under. */
const CLOSED = new Set(['done', 'dropped']);
/** The most one search returns (the server's RECALL_MAX); more than that are counted (review M1). */
const SEARCH_LIMIT = 20;

/** The day a memory was kept: the date with its year, the same whatever the clock says. */
export const memoryDay = (ts) => new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });

/** One memory: its words, its day, Decision when it is one, its project; Edit, Delete, and More (its project, Forget). */
function MemoryRow({ memory, projects, onChanged }) {
  const [editing, setEditing] = useState(null); // the words being changed, or null
  const [more, setMore] = useState(false);
  const [forgetting, setForgetting] = useState(false); // Forget for good… pressed once
  const [error, setError] = useState('');
  const act = async (request, what) => {
    setError('');
    try {
      await request();
      setEditing(null);
      onChanged();
    } catch (e) {
      setError(failed(e, what));
    }
  };
  const change = (body, what = 'change it') => act(() => patch(`/memories/${memory.id}`, body), what);
  const project = projects.find((p) => p.id === memory.project_id);
  const open = projects.filter((p) => !CLOSED.has(p.status));
  const decision = memory.kind === 'decision';
  return (
    <li className="memory-row">
      {editing === null ? <span className="memory-text">{memory.text}</span> : (
        <textarea aria-label="Change what is remembered" value={editing} onChange={(e) => setEditing(e.target.value)} rows={3} />
      )}
      <div className="hint">
        {memoryDay(memory.created_at)}
        {decision && <> · <span className="memory-kind">Decision</span></>}
        {project && <> · <span className="memory-project">{project.name}</span></>}
      </div>
      <span className="inline-row">
        {editing === null ? (
          <>
            <button type="button" className="link-btn" onClick={() => setEditing(memory.text)}>Edit</button>
            <button type="button" className="link-btn danger" onClick={() => act(() => del(`/memories/${memory.id}`), 'delete it')}>Delete</button>
            <button type="button" className="link-btn" aria-expanded={more} onClick={() => setMore((m) => !m)}>More</button>
          </>
        ) : (
          <>
            <button type="button" className="btn small" onClick={() => change({ text: editing })}>Save</button>
            <button type="button" className="link-btn" onClick={() => { setEditing(null); setError(''); }}>Cancel</button>
          </>
        )}
      </span>
      {more && editing === null && (
        <div className="memory-more">
          <label>
            File under
            <select value={memory.project_id ?? ''} onChange={(e) => change({ project_id: e.target.value || null })}>
              <option value="">No project</option>
              {open.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          {!forgetting ? (
            <button type="button" className="link-btn danger" onClick={() => setForgetting(true)}>Forget for good…</button>
          ) : (
            <div className="memory-forget">
              <p className="hint">This removes it and its history now. It cannot be undone. A thought in your inbox that it came from stays there; backups made before today still hold it.</p>
              <button type="button" className="btn small danger" onClick={() => act(() => del(`/memories/${memory.id}?forget=1`), 'forget it')}>Forget for good</button>
              <button type="button" className="link-btn" onClick={() => setForgetting(false)}>Keep it</button>
            </div>
          )}
        </div>
      )}
      {error && <div className="error" role="alert">{error}</div>}
    </li>
  );
}

/**
 * Remembered (a server from 9a on, `can.memory`): what the owner told Flow to keep, word for word,
 * newest first. One field to remember more, one to find (the server's word match), and each memory
 * with Edit, Delete (the undo line offers it back) and under More: the project it is filed under, and
 * Forget for good (a second press; not undoable). `projects`: the page's list.
 * `focusAdd`: opened to remember something (?do=remember). `changed`: moved by the page after an
 * undo, so the list is read again.
 */
export default function Remembered({ projects = [], focusAdd = false, changed = 0 }) {
  const [page, setPage] = useState(null); // { memories, count } of the list, or null while unread
  const [failedToLoad, setFailedToLoad] = useState(false);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState(null); // what the search found, or null with no search
  const [searchError, setSearchError] = useState('');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0); // moved after every change made here
  const asked = useRef(0); // the newest search, so an older answer is dropped

  const load = useCallback(() => get('/memories').then((r) => { setPage(r); setFailedToLoad(false); }, () => setFailedToLoad(true)), []);
  useEffect(() => { load(); }, [load, changed, tick]);

  useEffect(() => {
    const words = query.trim();
    const mine = ++asked.current;
    if (!words) {
      setFound(null);
      setSearchError('');
      return undefined;
    }
    const id = setTimeout(() => {
      get(`/memories?q=${encodeURIComponent(words)}&limit=${SEARCH_LIMIT}`).then(
        (r) => { if (mine === asked.current) { setFound(r); setSearchError(''); } },
        (e) => { if (mine === asked.current) setSearchError(failed(e, 'search')); },
      );
    }, SEARCH_PAUSE_MS);
    return () => clearTimeout(id);
  }, [query, changed, tick]);

  const earlier = async () => {
    const last = page.memories.at(-1);
    try {
      const next = await get(`/memories?before=${last.created_at}&before_id=${encodeURIComponent(last.id)}`);
      setPage((p) => ({ memories: [...p.memories, ...next.memories], count: next.count }));
    } catch {
      setFailedToLoad(true);
    }
  };

  const add = async () => {
    setBusy(true);
    setError('');
    try {
      await post('/memories', { text: text.trim() });
      setText('');
      setTick((n) => n + 1);
    } catch (e) {
      setError(failed(e, 'remember it'));
    } finally {
      setBusy(false);
    }
  };

  const shown = found?.memories ?? page?.memories ?? [];
  const beyond = found ? (found.count ?? found.memories.length) - found.memories.length : 0;
  const changedHere = () => setTick((n) => n + 1);
  return (
    <div className="remembered">
      <p className="hint">Your own words, kept to find again. They change nothing in the plan.</p>
      <textarea aria-label="Remember" placeholder="Something to remember…" value={text} onChange={(e) => setText(e.target.value)} rows={2} autoFocus={focusAdd} />
      <div className="inline-row">
        <button type="button" className="btn small" disabled={busy || !text.trim()} onClick={add}>Remember</button>
      </div>
      {error && <div className="error" role="alert">{error}</div>}
      <input type="search" aria-label="Find" placeholder="Find…" value={query} onChange={(e) => setQuery(e.target.value)} />
      {searchError && <div className="error" role="alert">{searchError}</div>}
      {failedToLoad && <p className="hint">Couldn't load what is remembered.</p>}
      {found?.memories.length === 0 && <p className="hint">Nothing remembered matches that.</p>}
      {found === null && page?.memories.length === 0 && <p className="hint">Nothing remembered yet. Say or type “remember that …”, or write it here.</p>}
      {shown.length > 0 && <ul className="memory-list">{shown.map((m) => <MemoryRow key={`${m.id}:${m.updated_at}`} memory={m} projects={projects} onChanged={changedHere} />)}</ul>}
      {beyond > 0 && <p className="hint">{beyond} more match. Add a word to find them.</p>}
      {found === null && page && page.memories.length < page.count && (
        <button type="button" className="btn small" onClick={earlier}>Show earlier</button>
      )}
    </div>
  );
}
