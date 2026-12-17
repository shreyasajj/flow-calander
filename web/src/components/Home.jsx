import { useCallback, useEffect, useState } from 'react';
import { get, post, patch, put, del } from '../api.js';
import { describeItem, fmtMinutes } from '../utils.js';

const OFFLINE = 'Flow could not reach the server. Nothing was changed.';
const failed = (e) => (e instanceof TypeError ? OFFLINE : `Couldn't save it: ${e.message}`);

/** What a refused field says (the server's `fields`, API.md §1.2), by field. */
const FIELD_WORDS = {
  name: (code) => (code === 'taken' ? 'Another thing at home has that name.' : 'Give it a name, up to 60 characters.'),
  every_days: () => '1 to 365 days.',
  minutes: () => '5 to 240 minutes, in fives.',
  max_days: () => 'At least every … days, at most 730.',
  note: () => 'Up to 200 characters.',
};
const BUDGET_WORDS = '5 to 120 minutes, in fives.';

/** A refusal as words per field, and whether some part of it has none here (then the server's sentence is said too). */
function refusalOf(e, fieldOf = (key) => key) {
  const byField = {};
  let unsaid = !e.fields;
  for (const [key, code] of Object.entries(e.fields ?? {})) {
    const field = fieldOf(key);
    const words = field && FIELD_WORDS[field.name ?? field];
    if (words) byField[field.key ?? field] = words(code);
    else unsaid = true;
  }
  return { byField, general: unsaid ? failed(e) : '' };
}

/** "every day", "every 3 days". */
const everyWords = (days) => (days === 1 ? 'every day' : `every ${days} days`);

/** The load against the budget, in one plain line. */
const loadWords = (load, budget) => (load <= budget ? `About ${load} of your ${budget} minutes a day` : `About ${load} minutes a day; your budget is ${budget}.`);

/**
 * The form of one thing kept up, or of a new one (`item` null): name, every … days, minutes; under
 * More, at most … days, a note, and for one that exists Pause (or Resume) and Remove, which act at once.
 */
function ItemForm({ item, onSaved, onCancel }) {
  const [form, setForm] = useState(() => ({
    name: item?.name ?? '', every: item ? String(item.every_days) : '', minutes: item ? String(item.minutes) : '', max: item ? String(item.max_days) : '', note: item?.note ?? '',
  }));
  const [more, setMore] = useState(false);
  const [errors, setErrors] = useState({ byField: {}, general: '' });
  const [busy, setBusy] = useState(false);
  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const run = async (request) => {
    setBusy(true);
    setErrors({ byField: {}, general: '' });
    try {
      await request();
      onSaved();
    } catch (e) {
      setErrors(refusalOf(e));
      setBusy(false);
    }
  };
  const body = () => {
    const out = { name: form.name.trim(), every_days: Number(form.every), minutes: Number(form.minutes) };
    if (more && form.max !== '') out.max_days = Number(form.max);
    if (more && form.note.trim()) out.note = form.note.trim();
    return out;
  };
  const save = () => {
    if (!item) return run(() => post('/upkeep', body()));
    // Only what changed is sent: a new interval alone lets the server keep the longest gap in step.
    const wanted = { ...body(), ...(more ? { note: form.note.trim() } : {}) };
    const changed = Object.fromEntries(Object.entries(wanted).filter(([key, value]) => value !== item[key]));
    if (!Object.keys(changed).length) return onCancel();
    return run(() => patch(`/upkeep/${item.id}`, changed));
  };
  const field = (key, label, input) => (
    <label className="home-field">
      {label}
      {input}
      {errors.byField[key] && <span className="error">{errors.byField[key]}</span>}
    </label>
  );
  return (
    <div className="home-form">
      {field('name', 'Name', <input type="text" value={form.name} onChange={set('name')} maxLength={60} />)}
      {field('every_days', 'Every … days', <input type="number" min={1} max={365} value={form.every} onChange={set('every')} />)}
      {field('minutes', 'Minutes', <input type="number" min={5} max={240} step={5} value={form.minutes} onChange={set('minutes')} />)}
      <button type="button" className="link-btn" aria-expanded={more} onClick={() => setMore((m) => !m)}>More</button>
      {more && (
        <>
          {field('max_days', 'At most … days', <input type="number" min={1} max={730} value={form.max} onChange={set('max')} />)}
          {field('note', 'Note', <textarea rows={2} maxLength={200} value={form.note} onChange={set('note')} />)}
          {item && (
            <span className="inline-row">
              <button type="button" className="btn small" disabled={busy} onClick={() => run(() => patch(`/upkeep/${item.id}`, { paused: !item.paused }))}>{item.paused ? 'Resume' : 'Pause'}</button>
              <button type="button" className="link-btn danger" disabled={busy} onClick={() => run(() => del(`/upkeep/${item.id}`))}>Remove</button>
            </span>
          )}
        </>
      )}
      <span className="inline-row">
        <button type="button" className="btn small primary" disabled={busy} onClick={save}>Save</button>
        <button type="button" className="link-btn" onClick={onCancel}>Cancel</button>
      </span>
      {errors.general && <div className="error">{errors.general}</div>}
    </div>
  );
}

/** The starter list, offered while nothing is kept up: each row ticked, its interval and minutes editable, and one Add these. */
function Starter({ starter, onAdded }) {
  const [rows, setRows] = useState(() => starter.map((x) => ({ ...x, on: true, every: String(x.every_days), mins: String(x.minutes) })));
  const [errors, setErrors] = useState({ byField: {}, general: '' });
  const [busy, setBusy] = useState(false);
  const change = (i, key, value) => setRows((all) => all.map((r, j) => (j === i ? { ...r, [key]: value } : r)));
  const chosen = rows.map((r, i) => [r, i]).filter(([r]) => r.on);
  const add = async () => {
    setBusy(true);
    setErrors({ byField: {}, general: '' });
    // An interval left as the list has it keeps its longest gap; a changed one lets the server set it.
    const items = chosen.map(([r]) => {
      const every = Number(r.every);
      // Its first due day, spread by the server's list (a newer server), kept while it is inside the interval.
      const dueIn = Number.isInteger(r.due_in_days) && r.due_in_days < every ? { due_in_days: r.due_in_days } : {};
      return { name: r.name, every_days: every, ...(every === r.every_days ? { max_days: r.max_days } : {}), minutes: Number(r.mins), ...dueIn };
    });
    try {
      await post('/upkeep', { items });
      onAdded();
    } catch (e) {
      // `items.<n>.<field>`: n counts what was sent, so it is turned back into the row of the list.
      setErrors(refusalOf(e, (key) => {
        const [, n, name] = key.split('.');
        return chosen[Number(n)] && { name, key: `${chosen[Number(n)][1]}.${name}` };
      }));
      setBusy(false);
    }
  };
  return (
    <div className="home-starter">
      <p className="hint">Flow keeps the dates and shows on Today the few that are due. Untick what you do not need.</p>
      <ul className="home-list">
        {rows.map((r, i) => (
          <li key={r.name} className="home-row">
            <label className="home-tick"><input type="checkbox" checked={r.on} onChange={(e) => change(i, 'on', e.target.checked)} />{r.name}</label>
            <span className="inline-row">
              every <input type="number" aria-label={`${r.name}: every … days`} min={1} max={365} value={r.every} onChange={(e) => change(i, 'every', e.target.value)} /> days ·
              <input type="number" aria-label={`${r.name}: minutes`} min={5} max={240} step={5} value={r.mins} onChange={(e) => change(i, 'mins', e.target.value)} /> min
            </span>
            {['every_days', 'minutes'].map((f) => errors.byField[`${i}.${f}`] && <span key={f} className="error">{errors.byField[`${i}.${f}`]}</span>)}
          </li>
        ))}
      </ul>
      <button type="button" className="btn primary" disabled={busy || !chosen.length} onClick={add}>Add these</button>
      {errors.general && <div className="error">{errors.general}</div>}
    </div>
  );
}

/** The daily budget, said with the load and changed where it is said (PUT /profile `upkeep.minutes`). */
function Budget({ load, budget, onSaved }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(String(budget));
  const [error, setError] = useState('');
  const save = async () => {
    setError('');
    try {
      await put('/profile', { values: { 'upkeep.minutes': Number(value) } });
      setOpen(false);
      onSaved();
    } catch (e) {
      setError(e.fields?.['upkeep.minutes'] ? BUDGET_WORDS : failed(e));
    }
  };
  return (
    <div className="home-load">
      <p>{loadWords(load, budget)} {!open && <button type="button" className="link-btn" onClick={() => { setValue(String(budget)); setOpen(true); }}>Change</button>}</p>
      {open && (
        <span className="inline-row">
          <label>Minutes a day <input type="number" min={5} max={120} step={5} value={value} onChange={(e) => setValue(e.target.value)} /></label>
          <button type="button" className="btn small" onClick={save}>Save budget</button>
        </span>
      )}
      {error && <div className="error">{error}</div>}
    </div>
  );
}

/**
 * Tasks → Home (a server from Phase 10 on, `can.upkeep`): what is kept up at home. With nothing kept,
 * the starter list to confirm once. With items: the load against the daily budget (changed there), the
 * list in the server's order with each one's state in words and Done, a tap on a name for its form,
 * and Add. Every write is one act the undo line offers back; after one the list is read again and the
 * page (`refresh`) reads Today. `changed`: moved by the page after an undo, so the list is read again.
 */
export default function Home({ refresh, changed = 0 }) {
  const [list, setList] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [editing, setEditing] = useState(null); // an item's id, 'new', or null
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const load = useCallback(() => get('/upkeep').then((r) => { setList(r); setLoadFailed(false); }, () => setLoadFailed(true)), []);
  useEffect(() => { load(); }, [load, changed, tick]);
  const saved = () => {
    setEditing(null);
    setTick((n) => n + 1);
    refresh();
  };
  const done = async (id) => {
    setError('');
    try {
      await post(`/upkeep/${id}/done`, {});
      saved();
    } catch (e) {
      setError(failed(e));
    }
  };
  if (loadFailed) return <p className="hint">Couldn't load what is kept up at home.</p>;
  if (!list) return null;
  const empty = !list.items.length;
  return (
    <div className="home">
      {!empty && <Budget key={list.budget_minutes} load={list.load_minutes} budget={list.budget_minutes} onSaved={saved} />}
      {empty && list.starter && <Starter key={tick} starter={list.starter} onAdded={saved} />}
      {!empty && (
        <ul className="home-list">
          {list.items.map((item) => (
            <li key={item.id} className="home-row">
              <button type="button" className="link-btn home-name" onClick={() => setEditing(item.id)}>{item.name}</button>
              <span className="hint home-state">{[describeItem(item), everyWords(item.every_days), fmtMinutes(item.minutes)].filter(Boolean).join(' · ')}</span>
              {item.state !== 'done_today' && item.state !== 'paused' && <button type="button" className="btn small" onClick={() => done(item.id)}>Done</button>}
              {editing === item.id && <ItemForm item={item} onSaved={saved} onCancel={() => setEditing(null)} />}
            </li>
          ))}
        </ul>
      )}
      {error && <div className="error">{error}</div>}
      {editing === 'new' ? <ItemForm item={null} onSaved={saved} onCancel={() => setEditing(null)} /> : <button type="button" className="btn" onClick={() => setEditing('new')}>Add</button>}
    </div>
  );
}
