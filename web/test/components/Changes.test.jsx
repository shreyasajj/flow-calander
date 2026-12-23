// Settings → Changes (a server from 6a on): Recent changes, each with Undo or why not, and what
// Flow does by itself. An older server shows neither.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Changes from '../../src/components/Changes.jsx';
import { installFakeServer, fail, offline, learnedValue, learningReply } from '../fakeServer.js';
import UndoBar from '../../src/components/UndoBar.jsx';
import { fmtWhen } from '../../src/utils.js';
import { NOW } from '../clock.js';

const entry = (id, over = {}) => ({
  id, ts: NOW - 60 * 1000, actor: 'user', kind: 'action', verb: 'task.delete', summary: `Change ${id}`, entity: null,
  undoable: true, why_not: null, undone_at: null, undo_of: null, plan_id: null, policy: null, capture_id: null, ...over,
});
const AUTONOMY = {
  levels: ['auto', 'notify', 'confirm'],
  classes: [
    { class: 'plan.replan', level: 'auto', does: 'Moves blocks that are not pinned', owner_can: 'Pin a block', changeable: false, floor: false },
    { class: 'capture.create_task', level: 'auto', does: 'Makes a task from a clear commitment in something said', owner_can: 'Switch it', changeable: true, setting: { where: 'settings', key: 'capture.autoCreateTasks' }, floor: false },
    { class: 'buddy.create_task', level: 'notify', does: 'Adds a task a buddy proposed', owner_can: 'Remove the buddy', changeable: false, floor: false },
    { class: 'record.delete', level: 'confirm', does: 'Deleting a task, event or project', owner_can: 'Nothing to lower', changeable: false, floor: true },
    { class: 'some.later', level: 'sometimes', does: 'A level this page does not know', changeable: false, floor: false },
    { class: 'session.continue', level: 'auto', does: 'Lets a running session go on', changeable: true, setting: { where: 'profile', key: 'focus.auto_continue' }, floor: false },
  ],
};

function setup(routes = {}, { buddies = [{ id: 'b1', name: 'Sam' }] } = {}) {
  const server = installFakeServer({ routes: { 'GET /autonomy': AUTONOMY, ...routes } });
  const props = { buddies, refresh: vi.fn().mockResolvedValue(), notify: vi.fn() };
  render(<Changes {...props} />);
  return { server, props };
}
const fold = (name) => screen.getByText(name, { selector: 'summary' });
/** The rows of one fold (both are in the page, open or not). */
const rowsOf = (name) => within(fold(name).closest('details')).queryAllByRole('listitem');

describe('<Changes>', () => {
  it('recent changes list who, what and when, with Undo only where it can be', async () => {
    const entries = [
      entry('j1', { summary: '‘Report’ deleted' }),
      entry('j2', { actor: 'system', summary: '2 tasks from what you said at 2:05 PM: ‘A’, ‘B’', policy: 'capture.create_task' }),
      entry('j3', { actor: 'buddy:b1', summary: '‘Bring cake’ added by Sam' }),
      entry('j4', { actor: 'integration:tok1', capture_id: 'c1', summary: 'Planned the rest of today again from 3 PM' }),
      entry('j5', { summary: 'Settings changed', undoable: false, why_not: 'audit', verb: 'audit' }),
      entry('j6', { summary: '‘Gym’ changed', undoable: false, why_not: 'repeating' }),
      entry('j7', { summary: 'Something new', undoable: false, why_not: 'a_newer_reason' }),
      entry('j8', { kind: 'failure', summary: 'Could not take it', undoable: false }),
    ];
    const { server } = setup({ 'GET /journal': { entries, more: false } });
    await userEvent.click(await screen.findByText('Recent changes'));
    await waitFor(() => expect(rowsOf('Recent changes').length).toBeGreaterThan(0));
    const rows = rowsOf('Recent changes');
    expect(rows).toHaveLength(8);
    expect(server.calls.find((c) => c.path === '/journal').url).toMatch(/\/api\/journal\?limit=50$/);
    expect(rows[0]).toHaveTextContent(`${fmtWhen(entries[0].ts)} ‘Report’ deleted Undo`);
    expect(rows[1]).toHaveTextContent(/^.* Flow 2 tasks from what you said/);
    expect(rows[2]).toHaveTextContent('Sam ‘Bring cake’ added by Sam');
    expect(rows[3]).toHaveTextContent('Said to Flow Planned the rest of today again from 3 PM');
    // A note of something done (an audit line) needs no sentence of why: it was never a thing to take back.
    expect(rows[4].textContent.endsWith('Settings changed')).toBe(true);
    expect(rows[5]).toHaveTextContent('‘Gym’ changed Repeating events cannot be taken back here.');
    for (const i of [4, 5, 6, 7]) expect(within(rows[i]).queryByRole('button')).toBeNull();
    expect(rows[6].textContent.endsWith('Something new')).toBe(true);
    expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(4);
    expect(screen.queryByRole('button', { name: 'Older' })).toBeNull();
  });

  it('Undo takes one back: the page is loaded again and the list says so', async () => {
    let undone = false;
    const { server, props } = setup({
      'GET /journal': () => ({ entries: undone ? [entry('j2', { summary: 'Took back: ‘Report’ deleted', undoable: false, why_not: 'is_undo', undo_of: 'j1' }), entry('j1', { summary: '‘Report’ deleted', undone_at: NOW })] : [entry('j1', { summary: '‘Report’ deleted' })], more: false }),
      'POST /journal/j1/undo': () => { undone = true; return { ok: true, journal: { id: 'j2', summary: 'Took back', undoable: false }, undone: { id: 'j1' }, notes: [], schedule: { blocks: [] } }; },
    });
    await userEvent.click(await screen.findByText('Recent changes'));
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(rowsOf('Recent changes')).toHaveLength(2));
    expect(server.calls.filter((c) => c.path === '/journal/j1/undo')).toHaveLength(1);
    expect(props.refresh).toHaveBeenCalled();
    expect(props.notify).toHaveBeenCalledWith('Taken back');
    const [undo, original] = rowsOf('Recent changes');
    expect(undo).toHaveTextContent('This was an undo.');
    // An undone line is marked and has no button.
    expect(original).toHaveClass('undone');
    expect(original).toHaveTextContent('‘Report’ deleted Taken back');
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('a refusal is said on its line in the server\'s words; offline says so', async () => {
    const error = 'Not taken back: ‘Report’ was changed after it. Nothing was changed.';
    setup({
      'GET /journal': { entries: [entry('j1'), entry('j2')], more: false },
      'POST /journal/j1/undo': () => new Response(JSON.stringify({ error, code: 'moved_on', blocked: [] }), { status: 409 }),
      'POST /journal/j2/undo': offline(),
    });
    await userEvent.click(await screen.findByText('Recent changes'));
    await waitFor(() => expect(rowsOf('Recent changes')).toHaveLength(2));
    const [first, second] = rowsOf('Recent changes');
    await userEvent.click(within(first).getByRole('button', { name: 'Undo' }));
    expect(await within(first).findByText(error)).toBeInTheDocument();
    await userEvent.click(within(second).getByRole('button', { name: 'Undo' }));
    expect(await within(second).findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
  });

  it('Older reads the next page once', async () => {
    const pages = { first: { entries: [entry('j3'), entry('j2', { ts: NOW - 5000 })], more: true }, next: { entries: [entry('j1', { ts: NOW - 9000 })], more: false } };
    let answer;
    const { server } = setup({ 'GET /journal': (req) => (req.url.includes('before=') ? new Promise((r) => { answer = () => r(new Response(JSON.stringify(pages.next))); }) : pages.first) });
    await userEvent.click(await screen.findByText('Recent changes'));
    await userEvent.click(await screen.findByRole('button', { name: 'Older' }));
    expect(screen.getByRole('button', { name: 'Older' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Older' }));
    answer();
    await waitFor(() => expect(rowsOf('Recent changes')).toHaveLength(3));
    const reads = server.calls.filter((c) => c.path === '/journal');
    expect(reads.map((c) => new URL(c.url).search)).toEqual(['?limit=50', `?limit=50&before=${NOW - 5000}&before_id=j2`]);
    expect(screen.queryByRole('button', { name: 'Older' })).toBeNull();
  });

  it('the list is read when opened, once; a failure says so and closing and opening tries again', async () => {
    let fails = true;
    const { server } = setup({ 'GET /journal': () => (fails ? new Response('{}', { status: 500 }) : { entries: [], more: false }) });
    expect(await screen.findByText('Recent changes')).toBeInTheDocument();
    expect(server.calls.filter((c) => c.path === '/journal')).toHaveLength(0);
    await userEvent.click(fold('Recent changes'));
    expect(await screen.findByText("Couldn't load the recent changes")).toBeInTheDocument();
    fails = false;
    await userEvent.click(fold('Recent changes'));
    await userEvent.click(fold('Recent changes'));
    expect(await screen.findByText('Nothing has changed yet.')).toBeInTheDocument();
    await userEvent.click(fold('Recent changes'));
    await userEvent.click(fold('Recent changes'));
    expect(server.calls.filter((c) => c.path === '/journal')).toHaveLength(2);
  });

  it('the autonomy list says what is fixed and switches what can be switched', async () => {
    let auto = true;
    const { server, props } = setup({
      'GET /autonomy': () => ({ ...AUTONOMY, classes: AUTONOMY.classes.map((c) => (c.class === 'capture.create_task' ? { ...c, level: auto ? 'auto' : 'confirm' } : c)) }),
      'PUT /settings': (req) => { auto = req.body.capture.autoCreateTasks; return { settings: {}, journal: null }; },
    });
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    const rows = rowsOf('What Flow does by itself');
    // What Flow does: the server's words and the level in words; a level this page does not know is
    // left out. What it never does by itself (the floor) is one sentence, not a row each.
    expect(rows.map((r) => r.textContent)).toEqual([
      'Moves blocks that are not pinned — Does it',
      'Makes a task from a clear commitment in something said — Does it Let Flow do this by itself',
      'Adds a task a buddy proposed — Does it and tells you',
      'Lets a running session go on — Does it Let Flow do this by itself',
    ]);
    expect(within(fold('What Flow does by itself').closest('details')).getByText('Flow never deletes anything, changes your hours or sends data out by itself.')).toBeInTheDocument();
    const box = within(rows[1]).getByRole('checkbox', { name: 'Let Flow do this by itself' });
    expect(box).toBeChecked();
    expect(screen.getAllByRole('checkbox')).toHaveLength(2); // the two switches this page has a control for
    await userEvent.click(box);
    expect(server.calls.find((c) => c.method === 'PUT').body).toEqual({ capture: { autoCreateTasks: false } });
    await waitFor(() => expect(within(rowsOf('What Flow does by itself')[1]).getByRole('checkbox')).not.toBeChecked());
    expect(rowsOf('What Flow does by itself')[1]).toHaveTextContent('Never by itself');
    expect(props.notify).toHaveBeenCalledWith('Tasks from what you say now wait in the Inbox');
    await userEvent.click(within(rowsOf('What Flow does by itself')[1]).getByRole('checkbox'));
    expect(props.notify).toHaveBeenCalledWith('Flow makes tasks from what you say by itself again');
  });

  it('a switch that cannot be saved says so and stays as it was', async () => {
    const { props } = setup({ 'PUT /settings': fail(500, 'Disk full') });
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    await userEvent.click(screen.getAllByRole('checkbox')[0]);
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith("Couldn't change it: Disk full"));
    expect(screen.getAllByRole('checkbox')[0]).toBeChecked();
  });

  it('going on by itself can be switched where it is listed, with the version that was loaded (6b)', async () => {
    let on = true;
    let version = 7;
    const { server, props } = setup({
      'GET /autonomy': () => ({ ...AUTONOMY, classes: AUTONOMY.classes.map((c) => (c.class === 'session.continue' ? { ...c, level: on ? 'auto' : 'confirm' } : c)) }),
      'GET /profile': () => ({ version, values: {} }),
      'PUT /profile': (req) => {
        if (req.body.version !== version) return new Response(JSON.stringify({ error: 'The profile changed since it was read', code: 'conflict', current: { version } }), { status: 409 });
        on = req.body.values['focus.auto_continue'];
        version += 1;
        return { version, values: {}, schedule: { blocks: [] } };
      },
    });
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    await waitFor(() => expect(server.calls.filter((c) => c.path === '/profile')).toHaveLength(1));
    const row = () => rowsOf('What Flow does by itself')[3];
    await userEvent.click(within(row()).getByRole('checkbox'));
    expect(server.calls.find((c) => c.method === 'PUT').body).toEqual({ version: 7, values: { 'focus.auto_continue': false } });
    await waitFor(() => expect(within(row()).getByRole('checkbox')).not.toBeChecked());
    expect(props.notify).toHaveBeenCalledWith('A session now ends at its time');
    await userEvent.click(within(row()).getByRole('checkbox'));
    expect(server.calls.filter((c) => c.method === 'PUT').at(-1).body).toEqual({ version: 8, values: { 'focus.auto_continue': true } });
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('A session goes on by itself while nothing is in the way'));
    // Changed on another device since: refused with the version now, and the next try sends it.
    version = 20;
    await userEvent.click(within(row()).getByRole('checkbox'));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith("Couldn't change it: The profile changed since it was read"));
    await userEvent.click(within(row()).getByRole('checkbox'));
    expect(server.calls.filter((c) => c.method === 'PUT').at(-1).body.version).toBe(20);
  });

  it('speaking up can be switched where it is listed, with the version that was loaded (7a)', async () => {
    let on = true;
    const row7a = { class: 'nudge.send', level: 'auto', does: 'Speaks up when something needs you: when to leave, when owed work begins, when a fixed date is at stake', owner_can: 'Switch it', changeable: true, setting: { where: 'profile', key: 'nudge.enabled' }, floor: false };
    const { server, props } = setup({
      'GET /autonomy': () => ({ ...AUTONOMY, classes: [...AUTONOMY.classes, { ...row7a, level: on ? 'auto' : 'confirm' }] }),
      'GET /profile': { version: 3, values: {} },
      'PUT /profile': (req) => { on = req.body.values['nudge.enabled']; return { version: 4, values: {} }; },
    });
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    await waitFor(() => expect(server.calls.filter((c) => c.path === '/profile')).toHaveLength(1));
    const row = () => rowsOf('What Flow does by itself')[4];
    expect(row()).toHaveTextContent(/^Speaks up when something needs you: .* — Does it Let Flow do this by itself$/);
    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
    await userEvent.click(within(row()).getByRole('checkbox'));
    expect(server.calls.find((c) => c.method === 'PUT').body).toEqual({ version: 3, values: { 'nudge.enabled': false } });
    await waitFor(() => expect(within(row()).getByRole('checkbox')).not.toBeChecked());
    expect(props.notify).toHaveBeenCalledWith('Flow stays silent until asked');
    await userEvent.click(within(row()).getByRole('checkbox'));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('Flow speaks up when something needs you'));
    expect(server.calls.filter((c) => c.method === 'PUT').at(-1).body).toEqual({ version: 4, values: { 'nudge.enabled': true } });
  });

  it('starting the day from two devices can be switched where it is listed (12b), and says so', async () => {
    let on = true;
    const row12b = { class: 'day.start_signals', level: 'auto', does: 'Starts the day when two of your devices say you are up', owner_can: 'Switch it', changeable: true, setting: { where: 'profile', key: 'signals.start_day' }, floor: false };
    const { server, props } = setup({
      'GET /autonomy': () => ({ ...AUTONOMY, classes: [...AUTONOMY.classes, { ...row12b, level: on ? 'auto' : 'confirm' }] }),
      'GET /profile': { version: 5, values: {} },
      'PUT /profile': (req) => { on = req.body.values['signals.start_day']; return { version: 6, values: {} }; },
    });
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    await waitFor(() => expect(server.calls.filter((c) => c.path === '/profile')).toHaveLength(1));
    const row = () => rowsOf('What Flow does by itself')[4];
    expect(row()).toHaveTextContent(/^Starts the day when two of your devices say you are up — Does it Let Flow do this by itself$/);
    await userEvent.click(within(row()).getByRole('checkbox'));
    expect(server.calls.find((c) => c.method === 'PUT').body).toEqual({ version: 5, values: { 'signals.start_day': false } });
    await waitFor(() => expect(within(row()).getByRole('checkbox')).not.toBeChecked());
    expect(props.notify).toHaveBeenCalledWith('Flow leaves starting your day to you');
    await userEvent.click(within(row()).getByRole('checkbox'));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('Flow starts your day when two of your devices say you are up'));
  });

  it('a 6a server lists no session rows and reads no profile; a profile that cannot be read is not sent a version', async () => {
    const server = installFakeServer({ routes: { 'GET /autonomy': { ...AUTONOMY, classes: AUTONOMY.classes.filter((c) => !c.class.startsWith('session.')) } } });
    render(<Changes buddies={[]} refresh={vi.fn()} notify={vi.fn()} />);
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.queryByText(/session/)).toBeNull();
    expect(server.calls.filter((c) => c.path === '/profile')).toHaveLength(0);
    const { server: next } = setup({ 'PUT /profile': { version: 1, values: {} } });
    await userEvent.click((await screen.findAllByText('What Flow does by itself'))[1]);
    const rows = within(screen.getAllByText('What Flow does by itself', { selector: 'summary' })[1].closest('details')).getAllByRole('listitem');
    await userEvent.click(within(rows[3]).getByRole('checkbox'));
    await waitFor(() => expect(next.calls.find((c) => c.method === 'PUT')?.body).toEqual({ values: { 'focus.auto_continue': false } }));
  });

  it('an older server shows neither fold', async () => {
    const server = installFakeServer();
    const { container } = render(<Changes buddies={[]} refresh={vi.fn()} notify={vi.fn()} />);
    await waitFor(() => expect(server.calls.filter((c) => c.path === '/autonomy')).toHaveLength(1));
    expect(container).toBeEmptyDOMElement();
    expect(server.calls.filter((c) => c.path === '/journal')).toHaveLength(0);
  });

  it('a server with the table but no journal hides Recent changes once it says so', async () => {
    setup({ 'GET /journal': fail(404, 'not found') });
    await userEvent.click(await screen.findByText('Recent changes'));
    await waitFor(() => expect(screen.queryByText('Recent changes')).toBeNull());
    expect(screen.getByText('What Flow does by itself')).toBeInTheDocument();
  });
});

describe('<Changes> what Flow learned about how long work takes (Phase 11)', () => {
  const LEARNING = { class: 'learning.adjust', level: 'auto', does: 'Allows more time before a date where finished work has kept running over its estimates', owner_can: 'Switch it', changeable: true, setting: { where: 'profile', key: 'learning.enabled' }, floor: false };
  const SHED = learnedValue();
  const ADMIN = learnedValue({ scope: 'context', key: 'admin', name: 'admin work', percent: 75, median_x100: 182, said: '…' });
  /** A server from Phase 11 on, keeping what is learned and the switch as the real one does; `values` the start. */
  function learningServer({ values = [SHED], margin = 25, routes = {} } = {}) {
    const state = { on: true, version: 1, values: [...values], before: null };
    const reply = () => learningReply(state.values.map((v) => ({ ...v, in_force: state.on && v.percent > margin })), { enabled: state.on, margin_percent: margin });
    const server = installFakeServer({
      routes: {
        'GET /autonomy': () => ({ ...AUTONOMY, classes: [...AUTONOMY.classes, { ...LEARNING, level: state.on ? 'auto' : 'confirm' }] }),
        'GET /profile': () => ({ version: state.version, values: {} }),
        'PUT /profile': (req) => { state.on = req.body.values['learning.enabled']; state.version += 1; return { version: state.version, values: {} }; },
        'GET /learning': reply,
        'POST /learning/reset': (req) => {
          state.before = [...state.values];
          const { scope, key } = req.body;
          const gone = scope ? state.values.filter((v) => v.scope === scope && v.key === key) : state.values;
          state.values = state.values.filter((v) => !gone.includes(v));
          const summary = scope ? `Cleared what was learned for ${gone[0].scope === 'project' ? `‘${gone[0].name}’` : gone[0].name}.` : 'Cleared everything learned about how long work takes.';
          return { ok: true, removed: gone.length, journal: { id: 'j9', summary, undoable: true } };
        },
        'POST /journal/j9/undo': () => { state.values = state.before; return { ok: true, journal: { id: 'j10', summary: 'Took back', undoable: false }, undone: { id: 'j9' }, notes: [] }; },
        ...routes,
      },
    });
    return { server, state };
  }
  const reads = (server) => server.calls.filter((c) => c.path === '/learning');
  const learningRow = () => screen.getByText(/^Allows more time before a date/).closest('li');
  const lines = () => [...learningRow().querySelectorAll('.learned-line')].map((li) => li.firstChild.textContent);

  it('the row in the server\'s words with its switch; switching saves through the profile and says so', async () => {
    const { server, state } = learningServer();
    const props = { buddies: [], refresh: vi.fn().mockResolvedValue(), notify: vi.fn() };
    render(<Changes {...props} />);
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    expect(learningRow()).toHaveTextContent(/^Allows more time before a date where finished work has kept running over its estimates — Does it Let Flow do this by itself/);
    await waitFor(() => expect(lines()).toHaveLength(1));
    await userEvent.click(within(learningRow()).getByRole('checkbox', { name: 'Let Flow do this by itself' }));
    expect(server.calls.find((c) => c.method === 'PUT').body).toEqual({ version: 1, values: { 'learning.enabled': false } });
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('Flow goes by your own margin before a date.'));
    // Switched off, the list is read again and says the value is not used.
    await waitFor(() => expect(lines()).toEqual(['‘Shed repairs’ · 50% more time before a date · since Monday 14 January · not used: switched off']));
    expect(state.on).toBe(false);
    await userEvent.click(within(learningRow()).getByRole('checkbox', { name: 'Let Flow do this by itself' }));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('Flow allows more time where work has run over.'));
    await waitFor(() => expect(lines()).toEqual(['‘Shed repairs’ · 50% more time before a date · since Monday 14 January']));
  });

  it('nothing learned: no list under the row, and nothing to type anywhere', async () => {
    const { server } = learningServer({ values: [] });
    render(<Changes buddies={[]} refresh={vi.fn()} notify={vi.fn()} />);
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    await waitFor(() => expect(reads(server)).toHaveLength(1));
    expect(learningRow().querySelector('ul')).toBeNull();
    expect(screen.queryByRole('button', { name: /Clear/ })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('spinbutton')).toBeNull();
  });

  it('two values: a line each with Clear, and no Clear all; a value at the stated margin from an older server is not shown', async () => {
    learningServer({ values: [SHED, ADMIN, { ...ADMIN, key: 'errand', name: 'errands', percent: 25 }], margin: 25 });
    render(<Changes buddies={[]} refresh={vi.fn()} notify={vi.fn()} />);
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    await waitFor(() => expect(lines()).toEqual([
      '‘Shed repairs’ · 50% more time before a date · since Monday 14 January',
      'admin work · 75% more time before a date · since Monday 14 January',
    ]));
    expect(within(learningRow()).getByRole('button', { name: 'Clear ‘Shed repairs’' })).toHaveTextContent(/^Clear$/);
    expect(within(learningRow()).getByRole('button', { name: 'Clear admin work' })).toHaveTextContent(/^Clear$/);
    // Trimmed after the review: no Clear all (POST /learning/reset {} stays in the API).
    expect(within(learningRow()).queryByRole('button', { name: 'Clear all' })).toBeNull();
  });

  it('Clear removes the line and offers Undo; Undo brings it back', async () => {
    const { server } = learningServer({ values: [SHED, ADMIN] });
    const Page = ({ changed }) => <><Changes buddies={[]} refresh={vi.fn().mockResolvedValue()} notify={vi.fn()} changed={changed} /><UndoBar onUndone={() => rerender(<Page changed={1} />)} /></>;
    const { rerender } = render(<Page changed={0} />);
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    await userEvent.click(await within(learningRow()).findByRole('button', { name: 'Clear ‘Shed repairs’' }));
    expect(server.calls.find((c) => c.path === '/learning/reset').body).toEqual({ scope: 'project', key: 'p1' });
    await waitFor(() => expect(lines()).toEqual(['admin work · 75% more time before a date · since Monday 14 January']));
    // One left: no Clear all.
    expect(within(learningRow()).queryByRole('button', { name: 'Clear all' })).toBeNull();
    expect(screen.getByText('Cleared what was learned for ‘Shed repairs’.', { exact: false })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(lines()).toHaveLength(2));
    expect(reads(server)).toHaveLength(3);
  });

  it('review M3: a Clear whose reply says a kind stays shows that sentence; a reply without one shows nothing more', async () => {
    const STAYS = 'More time before a date stays for admin work: it was learned from other work too.';
    const notify = vi.fn();
    learningServer({ values: [SHED, ADMIN], routes: { 'POST /learning/reset': (req) => ({ ok: true, removed: 1, journal: { id: 'j9', summary: 'Cleared.', undoable: true }, ...(req.body.key === 'p1' ? { said: STAYS } : {}) }) } });
    render(<Changes buddies={[]} refresh={vi.fn()} notify={notify} />);
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    await userEvent.click(await within(learningRow()).findByRole('button', { name: 'Clear ‘Shed repairs’' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith(STAYS));
    await userEvent.click(within(learningRow()).getByRole('button', { name: 'Clear admin work' }));
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
  });

  it('a Clear refused or out of reach says so and the line stays', async () => {
    const notify = vi.fn();
    learningServer({ routes: { 'POST /learning/reset': fail(400, 'Invalid request') } });
    const { unmount } = render(<Changes buddies={[]} refresh={vi.fn()} notify={notify} />);
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    await userEvent.click(await within(learningRow()).findByRole('button', { name: 'Clear ‘Shed repairs’' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith("Couldn't clear it: Invalid request"));
    expect(lines()).toHaveLength(1);
    unmount();
    learningServer({ routes: { 'POST /learning/reset': offline() } });
    render(<Changes buddies={[]} refresh={vi.fn()} notify={notify} />);
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    await userEvent.click(await within(learningRow()).findByRole('button', { name: 'Clear ‘Shed repairs’' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('Flow could not reach the server. Nothing was changed.'));
    expect(lines()).toHaveLength(1);
  });

  it('a list that cannot be read shows nothing under the row; the next opening reads it again', async () => {
    let failing = true;
    const { server } = learningServer({ routes: { 'GET /learning': () => (failing ? new Response('{}', { status: 500 }) : learningReply([SHED])) } });
    render(<Changes buddies={[]} refresh={vi.fn()} notify={vi.fn()} />);
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    await waitFor(() => expect(reads(server)).toHaveLength(1));
    expect(learningRow().querySelector('ul')).toBeNull();
    failing = false;
    await userEvent.click(screen.getByText('What Flow does by itself'));
    await userEvent.click(screen.getByText('What Flow does by itself'));
    await waitFor(() => expect(lines()).toHaveLength(1));
  });

  it('an older server: no row, and nothing read from /learning', async () => {
    const server = installFakeServer({ routes: { 'GET /autonomy': AUTONOMY, 'GET /profile': { version: 1, values: {} }, 'GET /learning': learningReply([SHED]) } });
    render(<Changes buddies={[]} refresh={vi.fn()} notify={vi.fn()} changed={2} />);
    await userEvent.click(await screen.findByText('What Flow does by itself'));
    await waitFor(() => expect(server.calls.filter((c) => c.path === '/profile')).toHaveLength(1));
    expect(screen.queryByText(/^Allows more time before a date/)).toBeNull();
    expect(reads(server)).toHaveLength(0);
  });

  it('a learning line in Recent changes says how to take it back instead of Undo', async () => {
    const line = entry('j1', { actor: 'system', policy: 'learning.adjust', verb: 'learning.adjust', summary: 'More time before a date for ‘Shed repairs’: its last 6 finished tasks took about 1.5 times their estimates.', undoable: false, why_not: 'learned' });
    learningServer({ routes: { 'GET /journal': { entries: [line], more: false } } });
    render(<Changes buddies={[]} refresh={vi.fn()} notify={vi.fn()} />);
    await userEvent.click(await screen.findByText('Recent changes'));
    await waitFor(() => expect(rowsOf('Recent changes')).toHaveLength(1));
    expect(rowsOf('Recent changes')[0]).toHaveTextContent(/Flow More time before a date for ‘Shed repairs’: .* Clear it under What Flow does by itself\.$/);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });
});
