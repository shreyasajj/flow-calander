import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, act, waitFor, within, fireEvent, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../../src/App.jsx';
import { setPlatform } from '../../src/platform.js';
import { installFakeServer, sampleData, fail, offline, dayInfo, todayInfo, projectRow, overLimit, upkeepToday, upkeepList, upkeepItem, weekReply, readingRow, signalsReply } from '../fakeServer.js';
import { daysToLoad, fmtTime } from '../../src/utils.js';

describe('<App>', () => {
  it('loads data, shows the plan and hands data to the host', async () => {
    installFakeServer();
    const seen = [];
    setPlatform({ onData: (d) => seen.push(d) });
    render(<App />);
    expect(await screen.findByText(/Auto-scheduled 1 blocks/)).toBeInTheDocument();
    expect(seen).toHaveLength(1);
    expect(seen[0].tasks).toHaveLength(3);
    expect(JSON.parse(localStorage.getItem('flow_snapshot')).saved_at).toBeGreaterThan(0);
  });

  it('shows the login screen when the server is password protected', async () => {
    installFakeServer({ authRequired: true });
    render(<App />);
    expect(await screen.findByText('This instance is password protected.')).toBeInTheDocument();
  });

  it('falls back to the last snapshot when the server is unreachable', async () => {
    localStorage.setItem('flow_snapshot', JSON.stringify({ ...sampleData(), saved_at: Date.now() - 5 * 60 * 1000 }));
    installFakeServer({ routes: { 'GET /auth': () => { throw new TypeError('Failed to fetch'); } } });
    render(<App />);
    expect(await screen.findByText(/Offline — showing your plan from 5m ago/)).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: /tasks/i })[0]);
    expect(screen.getByText('Write report')).toBeInTheDocument();
  });

  it('without a snapshot, unreachable means an error with retry', async () => {
    installFakeServer({ routes: { 'GET /auth': () => { throw new TypeError('Failed to fetch'); } } });
    render(<App />);
    expect(await screen.findByText('Could not reach the Flow Calendar server.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('?share= opens AI capture prefilled (PWA share target)', async () => {
    window.history.replaceState(null, '', '/?text=call%20mom%20tonight');
    installFakeServer();
    render(<App />);
    expect(await screen.findByText('Ask Flow AI')).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/type it here/)).toHaveValue('call mom tonight');
    expect(window.location.search).toBe('');
  });

  it('host "open" requests open the new-task dialog', async () => {
    installFakeServer();
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'task' } })); });
    expect(await screen.findByText('New task', { selector: 'h2' })).toBeInTheDocument();
  });

  it('host "refresh" requests reload data', async () => {
    const server = installFakeServer();
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    const before = server.calls.filter((c) => c.path === '/tasks').length;
    act(() => { window.dispatchEvent(new Event('flow:refresh')); });
    await waitFor(() => expect(server.calls.filter((c) => c.path === '/tasks').length).toBe(before + 1));
  });

  it('renders host settings inside Settings', async () => {
    installFakeServer();
    setPlatform({ SettingsExtra: () => <section><h2>Host section</h2></section> });
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    await userEvent.click(screen.getAllByRole('button', { name: /settings|setup/i })[0]);
    expect(screen.getByText('Host section')).toBeInTheDocument();
  });
});

describe('<App> sign-in', () => {
  const signIn = async (password) => {
    await userEvent.type(await screen.findByPlaceholderText('Password'), password);
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  };

  it('the right password stores the token', async () => {
    const server = installFakeServer({ authRequired: true, routes: { 'POST /auth/login': { ok: true, token: 'tok' } } });
    render(<App />);
    await signIn('secret');
    expect(server.calls.find((c) => c.path === '/auth/login').body).toEqual({ password: 'secret' });
    await waitFor(() => expect(localStorage.getItem('flow_token')).toBe('tok'));
  });

  it('a wrong password says so', async () => {
    installFakeServer({ authRequired: true, routes: { 'POST /auth/login': () => new Response(JSON.stringify({ ok: false, error: 'Wrong password' }), { status: 401 }) } });
    render(<App />);
    await signIn('guess');
    expect(await screen.findByText('Wrong password')).toBeInTheDocument();
    expect(localStorage.getItem('flow_token')).toBeNull();
  });

  it('too many attempts shows the server\'s rate-limit message, not "wrong password"', async () => {
    installFakeServer({ authRequired: true, routes: { 'POST /auth/login': fail(429, 'Too many login attempts — try again later') } });
    render(<App />);
    await signIn('guess');
    expect(await screen.findByText('Too many login attempts — try again later')).toBeInTheDocument();
  });

  it('a dropped connection while signing in is explained', async () => {
    installFakeServer({ authRequired: true, routes: { 'POST /auth/login': offline() } });
    render(<App />);
    await signIn('secret');
    expect(await screen.findByText("Can't reach the server. Check your connection and try again.")).toBeInTheDocument();
  });
});

const MIN = 60 * 1000;
const sidebar = () => within(document.querySelector('.sidebar'));
const bottomNav = () => within(document.querySelector('.bottom-nav'));
const dialog = (title) => screen.queryByRole('heading', { level: 2, name: title });
/** The undo line: a status, among the page's others (the toast's, the offline banner's). */
const undoLine = () => waitFor(() => {
  const line = screen.getAllByRole('status').find((s) => s.classList.contains('undo-bar'));
  expect(line).toBeDefined();
  return line;
});
const calls = (server, method, path) => server.calls.filter((c) => c.method === method && c.path === path);

async function renderApp(opts) {
  const server = installFakeServer(opts);
  render(<App />);
  await screen.findByText(/Auto-scheduled/);
  return server;
}

/** A server that can be taken offline: every request fails like a dropped connection while `down`. */
function flakyServer({ down = false, ...opts } = {}) {
  const state = { down };
  const server = installFakeServer(opts);
  const real = server.fetch.getMockImplementation();
  server.fetch.mockImplementation(async (...args) => {
    if (state.down) throw new TypeError('Failed to fetch');
    return real(...args);
  });
  return Object.assign(server, { state });
}

/**
 * The offline banner, or, when it does not come, what the fake saw: every request in order and
 * those still unanswered (a check in flight), so the failure names its cause (E6).
 */
const offlineBanner = (server) => screen.findByText(/Offline — showing your plan from just now/, {}, {
  onTimeout: (error) => {
    error.message = `${error.message.split('\n')[0]}\nrequests seen: ${server.calls.map((c) => `${c.method} ${c.path}`).join(', ')}\nin flight: ${server.inFlight().join(', ') || 'none'}`;
    return error;
  },
});

const setVisibility = (value) => {
  Object.defineProperty(document, 'visibilityState', { value, configurable: true });
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
};

afterEach(() => {
  delete document.visibilityState;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('<App> navigation and dialogs', () => {
  it('the sidebar and the bottom nav switch between plan, tasks and settings', async () => {
    await renderApp();
    await userEvent.click(bottomNav().getByRole('button', { name: /Tasks/ }));
    expect(screen.getByRole('heading', { level: 1, name: 'Tasks' })).toBeInTheDocument();
    expect(bottomNav().getByRole('button', { name: /Tasks/ })).toHaveClass('active');
    expect(document.querySelector('.bottom-nav .nav-dot')).not.toBeNull(); // a task is at risk
    await userEvent.click(bottomNav().getByRole('button', { name: /Setup/ }));
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
    await userEvent.click(bottomNav().getByRole('button', { name: /Plan/ }));
    expect(document.querySelector('.calendar')).not.toBeNull();
    await userEvent.click(sidebar().getByRole('button', { name: /Settings/ }));
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    expect(screen.getByRole('heading', { level: 1, name: 'Tasks' })).toBeInTheDocument();
    await userEvent.click(sidebar().getByRole('button', { name: /Calendar/ }));
    expect(sidebar().getByRole('button', { name: /Calendar/ })).toHaveClass('active');
  });

  it('each create button opens its dialog and Cancel closes it', async () => {
    await renderApp();
    const opens = [
      [() => sidebar().getByRole('button', { name: '+ New task' }), 'New task'],
      [() => sidebar().getByRole('button', { name: /Voice add/ }), 'Ask Flow AI'],
      [() => sidebar().getByRole('button', { name: '+ New event' }), 'New event'],
      [() => sidebar().getByTitle('New project'), 'New project'],
      [() => sidebar().getByRole('button', { name: /Launch/ }), 'Edit project'],
      [() => bottomNav().getByRole('button', { name: 'Voice add' }), 'Ask Flow AI'],
    ];
    for (const [button, title] of opens) {
      await userEvent.click(button());
      expect(dialog(title)).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(dialog(title)).toBeNull();
    }
  });

  it('saving a task closes the dialog, replans and shows a toast that fades', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const server = await renderApp({ routes: { 'POST /tasks': { task: {} } } });
    const loads = calls(server, 'GET', '/tasks').length;
    await user.click(sidebar().getByRole('button', { name: '+ New task' }));
    await user.type(screen.getByPlaceholderText('Task name'), 'Pay rent');
    await user.click(screen.getByRole('button', { name: 'Add & schedule' }));
    expect(await screen.findByText('Schedule updated')).toHaveClass('toast');
    expect(dialog('New task')).toBeNull();
    expect(calls(server, 'POST', '/tasks')[0].body.title).toBe('Pay rent');
    await waitFor(() => expect(calls(server, 'GET', '/tasks').length).toBe(loads + 1));
    act(() => { vi.advanceTimersByTime(3000); });
    expect(screen.queryByText('Schedule updated')).toBeNull();
  });

  it('a task sent to a buddy says whose calendar it landed on', async () => {
    const data = sampleData();
    data.buddies = [{ id: 'b1', name: 'Sam', url: 'https://sam.example', secret: 's' }];
    await renderApp({ data, routes: { 'POST /buddies/b1/propose': { ok: true } } });
    await userEvent.click(sidebar().getByRole('button', { name: '+ New task' }));
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'Pick up keys');
    await userEvent.selectOptions(screen.getByLabelText('Schedule on'), 'b1');
    await userEvent.click(screen.getByRole('button', { name: 'Send to buddy' }));
    expect(await screen.findByText("Scheduled on Sam's calendar ✔")).toBeInTheDocument();
  });

  it('saving an event or a project closes its dialog and replans', async () => {
    const server = await renderApp({ routes: { 'POST /events': {}, 'POST /projects': {} } });
    await userEvent.click(sidebar().getByRole('button', { name: '+ New event' }));
    await userEvent.type(screen.getByPlaceholderText(/Event name/), 'Dentist');
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(await screen.findByText('Schedule updated')).toBeInTheDocument();
    expect(dialog('New event')).toBeNull();
    await userEvent.click(sidebar().getByTitle('New project'));
    await userEvent.type(screen.getByPlaceholderText('Project name'), 'Garden');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(dialog('New project')).toBeNull());
    expect(calls(server, 'POST', '/projects')[0].body.name).toBe('Garden');
    expect(calls(server, 'POST', '/events')[0].body.title).toBe('Dentist');
  });

  it('a voice request turns into a task draft to review', async () => {
    await renderApp({ routes: { 'POST /ai/assist': { type: 'task', draft: { title: 'Book dentist', priority: 'high' } } } });
    await userEvent.click(bottomNav().getByRole('button', { name: 'Voice add' }));
    await userEvent.type(screen.getByPlaceholderText(/type it here/), 'book the dentist');
    await userEvent.click(screen.getByRole('button', { name: /Create with AI/ }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Review AI task' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Task name')).toHaveValue('Book dentist');
  });

  it('the AI can draft a new event or a change to an existing one', async () => {
    const event = { id: 'e1', title: 'Dentist', start_ts: Date.now() + 60 * MIN, end_ts: Date.now() + 120 * MIN, color: '#000' };
    const replies = [
      { type: 'event', draft: { title: 'Gym', start_ts: Date.now(), end_ts: Date.now() + 60 * MIN, repeat: { freq: 'daily', interval: 1, days: [], until: null }, fixed: false } },
      { type: 'update_event', event, changes: { title: 'Orthodontist' }, scope: 'this' },
    ];
    await renderApp({ routes: { 'POST /ai/assist': () => replies.shift() } });
    const ask = async (text) => {
      await userEvent.click(bottomNav().getByRole('button', { name: 'Voice add' }));
      await userEvent.type(screen.getByPlaceholderText(/type it here/), text);
      await userEvent.click(screen.getByRole('button', { name: /Create with AI/ }));
    };
    await ask('gym every day');
    expect(await screen.findByRole('heading', { level: 2, name: 'Review AI event' })).toBeInTheDocument();
    expect(screen.getByLabelText('Repeat')).toHaveValue('daily');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await ask('rename the dentist');
    expect(await screen.findByRole('heading', { level: 2, name: 'Review AI change' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Event name/)).toHaveValue('Orthodontist');
  });

  it('on the plan, blocks and events open for editing and an empty slot creates an event', async () => {
    const now = Date.now();
    const data = sampleData(now);
    data.schedule.blocks = [{ id: 'b1', task_id: 't1', start_ts: now, end_ts: now + 30 * MIN }];
    data.events = [{ id: 'e1', title: 'Dentist', start_ts: now, end_ts: now + 30 * MIN, color: '#000' }];
    await renderApp({ data });
    await userEvent.click(within(screen.getAllByTitle(/^Write report/)[0]).getByRole('button', { name: 'Write report' }));
    expect(screen.getByPlaceholderText('Task name')).toHaveValue('Write report');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getAllByTitle('Dentist')[0]);
    expect(dialog('Edit event')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(document.querySelector('.cal-col'));
    expect(dialog('New event')).toBeInTheDocument();
  });

  it('on the task list, rows, + New task and + Project open their dialogs', async () => {
    await renderApp();
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    const list = within(document.querySelector('.tasks-view'));
    await userEvent.click(list.getByText('Write report'));
    expect(dialog('Edit task')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(list.getByRole('button', { name: '+ New task' }));
    expect(dialog('New task')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(list.getByRole('button', { name: '+ Project' }));
    expect(dialog('New project')).toBeInTheDocument();
  });
});

describe('<App> what does not fit', () => {
  it('the plan says what does not fit on the list and in the form, and an option taken there reloads the plan', async () => {
    const data = sampleData();
    data.schedule.issues = [{
      kind: 'no_room_in_horizon', task_id: 't2', shortfall_minutes: 60, window: {},
      because: [{ type: 'outside_hours', minutes: 600 }], options: [{ action: 'reduce_estimate', minutes: 30 }],
    }];
    const server = await renderApp({ data, routes: { 'PATCH /tasks/t2': (req) => ({ task: { ...data.tasks[1], ...req.body } }) } });
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    expect(screen.getByText("⚠ 1h doesn't fit — 10h is outside your hours")).toBeInTheDocument();
    await userEvent.click(screen.getByText('Mow the lawn'));
    const loads = calls(server, 'GET', '/tasks').length;
    await userEvent.click(within(screen.getByRole('region', { name: "Why it doesn't fit" })).getByRole('button', { name: 'Cut it to 30m' }));
    expect(calls(server, 'PATCH', '/tasks/t2')[0].body).toEqual({ duration_minutes: 30 });
    await waitFor(() => expect(calls(server, 'GET', '/tasks')).toHaveLength(loads + 1));
    expect(dialog('Edit task')).toBeInTheDocument();
  });

  it('an older server shows the usual warning and no "Must be done by then"', async () => {
    await renderApp();
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    expect(screen.getByText("⚠ 1h doesn't fit")).toBeInTheDocument();
    await userEvent.click(screen.getByText('Mow the lawn'));
    expect(screen.getByLabelText('Deadline')).not.toHaveValue('');
    expect(screen.queryByLabelText(/Must be done by then/)).toBeNull();
  });
});

describe('<App> pinning a block', () => {
  /** A plan from P3 on: block b1 of "Write report", now in the visible day. */
  const pinnable = (locked) => {
    const now = Date.now();
    const data = sampleData(now);
    data.schedule = { ...data.schedule, issues: [], blocks: [{ id: 'b1', task_id: 't1', start_ts: now, end_ts: now + 30 * MIN, seq: 0, kind: 'task', locked, status: 'planned' }] };
    return data;
  };
  const pinButton = (name) => within(screen.getAllByTitle(/^Write report/)[0]).getByRole('button', { name });

  it('pinning a block tells the server, reloads and confirms', async () => {
    const data = pinnable(0);
    const server = await renderApp({ data, routes: { 'PATCH /blocks/b1': (req) => ({ block: { ...data.schedule.blocks[0], locked: 1 }, schedule: data.schedule, sent: req.body }) } });
    const loads = calls(server, 'GET', '/schedule').length;
    await userEvent.click(pinButton('Keep here'));
    expect(calls(server, 'PATCH', '/blocks/b1')[0].body).toEqual({ locked: true });
    expect(await screen.findByText('Pinned — Flow will plan around it')).toHaveClass('toast');
    await waitFor(() => expect(calls(server, 'GET', '/schedule')).toHaveLength(loads + 1));
    expect(dialog('Edit task')).toBeNull();
  });

  it('unpinning does the reverse', async () => {
    const server = await renderApp({ data: pinnable(1), routes: { 'PATCH /blocks/b1': { block: null, schedule: {} } } });
    await userEvent.click(pinButton('Let Flow move it'));
    expect(calls(server, 'PATCH', '/blocks/b1')[0].body).toEqual({ locked: false });
    expect(await screen.findByText('Unpinned')).toHaveClass('toast');
  });

  it('a block that has moved is reloaded and the user is told', async () => {
    const server = await renderApp({ data: pinnable(0), routes: { 'PATCH /blocks/b1': fail(404, 'Block not found') } });
    const loads = calls(server, 'GET', '/schedule').length;
    await userEvent.click(pinButton('Keep here'));
    expect(await screen.findByText('That block has moved — try again')).toHaveClass('toast');
    await waitFor(() => expect(calls(server, 'GET', '/schedule')).toHaveLength(loads + 1));
  });

  it('a failed pin is reported', async () => {
    const server = await renderApp({ data: pinnable(0), routes: { 'PATCH /blocks/b1': fail(500, 'Database is locked') } });
    const loads = calls(server, 'GET', '/schedule').length;
    await userEvent.click(pinButton('Keep here'));
    expect(await screen.findByText("Couldn't pin it: Database is locked")).toHaveClass('toast');
    expect(calls(server, 'GET', '/schedule')).toHaveLength(loads);
  });
});

describe('<App> two devices', () => {
  it('a save refused because another device changed the task keeps what was typed and reloads the plan behind it', async () => {
    const data = sampleData();
    data.tasks = data.tasks.map((t) => ({ ...t, version: 1 }));
    const current = { ...data.tasks[0], priority: 'low', version: 2 };
    const server = await renderApp({ data, routes: {
      'PATCH /tasks/t1': () => new Response(JSON.stringify({ error: 'This task was changed somewhere else', code: 'conflict', current }), { status: 409 }),
    } });
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    await userEvent.click(screen.getByText('Write report'));
    const title = screen.getByPlaceholderText('Task name');
    await userEvent.clear(title);
    await userEvent.type(title, 'Write the board report');
    const loads = calls(server, 'GET', '/tasks').length;
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Priority: Low');
    await waitFor(() => expect(calls(server, 'GET', '/tasks')).toHaveLength(loads + 1));
    expect(dialog('Edit task')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Task name')).toHaveValue('Write the board report');
    expect(screen.getByLabelText('Priority')).toHaveValue('low');
  });

  it('an event save refused the same way reloads the plan behind it', async () => {
    const now = Date.now();
    const data = sampleData(now);
    data.events = [{ id: 'e1', title: 'Dentist', start_ts: now, end_ts: now + 30 * MIN, color: '#000', version: 1 }];
    const server = await renderApp({ data, routes: {
      'PATCH /events/e1': () => new Response(JSON.stringify({ error: 'This event was changed somewhere else', code: 'conflict', current: { ...data.events[0], title: 'Orthodontist', version: 2 } }), { status: 409 }),
    } });
    await userEvent.click(screen.getAllByTitle('Dentist')[0]);
    const loads = calls(server, 'GET', '/events').length;
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Title: “Orthodontist”');
    await waitFor(() => expect(calls(server, 'GET', '/events')).toHaveLength(loads + 1));
  });
});

describe('<App> alerts', () => {
  it('opening alerts marks them read, and Clear all empties the list', async () => {
    const server = await renderApp({ routes: { 'POST /notifications/read': { ok: true }, 'DELETE /notifications': { ok: true } } });
    await userEvent.click(sidebar().getByRole('button', { name: /Alerts 1/ }));
    expect(dialog('Notifications')).toBeInTheDocument();
    expect(screen.getByText('Bob added a task')).toBeInTheDocument();
    expect(screen.getByText('just now')).toBeInTheDocument();
    expect(calls(server, 'POST', '/notifications/read')).toHaveLength(1);
    expect(sidebar().getByRole('button', { name: /Alerts$/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(calls(server, 'DELETE', '/notifications')).toHaveLength(1);
    expect(dialog('Notifications')).toBeNull();
    await userEvent.click(bottomNav().getByRole('button', { name: /Alerts/ }));
    expect(screen.getByText('Nothing yet.')).toBeInTheDocument();
    expect(calls(server, 'POST', '/notifications/read')).toHaveLength(1); // nothing unread, nothing sent
  });

  it('alert times read as minutes, then hours, then a date', async () => {
    const now = Date.now();
    const data = sampleData(now);
    const old = now - 3 * 24 * 60 * MIN;
    data.notifications = [
      { id: 'a', message: 'Five minutes', kind: 'info', read: 1, created_at: now - 5 * MIN },
      { id: 'b', message: 'Three hours', kind: 'info', read: 1, created_at: now - 3 * 60 * MIN },
      { id: 'c', message: 'Three days', kind: 'info', read: 1, created_at: old },
    ];
    await renderApp({ data });
    await userEvent.click(sidebar().getByRole('button', { name: /Alerts/ }));
    expect(screen.getByText('5m ago')).toBeInTheDocument();
    expect(screen.getByText('3h ago')).toBeInTheDocument();
    expect(screen.getByText(new Date(old).toLocaleDateString([], { month: 'short', day: 'numeric' }))).toBeInTheDocument();
  });

  it('the alerts panel closes with ✕ or a click outside it, not inside it', async () => {
    await renderApp({ routes: { 'POST /notifications/read': { ok: true } } });
    await userEvent.click(sidebar().getByRole('button', { name: /Alerts/ }));
    fireEvent.mouseDown(document.querySelector('.notif-panel'));
    expect(dialog('Notifications')).toBeInTheDocument();
    fireEvent.mouseDown(document.querySelector('.modal-backdrop'));
    expect(dialog('Notifications')).toBeNull();
    await userEvent.click(sidebar().getByRole('button', { name: /Alerts/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(dialog('Notifications')).toBeNull();
  });
});

describe('<App> requests from the host', () => {
  it('?new=task opens a new task (launcher shortcut) and tidies the address', async () => {
    window.history.replaceState(null, '', '/?new=task');
    await renderApp();
    expect(dialog('New task')).toBeInTheDocument();
    expect(window.location.search).toBe('');
  });

  it('?share= with only a value opens AI capture with it', async () => {
    window.history.replaceState(null, '', '/?share=buy%20milk');
    await renderApp();
    expect(screen.getByPlaceholderText(/type it here/)).toHaveValue('buy milk');
  });

  it('an empty share opens AI capture blank', async () => {
    window.history.replaceState(null, '', '/?share=');
    await renderApp();
    expect(screen.getByPlaceholderText(/type it here/)).toHaveValue('');
  });

  it('shared text from the host opens AI capture; an empty share is ignored', async () => {
    await renderApp();
    act(() => { window.dispatchEvent(new CustomEvent('flow:share', { detail: null })); });
    expect(dialog('Ask Flow AI')).toBeNull();
    act(() => { window.dispatchEvent(new CustomEvent('flow:share', { detail: 'pick up parcel' })); });
    expect(screen.getByPlaceholderText(/type it here/)).toHaveValue('pick up parcel');
  });

  it('host "open voice" requests prefill AI capture; unknown requests are ignored', async () => {
    await renderApp();
    act(() => { window.dispatchEvent(new CustomEvent('flow:open')); });
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'calendar' } })); });
    expect(document.querySelector('.modal')).toBeNull();
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'voice' } })); });
    expect(screen.getByPlaceholderText(/type it here/)).toHaveValue('');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'voice', text: 'water plants' } })); });
    expect(screen.getByPlaceholderText(/type it here/)).toHaveValue('water plants');
  });
});

describe('<App> staying in sync', () => {
  it('coming back to the app checks for changes and reloads only when something changed', async () => {
    const data = sampleData();
    const server = await renderApp({ data });
    const loads = calls(server, 'GET', '/tasks').length;
    const checks = calls(server, 'GET', '/revision').length;
    setVisibility('hidden');
    expect(calls(server, 'GET', '/revision')).toHaveLength(checks);
    setVisibility('visible');
    await waitFor(() => expect(calls(server, 'GET', '/revision')).toHaveLength(checks + 1));
    await act(async () => {});
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads);
    data.revision = 2;
    setVisibility('visible');
    await waitFor(() => expect(calls(server, 'GET', '/tasks')).toHaveLength(loads + 1));
  });

  /** Let the 30-second checks run for `ms` of fake time. */
  const pass = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('a change made elsewhere shows up within the poll', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const data = sampleData();
    await renderApp({ data });
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    expect(screen.queryByText('Call the plumber')).toBeNull();
    data.tasks = [...data.tasks, { ...data.tasks[0], id: 't9', title: 'Call the plumber' }];
    data.revision = 2;
    await pass(30 * 1000);
    expect(await screen.findByText('Call the plumber')).toBeInTheDocument();
  });

  it('a change that lands between reading the lists and reading the revision still shows up', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const data = sampleData();
    const server = await renderApp({ data });
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    // The next load is slow to read the revision: by the time it does, a change has landed after
    // the lists were read. Whatever order the answers come in, the change must not be missed.
    let late = true;
    const real = server.fetch.getMockImplementation();
    server.fetch.mockImplementation(async (input, init) => {
      if (late && String(input).endsWith('/revision')) {
        late = false;
        await new Promise((resolve) => setTimeout(resolve, 50));
        data.tasks = [...data.tasks, { ...data.tasks[0], id: 't9', title: 'Call the plumber' }];
        data.revision = 2;
      }
      return real(input, init);
    });
    act(() => { window.dispatchEvent(new Event('flow:refresh')); });
    await pass(1000);
    await pass(30 * 1000);
    expect(await screen.findByText('Call the plumber')).toBeInTheDocument();
  });

  it('nothing is reloaded while nothing changes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = await renderApp();
    const loads = calls(server, 'GET', '/tasks').length;
    const checks = calls(server, 'GET', '/revision').length;
    await pass(10 * 60 * 1000);
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads);
    const asked = calls(server, 'GET', '/revision').length - checks;
    expect(asked).toBeGreaterThanOrEqual(19);
    expect(asked).toBeLessThanOrEqual(21);
  });

  it('after an hour without change everything is loaded once anyway', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = await renderApp();
    const loads = calls(server, 'GET', '/tasks').length;
    await pass(59 * 60 * 1000);
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads);
    await pass(2 * 60 * 1000);
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads + 1);
  });

  it('a hidden page does not poll', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = await renderApp();
    const asked = server.calls.length;
    setVisibility('hidden');
    await pass(2 * 60 * 60 * 1000);
    expect(server.calls).toHaveLength(asked);
  });

  it('an older server without the revision is reloaded every five minutes as before', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = await renderApp({ routes: { 'GET /revision': undefined } });
    const loads = calls(server, 'GET', '/tasks').length;
    await pass(4 * 60 * 1000);
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads);
    await pass(90 * 1000);
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads + 1);
    expect(screen.queryByText(/Offline —/)).toBeNull();
    setVisibility('visible');
    await waitFor(() => expect(calls(server, 'GET', '/tasks')).toHaveLength(loads + 2));
    expect(calls(server, 'GET', '/revision')).toHaveLength(3); // asked only with each full load
  });

  it('a server that loses the revision (replaced by an older one) is reloaded, then treated as older', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let older = false;
    const server = await renderApp({ routes: { 'GET /revision': () => (older ? fail(404, 'not found')() : { revision: 1 }) } });
    const loads = calls(server, 'GET', '/tasks').length;
    older = true;
    await pass(30 * 1000);
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads + 1);
    const checks = calls(server, 'GET', '/revision').length;
    await pass(4 * 60 * 1000);
    expect(calls(server, 'GET', '/revision')).toHaveLength(checks);
    expect(screen.queryByText(/Offline —/)).toBeNull();
  });

  it('an answer that is not a revision counts as an older server', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const server = await renderApp({ routes: { 'GET /revision': { status: 'ok' } } });
    const checks = calls(server, 'GET', '/revision').length;
    await pass(2 * 60 * 1000);
    expect(calls(server, 'GET', '/revision')).toHaveLength(checks);
  });

  it('a check that cannot reach the server shows the saved plan', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let down = false;
    const server = await renderApp({ routes: { 'GET /revision': () => { if (down) throw new TypeError('Failed to fetch'); return { revision: 1 }; } } });
    const loads = calls(server, 'GET', '/tasks').length;
    down = true;
    await pass(30 * 1000);
    expect(await screen.findByText(/Offline — showing your plan from/)).toBeInTheDocument();
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads);
  });

  it("the app's own save does not cause a second reload", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const data = sampleData();
    const server = await renderApp({ data, routes: { 'POST /tasks': () => { data.revision = 2; return { task: {} }; } } });
    const loads = calls(server, 'GET', '/tasks').length;
    await user.click(sidebar().getByRole('button', { name: '+ New task' }));
    await user.type(screen.getByPlaceholderText('Task name'), 'Pay rent');
    await user.click(screen.getByRole('button', { name: 'Add & schedule' }));
    await waitFor(() => expect(calls(server, 'GET', '/tasks')).toHaveLength(loads + 1));
    await pass(2 * 60 * 1000);
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads + 1);
  });

  it('a reload that lands while a form is open keeps what was typed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const data = sampleData();
    const server = await renderApp({ data });
    const loads = calls(server, 'GET', '/tasks').length;
    await user.click(sidebar().getByRole('button', { name: /Tasks/ }));
    await user.click(screen.getByText('Write report'));
    const title = screen.getByPlaceholderText('Task name');
    await user.clear(title);
    await user.type(title, 'Write the annual report');
    data.tasks = data.tasks.map((t) => (t.id === 't1' ? { ...t, title: 'Renamed elsewhere' } : t));
    data.revision = 2;
    await pass(30 * 1000);
    await waitFor(() => expect(calls(server, 'GET', '/tasks')).toHaveLength(loads + 1));
    expect(dialog('Edit task')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Task name')).toHaveValue('Write the annual report');
  });

  it('losing the connection shows the plan saved at the last load', async () => {
    const server = flakyServer();
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    // The page listens for coming back once its effects have run, and the first load is over (E6).
    await act(() => server.idle());
    server.state.down = true;
    setVisibility('visible');
    expect(await offlineBanner(server)).toBeInTheDocument();
  });

  it('losing the connection with nothing saved still says the app is offline', async () => {
    const server = flakyServer();
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    await act(() => server.idle());
    localStorage.clear();
    server.state.down = true;
    setVisibility('visible');
    expect(await offlineBanner(server)).toBeInTheDocument();
  });

  it('coming back while a check is in flight checks once more when it ends: a connection lost meanwhile is noticed at once', async () => {
    let held = null;
    const server = flakyServer({ routes: { 'GET /revision': async () => { await held; return { revision: 1 }; } } });
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    await act(() => server.idle());
    let answer;
    held = new Promise((resolve) => { answer = resolve; });
    setVisibility('visible');
    expect(server.inFlight()).toEqual(['GET /revision']);
    server.state.down = true;
    setVisibility('visible');
    answer();
    expect(await offlineBanner(server)).toBeInTheDocument();
    const asked = server.fetch.mock.calls.filter(([url]) => String(url).endsWith('/revision'));
    expect(asked).toHaveLength(1 + 2);
  });

  it('while offline, a failed catch-up keeps the snapshot time and Retry says still offline', async () => {
    localStorage.setItem('flow_snapshot', JSON.stringify({ ...sampleData(), saved_at: Date.now() - 5 * MIN }));
    const server = flakyServer({ down: true });
    render(<App />);
    expect(await screen.findByText(/showing your plan from 5m ago/)).toBeInTheDocument();
    setVisibility('visible');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Still offline')).toBeInTheDocument();
    expect(screen.getByText(/showing your plan from 5m ago/)).toBeInTheDocument();
    server.state.down = false;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Offline —/)).toBeNull());
  });
});

describe('<App> unhappy paths', () => {
  it('a host refresh while offline keeps showing the plan', async () => {
    const server = flakyServer();
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    server.state.down = true;
    act(() => { window.dispatchEvent(new Event('flow:refresh')); });
    await waitFor(() => expect(server.fetch).toHaveBeenCalledTimes(1 + 11 + 11));
    expect(screen.getByText(/Auto-scheduled 1 blocks/)).toBeInTheDocument();
  });

  it('offline, alerts are still marked read and cleared on screen', async () => {
    const server = flakyServer();
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    server.state.down = true;
    await userEvent.click(sidebar().getByRole('button', { name: /Alerts 1/ }));
    await waitFor(() => expect(sidebar().getByRole('button', { name: /Alerts$/ })).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(dialog('Notifications')).toBeNull();
    await userEvent.click(sidebar().getByRole('button', { name: /Alerts/ }));
    expect(screen.getByText('Nothing yet.')).toBeInTheDocument();
  });

  it('a session that expired before loading shows sign-in', async () => {
    installFakeServer({ routes: { 'GET /tasks': () => new Response('{}', { status: 401 }) } });
    render(<App />);
    expect(await screen.findByText('This instance is password protected.')).toBeInTheDocument();
  });

  it('a corrupt saved plan is ignored when the server is unreachable', async () => {
    localStorage.setItem('flow_snapshot', '{not json');
    installFakeServer({ routes: { 'GET /auth': offline() } });
    render(<App />);
    expect(await screen.findByText('Could not reach the Flow Calendar server.')).toBeInTheDocument();
  });

  it('a saved plan without settings stays on the loading screen instead of crashing', async () => {
    localStorage.setItem('flow_snapshot', JSON.stringify({ ...sampleData(), settings: null, saved_at: Date.now() }));
    installFakeServer({ routes: { 'GET /auth': offline() } });
    render(<App />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(await screen.findByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByText(/Auto-scheduled/)).toBeNull();
  });

  it('the error screen reloads on Retry and offers Change server when the host can sign out', async () => {
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, search: '', pathname: '/', reload });
    const onSignOut = vi.fn();
    setPlatform({ onSignOut });
    installFakeServer({ routes: { 'GET /auth': offline() } });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(reload).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole('button', { name: 'Change server' }));
    expect(onSignOut).toHaveBeenCalledOnce();
  });
});

it('offers Authelia login without a password field for OIDC-only instances', async () => {
  installFakeServer({ routes: { 'GET /auth': { required: true, oidc: true, password: false, authenticated: false } } });
  render(<App />);
  expect(await screen.findByRole('link', { name: 'Sign in with Authelia' })).toHaveAttribute('href', '/api/auth/oidc/login');
  expect(screen.queryByPlaceholderText('Password')).not.toBeInTheDocument();
});

it('hands Authelia sign-in to the host app when it provides one, showing its errors', async () => {
  installFakeServer({ routes: { 'GET /auth': { required: true, oidc: true, password: false, authenticated: false } } });
  const oidcLogin = vi.fn().mockRejectedValueOnce(new Error('No browser available')).mockResolvedValue();
  setPlatform({ oidcLogin });
  try {
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in with Authelia' }));
    expect(await screen.findByText('No browser available')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Sign in with Authelia' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with Authelia' }));
    expect(oidcLogin).toHaveBeenCalledTimes(2);
  } finally {
    setPlatform({ oidcLogin: null });
  }
});

it('offers both Authelia and password login when configured', async () => {
  installFakeServer({ routes: { 'GET /auth': { required: true, oidc: true, password: true, authenticated: false } } });
  render(<App />);
  expect(await screen.findByRole('link', { name: 'Sign in with Authelia' })).toBeInTheDocument();
  expect(screen.getByPlaceholderText('Password')).toBeInTheDocument();
});

it('loads an OIDC session without a stored token and signs out, clearing cached data', async () => {
  installFakeServer({ routes: {
    'GET /auth': { required: true, oidc: true, password: false, authenticated: true },
    'POST /auth/logout': { ok: true },
  } });
  render(<App />);
  expect(await screen.findByText(/Auto-scheduled 1 blocks/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(await screen.findByRole('link', { name: 'Sign in with Authelia' })).toBeInTheDocument();
  expect(localStorage.getItem('flow_snapshot')).toBeNull();
  expect(localStorage.getItem('flow_token')).toBeNull();
});

it('keeps the session visible if logout fails', async () => {
  installFakeServer({ routes: {
    'GET /auth': { required: true, oidc: true, password: false, authenticated: true },
    'POST /auth/logout': fail(503, 'Try again later'),
  } });
  render(<App />);
  await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
  expect(await screen.findByText('Try again later')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
});


it('offers sign out from Settings on mobile', async () => {
  installFakeServer({ routes: {
    'GET /auth': { required: true, oidc: true, password: false, authenticated: true },
    'POST /auth/logout': { ok: true },
  } });
  render(<App />);
  await userEvent.click(await screen.findByRole('button', { name: /Setup/ }));
  await userEvent.click(within(screen.getByRole('main')).getByRole('button', { name: 'Sign out' }));
  expect(await screen.findByRole('link', { name: 'Sign in with Authelia' })).toBeInTheDocument();
  expect(localStorage.getItem('flow_snapshot')).toBeNull();
});


it('returns to Authelia login when an OIDC session expires during API loading', async () => {
  installFakeServer({ routes: {
    'GET /auth': { required: true, oidc: true, password: false, authenticated: true },
    'GET /tasks': fail(401, 'Unauthorized'),
  } });
  render(<App />);
  expect(await screen.findByRole('link', { name: 'Sign in with Authelia' })).toBeInTheDocument();
  expect(screen.queryByPlaceholderText('Password')).not.toBeInTheDocument();
});

describe('<App> following the device time zone', () => {
  const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const elsewhere = device === 'Asia/Tokyo' ? 'Europe/Paris' : 'Asia/Tokyo';
  const withZone = (timeZone, extra = {}) => {
    const data = sampleData();
    Object.assign(data.settings, { timeZone, ...extra });
    return data;
  };
  const savesZone = (data) => ({ 'PUT /settings': (req) => { Object.assign(data.settings, req.body); return { settings: data.settings }; } });

  it('a device in another zone switches the plan to it and says so', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const data = withZone(elsewhere);
    const server = await renderApp({ data, routes: savesZone(data) });
    const toast = `Time zone changed to ${device.replace(/_/g, ' ')} — plan updated`;
    expect(await screen.findByText(toast)).toHaveClass('toast');
    expect(calls(server, 'PUT', '/settings').map((c) => c.body)).toEqual([{ timeZone: device }]);
    act(() => { vi.advanceTimersByTime(4000); });
    expect(screen.queryByText(toast)).toBeNull();
  });

  it('stays put when following is off, or when the device zone has not changed since last time', async () => {
    const data = withZone(elsewhere, { autoTimeZone: false });
    let server = await renderApp({ data, routes: savesZone(data) });
    expect(calls(server, 'PUT', '/settings')).toHaveLength(0);
    cleanup();
    // This device was already seen in this zone: the user picked another zone on purpose.
    localStorage.setItem('flow_device_tz', device);
    server = await renderApp({ data: withZone(elsewhere), routes: savesZone(data) });
    expect(calls(server, 'PUT', '/settings')).toHaveLength(0);
  });

  it('a switch that fails is tried again later, quietly', async () => {
    const server = await renderApp({ data: withZone(elsewhere), routes: { 'PUT /settings': fail(500, 'boom') } });
    await waitFor(() => expect(calls(server, 'PUT', '/settings')).toHaveLength(1));
    expect(screen.queryByText(/Time zone changed/)).toBeNull();
  });

  it('landing somewhere new while the app is open switches on the next refresh', async () => {
    const data = sampleData();
    const server = await renderApp({ data, routes: savesZone(data) });
    expect(calls(server, 'PUT', '/settings')).toHaveLength(0);
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone: 'Pacific/Auckland' });
    try {
      setVisibility('visible');
      expect(await screen.findByText('Time zone changed to Pacific/Auckland — plan updated')).toBeInTheDocument();
      expect(lastPut(server).body).toEqual({ timeZone: 'Pacific/Auckland' });
    } finally {
      spy.mockRestore();
    }
  });
});

const lastPut = (server) => calls(server, 'PUT', '/settings').at(-1);

describe('<App> inbox', () => {
  const withInbox = (counts, items = []) => {
    const data = sampleData();
    data.inbox = {
      captures: [{ id: 'c1', text: 'dentist friday at 3', source: 'voice', status: 'processed', attempts: 1, last_error: null, created_at: Date.now(), processed_at: Date.now(), items }],
      counts,
    };
    return data;
  };

  it('the inbox badge counts open items and waiting captures', async () => {
    await renderApp({ data: withInbox({ pending: 1, open_items: 2 }) });
    expect(sidebar().getByRole('button', { name: /Inbox 3/ })).toBeInTheDocument();
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    expect(screen.getByRole('button', { name: 'Inbox · 3' })).toBeInTheDocument();
  });

  it('an empty inbox shows no badge', async () => {
    await renderApp();
    expect(sidebar().getByRole('button', { name: /Inbox$/ })).toBeInTheDocument();
  });

  it('the inbox opens from the sidebar', async () => {
    await renderApp({ data: withInbox({ pending: 0, open_items: 0 }) });
    await userEvent.click(sidebar().getByRole('button', { name: /Inbox/ }));
    expect(dialog('Inbox')).toBeInTheDocument();
    expect(screen.getByText('dentist friday at 3')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(dialog('Inbox')).toBeNull();
  });

  it('the inbox opens from the tasks view on a phone', async () => {
    await renderApp();
    await userEvent.click(bottomNav().getByRole('button', { name: /Tasks/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Inbox · 0' }));
    expect(dialog('Inbox')).toBeInTheDocument();
  });

  it('the app still loads when the server has no inbox', async () => {
    const seen = [];
    setPlatform({ onData: (d) => seen.push(d) });
    await renderApp({ routes: { 'GET /captures': fail(404, 'not found') } });
    expect(document.querySelector('.calendar')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /Inbox/ })).toBeNull();
    expect(screen.queryByText(/Offline —/)).toBeNull();
    expect(seen[0].captures).toBeNull();
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    expect(screen.getByRole('heading', { level: 1, name: 'Tasks' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Inbox/ })).toBeNull();
  });

  it('a passing failure to load the inbox keeps it, and the snapshot keeps it too', async () => {
    let failing = false;
    const data = withInbox({ pending: 0, open_items: 2 });
    await renderApp({ data, routes: { 'GET /captures': () => (failing ? new Response('{}', { status: 500 }) : data.inbox) } });
    expect(sidebar().getByRole('button', { name: /Inbox 2/ })).toBeInTheDocument();
    failing = true;
    data.revision = 2; // something changed: coming back reloads
    setVisibility('visible');
    await waitFor(() => expect(JSON.parse(localStorage.getItem('flow_snapshot')).saved_at).toBeGreaterThan(0));
    await act(async () => {});
    expect(sidebar().getByRole('button', { name: /Inbox 2/ })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('flow_snapshot')).captures.counts.open_items).toBe(2);
    await userEvent.click(bottomNav().getByRole('button', { name: 'Voice add' }));
    expect(screen.getByRole('button', { name: 'Save for later' })).toBeInTheDocument();
  });

  it('an inbox answer of the wrong shape does not break the app', async () => {
    await renderApp({ routes: { 'GET /captures': { captures: [] } } });
    expect(document.querySelector('.calendar')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /Inbox/ })).toBeNull();
  });

  it('a snapshot saved before the inbox existed still loads offline', async () => {
    const { inbox: _ignored, ...old } = sampleData();
    localStorage.setItem('flow_snapshot', JSON.stringify({ ...old, saved_at: Date.now() - 5 * MIN }));
    flakyServer({ down: true });
    render(<App />);
    expect(await screen.findByText(/Offline — showing your plan from 5m ago/)).toBeInTheDocument();
    expect(screen.getByText(/Auto-scheduled 1 blocks/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Inbox/ })).toBeNull();
  });

  it('the inbox is kept in the snapshot for offline use', async () => {
    await renderApp({ data: withInbox({ pending: 0, open_items: 1 }) });
    expect(JSON.parse(localStorage.getItem('flow_snapshot')).captures.counts.open_items).toBe(1);
  });

  it('reviewing an event from the inbox links it once saved', async () => {
    const start = Date.now() + 60 * MIN;
    const event = { id: 'i3', position: 0, kind: 'event', title: 'Dentist', detail: '', fields: { start_ts: start, end_ts: start + 30 * MIN, inferred: [] }, status: 'open', entity: null };
    const server = await renderApp({
      data: withInbox({ pending: 0, open_items: 1 }, [event]),
      routes: { 'POST /events': { event: { id: 'e9' }, schedule: { blocks: [], health: {} } }, 'PATCH /capture-items/i3': {} },
    });
    await userEvent.click(sidebar().getByRole('button', { name: /Inbox/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(dialog('Review AI event')).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Event name/)).toHaveValue('Dentist');
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(await screen.findByText('Schedule updated')).toBeInTheDocument();
    expect(calls(server, 'POST', '/events')[0].body).toMatchObject({ title: 'Dentist', start_ts: Math.floor(start / MIN) * MIN });
    expect(calls(server, 'PATCH', '/capture-items/i3').map((c) => c.body)).toEqual([{ status: 'applied', entity_type: 'event', entity_id: 'e9' }]);
  });

  it('an event item without a time opens the form at the usual default', async () => {
    const event = { id: 'i3', position: 0, kind: 'event', title: 'Party', detail: '', fields: { start_ts: null, end_ts: null, inferred: [] }, status: 'open', entity: null };
    await renderApp({ data: withInbox({ pending: 0, open_items: 1 }, [event]) });
    await userEvent.click(sidebar().getByRole('button', { name: /Inbox/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Review' }));
    expect(screen.getByPlaceholderText(/Event name/)).toHaveValue('Party');
    expect(screen.getByLabelText('Starts').value).not.toBe('');
  });
});

describe('<App> saving for later', () => {
  const envelope = { ok: true, spoken: 'Saved. I kept 1 idea in your inbox.', capture: { id: 'c1', status: 'processed', duplicate: false }, conversation_id: null, results: [], schedule_changes: { plan_id: null, moved_minutes: 0, issues: [] }, follow_up: null, warnings: [], approval_required: null };

  it('saving for later closes the dialog, refreshes and confirms', async () => {
    const server = await renderApp({ routes: { 'POST /capture': envelope } });
    const loads = calls(server, 'GET', '/captures').length;
    await userEvent.click(bottomNav().getByRole('button', { name: 'Voice add' }));
    await userEvent.type(screen.getByPlaceholderText(/type it here/), 'maybe a weather station');
    await userEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    expect(await screen.findByText('Saved. I kept 1 idea in your inbox.')).toHaveClass('toast');
    expect(dialog('Ask Flow AI')).toBeNull();
    await waitFor(() => expect(calls(server, 'GET', '/captures').length).toBe(loads + 1));
  });

  it('a server without an inbox offers no "Save for later"', async () => {
    await renderApp({ routes: { 'GET /captures': fail(404, 'not found') } });
    await userEvent.click(bottomNav().getByRole('button', { name: 'Voice add' }));
    expect(dialog('Ask Flow AI')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save for later' })).toBeNull();
  });
});

describe('<App> captures kept on the device', () => {
  const envelope = { ok: true, spoken: 'Saved.', capture: { id: 'c1', status: 'pending', duplicate: false }, conversation_id: null, results: [], schedule_changes: { plan_id: null, moved_minutes: 0, issues: [] }, follow_up: null, warnings: [], approval_required: null };
  const waiting = [{ text: 'call the plumber', source: 'app', key: 'k-queued', queued_at: Date.now() - MIN }];

  it('captures waiting on the device are sent after the next refresh', async () => {
    localStorage.setItem('flow_capture_queue', JSON.stringify(waiting));
    const server = installFakeServer({ routes: { 'POST /capture': envelope } });
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    await waitFor(() => expect(calls(server, 'POST', '/capture').map((c) => c.body.idempotency_key)).toEqual(['k-queued']));
    await waitFor(() => expect(localStorage.getItem('flow_capture_queue')).toBeNull());
    // Delivered captures show up in the inbox: the app loads it again.
    await waitFor(() => expect(calls(server, 'GET', '/captures')).toHaveLength(2));
  });

  it('a chore said while out of reach, sent from the queue, says the server\'s answer once it is sent', async () => {
    localStorage.setItem('flow_capture_queue', JSON.stringify([{ ...waiting[0], text: 'the dishes are done' }]));
    const answer = { ...envelope, spoken: 'Dishes done. Next due tomorrow.', results: [{ type: 'answer', action: 'none', topic: 'upkeep_done', items: [], data: null }] };
    const server = installFakeServer({ routes: { 'POST /capture': answer } });
    render(<App />);
    expect(await screen.findByText('Dishes done. Next due tomorrow.')).toHaveClass('toast');
    expect(calls(server, 'POST', '/capture')[0].body.captured_at).toBe(waiting[0].queued_at);
  });

  it('several answers sent from the queue: the last is said, with how many more; its timer clears only itself (review L6)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    localStorage.setItem('flow_capture_queue', JSON.stringify([
      { ...waiting[0], key: 'k1', text: 'the dishes are done' },
      { ...waiting[0], key: 'k2', text: 'I took out the trash' },
      { ...waiting[0], key: 'k3', text: 'I watered the plants' },
    ]));
    const spoken = { k1: 'Dishes done. Next due tomorrow.', k2: 'Trash done. Next due in 3 days.', k3: 'Plants done. Next due in 3 days.' };
    installFakeServer({ routes: {
      'POST /capture': (req) => ({ ...envelope, spoken: spoken[req.body.idempotency_key], results: [{ type: 'answer', action: 'none', topic: 'upkeep_done', items: [], data: null }] }),
      'POST /tasks': { task: {} },
    } });
    render(<App />);
    expect(await screen.findByText('Plants done. Next due in 3 days. (and 2 more)')).toHaveClass('toast');
    act(() => { vi.advanceTimersByTime(2000); });
    // Another toast before the first's three seconds are up keeps its own three.
    await user.click(sidebar().getByRole('button', { name: '+ New task' }));
    await user.type(screen.getByPlaceholderText('Task name'), 'Pay rent');
    await user.click(screen.getByRole('button', { name: 'Add & schedule' }));
    expect(await screen.findByText('Schedule updated')).toHaveClass('toast');
    act(() => { vi.advanceTimersByTime(1500); });
    expect(screen.getByText('Schedule updated')).toHaveClass('toast');
    act(() => { vi.advanceTimersByTime(1600); });
    expect(screen.queryByText('Schedule updated')).toBeNull();
  });

  it('words the server refused are listed in the inbox to copy or discard', async () => {
    localStorage.setItem('flow_capture_queue', JSON.stringify([{ ...waiting[0], text: 'far too long' }]));
    installFakeServer({ routes: { 'POST /capture': fail(400, 'Text is longer than 8000 characters') } });
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    await waitFor(() => expect(sidebar().getByRole('button', { name: /Inbox 1/ })).toBeInTheDocument());
    expect(localStorage.getItem('flow_capture_queue')).toBeNull();
    await userEvent.click(sidebar().getByRole('button', { name: /Inbox/ }));
    expect(screen.getByText('far too long')).toBeInTheDocument();
    expect(screen.getByText('Text is longer than 8000 characters')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByText('far too long')).toBeNull();
    expect(sidebar().getByRole('button', { name: /Inbox$/ })).toBeInTheDocument();
  });

  it('a damaged entry in the queue does not stop the app: it opens, and what else waits is sent', async () => {
    localStorage.setItem('flow_capture_queue', JSON.stringify([null, ...waiting]));
    const server = await renderApp({ routes: { 'POST /capture': envelope } });
    await waitFor(() => expect(calls(server, 'POST', '/capture').map((c) => c.body.idempotency_key)).toEqual(['k-queued']));
    await waitFor(() => expect(localStorage.getItem('flow_capture_queue')).toBeNull());
  });

  it('a server without an inbox is not sent the waiting captures', async () => {
    localStorage.setItem('flow_capture_queue', JSON.stringify(waiting));
    const server = await renderApp({ routes: { 'GET /captures': fail(404, 'not found') } });
    await act(async () => {});
    expect(calls(server, 'POST', '/capture')).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem('flow_capture_queue'))).toEqual(waiting);
  });

  it('offline with the plan from last time, "Save for later" keeps it on the device', async () => {
    localStorage.setItem('flow_snapshot', JSON.stringify({ ...sampleData(), captures: sampleData().inbox, saved_at: Date.now() - 5 * MIN }));
    flakyServer({ down: true });
    render(<App />);
    await screen.findByText(/Offline — showing your plan/);
    await userEvent.click(bottomNav().getByRole('button', { name: 'Voice add' }));
    await userEvent.type(screen.getByPlaceholderText(/type it here/), 'call the plumber');
    await userEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    expect(await screen.findByText('Saved on this device. Flow sends it the next time it is open and can reach the server.')).toHaveClass('toast');
    expect(JSON.parse(localStorage.getItem('flow_capture_queue'))[0].text).toBe('call the plumber');
  });

  it('signing out leaves captures waiting on the device in place', async () => {
    localStorage.setItem('flow_capture_queue', JSON.stringify(waiting));
    installFakeServer({ routes: {
      'GET /auth': { required: true, oidc: true, password: false, authenticated: true },
      'GET /captures': fail(404, 'not found'),
      'POST /auth/logout': { ok: true },
    } });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('link', { name: 'Sign in with Authelia' })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('flow_capture_queue'))).toEqual(waiting);
  });
});

describe('<App> password sessions', () => {
  const envelope = { ok: true, spoken: 'Saved.', capture: { id: 'c1', status: 'pending', duplicate: false }, conversation_id: null, results: [], schedule_changes: { plan_id: null, moved_minutes: 0, issues: [] }, follow_up: null, warnings: [], approval_required: null };
  const waiting = [{ text: 'call the plumber', source: 'app', key: 'k-queued', queued_at: Date.now() - MIN }];

  /** A password server that accepts only the session token `session-1`, as the server does since sessions replaced the password. */
  function passwordServer(routes = {}) {
    const accepts = (req) => req.headers['x-auth-token'] === 'session-1';
    const guard = (value) => (req) => (accepts(req) ? (typeof value === 'function' ? value(req) : value) : new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 }));
    const data = sampleData();
    return installFakeServer({ data, routes: {
      'GET /auth': (req) => ({ required: true, authenticated: accepts(req) }),
      'POST /auth/login': (req) => (req.body.password === 'the-password'
        ? { ok: true, token: 'session-1' }
        : new Response(JSON.stringify({ ok: false, error: 'Wrong password' }), { status: 401 })),
      'GET /tasks': guard(() => data.tasks),
      'GET /projects': guard(() => data.projects),
      'GET /events': guard(() => data.events),
      'GET /schedule': guard(() => data.schedule),
      'GET /settings': guard(() => data.settings),
      'GET /buddies': guard(() => data.buddies),
      'GET /notifications': guard(() => data.notifications),
      'GET /captures': guard(() => data.inbox),
      'POST /capture': guard(envelope),
      ...routes,
    } });
  }

  it('a device still holding the old password as its token is asked to sign in once, and keeps what it saved', async () => {
    localStorage.setItem('flow_token', 'the-password');
    localStorage.setItem('flow_capture_queue', JSON.stringify(waiting));
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, search: '', pathname: '/', reload });
    const server = passwordServer();
    render(<App />);
    expect(await screen.findByText('This instance is password protected.')).toBeInTheDocument();
    expect(localStorage.getItem('flow_token')).toBeNull();
    // Nothing waiting on the device was sent with the refused token or thrown away.
    expect(calls(server, 'POST', '/capture')).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem('flow_capture_queue'))).toEqual(waiting);

    await userEvent.type(screen.getByPlaceholderText('Password'), 'the-password');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(calls(server, 'POST', '/auth/login')[0].body).toEqual({ password: 'the-password' });
    expect(localStorage.getItem('flow_token')).toBe('session-1');
    expect(reload).toHaveBeenCalledOnce();

    // After the reload: the app loads with the session and sends what was waiting, without asking again.
    cleanup();
    render(<App />);
    expect(await screen.findByText(/Auto-scheduled 1 blocks/)).toBeInTheDocument();
    expect(screen.queryByText('This instance is password protected.')).toBeNull();
    await waitFor(() => expect(calls(server, 'POST', '/capture').map((c) => c.body.idempotency_key)).toEqual(['k-queued']));
    expect(calls(server, 'POST', '/capture')[0].headers['x-auth-token']).toBe('session-1');
    await waitFor(() => expect(localStorage.getItem('flow_capture_queue')).toBeNull());
  });

  it('sign out is offered on a password-protected server and ends the session', async () => {
    localStorage.setItem('flow_token', 'session-1');
    const server = passwordServer({ 'POST /auth/logout': { ok: true } });
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    await userEvent.click(sidebar().getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('This instance is password protected.')).toBeInTheDocument();
    expect(calls(server, 'POST', '/auth/logout')[0].headers['x-auth-token']).toBe('session-1');
    expect(localStorage.getItem('flow_token')).toBeNull();
    expect(localStorage.getItem('flow_snapshot')).toBeNull();
  });

  it('signing out of an older server that has no sign-out still forgets the token', async () => {
    localStorage.setItem('flow_token', 'session-1');
    const server = passwordServer();
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    await userEvent.click(sidebar().getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('This instance is password protected.')).toBeInTheDocument();
    expect(calls(server, 'POST', '/auth/logout')).toHaveLength(1);
    expect(localStorage.getItem('flow_token')).toBeNull();
    expect(localStorage.getItem('flow_snapshot')).toBeNull();
  });

  it('signing out while the server is unreachable still forgets the token', async () => {
    localStorage.setItem('flow_token', 'session-1');
    passwordServer({ 'POST /auth/logout': offline() });
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    await userEvent.click(sidebar().getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('This instance is password protected.')).toBeInTheDocument();
    expect(localStorage.getItem('flow_token')).toBeNull();
    expect(localStorage.getItem('flow_snapshot')).toBeNull();
  });

  it('an open server offers no sign out', async () => {
    await renderApp({ routes: { 'GET /auth': { required: false, authenticated: true } } });
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
    await userEvent.click(sidebar().getByRole('button', { name: /Settings/ }));
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });

});

describe('<App> integrations', () => {
  it('the app still loads when the server has no tokens endpoint', async () => {
    const server = await renderApp({ authRequired: true, routes: { 'GET /tokens': undefined, 'GET /auth': { required: true, authenticated: true } } });
    await userEvent.click(sidebar().getByRole('button', { name: /Settings/ }));
    expect(screen.getByRole('heading', { name: 'Settings' })).toBeInTheDocument();
    await waitFor(() => expect(calls(server, 'GET', '/tokens')).toHaveLength(1));
    await act(async () => {});
    expect(screen.queryByRole('heading', { name: 'Home Assistant and other voice devices' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Buddies' })).toBeInTheDocument();
  });

  it('a token created in Settings is kept nowhere on the device', async () => {
    const secret = 'flow_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG';
    const server = await renderApp({ routes: {
      'GET /auth': { required: true, authenticated: true },
      'POST /tokens': (req) => ({ id: 'k1', name: req.body.name, scopes: req.body.scopes, created_at: Date.now(), token: secret }),
    } });
    await userEvent.click(sidebar().getByRole('button', { name: /Settings/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Create token' }));
    expect(await screen.findByDisplayValue(secret)).toBeInTheDocument();
    // A refresh while the token is on screen does not carry it into the saved plan.
    act(() => { window.dispatchEvent(new Event('flow:refresh')); });
    await waitFor(() => expect(calls(server, 'GET', '/tasks')).toHaveLength(2));
    await waitFor(() => expect(JSON.parse(localStorage.getItem('flow_snapshot')).saved_at).toBeGreaterThan(0));
    expect(Object.values({ ...localStorage }).join('\n')).not.toContain(secret);
    // Leaving Settings drops it from the page.
    await userEvent.click(sidebar().getByRole('button', { name: /Calendar/ }));
    await userEvent.click(sidebar().getByRole('button', { name: /Settings/ }));
    expect(document.body.innerHTML).not.toContain(secret);
  });
});

describe('<App> where captures came from', () => {
  const envelope = { ok: true, spoken: 'Saved.', capture: { id: 'c1', status: 'pending', duplicate: false }, conversation_id: null, results: [], schedule_changes: { plan_id: null, moved_minutes: 0, issues: [] }, follow_up: null, warnings: [], approval_required: null };
  const saveForLater = () => userEvent.click(screen.getByRole('button', { name: 'Save for later' }));

  it('text shared into Flow is saved as shared', async () => {
    window.history.replaceState(null, '', '/?title=Recipe&url=https%3A%2F%2Fexample.com%2Fbread');
    const server = await renderApp({ routes: { 'POST /capture': envelope } });
    await saveForLater();
    await screen.findByText('Saved.');
    expect(calls(server, 'POST', '/capture').map((c) => c.body)).toMatchObject([{ text: 'Recipe https://example.com/bread', source: 'share' }]);
  });

  it('text the phone shares while Flow is open is saved as shared', async () => {
    const server = await renderApp({ routes: { 'POST /capture': envelope } });
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'voice', text: 'parcel locker code 4411' } })); });
    await saveForLater();
    await screen.findByText('Saved.');
    expect(calls(server, 'POST', '/capture').map((c) => c.body)).toMatchObject([{ source: 'share' }]);
  });

  it('words typed after the quick-settings tile opened the dialog are saved as typed', async () => {
    window.history.replaceState(null, '', '/?share=');
    const server = await renderApp({ routes: { 'POST /capture': envelope } });
    await userEvent.type(screen.getByPlaceholderText(/type it here/), 'call the bank');
    await saveForLater();
    await screen.findByText('Saved.');
    expect(calls(server, 'POST', '/capture').map((c) => c.body)).toMatchObject([{ text: 'call the bank', source: 'app' }]);
  });
});

describe('<App> text shared into Flow is kept from the moment it arrives', () => {
  const envelope = { ok: true, spoken: 'Saved. I kept 1 item in your inbox.', capture: { id: 'c1', status: 'pending', duplicate: false }, conversation_id: null, results: [], schedule_changes: { plan_id: null, moved_minutes: 0, issues: [] }, follow_up: null, warnings: [], approval_required: null };
  const shareUrl = '/?text=article%20about%20sourdough';
  const captured = (server) => calls(server, 'POST', '/capture').map((c) => c.body);
  const textBox = () => screen.getByPlaceholderText(/type it here/);

  it('shared while signed out, it is offered again after signing in and saved once', async () => {
    window.history.replaceState(null, '', shareUrl);
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    const server = installFakeServer({ routes: {
      'GET /auth': () => ({ required: true, authenticated: Boolean(localStorage.getItem('flow_token')) }),
      'POST /auth/login': { ok: true, token: 'session-1' },
      'POST /capture': envelope,
    } });
    render(<App />);
    await userEvent.type(await screen.findByPlaceholderText('Password'), 'pw');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(reload).toHaveBeenCalledOnce();

    // The reload: the address no longer carries the text, the device does.
    vi.unstubAllGlobals();
    vi.stubGlobal('fetch', server.fetch);
    cleanup();
    render(<App />);
    await waitFor(() => expect(textBox()).toHaveValue('article about sourdough'));
    await act(async () => {});
    expect(captured(server)).toEqual([]); // not sent behind the user's back while they decide
    await userEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    expect(await screen.findByText('Saved. I kept 1 item in your inbox.')).toHaveClass('toast');
    expect(captured(server)).toMatchObject([{ text: 'article about sourdough', source: 'share' }]);
    expect(localStorage.getItem('flow_capture_queue')).toBeNull();
    expect(dialog('Ask Flow AI')).toBeNull();
  });

  it('shared while the server cannot be reached, it is offered again on Retry', async () => {
    window.history.replaceState(null, '', shareUrl);
    const server = flakyServer({ down: true, routes: { 'POST /capture': envelope } });
    render(<App />);
    expect(await screen.findByText('Could not reach the Flow Calendar server.')).toBeInTheDocument();
    server.state.down = false;
    cleanup();
    render(<App />);
    await waitFor(() => expect(textBox()).toHaveValue('article about sourdough'));
  });

  it('kept on the device when Flow was closed before the choice, it is offered at the next start', async () => {
    localStorage.setItem('flow_capture_queue', JSON.stringify([{ text: 'parcel locker 4411', source: 'share', key: 'k-held', queued_at: Date.now() - MIN, review: true }]));
    const server = await renderApp({ routes: { 'POST /capture': envelope } });
    await waitFor(() => expect(textBox()).toHaveValue('parcel locker 4411'));
    await userEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    await screen.findByText('Saved. I kept 1 item in your inbox.');
    expect(calls(server, 'POST', '/capture').map((c) => [c.body.idempotency_key, c.body.source])).toEqual([['k-held', 'share']]);
  });

  it('closing the dialog keeps the shared text in the inbox', async () => {
    window.history.replaceState(null, '', shareUrl);
    const server = await renderApp({ routes: { 'POST /capture': envelope } });
    expect(screen.getByText(/Closing saves it to your inbox/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(await screen.findByText('Saved. I kept 1 item in your inbox.')).toHaveClass('toast');
    expect(captured(server)).toMatchObject([{ text: 'article about sourdough', source: 'share' }]);
    expect(dialog('Ask Flow AI')).toBeNull();
  });

  it('Discard throws the shared text away', async () => {
    window.history.replaceState(null, '', shareUrl);
    const server = await renderApp({ routes: { 'POST /capture': envelope } });
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(dialog('Ask Flow AI')).toBeNull();
    await act(async () => {});
    expect(captured(server)).toEqual([]);
    expect(localStorage.getItem('flow_capture_queue')).toBeNull();
  });

  it('shared text the AI turned into a saved task is not kept a second time', async () => {
    window.history.replaceState(null, '', shareUrl);
    const server = await renderApp({ routes: {
      'POST /ai/assist': { type: 'task', draft: { title: 'Bake sourdough', priority: 'medium', duration_minutes: 60 } },
      'POST /tasks': { task: { id: 't9' }, schedule: { blocks: [], health: {} } },
      'POST /capture': envelope,
    } });
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    await userEvent.click(await screen.findByRole('button', { name: 'Add & schedule' }));
    expect(await screen.findByText('Schedule updated')).toBeInTheDocument();
    expect(captured(server)).toEqual([]);
    expect(localStorage.getItem('flow_capture_queue')).toBeNull();
    expect(dialog('Ask Flow AI')).toBeNull();
  });

  it('cancelling the form the AI made from shared text keeps the text in the inbox', async () => {
    window.history.replaceState(null, '', shareUrl);
    const server = await renderApp({ routes: {
      'POST /ai/assist': { type: 'task', draft: { title: 'Bake sourdough', priority: 'medium', duration_minutes: 60 } },
      'POST /capture': envelope,
    } });
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Saved. I kept 1 item in your inbox.')).toHaveClass('toast');
    expect(captured(server)).toMatchObject([{ text: 'article about sourdough', source: 'share' }]);
    expect(dialog('Ask Flow AI')).toBeNull();
  });

  it('cancelling that form offline keeps the text on the device, and a refusal is said', async () => {
    window.history.replaceState(null, '', shareUrl);
    const draft = { type: 'task', draft: { title: 'Bake sourdough', priority: 'medium', duration_minutes: 60 } };
    let answer = offline();
    await renderApp({ routes: { 'POST /ai/assist': draft, 'POST /capture': (req) => answer(req) } });
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText(/Saved on this device/)).toHaveClass('toast');
    expect(JSON.parse(localStorage.getItem('flow_capture_queue'))).toMatchObject([{ text: 'article about sourdough', source: 'share' }]);

    localStorage.clear();
    answer = fail(400, 'Unknown source');
    act(() => { window.dispatchEvent(new CustomEvent('flow:share', { detail: 'second link' })); });
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Unknown source')).toHaveClass('toast');
    // Released to the queue, which sets a refused capture aside under "Not sent" to copy.
    expect(JSON.parse(localStorage.getItem('flow_capture_queue'))).toMatchObject([{ text: 'second link' }]);
  });

  it('on a server without the inbox, cancelling the form the AI made ends the shared text', async () => {
    window.history.replaceState(null, '', shareUrl);
    await renderApp({ routes: {
      'GET /captures': fail(404, 'not found'),
      'POST /ai/assist': { type: 'task', draft: { title: 'Bake sourdough', priority: 'medium', duration_minutes: 60 } },
    } });
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(localStorage.getItem('flow_capture_queue')).toBeNull();
    expect(dialog('Ask Flow AI')).toBeNull();
  });

  it('text shared while a form is open waits until the form is closed, and what was typed stays', async () => {
    await renderApp();
    await userEvent.click(sidebar().getByRole('button', { name: '+ New task' }));
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'Half-typed task');
    act(() => { window.dispatchEvent(new CustomEvent('flow:share', { detail: 'parcel locker 4411' })); });
    expect(screen.getByPlaceholderText('Task name')).toHaveValue('Half-typed task');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(textBox()).toHaveValue('parcel locker 4411'));
  });

  it('two texts shared one after the other are offered one after the other', async () => {
    const server = await renderApp({ routes: { 'POST /capture': envelope } });
    act(() => { window.dispatchEvent(new CustomEvent('flow:share', { detail: 'first link' })); });
    act(() => { window.dispatchEvent(new CustomEvent('flow:share', { detail: 'second link' })); });
    expect(textBox()).toHaveValue('first link');
    await userEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    await waitFor(() => expect(textBox()).toHaveValue('second link'));
    await userEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    await waitFor(() => expect(dialog('Ask Flow AI')).toBeNull());
    expect(captured(server).map((c) => c.text)).toEqual(['first link', 'second link']);
  });

  it('on a server without the inbox, shared text is offered once and closing ends it', async () => {
    window.history.replaceState(null, '', shareUrl);
    const server = await renderApp({ routes: { 'GET /captures': fail(404, 'not found') } });
    expect(textBox()).toHaveValue('article about sourdough');
    expect(screen.queryByText(/Closing saves it/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(dialog('Ask Flow AI')).toBeNull();
    expect(localStorage.getItem('flow_capture_queue')).toBeNull();
    expect(captured(server)).toEqual([]);
  });

  it('when the device cannot store it, the shared text is still shown as before', async () => {
    window.history.replaceState(null, '', shareUrl);
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (key, value) {
      if (key === 'flow_capture_queue') throw new DOMException('full', 'QuotaExceededError');
      return setItem.call(this, key, value);
    });
    await renderApp();
    expect(textBox()).toHaveValue('article about sourdough');
    expect(screen.queryByText(/Closing saves it/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(dialog('Ask Flow AI')).toBeNull();
  });
});

describe('<App> what is still waiting on this device', () => {
  const envelope = { ok: true, spoken: 'Saved.', capture: { id: 'c1', status: 'pending', duplicate: false }, conversation_id: null, results: [], schedule_changes: { plan_id: null, moved_minutes: 0, issues: [] }, follow_up: null, warnings: [], approval_required: null };
  const queued = [
    { text: 'call the plumber', source: 'app', key: 'k1', queued_at: Date.now() - 5 * MIN },
    { text: 'renew the passport', source: 'voice', key: 'k2', queued_at: Date.now() - 2 * MIN },
  ];

  it('captures that cannot be sent yet are counted on the inbox and listed in it', async () => {
    localStorage.setItem('flow_capture_queue', JSON.stringify(queued));
    await renderApp({ routes: { 'POST /capture': offline() } });
    await waitFor(() => expect(sidebar().getByRole('button', { name: /Inbox 2/ })).toBeInTheDocument());
    expect(sidebar().getByRole('button', { name: /Inbox 2/ })).toHaveAttribute('title', '2 waiting on this device, not sent yet');
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    expect(screen.getByRole('button', { name: 'Inbox · 2' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Inbox · 2' }));
    expect(screen.getByRole('heading', { name: 'Waiting on this device (2)' })).toBeInTheDocument();
    expect(screen.getByText('renew the passport')).toBeInTheDocument();
  });

  it('once they are sent they are no longer counted', async () => {
    localStorage.setItem('flow_capture_queue', JSON.stringify(queued));
    await renderApp({ routes: { 'POST /capture': envelope } });
    await waitFor(() => expect(localStorage.getItem('flow_capture_queue')).toBeNull());
    await waitFor(() => expect(sidebar().getByRole('button', { name: /Inbox$/ })).toBeInTheDocument());
    expect(sidebar().getByRole('button', { name: /Inbox$/ })).not.toHaveAttribute('title');
  });

  it('a capture kept offline is counted at once, and the message says when it is sent', async () => {
    localStorage.setItem('flow_snapshot', JSON.stringify({ ...sampleData(), captures: sampleData().inbox, saved_at: Date.now() - 5 * MIN }));
    flakyServer({ down: true });
    render(<App />);
    await screen.findByText(/Offline — showing your plan/);
    expect(sidebar().getByRole('button', { name: /Inbox$/ })).toBeInTheDocument();
    await userEvent.click(bottomNav().getByRole('button', { name: 'Voice add' }));
    await userEvent.type(screen.getByPlaceholderText(/type it here/), 'call the plumber');
    await userEvent.click(screen.getByRole('button', { name: 'Save for later' }));
    expect(await screen.findByText('Saved on this device. Flow sends it the next time it is open and can reach the server.')).toHaveClass('toast');
    expect(sidebar().getByRole('button', { name: /Inbox 1/ })).toBeInTheDocument();
  });

  it('shared text still waiting for a choice is not counted as waiting to be sent', async () => {
    localStorage.setItem('flow_capture_queue', JSON.stringify([{ ...queued[0], review: true }]));
    await renderApp({ routes: { 'GET /captures': () => sampleData().inbox } });
    await screen.findByText('Ask Flow AI');
    expect(sidebar().getByRole('button', { name: /Inbox$/ })).toBeInTheDocument();
  });
});

describe('<App> a recording waiting to be written down', () => {
  it('is offered once when the app is ready, for example after signing in again', async () => {
    localStorage.setItem('flow_voice_recording', JSON.stringify({ type: 'audio/webm', at: Date.now() - MIN, data: btoa('x'.repeat(4000)) }));
    await renderApp();
    expect(await screen.findByText(/has not been written down yet/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => {});
    expect(dialog('Ask Flow AI')).toBeNull();
    expect(localStorage.getItem('flow_voice_recording')).not.toBeNull();
  });
});

describe('<App> the day (a server from P4 on)', () => {
  /** Data whose day has day shape on and today not started. */
  const shaped = (over = {}) => {
    const data = sampleData();
    data.day = dayInfo(Date.now(), { shape: { on: true }, ...over });
    return data;
  };
  /** POST /day/start as the server answers it; the server's data then says the day has started. */
  const started = (data, at = Date.now()) => {
    const day = { ...data.day.days[0], started_at: at, start_source: 'button' };
    data.day = { ...data.day, days: [day, ...data.day.days.slice(1)] };
    data.schedule = { ...data.schedule, blocks: [{ id: 'b2', task_id: 't1', start_ts: at + 30 * MIN, end_ts: at + 90 * MIN }] };
    return { ok: true, already_started: false, day, schedule: data.schedule };
  };

  it('the page asks for this week and the next', async () => {
    const server = await renderApp({ data: shaped() });
    const { day } = daysToLoad(Date.now());
    expect(calls(server, 'GET', '/day')[0].url).toMatch(new RegExp(`/api/day\\?day=${day}&count=14$`));
  });

  it('the widget still learns about today, and null from an older server', async () => {
    const seen = [];
    setPlatform({ onData: (d) => seen.push(d) });
    const data = shaped();
    await renderApp({ data });
    expect(seen[0].day.today).toBe(data.day.today);
    expect(seen[0].day.days).toHaveLength(14);
    expect(seen[0].day.days.find((d) => d.day === data.day.today)).toEqual(data.day.days[0]);
    expect(JSON.parse(localStorage.getItem('flow_snapshot')).day).toEqual(seen[0].day);
    cleanup();
    seen.length = 0;
    await renderApp({ routes: { 'GET /day': undefined } });
    expect(seen[0].day).toBeNull();
  });

  it('the day can be started with one tap and the button goes', async () => {
    const data = shaped();
    const server = await renderApp({ data, routes: { 'POST /day/start': () => started(data) } });
    await userEvent.click(screen.getByRole('button', { name: 'Start my day' }));
    expect(calls(server, 'POST', '/day/start')[0].body).toEqual({ source: 'button' });
    expect(await screen.findByText('Good morning — today is planned from now')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull();
    expect(screen.getByText(/Auto-scheduled 1 blocks/)).toBeInTheDocument();
  });

  it('no button once the day has started, with day shape off, or on an older server', async () => {
    const data = shaped({ days: (d, i) => (i === 0 ? { ...d, started_at: Date.now() - 60 * MIN, start_source: 'voice' } : d) });
    await renderApp({ data });
    expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull();
    cleanup();
    await renderApp();
    expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull();
    cleanup();
    await renderApp({ routes: { 'GET /day': undefined } });
    expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull();
  });

  it('a start that fails says why and can be tried again', async () => {
    const data = shaped();
    let down = true;
    await renderApp({ data, routes: { 'POST /day/start': () => (down ? fail(500, 'Something went wrong')() : started(data)) } });
    await userEvent.click(screen.getByRole('button', { name: 'Start my day' }));
    expect(await screen.findByText("Couldn't start the day: Something went wrong")).toBeInTheDocument();
    down = false;
    await userEvent.click(screen.getByRole('button', { name: 'Start my day' }));
    expect(await screen.findByText('Good morning — today is planned from now')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull();
  });

  it('launched by the app to start the day (its widget or shortcut), the day starts once and the link goes', async () => {
    window.history.replaceState(null, '', '/?action=start-day');
    setPlatform({ launch: 'start-day' });
    const data = shaped();
    const server = await renderApp({ data, routes: { 'POST /day/start': () => started(data) } });
    expect(await screen.findByText('Good morning — today is planned from now')).toBeInTheDocument();
    expect(window.location.search).toBe('');
    expect(window.history.state).toBeNull();
    expect(calls(server, 'POST', '/day/start')).toHaveLength(1);
    expect(calls(server, 'POST', '/day/start')[0].body).toEqual({ source: 'button' });
    // A host asking again (the widget, the shortcut) once the day has started changes nothing.
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'start-day' } })); });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull());
    expect(calls(server, 'POST', '/day/start')).toHaveLength(1);
  });

  it('a link that asks to start the day, not from the app, starts nothing and is removed', async () => {
    window.history.replaceState(null, '', '/?action=start-day');
    const data = shaped();
    const server = await renderApp({ data, routes: { 'POST /day/start': () => started(data) } });
    await waitFor(() => expect(window.location.search).toBe(''));
    expect(screen.getByRole('button', { name: 'Start my day' })).toBeInTheDocument();
    expect(calls(server, 'POST', '/day/start')).toHaveLength(0);
  });

  it('a host asking to start the day starts it', async () => {
    const data = shaped();
    const server = await renderApp({ data, routes: { 'POST /day/start': () => started(data) } });
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'start-day' } })); });
    expect(await screen.findByText('Good morning — today is planned from now')).toBeInTheDocument();
    expect(calls(server, 'POST', '/day/start')).toHaveLength(1);
  });

  it('the start-day action does nothing when the day has started, with day shape off, or on an older server', async () => {
    for (const opts of [
      { data: shaped({ days: (d, i) => (i === 0 ? { ...d, started_at: Date.now() - 60 * MIN } : d) }) },
      {},
      { routes: { 'GET /day': undefined } },
    ]) {
      window.history.replaceState(null, '', '/?action=start-day');
      setPlatform({ launch: 'start-day' });
      const server = await renderApp(opts);
      await waitFor(() => expect(window.location.search).toBe(''));
      expect(calls(server, 'POST', '/day/start')).toHaveLength(0);
      cleanup();
    }
  });

  it('offline, the days are kept with the plan but the day cannot be started', async () => {
    const off = { id: 'day_off', name: 'Day off', kind: 'day_off' };
    localStorage.setItem('flow_snapshot', JSON.stringify({
      ...shaped({ days: (d) => ({ ...d, profile: off, override: true }) }), saved_at: Date.now() - 5 * MIN,
    }));
    installFakeServer({ routes: { 'GET /auth': () => { throw new TypeError('Failed to fetch'); } } });
    render(<App />);
    expect(await screen.findByText(/Offline — showing your plan/)).toBeInTheDocument();
    expect(screen.getAllByText('Day off').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull();
  });
});

describe('<App> the offer of day shape (a server from P4 on)', () => {
  const OFFER = 'Flow can shape your day: 2½-hour sessions, 45-minute breaks, 65% of personal time planned, nothing after 23:30.';
  /** An upgraded server that has not been answered; PUT /profile answers and ends the offer. */
  const upgraded = () => {
    const data = sampleData();
    data.day = dayInfo(Date.now(), { shape: { offer: true } });
    const routes = {
      'PUT /profile': (req) => {
        data.day = { ...data.day, shape: { on: req.body.values.day_shape, offer: false } };
        return { version: 2, values: {}, transitions: [], schedule: data.schedule };
      },
    };
    return { data, routes };
  };

  it('an upgraded server offers day shape once; "Turn on" switches it on and rebuilds the plan', async () => {
    const server = await renderApp(upgraded());
    expect(screen.getByText(OFFER)).toBeInTheDocument();
    const loads = calls(server, 'GET', '/tasks').length;
    await userEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(calls(server, 'PUT', '/profile')[0].body).toEqual({ values: { day_shape: true } });
    expect(await screen.findByText('Day shape is on — plan rebuilt')).toBeInTheDocument();
    expect(screen.queryByText(OFFER)).toBeNull();
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads + 1);
    // Now the day can be started.
    expect(screen.getByRole('button', { name: 'Start my day' })).toBeInTheDocument();
  });

  it('"Not now" ends the offer and changes nothing else', async () => {
    const server = await renderApp(upgraded());
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(calls(server, 'PUT', '/profile')[0].body).toEqual({ values: { day_shape: false } });
    await waitFor(() => expect(screen.queryByText(OFFER)).toBeNull());
    expect(screen.queryByText('Day shape is on — plan rebuilt')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull();
  });

  it('no offer on a new server, an older server, or after an answer', async () => {
    const data = sampleData();
    data.day = dayInfo(Date.now(), { shape: { on: true } });
    await renderApp({ data });
    expect(screen.queryByText(OFFER)).toBeNull();
    cleanup();
    await renderApp({ routes: { 'GET /day': undefined } });
    expect(screen.queryByText(OFFER)).toBeNull();
    cleanup();
    await renderApp();
    expect(screen.queryByText(OFFER)).toBeNull();
  });

  it('a switch that fails leaves the offer in place', async () => {
    const { data } = upgraded();
    await renderApp({ data, routes: { 'PUT /profile': fail(500, 'Something went wrong') } });
    await userEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByText("Couldn't turn on day shape: Something went wrong")).toBeInTheDocument();
    expect(screen.getByText(OFFER)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(await screen.findByText("Couldn't save your answer: Something went wrong")).toBeInTheDocument();
    expect(screen.getByText(OFFER)).toBeInTheDocument();
  });

  it('the offer is not made offline', async () => {
    const { data } = upgraded();
    localStorage.setItem('flow_snapshot', JSON.stringify({ ...data, saved_at: Date.now() - 5 * MIN }));
    installFakeServer({ routes: { 'GET /auth': () => { throw new TypeError('Failed to fetch'); } } });
    render(<App />);
    expect(await screen.findByText(/Offline — showing your plan/)).toBeInTheDocument();
    expect(screen.queryByText(OFFER)).toBeNull();
  });

  it('Settings has the day shape section on a server from P4 on', async () => {
    await renderApp({ routes: { 'GET /profile': { version: 1, values: { day_shape: { value: false, source: 'stated', default: true } }, transitions: [] } } });
    await userEvent.click(sidebar().getByRole('button', { name: /Settings/ }));
    expect(await screen.findByRole('heading', { name: 'Day shape' })).toBeInTheDocument();
  });
});

describe('<App> kinds of activity and travel time (a server from P4 on)', () => {
  it('a task whose kind a capture guessed says so in its form', async () => {
    const data = sampleData();
    data.tasks = data.tasks.map((t) => (t.id === 't1' ? { ...t, context: 'household' } : t));
    data.inbox = {
      counts: { pending: 0, open_items: 0 },
      captures: [{
        id: 'c1', text: 'clean the kitchen', source: 'voice', status: 'processed', attempts: 1, created_at: Date.now(), processed_at: Date.now(),
        items: [{ id: 'i1', kind: 'task', title: 'Write report', fields: { context: 'household', inferred: ['context'] }, status: 'applied', entity: { type: 'task', id: 't1', exists: true } }],
      }],
    };
    await renderApp({ data });
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    await userEvent.click(screen.getByText('Write report'));
    expect(screen.getByText('(guessed)')).toBeInTheDocument();
  });

  it('an older server gives the forms no More', async () => {
    await renderApp({ routes: { 'GET /day': undefined } });
    await userEvent.click(sidebar().getByRole('button', { name: '+ New task' }));
    expect(screen.queryByText('More')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(sidebar().getByRole('button', { name: '+ New event' }));
    expect(screen.queryByText('More')).toBeNull();
  });

  it('a server from P4 on gives both forms More', async () => {
    await renderApp();
    await userEvent.click(sidebar().getByRole('button', { name: '+ New task' }));
    expect(screen.getByText('More')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(sidebar().getByRole('button', { name: '+ New event' }));
    expect(screen.getByText('More')).toBeInTheDocument();
  });
});

describe('<App> Today (a server from P5 on)', () => {
  /** Sample data whose server answers GET /today. */
  const withToday = (over = {}) => ({ ...sampleData(), today: todayInfo(Date.now(), over) });
  /** Render and wait for Today, the first screen of a server that has it. */
  async function renderToday(opts) {
    const server = installFakeServer(opts);
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    return server;
  }
  const pass = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('opens on Today, with a Today tab beside the calendar', async () => {
    await renderToday({ data: withToday() });
    expect(screen.getByRole('button', { name: 'Write report' })).toBeInTheDocument();
    expect(sidebar().getByRole('button', { name: /Today/ })).toHaveClass('active');
    expect(bottomNav().getByRole('button', { name: /Today/ })).toHaveClass('active');
    await userEvent.click(sidebar().getByRole('button', { name: /Calendar|Plan/ }));
    expect(await screen.findByText(/Auto-scheduled/)).toBeInTheDocument();
    await userEvent.click(bottomNav().getByRole('button', { name: /Today/ }));
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    await userEvent.click(sidebar().getByRole('button', { name: /Today/ }));
    expect(screen.getByRole('heading', { level: 1, name: 'Today' })).toBeInTheDocument();
  });

  it('an older server (no GET /today) opens on the calendar, with no Today tab', async () => {
    await renderApp();
    expect(screen.queryByRole('heading', { level: 1, name: 'Today' })).toBeNull();
    expect(sidebar().queryByRole('button', { name: /Today/ })).toBeNull();
    expect(bottomNav().queryByRole('button', { name: /Today/ })).toBeNull();
  });

  it('a task on Today opens its form; one the lists do not know opens nothing', async () => {
    const data = withToday();
    data.today.next_action.alternatives = [{ kind: 'task', task_id: 'gone', title: 'Gone', until: null, minutes: 0, reason: [] }];
    await renderToday({ data });
    await userEvent.click(screen.getByRole('button', { name: 'Gone' }));
    expect(dialog('Edit task')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Write report' }));
    expect(dialog('Edit task')).toBeInTheDocument();
  });

  it('the host hears of today with the rest, and the saved plan keeps it', async () => {
    const seen = [];
    setPlatform({ onData: (d) => seen.push(d) });
    const data = withToday();
    await renderToday({ data });
    expect(seen[0].today).toEqual(data.today);
    expect(JSON.parse(localStorage.getItem('flow_snapshot')).today).toEqual(data.today);
    cleanup();
    seen.length = 0;
    await renderApp();
    expect(seen[0].today).toBeNull();
  });

  it('today is read again only once its answer has run out, and alone: the lists are not loaded', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const seen = [];
    setPlatform({ onData: (d) => seen.push(d) });
    const now = Date.now();
    const data = withToday({ next_action: { ...todayInfo(now).next_action, until: now + 10 * MIN } });
    const server = await renderToday({ data });
    const loads = calls(server, 'GET', '/tasks').length;
    const reads = calls(server, 'GET', '/today').length;
    await pass(9 * MIN);
    expect(calls(server, 'GET', '/today')).toHaveLength(reads);
    data.today = todayInfo(Date.now(), { next_action: { ...todayInfo(now).next_action, title: 'Write the summary', until: Date.now() + 5 * H_ } });
    await pass(90 * 1000);
    expect(calls(server, 'GET', '/today')).toHaveLength(reads + 1);
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads);
    expect(await screen.findByRole('button', { name: 'Write the summary' })).toBeInTheDocument();
    expect(seen.at(-1).today.next_action.title).toBe('Write the summary');
    expect(seen.at(-1).tasks).toHaveLength(3);
    expect(JSON.parse(localStorage.getItem('flow_snapshot')).today.next_action.title).toBe('Write the summary');
    await pass(10 * MIN);
    expect(calls(server, 'GET', '/today')).toHaveLength(reads + 1);
  });

  it('when the server stops having Today, the calendar is shown and the tab goes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const now = Date.now();
    const data = withToday({ next_transition: null, firm_until: null, next_action: { ...todayInfo(now).next_action, until: now + MIN } });
    const server = await renderToday({ data });
    server.fetch.mockImplementation(((real) => async (input, init) => (String(input).includes('/today')
      ? new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } })
      : real(input, init)))(server.fetch.getMockImplementation()));
    await pass(2 * MIN);
    expect(await screen.findByText(/Auto-scheduled/)).toBeInTheDocument();
    expect(sidebar().queryByRole('button', { name: /Today/ })).toBeNull();
  });

  it('a passing failure to read today keeps the last answer; a full load keeps it too', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const now = Date.now();
    const data = withToday({ next_action: { ...todayInfo(now).next_action, until: now + MIN } });
    const server = await renderToday({ data });
    const real = server.fetch.getMockImplementation();
    server.fetch.mockImplementation(async (input, init) => (String(input).includes('/today') ? fail(500, 'busy') : real(input, init)));
    await pass(2 * MIN);
    expect(screen.getByRole('button', { name: 'Write report' })).toBeInTheDocument();
    act(() => { window.dispatchEvent(new Event('flow:refresh')); });
    await pass(1000);
    expect(screen.getByRole('heading', { level: 1, name: 'Today' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Write report' })).toBeInTheDocument();
  });

  it('an answer the UI does not recognise keeps the last one', async () => {
    const data = withToday();
    const server = await renderToday({ data });
    data.today = { error: 'odd' };
    act(() => { window.dispatchEvent(new Event('flow:refresh')); });
    await waitFor(() => expect(calls(server, 'GET', '/today')).toHaveLength(2));
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'Write report' })).toBeInTheDocument();
  });

  it('?view=today opens Today and is taken off the address; an older server shows the calendar', async () => {
    window.history.replaceState(null, '', '/?view=today');
    await renderToday({ data: withToday() });
    expect(window.location.search).toBe('');
    cleanup();
    window.history.replaceState(null, '', '/?view=today');
    await renderApp();
    expect(window.location.search).toBe('');
    expect(screen.queryByRole('heading', { level: 1, name: 'Today' })).toBeNull();
  });

  it('the host can open Today; on an older server that opens the calendar', async () => {
    await renderToday({ data: withToday() });
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { view: 'today' } })); });
    expect(await screen.findByRole('heading', { level: 1, name: 'Today' })).toBeInTheDocument();
    cleanup();
    await renderApp();
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { view: 'today' } })); });
    expect(await screen.findByText(/Auto-scheduled/)).toBeInTheDocument();
  });

  it('offline, Today is the saved one, as of when it was read, without a countdown', async () => {
    // At a fixed afternoon: read late in the evening, three hours on is another day, said with its weekday.
    vi.useFakeTimers({ now: new Date(2030, 0, 7, 14, 0).getTime(), shouldAdvanceTime: true });
    const read = Date.now() - 20 * MIN;
    const today = todayInfo(read, { freedom: { free: true, context: 'own_time', until: read + 3 * H_, because: { kind: 'sleep' }, caution: [], open_minutes_today: 0, flexible_minutes_today: 0 } });
    localStorage.setItem('flow_snapshot', JSON.stringify({ ...sampleData(), today, saved_at: read }));
    installFakeServer({ routes: { 'GET /auth': () => { throw new TypeError('Failed to fetch'); } } });
    render(<App />);
    expect(await screen.findByText(/as of/)).toBeInTheDocument();
    expect(screen.getByText(`Free until ${fmtTime(read + 3 * H_)} — then it is bedtime`)).toBeInTheDocument();
  });

  it('on the calendar, a block past firm_until may still move, and its form says why it is there', async () => {
    // At a fixed afternoon: late in the evening the sample's block runs past midnight and is drawn twice.
    vi.useFakeTimers({ now: new Date(2030, 0, 7, 14, 0).getTime(), shouldAdvanceTime: true });
    const data = withToday({ firm_until: Date.now() });
    const server = await renderToday({ data, routes: { 'GET /explain': { type: 'block', reasons: [{ term: 'tentative' }], facts: null, status: 'confirmed', unknowns: [] } } });
    await userEvent.click(sidebar().getByRole('button', { name: /Calendar/ }));
    const block = await screen.findByTitle('Write report (1h) — may still move');
    expect(block).toHaveClass('tentative');
    await userEvent.click(within(block).getByRole('button', { name: 'Write report' }));
    expect(await screen.findByText('Why here: it may still move: only the next two hours are fixed.')).toBeInTheDocument();
    expect(calls(server, 'GET', '/explain')[0].url).toMatch(/type=block&id=b1$/);
  });

  it('on an older server a block opens its form without asking why', async () => {
    vi.useFakeTimers({ now: new Date(2030, 0, 7, 14, 0).getTime(), shouldAdvanceTime: true });
    const server = await renderApp();
    await userEvent.click(within(screen.getByTitle(/^Write report/)).getByRole('button', { name: 'Write report' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Edit task' })).toBeInTheDocument();
    expect(calls(server, 'GET', '/explain')).toHaveLength(0);
  });

  it('"Start my day" is on Today when the day can be started', async () => {
    const data = withToday();
    data.day = dayInfo(Date.now(), { shape: { on: true } });
    await renderToday({ data });
    expect(screen.getByRole('button', { name: 'Start my day' })).toBeInTheDocument();
  });
});
const H_ = 60 * MIN;

describe('<App> taking a change back (a server from 6a on)', () => {
  const openTasks = () => userEvent.click(screen.getAllByRole('button', { name: /tasks/i })[0]);

  it('a task marked done on the list shows "… · Undo"; Undo takes it back and the page follows', async () => {
    const data = sampleData();
    const undoneSchedule = { ...data.schedule, blocks: [{ id: 'b9', task_id: 't1', start_ts: Date.now() + 3 * 3600e3, end_ts: Date.now() + 4 * 3600e3 }] };
    const server = await renderApp({ data, routes: {
      'PATCH /tasks/t1': { task: { ...data.tasks[0], status: 'done' }, schedule: data.schedule, journal: { id: 'j1', summary: '‘Write report’ marked done', undoable: true } },
      'POST /journal/j1/undo': { ok: true, journal: { id: 'j2', summary: 'Took back: ‘Write report’ marked done', undoable: false }, undone: { id: 'j1' }, notes: [], schedule: undoneSchedule },
    } });
    await openTasks();
    await userEvent.click(within(screen.getByText('Write report').closest('.task-row')).getByTitle('Complete'));
    const line = await undoLine();
    expect(line).toHaveTextContent('‘Write report’ marked done · Undo');
    const loads = calls(server, 'GET', '/tasks').length;
    await userEvent.click(within(line).getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Taken back')).toBeInTheDocument();
    expect(calls(server, 'POST', '/journal/j1/undo')).toHaveLength(1);
    await waitFor(() => expect(calls(server, 'GET', '/tasks').length).toBeGreaterThan(loads));
  });

  it('an older server shows no undo line after a change, and Settings has no Changes', async () => {
    const data = sampleData();
    const server = await renderApp({ data, routes: { 'PATCH /tasks/t1': { task: { ...data.tasks[0], status: 'done' }, schedule: data.schedule } } });
    await openTasks();
    await userEvent.click(within(screen.getByText('Write report').closest('.task-row')).getByTitle('Complete'));
    await waitFor(() => expect(calls(server, 'PATCH', '/tasks/t1')).toHaveLength(1));
    expect(screen.queryByText(/· Undo/)).toBeNull();
    await userEvent.click(screen.getAllByRole('button', { name: /settings/i })[0]);
    await waitFor(() => expect(calls(server, 'GET', '/autonomy')).toHaveLength(1));
    expect(screen.queryByText('Recent changes')).toBeNull();
    expect(screen.queryByText('What Flow does by itself')).toBeNull();
    // The journal is read only when its fold is opened: never by a load.
    expect(calls(server, 'GET', '/journal')).toHaveLength(0);
  });

  it('Settings shows Recent changes and what Flow does by itself on a server that has them', async () => {
    await renderApp({ routes: {
      'GET /autonomy': { levels: ['auto'], classes: [{ class: 'plan.replan', level: 'auto', does: 'Moves blocks that are not pinned', changeable: false, floor: false }] },
      'GET /journal': { entries: [], more: false },
    } });
    await userEvent.click(screen.getAllByRole('button', { name: /settings/i })[0]);
    expect(await screen.findByText('Recent changes')).toBeInTheDocument();
    expect(screen.getByText('What Flow does by itself')).toBeInTheDocument();
  });
});

describe('<App> plan the rest of today again, and take it (a server from 6a on)', () => {
  // What a server from 6a says it can do, with Today (GET /today `can`).
  const CAN = { undo: true, reset: true, take: true };
  const withToday = (can = CAN) => ({ ...sampleData(), today: { ...todayInfo(Date.now()), ...(can && { can }) } });
  const resetReply = (over = {}) => ({
    ok: true, day: 'x', changed: true, schedule: { blocks: [], health: {} }, moved: [{ task_id: 't2', title: 'Mow the lawn', minutes: 60, to_ts: Date.now() + 86400e3, later_day: true }],
    moved_count: 1, later_minutes: 60, kept: { events: 0, pins: 0 }, short: [], journal: { id: 'j7', summary: 'Planned the rest of today again from 3 PM', undoable: true }, ...over,
  });
  async function renderToday(routes, can) {
    const server = installFakeServer({ data: withToday(can), routes });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    return server;
  }
  const link = () => screen.queryByRole('button', { name: 'Plan the rest of today again' });

  it('one tap resets and says what moved, with the undo line; the link comes back after a minute', async () => {
    const server = await renderToday({ 'POST /day/reset': resetReply() });
    await waitFor(() => expect(link()).toBeInTheDocument());
    // Day shape is off here: the day cannot be started, so the one slot is the reset link.
    expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull();
    const loads = calls(server, 'GET', '/tasks').length;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await userEvent.click(link());
    expect(await screen.findByText(/^Planned the rest of today again\. 1 thing moved to another day\.$/)).toBeInTheDocument();
    expect(calls(server, 'POST', '/day/reset')[0].body).toEqual({});
    expect(screen.getByText('Planned the rest of today again from 3 PM ·', { exact: false })).toBeInTheDocument();
    expect(link()).toBeNull();
    await waitFor(() => expect(calls(server, 'GET', '/tasks').length).toBeGreaterThan(loads));
    await act(async () => { await vi.advanceTimersByTimeAsync(61 * 1000); });
    expect(link()).toBeInTheDocument();
    vi.useRealTimers();
  });

  it('a day that can be started offers only to start', async () => {
    const data = withToday();
    data.day = dayInfo(Date.now(), { shape: { on: true } });
    installFakeServer({ data });
    render(<App />);
    expect(await screen.findAllByRole('button', { name: 'Start my day' })).not.toHaveLength(0);
    await waitFor(() => expect(screen.getByText('Could I take time off?')).toBeInTheDocument());
    expect(link()).toBeNull();
  });

  it('an older server never offers it: Today without `can` shows no reset link and no Take it, and nothing more is asked', async () => {
    const now = Date.now();
    const check = { ok: true, verdict: 'yes', span: { from: now, to: now + 3600e3, name: null }, moved: [], moved_count: 0, late: [], unplanned_minutes: 0, pinned_inside: [], largest: null, status: 'confirmed', unknowns: [], caution: [] };
    const server = await renderToday({ 'GET /freedom/check': check }, null);
    await userEvent.click(screen.getByText('Could I take time off?'));
    await userEvent.click(screen.getByRole('button', { name: 'The next hour' }));
    await waitFor(() => expect(calls(server, 'GET', '/freedom/check')).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(link()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Take it' })).toBeNull();
    expect(calls(server, 'GET', '/autonomy')).toHaveLength(0);
  });

  it('a reset that fails says so and keeps the link', async () => {
    await renderToday({ 'POST /day/reset': fail(500, 'Database is locked') });
    await userEvent.click(await screen.findByRole('button', { name: 'Plan the rest of today again' }));
    expect(await screen.findByText("Couldn't plan the day again: Database is locked")).toBeInTheDocument();
    expect(link()).toBeInTheDocument();
  });

  it('a server that says it can take changes back but not reset shows no reset link', async () => {
    await renderToday({}, { undo: true });
    await screen.findByText('Could I take time off?');
    expect(link()).toBeNull();
  });

  it('launched by the app to reset the day, it resets once and the link goes', async () => {
    window.history.replaceState(null, '', '/?action=reset-day');
    setPlatform({ launch: 'reset-day' });
    const server = await renderToday({ 'POST /day/reset': resetReply() });
    expect(await screen.findByText(/^Planned the rest of today again\./)).toBeInTheDocument();
    expect(link()).toBeNull();
    expect(window.location.search).toBe('');
    act(() => { window.dispatchEvent(new Event('flow:refresh')); });
    await waitFor(() => expect(calls(server, 'GET', '/tasks').length).toBeGreaterThan(2));
    expect(calls(server, 'POST', '/day/reset')).toHaveLength(1);
  });

  it('asked by the host while running, it resets once; on an older server it is dropped', async () => {
    const server = await renderToday({ 'POST /day/reset': resetReply() });
    await waitFor(() => expect(link()).toBeInTheDocument());
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'reset-day' } })); });
    await waitFor(() => expect(calls(server, 'POST', '/day/reset')).toHaveLength(1));
    cleanup();
    setPlatform({ launch: 'reset-day' });
    const old = installFakeServer();
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls(old, 'POST', '/day/reset')).toHaveLength(0);
  });

  it('a link that asks to reset, not from the app, resets nothing and is removed', async () => {
    window.history.replaceState(null, '', '/?action=reset-day');
    const server = await renderToday({ 'POST /day/reset': resetReply() });
    await waitFor(() => expect(link()).toBeInTheDocument());
    expect(window.location.search).toBe('');
    expect(calls(server, 'POST', '/day/reset')).toHaveLength(0);
  });

  it('taking tonight off loads the plan again', async () => {
    const now = Date.now();
    const check = { ok: true, verdict: 'yes', span: { from: now, to: now + 3600e3, name: null }, moved: [], moved_count: 0, late: [], unplanned_minutes: 0, pinned_inside: [], largest: null, status: 'confirmed', unknowns: [], caution: [] };
    const server = await renderToday({
      'GET /freedom/check': check,
      'POST /freedom/take': () => new Response(JSON.stringify({ ...check, event: { id: 'e9', title: 'Time off', start_ts: now, end_ts: now + 3600e3 }, schedule: { blocks: [] }, journal: { id: 'j8', summary: 'Time off', undoable: true } }), { status: 201 }),
    });
    await userEvent.click(screen.getByText('Could I take time off?'));
    await userEvent.click(screen.getByRole('button', { name: 'The next hour' }));
    const loads = calls(server, 'GET', '/events').length;
    await userEvent.click(await screen.findByRole('button', { name: 'Take it' }));
    expect(await screen.findByText(/^Taken\. “Time off” is on your calendar/)).toBeInTheDocument();
    await waitFor(() => expect(calls(server, 'GET', '/events').length).toBeGreaterThan(loads));
    expect(await screen.findByText(/Time off ·/)).toBeInTheDocument(); // the undo line
  });
});

describe('<App> focus sessions (a server from 6b on)', () => {
  const CAN = { undo: true, reset: true, take: true, focus: true };
  const running = (now) => ({ id: 's1', task_id: 't1', title: 'Write report', state: 'running', pause_kind: null, ended_how: null, started_at: now, planned_end: now + 3600e3,
    until: now + 3600e3, paused_at: null, ended_at: null, active_minutes: 0, extended_minutes: 0, continued_minutes: 0, planned: true, step_minutes: 30, held: true, rest_until: null });

  it('Start on Today starts the task, shows the plan it made, reads everything again and offers Undo', async () => {
    const data = { ...sampleData(), today: { ...todayInfo(Date.now()), can: CAN, session: null, session_ended: null } };
    const server = installFakeServer({ data, routes: {
      'POST /focus/start': () => {
        data.today = { ...data.today, session: running(Date.now()) };
        return { session: running(Date.now()), already_running: false, schedule: { blocks: [], health: {} }, consequences: { moved: [], short: [] }, journal: { id: 'j1', summary: 'Started “Write report” until 4 PM', undoable: true } };
      },
    } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    const before = calls(server, 'GET', '/today').length;
    await userEvent.click(screen.getByRole('button', { name: 'Start Write report' }));
    await waitFor(() => expect(calls(server, 'GET', '/today').length).toBeGreaterThan(before));
    expect(await screen.findByRole('button', { name: 'Done' })).toBeInTheDocument();
    expect(screen.getByText(/Started “Write report” until 4 PM/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    // The host hears of the session with the rest of the load.
    expect(screen.queryByRole('button', { name: /^Start/ })).toBeNull();
  });

  it('Start now in a task form starts it and shows Today; not for the task already running', async () => {
    const data = { ...sampleData(), today: { ...todayInfo(Date.now()), can: CAN, session: null, session_ended: null } };
    const server = installFakeServer({ data, routes: { 'POST /focus/start': () => {
      data.today = { ...data.today, session: running(Date.now()) };
      return { session: running(Date.now()), schedule: { blocks: [], health: {} }, journal: null };
    } } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(screen.getAllByRole('button', { name: /tasks/i })[0]);
    await userEvent.click(await screen.findByText('Mow the lawn'));
    await userEvent.click(screen.getByRole('button', { name: 'Start now' }));
    expect(calls(server, 'POST', '/focus/start')[0].body).toEqual({ task_id: 't2' });
    expect(await screen.findByRole('heading', { level: 1, name: 'Today' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Done' })).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: /tasks/i })[0]);
    await userEvent.click(await screen.findByText('Write report'));
    expect(screen.queryByRole('button', { name: 'Start now' })).toBeNull();
  });

  it('Start now while another session runs says on Today what it stopped, and a date it made short', async () => {
    const other = { ...running(Date.now()), id: 's0', task_id: 't2', title: 'Mow the lawn' };
    const data = { ...sampleData(), today: { ...todayInfo(Date.now()), can: CAN, session: other, session_ended: null } };
    installFakeServer({ data, routes: { 'POST /focus/start': () => {
      data.today = { ...data.today, session: running(Date.now()) };
      return {
        session: running(Date.now()), ended: { ...other, state: 'ended', ended_how: 'switched', active_minutes: 25 }, schedule: { blocks: [], health: {} }, journal: null,
        consequences: { moved: [], short: [{ task_id: 't3', title: 'Tax return', deadline_ts: Date.now() + 3600e3 }] },
      };
    } } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(screen.getAllByRole('button', { name: /tasks/i })[0]);
    await userEvent.click(await screen.findByText('Write report'));
    await userEvent.click(screen.getByRole('button', { name: 'Start now' }));
    expect(await screen.findByText('Stopped “Mow the lawn” after 25 min.')).toBeInTheDocument();
    expect(screen.getByText(/“Tax return” is now short for/)).toBeInTheDocument();
  });

  it('a server without focus (6a) shows none of it, also when it sends a session', async () => {
    const data = { ...sampleData(), today: { ...todayInfo(Date.now()), can: { undo: true, reset: true, take: true }, session: running(Date.now()) } };
    installFakeServer({ data });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    expect(screen.queryByRole('button', { name: /^Start/ })).toBeNull();
    expect(screen.queryByLabelText('Focus session')).toBeNull();
    await userEvent.click(screen.getAllByRole('button', { name: /tasks/i })[0]);
    await userEvent.click(await screen.findByText('Mow the lawn'));
    expect(screen.queryByRole('button', { name: 'Start now' })).toBeNull();
  });
});

describe('<App> what Flow says (a server from 7a on)', () => {
  const CAN = { undo: true, reset: true, take: true, focus: true, nudges: true };
  const MIN = 60 * 1000;
  const waiting = (now) => ({
    id: 'n1', kind: 'start', level: 1, status: 'sent', quiet: false, subject: { type: 'task', id: 't1', title: 'Write report' },
    title: 'A good time to start', body: 'Something with a date is best started now.', detail: '‘Write report’ is due Friday 12 PM. Starting now leaves room to spare.',
    reason: [], actions: [{ verb: 'start', title: 'Start' }, { verb: 'not_now', title: 'Not now' }, { verb: 'done', title: 'Done' }],
    due_at: now, expires_at: now + 60 * MIN, sent_at: now, answered_at: null, answer: null, answered_via: null, read: false, estimated: false,
  });
  const withNudge = (now = Date.now(), coaching = { nudge: waiting(now), waiting: 1, quiet_until: null }) => (
    { ...sampleData(), today: { ...todayInfo(now), can: CAN, session: null, session_ended: null, coaching } });
  const region = () => screen.queryByRole('region', { name: 'Flow says' });
  const panel = () => within(dialog('Notifications').closest('.modal'));

  it('the nudge that waits is the top of Today; Not now says what Flow said back and the line goes', async () => {
    const data = withNudge();
    const said = 'OK. Nothing more about this today.';
    const server = installFakeServer({ data, routes: { 'POST /nudges/answer': () => {
      data.today = { ...data.today, coaching: { nudge: null, waiting: 0, quiet_until: null } };
      return { ok: true, already: false, said, nudge: { ...waiting(Date.now()), status: 'answered', actions: [] }, journal: null };
    } } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    const line = region();
    expect(line.compareDocumentPosition(screen.getByText(/^It is planned now/)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.click(within(line).getByRole('button', { name: 'Not now' }));
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(region()).toBeNull();
    expect(calls(server, 'POST', '/nudges/answer')[0].body).toEqual({ id: 'n1', verb: 'not_now', via: 'page' });
  });

  it('Start on the nudge starts the session: it takes the top of Today, and the undo line offers it back', async () => {
    const data = withNudge();
    const session = { id: 's1', task_id: 't1', title: 'Write report', state: 'running', started_at: Date.now(), planned_end: Date.now() + 3600e3, until: Date.now() + 3600e3, active_minutes: 0, held: true, step_minutes: 30 };
    installFakeServer({ data, routes: { 'POST /nudges/answer': () => {
      data.today = { ...data.today, session, coaching: { nudge: null, waiting: 0, quiet_until: null } };
      return { ok: true, said: 'Started ‘Write report’.', nudge: { ...waiting(Date.now()), status: 'answered', actions: [] }, journal: { id: 'j1', summary: 'Started ‘Write report’ until 4 PM', undoable: true }, session, schedule: { blocks: [], health: {} } };
    } } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(within(region()).getByRole('button', { name: 'Start' }));
    expect(await screen.findByRole('button', { name: 'Pause' })).toBeInTheDocument();
    expect(screen.getByText('Started ‘Write report’.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(region()).toBeNull();
  });

  it('the bell opens Flow\'s list with its buttons; Start there closes it on Today; Clear empties it', async () => {
    const data = withNudge(Date.now(), { nudge: null, waiting: 0, quiet_until: null });
    const server = installFakeServer({ data, routes: {
      'GET /nudges': { nudges: [waiting(Date.now())], more: false, unread: 1, quiet_until: null },
      'POST /notifications/read': { ok: true },
      'POST /nudges/answer': { ok: true, said: 'Started ‘Write report’.', nudge: { ...waiting(Date.now()), status: 'answered', actions: [] }, journal: null, session: { id: 's1' }, schedule: { blocks: [], health: {} } },
      'DELETE /nudges': { ok: true },
    } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(sidebar().getByRole('button', { name: /Alerts 1/ }));
    expect(await panel().findByText(/Starting now leaves room to spare/)).toBeInTheDocument();
    expect(calls(server, 'GET', '/notifications').length).toBeGreaterThan(0);
    await userEvent.click(sidebar().getByRole('button', { name: /Calendar/ }));
    await userEvent.click(panel().getByRole('button', { name: 'Start' }));
    expect(dialog('Notifications')).toBeNull();
    expect(await screen.findByRole('heading', { level: 1, name: 'Today' })).toBeInTheDocument();
    await userEvent.click(bottomNav().getByRole('button', { name: /Alerts/ }));
    await userEvent.click(await panel().findByRole('button', { name: 'Clear all' }));
    expect(calls(server, 'DELETE', '/nudges')).toHaveLength(1);
    expect(calls(server, 'DELETE', '/notifications')).toHaveLength(0);
    expect(dialog('Notifications')).toBeNull();
  });

  it('an answer in the list that starts nothing keeps the list open', async () => {
    const data = withNudge(Date.now(), { nudge: null, waiting: 0, quiet_until: null });
    installFakeServer({ data, routes: {
      'GET /nudges': { nudges: [waiting(Date.now())], more: false, unread: 0, quiet_until: null },
      'POST /nudges/answer': { ok: true, said: 'OK. Nothing more about this today.', nudge: { ...waiting(Date.now()), status: 'answered', actions: [] }, journal: null },
    } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(sidebar().getByRole('button', { name: /Alerts/ }));
    await userEvent.click(await panel().findByRole('button', { name: 'Not now' }));
    expect(await screen.findByText('OK. Nothing more about this today.')).toBeInTheDocument();
    expect(dialog('Notifications')).toBeInTheDocument();
    await userEvent.click(panel().getByRole('button', { name: 'Close dialog' }));
    expect(dialog('Notifications')).toBeNull();
  });

  it('Quiet on Today: until when, and end; what Flow said back passes by', async () => {
    const until = Date.now() + 120 * MIN;
    const data = withNudge(Date.now(), { nudge: null, waiting: 0, quiet_until: until });
    const server = installFakeServer({ data, routes: { 'POST /nudges/quiet': () => {
      data.today = { ...data.today, coaching: { nudge: null, waiting: 0, quiet_until: null } };
      return { quiet_until: null, said: "I'll speak up when something needs you.", journal: null };
    } } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    const before = calls(server, 'GET', '/today').length;
    await userEvent.click(within(region()).getByRole('button', { name: 'end' }));
    expect(await screen.findByText("I'll speak up when something needs you.")).toBeInTheDocument();
    await waitFor(() => expect(calls(server, 'GET', '/today').length).toBeGreaterThan(before));
    expect(region()).toBeNull();
  });

  it('a full load makes the requests it made; a host is handed the pending nudges, and null when they cannot be read', async () => {
    const data = withNudge();
    let pending = { now: Date.now(), alarms: true, lead_minutes: 5, nudges: [waiting(Date.now() + 10 * MIN)] };
    const server = installFakeServer({ data, routes: { 'GET /nudges/pending': () => pending } });
    const { unmount } = render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    expect(calls(server, 'GET', '/nudges/pending')).toHaveLength(0);
    expect(calls(server, 'GET', '/nudges')).toHaveLength(0);
    unmount();
    const seen = [];
    setPlatform({ onData: (d) => seen.push(d) });
    render(<App />);
    await waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0].nudges).toEqual(pending);
    pending = fail(500, 'Boom')();
    act(() => { window.dispatchEvent(new Event('flow:refresh')); });
    await waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1].nudges).toBeNull();
  });

  // 7b (E7): GET /revision carries `waiting`, which moves when what waits changed and nothing was said.
  const waitingServer = (data, state) => installFakeServer({ data, routes: {
    'GET /revision': () => ({ revision: 1, ...(state.waiting === undefined ? {} : { waiting: state.waiting }) }),
    'GET /nudges/pending': () => state.pending,
  } });

  it('waiting moved: the list alone is read and handed to the app', async () => {
    const data = withNudge();
    const state = { waiting: 4, pending: { now: Date.now(), alarms: true, lead_minutes: 5, nudges: [] } };
    const seen = [];
    setPlatform({ onData: (d) => seen.push(d) });
    const server = waitingServer(data, state);
    render(<App />);
    await waitFor(() => expect(seen).toHaveLength(1));
    const loads = calls(server, 'GET', '/tasks').length;
    const reads = calls(server, 'GET', '/nudges/pending').length;
    // Nothing moved: nothing more is read.
    setVisibility('visible');
    await waitFor(() => expect(calls(server, 'GET', '/revision').length).toBeGreaterThan(1));
    await act(async () => {});
    expect(calls(server, 'GET', '/nudges/pending')).toHaveLength(reads);
    // What waits changed: the list alone, handed on with the data the page has.
    state.waiting = 5;
    state.pending = { ...state.pending, nudges: [waiting(Date.now() + 10 * MIN)] };
    setVisibility('visible');
    await waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1].nudges).toEqual(state.pending);
    expect(seen[1].tasks).toHaveLength(3);
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads);
    // A list that cannot be read hands nothing on, and is asked for again at the next check.
    state.waiting = 6;
    state.pending = fail(500, 'Boom')();
    setVisibility('visible');
    await waitFor(() => expect(calls(server, 'GET', '/nudges/pending')).toHaveLength(reads + 2));
    await act(async () => {});
    expect(seen).toHaveLength(2);
    state.pending = { now: Date.now(), alarms: true, lead_minutes: 5, nudges: [] };
    setVisibility('visible');
    await waitFor(() => expect(seen).toHaveLength(3));
    expect(seen[2].nudges.nudges).toEqual([]);
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads);
  });

  it('in a browser, with no app, nothing more is read', async () => {
    const data = withNudge();
    const state = { waiting: 4, pending: { now: Date.now(), alarms: true, lead_minutes: 5, nudges: [] } };
    const server = waitingServer(data, state);
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    const loads = calls(server, 'GET', '/tasks').length;
    const checks = calls(server, 'GET', '/revision').length;
    state.waiting = 5;
    setVisibility('visible');
    await waitFor(() => expect(calls(server, 'GET', '/revision')).toHaveLength(checks + 1));
    await act(async () => {});
    expect(calls(server, 'GET', '/nudges/pending')).toHaveLength(0);
    expect(calls(server, 'GET', '/tasks')).toHaveLength(loads);
  });

  it('an older server (no waiting): as before, the list is read with each full load only', async () => {
    const data = withNudge();
    const state = { waiting: undefined, pending: { now: Date.now(), alarms: true, lead_minutes: 5, nudges: [] } };
    const seen = [];
    setPlatform({ onData: (d) => seen.push(d) });
    const server = waitingServer(data, state);
    render(<App />);
    await waitFor(() => expect(seen).toHaveLength(1));
    const checks = calls(server, 'GET', '/revision').length;
    setVisibility('visible');
    await waitFor(() => expect(calls(server, 'GET', '/revision')).toHaveLength(checks + 1));
    await act(async () => {});
    expect(calls(server, 'GET', '/nudges/pending')).toHaveLength(1);
    expect(seen).toHaveLength(1);
  });

  it('an older server (no can.nudges) shows no line and no buttons, keeps the old list, and a host is not handed nudges', async () => {
    const data = withNudge();
    data.today.can = { undo: true, reset: true, take: true, focus: true };
    const seen = [];
    setPlatform({ onData: (d) => seen.push(d) });
    const server = installFakeServer({ data, routes: { 'POST /notifications/read': { ok: true } } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    expect(region()).toBeNull();
    expect(screen.queryByText(/Starting now leaves room/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Why?' })).toBeNull();
    await userEvent.click(sidebar().getByRole('button', { name: /Alerts 1/ }));
    expect(panel().getByText('Bob added a task')).toBeInTheDocument();
    expect(panel().queryByRole('button', { name: 'Quiet until tonight' })).toBeNull();
    expect(calls(server, 'GET', '/nudges')).toHaveLength(0);
    expect(calls(server, 'GET', '/nudges/pending')).toHaveLength(0);
    expect('nudges' in seen[0]).toBe(false);
  });
});

describe('<App> projects (a server from 8a on)', () => {
  const CAN = { undo: true, reset: true, take: true, focus: true, nudges: true, brief: true, projects: true };
  const withProjects = (over = {}) => {
    const data = sampleData();
    data.projects = [projectRow({ id: 'p1', name: 'Launch' }), projectRow({ id: 'p2', name: 'Garden', status: 'paused', next_task: null })];
    data.today = { ...todayInfo(Date.now()), can: CAN, session: null, session_ended: null, projects: { active: 1, limit: 3 }, ...over };
    return data;
  };

  it('the sidebar\'s heading and rows open the Projects tab, its + a new project there; no new item in the bottom bar', async () => {
    const older = withProjects();
    older.today.can = { ...CAN, projects: undefined };
    installFakeServer({ data: older });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    const before = document.querySelectorAll('.bottom-nav button').length;
    cleanup();
    installFakeServer({ data: withProjects() });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    expect(document.querySelectorAll('.bottom-nav button')).toHaveLength(before);
    await userEvent.click(sidebar().getByRole('button', { name: /Garden/ }));
    expect(screen.getByRole('tab', { name: 'Projects' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('region', { name: 'Paused' })).toBeInTheDocument();
    expect(screen.getByText('1 active · limit 3')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Tasks' }));
    expect(screen.getByText(/^Up next/)).toBeInTheDocument();
    await userEvent.click(sidebar().getByRole('button', { name: 'Projects' }));
    expect(screen.getByRole('tab', { name: 'Projects' })).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(screen.getByRole('tab', { name: 'Tasks' }));
    await userEvent.click(sidebar().getByTitle('New project'));
    expect(screen.getByLabelText('Name')).toHaveFocus();
    expect(dialog('New project')).toBeNull();
    // The tab's own buttons: + Project opens the same field; a project's name opens its form.
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: '+ Project' }));
    expect(screen.getByLabelText('Name')).toBeInTheDocument();
    await userEvent.click(screen.getByText('Launch', { selector: '.project-name' }));
    expect(dialog('Edit project')).toBeInTheDocument();
  });

  it('Start on a project starts a session on its next task and opens Today; a refusal is said', async () => {
    const data = withProjects();
    let refuse = true;
    const server = installFakeServer({ data, routes: { 'POST /focus/start': () => (refuse ? fail(409, 'That task is closed')() : { session: { id: 's1', task_id: 't1', title: 'Write report', state: 'running', active_minutes: 0, until: Date.now() + 3600e3, step_minutes: 30 }, ended: null, schedule: { blocks: [], health: {} }, journal: null, resume: null }) } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(sidebar().getByRole('button', { name: 'Projects' }));
    await userEvent.click(screen.getByRole('button', { name: 'Start Write report' }));
    expect(await screen.findByText("Couldn't start it: That task is closed")).toBeInTheDocument();
    refuse = false;
    await userEvent.click(screen.getByRole('button', { name: 'Start Write report' }));
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    expect(calls(server, 'POST', '/focus/start').map((c) => c.body)).toEqual([{ task_id: 't1' }, { task_id: 't1' }]);
  });

  it('Note on a project opens its form at the note field; an idea kept from the inbox opens there too', async () => {
    const data = withProjects();
    data.projects[0] = { ...data.projects[0], note: 'Why: spring.', done_when: 'Live' };
    data.inbox = {
      captures: [{ id: 'c1', text: 'a boat', source: 'app', status: 'processed', attempts: 1, last_error: null, created_at: Date.now(), processed_at: Date.now(),
        items: [{ id: 'i1', position: 0, kind: 'idea', title: 'Launch', detail: '', fields: { inferred: [] }, status: 'applied', entity: { type: 'project', id: 'p1', exists: true } }] }],
      counts: { pending: 0, open_items: 0 },
    };
    installFakeServer({ data, routes: { 'GET /checkpoints': { checkpoints: [] } } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(sidebar().getByRole('button', { name: 'Projects' }));
    await userEvent.click(within(screen.getByText('Launch', { selector: '.project-name' }).closest('.project-item')).getByText('More'));
    await userEvent.click(screen.getByRole('button', { name: 'Note' }));
    expect(dialog('Edit project')).toBeInTheDocument();
    expect(screen.getByLabelText('Leave a note')).toHaveFocus();
    expect(screen.getByLabelText('Done when (optional)')).toHaveValue('Live');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(sidebar().getByRole('button', { name: /Inbox/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(dialog('Edit project')).toBeInTheDocument();
    expect(screen.getByLabelText('Note')).toHaveValue('Why: spring.');
  });

  it('the phone\'s note that could not be sent opens Today with the field holding its words, on that session (review M3)', async () => {
    const server = installFakeServer({ data: withProjects(), routes: { 'POST /checkpoints': (req) => ({ id: 'c2', ...req.body, journal: { id: 'j1', summary: 'Note kept', undoable: true } }) } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'checkpoint', session_id: 's4', text: 'Left at the parser.', note_id: 'phone-note-0001' } })); });
    const field = await screen.findByLabelText('Where did you leave it? (optional)');
    await waitFor(() => expect(field).toHaveFocus());
    expect(field).toHaveValue('Left at the parser.');
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    await waitFor(() => expect(server.calls.filter((c) => c.path === '/checkpoints' && c.method === 'POST').map((c) => c.body)).toEqual([{ id: 'phone-note-0001', text: 'Left at the parser.', session_id: 's4', source: 'typed' }]));
  });

  it('?do=checkpoint opens Today with the note field focused when a session ended lately, else the Projects tab', async () => {
    const ended = { id: 's9', task_id: 't1', title: 'Write report', state: 'ended', ended_how: 'lapsed', ended_at: Date.now() - 5 * MIN, active_minutes: 50, noted: false };
    window.history.replaceState(null, '', '/?do=checkpoint');
    installFakeServer({ data: withProjects({ session_ended: ended }) });
    render(<App />);
    const field = await screen.findByLabelText('Where did you leave “Write report”? (optional)');
    await waitFor(() => expect(field).toHaveFocus());
    expect(window.location.search).toBe('');
    cleanup();
    window.history.replaceState(null, '', '/?do=checkpoint');
    installFakeServer({ data: withProjects() });
    render(<App />);
    expect(await screen.findByRole('tab', { name: 'Projects' })).toHaveAttribute('aria-selected', 'true');
    cleanup();
    // An older server: the link opens Flow as it would open anyway.
    window.history.replaceState(null, '', '/?do=checkpoint');
    const older = withProjects();
    older.today.can = { ...CAN, projects: undefined };
    installFakeServer({ data: older });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    expect(screen.queryByRole('tab')).toBeNull();
    expect(window.location.search).toBe('');
  });

  it('a host asks for the note field ({ modal: "checkpoint" }, the phone\'s Note with no words): as ?do=checkpoint does', async () => {
    installFakeServer({ data: withProjects() });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'checkpoint' } })); });
    expect(await screen.findByRole('tab', { name: 'Projects' })).toHaveAttribute('aria-selected', 'true');
  });

  it('a server without can.projects: no tab, the sidebar as before', async () => {
    const data = sampleData();
    data.today = { ...todayInfo(Date.now()), can: { ...CAN, projects: undefined }, session: null, session_ended: null };
    installFakeServer({ data });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(sidebar().getByRole('button', { name: /Launch/ }));
    expect(dialog('Edit project')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(sidebar().queryByRole('button', { name: 'Projects' })).toBeNull();
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    expect(screen.queryByRole('tab')).toBeNull();
    await userEvent.click(sidebar().getByTitle('New project'));
    expect(dialog('New project')).toBeInTheDocument();
  });
});

describe('<App> waiting (a server from 8b on, can.waiting)', () => {
  const CAN = { undo: true, reset: true, take: true, focus: true, nudges: true, brief: true, projects: true, projects_dated: true };
  const open = async (can) => {
    const data = sampleData();
    data.projects = [projectRow({ id: 'p1', name: 'Launch' })];
    data.today = { ...todayInfo(Date.now()), can, session: null, session_ended: null, projects: { active: 1, limit: 3 } };
    installFakeServer({ data });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    await userEvent.click(screen.getByText('Write report'));
  };

  it('the task form has the three fields only on a server that says it can', async () => {
    await open({ ...CAN, waiting: true });
    await userEvent.click(screen.getByText('More'));
    expect(screen.getByLabelText('Waiting on')).toBeInTheDocument();
    expect([...screen.getByLabelText('After').options].map((o) => o.textContent)).toEqual(['–', 'Mow the lawn']);
    cleanup();
    await open(CAN);
    await userEvent.click(screen.getByText('More'));
    expect(screen.queryByLabelText('Waiting on')).toBeNull();
  });
});

describe('<App> "Am I forgetting anything?" (a server from 8b on, can.loops)', () => {
  const CAN = { undo: true, reset: true, take: true, focus: true, nudges: true, brief: true, projects: true, waiting: true, loops: true };
  const withLoops = (can = CAN) => {
    const data = sampleData();
    data.projects = [projectRow({ id: 'p1', name: 'Launch' })];
    data.today = { ...todayInfo(Date.now()), can, session: null, session_ended: null, projects: { active: 1, limit: 3 } };
    return data;
  };
  const LOOPS = { at: 0, complete: true, unknowns: [], homes: {}, said: 'Nothing I know of is open. 1 task is planned.', groups: [{ kind: 'unplaced', count: 1, items: [{ task_id: 't2', title: 'Mow the lawn' }] }, { kind: 'projects', count: 1, items: [{ project_id: 'p1', name: 'Launch', mark: 'no_next', said: 'No next step.' }] }] };

  it('?do=loops opens Today with the answer read; an item opens its task\'s form and its project\'s', async () => {
    window.history.replaceState(null, '', '/?do=loops');
    const server = installFakeServer({ data: withLoops(), routes: { 'GET /open-loops': LOOPS } });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: '“Mow the lawn”' }));
    expect(dialog('Edit task')).toBeInTheDocument();
    expect(window.location.search).toBe('');
    expect(server.calls.filter((c) => c.path === '/open-loops')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: '“Launch”: No next step.' }));
    expect(dialog('Edit project')).toBeInTheDocument();
  });

  it('review M6: after ?do=loops, to the calendar and back to Today: the answer was read once', async () => {
    window.history.replaceState(null, '', '/?do=loops');
    const server = installFakeServer({ data: withLoops(), routes: { 'GET /open-loops': LOOPS } });
    render(<App />);
    expect(await screen.findByRole('button', { name: '“Mow the lawn”' })).toBeInTheDocument();
    await userEvent.click(sidebar().getByRole('button', { name: /Calendar/ }));
    await userEvent.click(sidebar().getByRole('button', { name: /Today/ }));
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await act(() => server.idle());
    expect(server.calls.filter((c) => c.path === '/open-loops')).toHaveLength(1);
  });

  it('review M6: ?do=loops when the first Today fails and a later load brings it: the answer is still read', async () => {
    window.history.replaceState(null, '', '/?do=loops');
    const data = withLoops();
    let todays = 0;
    const server = installFakeServer({ data, routes: { 'GET /open-loops': LOOPS, 'GET /today': () => (++todays === 1 ? fail(500, 'busy')() : data.today) } });
    render(<App />);
    // The settings and the rest load; Today does not, so nothing yet says whether loops can be read.
    await waitFor(() => expect(todays).toBe(1));
    await act(() => server.idle());
    data.revision = 2;
    setVisibility('visible');
    expect(await screen.findByRole('button', { name: '“Mow the lawn”' })).toBeInTheDocument();
    expect(server.calls.filter((c) => c.path === '/open-loops')).toHaveLength(1);
  });

  it('a server without can.loops: ?do=loops opens Flow as it would, and no link, nothing read', async () => {
    window.history.replaceState(null, '', '/?do=loops');
    const server = installFakeServer({ data: withLoops({ ...CAN, loops: undefined }), routes: { 'GET /open-loops': LOOPS } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    expect(screen.queryByRole('button', { name: 'Am I forgetting anything?' })).toBeNull();
    expect(server.calls.some((c) => c.path === '/open-loops')).toBe(false);
    expect(window.location.search).toBe('');
  });
});

describe('<App> the dialog asks the rule first (a server from 9a on, can.assistant)', () => {
  const CAN = { undo: true, reset: true, take: true, focus: true, nudges: true, brief: true, projects: true, waiting: true, loops: true, assistant: true, memory: true };
  const withCan = (can = CAN) => {
    const data = sampleData();
    data.today = { ...todayInfo(Date.now()), can, session: null, session_ended: null, projects: { active: 1, limit: 3 } };
    return data;
  };
  const DEFERRED = {
    ok: true, spoken: '‘Write report’ will not be planned before Friday. Say ‘undo that’ to go back.', capture: { id: 'c9', status: 'processed', duplicate: false }, follow_up: null,
    results: [{ type: 'answer', action: 'updated', topic: 'task_defer', items: [], data: { task_id: 't1', journal: { id: 'j1', summary: '‘Write report’ not before Friday', undoable: true } } }],
  };
  const typeInDialog = async (words) => {
    await userEvent.click((await screen.findAllByRole('button', { name: /Voice add/ }))[0]);
    await userEvent.type(screen.getByPlaceholderText(/type it here/), words);
    await userEvent.click(screen.getByRole('button', { name: /create with ai/i }));
  };

  it('a sentence the rule carries out is answered in the dialog, and the lists are loaded again', async () => {
    const server = installFakeServer({ data: withCan(), routes: { 'POST /say': DEFERRED } });
    render(<App />);
    await typeInDialog('move that to Friday');
    expect(await screen.findByText(/will not be planned before Friday/)).toBeInTheDocument();
    expect(server.calls.find((c) => c.path === '/say').body).toEqual({ text: 'move that to Friday', source: 'app', only: 'command' });
    await waitFor(() => expect(server.calls.filter((c) => c.path === '/tasks')).toHaveLength(2));
  });

  it('a task the model drafted with a new project asks at the limit from the form; Settings reads what the model is sent', async () => {
    const NOT_COMMAND = { ok: true, not_command: true, capture: null, results: [], spoken: '' };
    let asked = false;
    const server = installFakeServer({ data: withCan(), routes: {
      'POST /say': NOT_COMMAND,
      'POST /ai/assist': { type: 'task', draft: { title: 'Sprint review', project_id: null, new_project: 'Q3 Sprint' } },
      'POST /tasks': () => (asked ? { task: { id: 'new' } } : (asked = true, overLimit())),
      'GET /ai/sent': { prompts: [{ id: 'sort', said: 'When Flow sorts a thought, the model is sent the thought.', holds: [] }], never: [], address_local: true },
    } });
    render(<App />);
    await typeInDialog('sprint review for the q3 sprint');
    await userEvent.click(await screen.findByRole('button', { name: 'Add & schedule' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Keep “Q3 Sprint” as an idea' }));
    expect(await screen.findByText('“Sprint review” is saved under “Q3 Sprint”, an idea for now, so it is not planned.')).toBeInTheDocument();
    expect(server.calls.filter((c) => c.path === '/tasks' && c.method === 'POST').map((c) => c.body.as_idea)).toEqual([undefined, true]);
    await userEvent.click(screen.getAllByRole('button', { name: /Settings|Setup/ })[0]);
    expect(await screen.findByText('When Flow sorts a thought, the model is sent the thought.')).toBeInTheDocument();
  });

  it('a server without can.assistant: the dialog goes to the model and never to /say', async () => {
    const server = installFakeServer({ data: withCan({ ...CAN, assistant: undefined }), routes: { 'POST /say': DEFERRED, 'POST /ai/assist': { type: 'answer', answer: 'Later.', spoken: 'Later.' } } });
    render(<App />);
    await typeInDialog('move that to Friday');
    expect(await screen.findByText('Later.')).toBeInTheDocument();
    expect(server.calls.some((c) => c.path === '/say')).toBe(false);
  });
});

describe('<App> Remembered (a server from 9a on, can.memory)', () => {
  const CAN = { undo: true, reset: true, take: true, focus: true, nudges: true, brief: true, projects: true, waiting: true, loops: true, assistant: true, memory: true };
  const withCan = (can = CAN) => {
    const data = sampleData();
    data.projects = [projectRow({ id: 'p1', name: 'Launch' })];
    data.today = { ...todayInfo(Date.now()), can, session: null, session_ended: null, projects: { active: 1, limit: 3 } };
    return data;
  };
  const AT = new Date(2026, 11, 3, 10, 0).getTime();
  const MEMORIES = { memories: [{ id: 'm1', kind: 'note', text: 'The stopcock is under the sink.', project_id: 'p1', source: 'said', created_at: AT, updated_at: AT }], count: 1 };

  it('?do=remember opens the inbox on Remembered with the field to remember focused', async () => {
    window.history.replaceState(null, '', '/?do=remember');
    installFakeServer({ data: withCan(), routes: { 'GET /memories': MEMORIES } });
    render(<App />);
    expect(await screen.findByText('The stopcock is under the sink.')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Remembered' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('textbox', { name: 'Remember' })).toHaveFocus();
    // Filed under a project the page knows: its name.
    expect(screen.getByText('Launch', { selector: '.memory-project' })).toBeInTheDocument();
    expect(window.location.search).toBe('');
  });

  it('a delete taken back by the undo line is read again in the list', async () => {
    let rows = MEMORIES.memories;
    const server = installFakeServer({ data: withCan(), routes: {
      'GET /memories': () => ({ memories: rows, count: rows.length }),
      'DELETE /memories/m1': () => { const gone = rows; rows = []; return { ok: true, journal: { id: 'j1', summary: 'A remembered note deleted', undoable: true }, gone }; },
      'POST /journal/j1/undo': () => { rows = MEMORIES.memories; return { journal: { id: 'j2' }, undone: [], notes: [], schedule: null }; },
    } });
    render(<App />);
    await userEvent.click((await screen.findAllByRole('button', { name: /Inbox/ }))[0]);
    await userEvent.click(screen.getByRole('tab', { name: 'Remembered' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('The stopcock is under the sink.')).toBeNull());
    await userEvent.click(within(await undoLine()).getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('The stopcock is under the sink.')).toBeInTheDocument();
    expect(server.calls.filter((c) => c.path === '/journal/j1/undo')).toHaveLength(1);
  });

  it('shared text offers Remember this, and a project\'s form lists what is remembered under it', async () => {
    window.history.replaceState(null, '', '/?text=the%20tide%20tables');
    installFakeServer({ data: withCan(), routes: { 'GET /memories': MEMORIES, 'GET /checkpoints': { checkpoints: [] } } });
    render(<App />);
    expect(await screen.findByRole('button', { name: 'Remember this' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await userEvent.click(screen.getAllByRole('button', { name: /Launch/ })[0]);
    await waitFor(() => expect(document.querySelector('.project-name')).not.toBeNull());
    await userEvent.click(document.querySelector('.project-name'));
    expect(await screen.findByRole('heading', { name: 'Remembered' })).toBeInTheDocument();
  });

  it('a request to remember while running (the phone\'s shortcut) opens the tab too', async () => {
    installFakeServer({ data: withCan(), routes: { 'GET /memories': MEMORIES } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'remember' } })); });
    expect(await screen.findByText('The stopcock is under the sink.')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Remember' })).toHaveFocus();
  });

  it('an older server: ?do=remember opens the dialog as voice does; no tab, no Remember this, nothing read', async () => {
    window.history.replaceState(null, '', '/?do=remember');
    const server = installFakeServer({ data: withCan({ ...CAN, memory: undefined }), routes: { 'GET /memories': MEMORIES } });
    render(<App />);
    expect(await screen.findByText('Ask Flow AI')).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/type it here/)).toHaveValue('');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('tab')).toBeNull();
    await userEvent.click(screen.getAllByRole('button', { name: /Inbox/ })[0]);
    expect(screen.queryByRole('tab', { name: 'Remembered' })).toBeNull();
    expect(server.calls.some((c) => c.path === '/memories')).toBe(false);
    expect(window.location.search).toBe('');
  });
});

describe('<App> at home and a tired day on Today (a server from Phase 10 on, can.upkeep, can.energy)', () => {
  const CAN = { undo: true, reset: true, take: true, focus: true, nudges: true, brief: true, projects: true, waiting: true, loops: true, assistant: true, memory: true, upkeep: true, energy: true };
  const withCan = (can = CAN, over = {}) => {
    const data = sampleData();
    data.projects = [projectRow({ id: 'p1', name: 'Launch' })];
    data.today = { ...todayInfo(Date.now()), can, session: null, session_ended: null, projects: { active: 1, limit: 3 }, upkeep: upkeepToday(), energy: { low: false, since: null, until: null }, ...over };
    return data;
  };

  it('the line and its ticks; a tick reads Today again, and Undo puts the line back', async () => {
    const data = withCan();
    const after = upkeepToday({ session: [{ id: 'u2', name: 'Dishes', minutes: 5 }], session_minutes: 5, done_minutes: 5, done_today: [{ id: 'u1', name: 'Trash', minutes: 5 }] });
    const server = installFakeServer({ data, routes: {
      'POST /upkeep/u1/done': () => { data.today = { ...data.today, upkeep: after }; return { item: { id: 'u1' }, today: after, journal: { id: 'j1', summary: '‘Trash’ done', undoable: true } }; },
      'POST /journal/j1/undo': () => { data.today = { ...data.today, upkeep: upkeepToday() }; return { journal: { id: 'j2' }, undone: [], notes: [], schedule: null }; },
    } });
    render(<App />);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Trash · 5 min' }));
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'Trash · 5 min' })).toBeNull());
    await userEvent.click(within(await undoLine()).getByRole('button', { name: 'Undo' }));
    expect(await screen.findByRole('checkbox', { name: 'Trash · 5 min' })).toBeInTheDocument();
    expect(server.calls.filter((c) => c.path === '/journal/j1/undo')).toHaveLength(1);
  });

  it('Something easier, then Back to normal, each read Today again', async () => {
    const data = withCan();
    const server = installFakeServer({ data, routes: {
      'POST /day/energy': (req) => {
        const energy = req.body.level === 'low' ? { low: true, since: Date.now(), until: Date.now() + 3600e3 } : { low: false, since: null, until: null };
        data.today = { ...data.today, energy };
        return { energy, journal: { id: 'j3', summary: req.body.level === 'low' ? 'Taking it easy today' : 'Back to normal', undoable: true } };
      },
    } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(screen.getByRole('button', { name: 'Something easier' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Back to normal' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Back to normal' })).toBeNull());
    expect(server.calls.filter((c) => c.path === '/day/energy').map((c) => c.body)).toEqual([{ level: 'low' }, { level: 'normal' }]);
  });

  it('an older server (no can.upkeep, no can.energy): no line, no tired button, no request to the new routes', async () => {
    const server = installFakeServer({ data: withCan({ ...CAN, upkeep: undefined, energy: undefined }, { energy: { low: true, since: Date.now(), until: Date.now() + 3600e3 } }) });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    expect(screen.queryByText(/At home/)).toBeNull();
    expect(screen.queryByText('Taking it easy today')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Something easier' })).toBeNull();
    expect(server.calls.some((c) => c.path.startsWith('/upkeep') || c.path.startsWith('/day/energy'))).toBe(false);
  });

  it('Tasks has a Home tab; a change there reads Today again, and an undo reads the list again', async () => {
    const data = withCan(CAN, { upkeep: null });
    let items = [upkeepItem()];
    const server = installFakeServer({ data, routes: {
      'GET /upkeep': () => upkeepList(items),
      'DELETE /upkeep/u1': () => { items = []; return { ok: true, journal: { id: 'j5', summary: '‘Kitchen’ removed', undoable: true } }; },
      'POST /journal/j5/undo': () => { items = [upkeepItem()]; return { journal: { id: 'j6' }, undone: [], notes: [], schedule: null }; },
    } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    // Nothing about home on Today until an item exists.
    expect(screen.queryByText(/At home/)).toBeNull();
    await userEvent.click(screen.getAllByRole('button', { name: /tasks/i })[0]);
    await userEvent.click(screen.getByRole('tab', { name: 'Home' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Kitchen' }));
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    const todayReads = server.calls.filter((c) => c.path === '/today').length;
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(await screen.findByRole('button', { name: 'Add these' })).toBeInTheDocument();
    await waitFor(() => expect(server.calls.filter((c) => c.path === '/today').length).toBeGreaterThan(todayReads));
    await userEvent.click(within(await undoLine()).getByRole('button', { name: 'Undo' }));
    expect(await screen.findByRole('button', { name: 'Kitchen' })).toBeInTheDocument();
  });

  it('an older server: no Home tab and nothing read from /upkeep', async () => {
    const server = installFakeServer({ data: withCan({ ...CAN, upkeep: undefined, energy: undefined }) });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(screen.getAllByRole('button', { name: /tasks/i })[0]);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Tasks', 'Projects']);
    expect(server.calls.some((c) => c.path.startsWith('/upkeep'))).toBe(false);
  });
});

describe('<App> the last seven days (Phase 11, can.week)', () => {
  const CAN = { undo: true, reset: true, take: true, focus: true, nudges: true, brief: true, projects: true, waiting: true, loops: true, assistant: true, memory: true, upkeep: true, energy: true, learning: true, week: true };
  const withCan = (can = CAN) => {
    const data = sampleData();
    data.projects = [projectRow({ id: 'p1', name: 'Launch' })];
    data.today = { ...todayInfo(Date.now()), can, session: null, session_ended: null, projects: { active: 1, limit: 3 } };
    return data;
  };
  const briefing = (req) => (new URL(req.url).searchParams.get('kind') === 'week'
    ? weekReply(Date.now(), { suggestion: { term: 'suggest_finish', project_id: 'p1', said: 'Time went into ‘Launch’ and nothing in it was finished in two weeks. You could pick one task to finish.' } })
    : { kind: 'morning', lines: [], spoken: 'Work from 9 AM to 5 PM.' });
  const weekReads = (server) => server.calls.filter((c) => c.path === '/briefing' && new URL(c.url).searchParams.get('kind') === 'week');

  it('?do=week opens Today with the week read, takes it off the address, and its suggestion opens the project', async () => {
    window.history.replaceState(null, '', '/?do=week');
    const server = installFakeServer({ data: withCan(), routes: { 'GET /briefing': briefing } });
    render(<App />);
    expect(await screen.findByText('At home: 2 things done.')).toBeInTheDocument();
    expect(window.location.search).toBe('');
    expect(weekReads(server)).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: /^Time went into ‘Launch’/ }));
    expect(dialog('Edit project')).toBeInTheDocument();
  });

  it('the phone asks for it while Flow is open (flow:open, week): Today with the week read', async () => {
    const server = installFakeServer({ data: withCan(), routes: { 'GET /briefing': briefing } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'week' } })); });
    expect(await screen.findByText('At home: 2 things done.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Today' })).toBeInTheDocument();
    expect(weekReads(server)).toHaveLength(1);
  });

  it('review M6: after ?do=week, to the calendar and back to Today: the week was read once', async () => {
    window.history.replaceState(null, '', '/?do=week');
    const server = installFakeServer({ data: withCan(), routes: { 'GET /briefing': briefing } });
    render(<App />);
    expect(await screen.findByText('At home: 2 things done.')).toBeInTheDocument();
    await userEvent.click(sidebar().getByRole('button', { name: /Calendar/ }));
    await userEvent.click(sidebar().getByRole('button', { name: /Today/ }));
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await act(() => server.idle());
    expect(weekReads(server)).toHaveLength(1);
    expect(screen.queryByText('At home: 2 things done.')).toBeNull();
  });

  it('review M6: ?do=week when the first Today fails and a later load brings it: the week is still read', async () => {
    window.history.replaceState(null, '', '/?do=week');
    const data = withCan();
    let todays = 0;
    const server = installFakeServer({ data, routes: { 'GET /briefing': briefing, 'GET /today': () => (++todays === 1 ? fail(500, 'busy')() : data.today) } });
    render(<App />);
    // The settings and the rest load; Today does not, so nothing yet says whether the week can be read.
    await waitFor(() => expect(todays).toBe(1));
    await act(() => server.idle());
    data.revision = 2;
    setVisibility('visible');
    expect(await screen.findByText('At home: 2 things done.')).toBeInTheDocument();
    expect(weekReads(server)).toHaveLength(1);
  });

  it('offline, ?do=week opens Today as it was last read and asks for nothing', async () => {
    window.history.replaceState(null, '', '/?do=week');
    localStorage.setItem('flow_snapshot', JSON.stringify({ ...withCan(), saved_at: Date.now() - 5 * 60 * 1000 }));
    const server = installFakeServer({ routes: { 'GET /auth': () => { throw new TypeError('Failed to fetch'); }, 'GET /briefing': briefing } });
    render(<App />);
    expect(await screen.findByText(/Offline — showing your plan from 5m ago/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Today' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'The last seven days' })).toBeNull();
    expect(server.calls.some((c) => c.path === '/briefing')).toBe(false);
    expect(window.location.search).toBe('');
  });

  it('an older server (no can.week): ?do=week opens Flow as it would, with no link and nothing read', async () => {
    window.history.replaceState(null, '', '/?do=week');
    const server = installFakeServer({ data: withCan({ ...CAN, learning: undefined, week: undefined }), routes: { 'GET /briefing': briefing } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    expect(window.location.search).toBe('');
    await userEvent.click(screen.getByRole('button', { name: /in brief|in review/ }));
    expect(await screen.findByText(/Work from 9 AM to 5 PM\.|Done today/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'The last seven days' })).toBeNull();
    expect(weekReads(server)).toHaveLength(0);
    expect(server.calls.some((c) => c.path.startsWith('/learning'))).toBe(false);
  });
});

describe('<App> the way there (Phase 12a, can.places)', () => {
  const DENTAL = 'Greenway Dental, 4 Mill Lane, Anytown';
  const withPlaces = (can = { undo: true, reset: true, take: true, learning: true, week: true, places: true }) => {
    const data = sampleData();
    const now = Date.now();
    data.events = [{ id: 'e1', title: 'Dentist', start_ts: now + 3 * 60 * 60 * 1000, end_ts: now + 4 * 60 * 60 * 1000, color: '#0984e3', source_id: 's1', version: 2,
      travel_before_minutes: 0, travel_after_minutes: 0, travel_set: 0, location: DENTAL, way: { before_minutes: 0, after_minutes: 0, from: null, label: null, known: false } }];
    const today = todayInfo(now);
    data.today = { ...today, can, next_commitment: { ...today.next_commitment, leave_at: today.next_commitment.start_ts, location: DENTAL, way: { minutes: 0, from: null, label: null }, way_unknown: true } };
    return data;
  };

  it('Add the way there opens the event\'s travel, where it is said, and a number typed is stated', async () => {
    const data = withPlaces();
    const server = installFakeServer({ data, routes: { 'PATCH /events/e1': { event: data.events[0] } } });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Add the way there' }));
    expect(dialog('Dentist').closest('.modal')).toHaveTextContent(DENTAL);
    await userEvent.type(screen.getByLabelText('Travel before (minutes)'), '40');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.calls.find((c) => c.method === 'PATCH')?.body).toEqual({ travel_before_minutes: 40, travel_after_minutes: 0, travel_set: true, version: 2 }));
  });

  it('an event no longer in the lists opens nothing', async () => {
    const data = withPlaces();
    data.events = [];
    installFakeServer({ data });
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Add the way there' }));
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('an older server (no can.places): no link, and the event form is as it was', async () => {
    installFakeServer({ data: withPlaces({ undo: true, reset: true, take: true, learning: true, week: true }) });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    expect(screen.queryByRole('button', { name: 'Add the way there' })).toBeNull();
  });
});

describe('<App> Settings → Ways there (Phase 12a, can.places)', () => {
  it('a server that remembers places has the section; an older one has none and is not asked', async () => {
    const data = sampleData();
    data.today = { ...todayInfo(Date.now()), can: { undo: true, places: true } };
    const server = installFakeServer({ data, routes: { 'GET /places': { enabled: true, places: [] } } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(sidebar().getByRole('button', { name: /Settings/ }));
    expect(await screen.findByRole('heading', { name: 'Ways there' })).toBeInTheDocument();
    cleanup();
    data.today = { ...todayInfo(Date.now()), can: { undo: true } };
    const older = installFakeServer({ data });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(sidebar().getByRole('button', { name: /Settings/ }));
    await screen.findByRole('heading', { name: 'Settings' });
    await act(() => older.idle());
    expect(screen.queryByRole('heading', { name: 'Ways there' })).toBeNull();
    expect(older.calls.some((c) => c.path === '/places')).toBe(false);
    expect(server.calls.some((c) => c.path === '/places')).toBe(true);
  });
});

describe('<App> a day two signals started (Phase 12b, can.signals)', () => {
  // A fixed morning (Monday 09:00, local): the start two hours before is the same date, after the rollover.
  beforeEach(() => vi.useFakeTimers({ now: new Date(2030, 0, 7, 9, 0).getTime(), shouldAdvanceTime: true }));
  const SIGNALS_CAN = { undo: true, reset: true, places: true, signals: true };
  /** A server from 12b on whose today was started two hours ago by two devices; `undo` the journal id while it can be undone. */
  const sensorStarted = ({ can = SIGNALS_CAN, undo = 'j7' } = {}) => {
    const data = sampleData();
    const at = Date.now() - 2 * 60 * MIN;
    data.today = { ...todayInfo(Date.now()), can };
    data.day = dayInfo(Date.now(), { shape: { on: true }, days: (d, i) => (i === 0 ? { ...d, started_at: at, start_source: 'signals', ...(undo ? { start_undo: undo } : {}) } : d) });
    return { data, at };
  };
  const line = (at) => screen.findByText(`Day started at ${fmtTime(at)}, from two signals`);
  /** The day as the server has it once its start is undone: not started, no undo. */
  const notStarted = (data) => { data.day = dayInfo(Date.now(), { shape: { on: true } }); };

  it('Today says so once, with Undo and no button; Undo takes the start back and the button is back', async () => {
    const { data, at } = sensorStarted();
    const server = installFakeServer({ data, routes: { 'POST /journal/j7/undo': () => { notStarted(data); return { ok: true }; } } });
    render(<App />);
    // The sentence is the live region; Undo sits beside it on the line.
    const said = (await line(at)).closest('.today-started');
    expect(within(said).getByRole('status')).toHaveTextContent(/from two signals$/);
    expect(screen.getAllByText(/from two signals/)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull();
    await userEvent.click(within(said).getByRole('button', { name: 'Undo' }));
    expect(await screen.findByRole('button', { name: 'Start my day' })).toBeInTheDocument();
    expect(screen.queryByText(/from two signals/)).toBeNull();
    expect(calls(server, 'POST', '/journal/j7/undo')).toHaveLength(1);
    expect(calls(server, 'POST', '/day/start')).toHaveLength(0);
  });

  it('launched to start the day on a sensor-started day, the day is started as the owner\'s and the line goes', async () => {
    window.history.replaceState(null, '', '/?action=start-day');
    setPlatform({ launch: 'start-day' });
    const { data } = sensorStarted();
    const server = installFakeServer({ data, routes: { 'POST /day/start': () => {
      const day = { ...data.day.days[0], started_at: Date.now(), start_source: 'button' };
      delete day.start_undo;
      data.day = { ...data.day, days: [day, ...data.day.days.slice(1)] };
      return { ok: true, already_started: false, replaced: true, day, schedule: data.schedule };
    } } });
    render(<App />);
    expect(await screen.findByText('Good morning — today is planned from now')).toBeInTheDocument();
    expect(calls(server, 'POST', '/day/start').map((c) => c.body)).toEqual([{ source: 'button' }]);
    await waitFor(() => expect(screen.queryByText(/from two signals/)).toBeNull());
    expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull();
    expect(window.location.search).toBe('');
    // Asked again once the owner's start is in: nothing.
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'start-day' } })); });
    await act(() => server.idle());
    expect(calls(server, 'POST', '/day/start')).toHaveLength(1);
  });

  it('Settings reads what Flow knows on a server that has signals', async () => {
    const { data } = sensorStarted();
    installFakeServer({ data, routes: { 'GET /signals': signalsReply([readingRow()]), 'GET /tokens': [] } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    await userEvent.click(sidebar().getByRole('button', { name: /Settings/ }));
    expect(await screen.findByRole('group', { name: 'What Flow knows right now' })).toBeInTheDocument();
  });

  it('an older server: no list, no line, and no request to /api/signals', async () => {
    // A 12a server never says `signals`; even a day it calls so is not shown by this part.
    const { data } = sensorStarted({ can: { undo: true, reset: true, places: true } });
    const server = installFakeServer({ data, routes: { 'GET /tokens': [] } });
    render(<App />);
    await screen.findByRole('heading', { level: 1, name: 'Today' });
    expect(screen.queryByText(/from two signals/)).toBeNull();
    await userEvent.click(sidebar().getByRole('button', { name: /Settings/ }));
    await screen.findByRole('heading', { name: 'Home Assistant and other voice devices' });
    await act(() => server.idle());
    expect(screen.queryByRole('group', { name: 'What Flow knows right now' })).toBeNull();
    expect(server.calls.some((c) => c.path.startsWith('/signals'))).toBe(false);
  });
});
