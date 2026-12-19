import { describe, it, expect, vi } from 'vitest';
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { InboxPanel } from '../../src/components/Inbox.jsx';
import { installFakeServer, fail } from '../fakeServer.js';

const MIN = 60 * 1000;
const said = 'Clean the kitchen later, and maybe build a weather station someday. Also the dentist on Friday at 3.';

function item(id, kind, title, extra = {}) {
  return { id, position: 0, kind, title, detail: '', fields: { inferred: [] }, status: 'open', entity: null, ...extra };
}

function sampleInbox(now = Date.now()) {
  return {
    captures: [{
      id: 'c2', text: said, source: 'voice', status: 'processed', attempts: 1, last_error: null,
      created_at: now - 5 * MIN, processed_at: now - 5 * MIN,
      items: [
        item('i1', 'task', 'Clean the kitchen', { status: 'applied', entity: { type: 'task', id: 't9', exists: true } }),
        item('i2', 'idea', 'Build a weather station'),
        item('i3', 'event', 'Dentist', { fields: { start_ts: now + 60 * MIN, end_ts: now + 120 * MIN, inferred: ['end_ts'] } }),
        item('i4', 'note', 'Kitchen tiles are cracked', { status: 'dismissed' }),
      ],
    }],
    counts: { pending: 0, open_items: 2 },
  };
}

function waiting(extra = {}) {
  return {
    captures: [{
      id: 'c1', text: 'call the plumber', source: 'app', status: 'pending', attempts: 1,
      last_error: 'fetch failed', created_at: Date.now(), processed_at: null, items: [], ...extra,
    }],
    counts: { pending: 1, open_items: 0 },
  };
}

function setup({ inbox = sampleInbox(), routes = {} } = {}) {
  const server = installFakeServer({ routes });
  const props = { inbox, onClose: vi.fn(), refresh: vi.fn(async () => {}), notify: vi.fn(), onReviewEvent: vi.fn() };
  render(<InboxPanel {...props} />);
  return { server, props };
}

const row = (title) => screen.getByText(title).closest('.inbox-item');
const sent = (server, method, path) => server.calls.filter((c) => c.method === method && c.path === path);

describe('<InboxPanel>', () => {
  it('an empty inbox says so', () => {
    setup({ inbox: { captures: [], counts: { pending: 0, open_items: 0 } } });
    expect(screen.getByRole('heading', { level: 2, name: 'Inbox' })).toBeInTheDocument();
    expect(screen.getByText('Nothing here. Say or type anything and Flow will keep it.')).toBeInTheDocument();
  });

  it('a capture shows what was said and what it became', () => {
    setup();
    expect(screen.getByText(said)).toBeInTheDocument();
    expect(screen.getByText('5m ago')).toBeInTheDocument();
    const task = within(row('Clean the kitchen'));
    expect(task.getByText('Task')).toBeInTheDocument();
    expect(task.getByText('✓ Added to tasks')).toBeInTheDocument();
    expect(task.queryByRole('button')).toBeNull();
    const idea = within(row('Build a weather station'));
    expect(idea.getByText('Idea')).toBeInTheDocument();
    expect(idea.getByRole('button', { name: 'Make it a task' })).toBeInTheDocument();
    expect(idea.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
    expect(screen.queryByText('Waiting for the AI')).toBeNull();
  });

  it('a long capture is shortened, with the full text on hover', () => {
    const text = 'x'.repeat(200);
    setup({ inbox: waiting({ text, status: 'processed', items: [] }) });
    const heading = screen.getByTitle(text);
    expect(heading.textContent).toBe(`${'x'.repeat(140)}…`);
  });

  it('a guessed kind of activity is pointed out', () => {
    const inbox = sampleInbox();
    inbox.captures[0].items[1] = item('i2', 'idea', 'Build a weather station', { fields: { context: 'personal_computer', inferred: ['context'] } });
    setup({ inbox });
    expect(within(row('Build a weather station')).getByText('guessed: kind of activity')).toBeInTheDocument();
  });

  it('guessed fields are pointed out', () => {
    const inbox = sampleInbox();
    inbox.captures[0].items[1].fields = { priority: 'medium', duration_minutes: 30, min_chunk_minutes: 30, deadline_ts: null, inferred: ['duration_minutes', 'priority', 'min_chunk_minutes', 'deadline_ts'] };
    setup({ inbox });
    expect(within(row('Build a weather station')).getByText('guessed: duration, priority')).toBeInTheDocument();
    expect(within(row('Dentist')).getByText('guessed: end time')).toBeInTheDocument();
    expect(within(row('Clean the kitchen')).queryByText(/guessed/)).toBeNull();
  });

  it('an idea becomes a task with one tap', async () => {
    const { server, props } = setup({ routes: { 'POST /capture-items/i2/apply': { item: {}, task: {}, schedule: {} } } });
    await userEvent.click(within(row('Build a weather station')).getByRole('button', { name: 'Make it a task' }));
    expect(sent(server, 'POST', '/capture-items/i2/apply')).toHaveLength(1);
    expect(props.refresh).toHaveBeenCalledOnce();
    expect(props.notify).not.toHaveBeenCalled();
  });

  it('an item can be dismissed and restored', async () => {
    const { server, props } = setup({ routes: { 'PATCH /capture-items/i2': {}, 'PATCH /capture-items/i4': {} } });
    const dismissed = row('Kitchen tiles are cracked');
    expect(dismissed).toHaveClass('dismissed');
    expect(within(dismissed).queryByRole('button', { name: 'Make it a task' })).toBeNull();
    await userEvent.click(within(row('Build a weather station')).getByRole('button', { name: 'Dismiss' }));
    await userEvent.click(within(dismissed).getByRole('button', { name: 'Restore' }));
    expect(sent(server, 'PATCH', '/capture-items/i2')[0].body).toEqual({ status: 'dismissed' });
    expect(sent(server, 'PATCH', '/capture-items/i4')[0].body).toEqual({ status: 'open' });
    expect(props.refresh).toHaveBeenCalledTimes(2);
  });

  it('an event item opens the review form', async () => {
    const inbox = sampleInbox();
    const { props } = setup({ inbox });
    const event = within(row('Dentist'));
    expect(event.getByText('Event')).toBeInTheDocument();
    expect(event.queryByRole('button', { name: 'Make it a task' })).toBeNull();
    await userEvent.click(event.getByRole('button', { name: 'Review' }));
    expect(props.onReviewEvent).toHaveBeenCalledWith(inbox.captures[0].items[2]);
  });

  it('a linked event says where it went, or that it is gone', () => {
    const inbox = sampleInbox();
    const [, , dentist, note] = inbox.captures[0].items;
    Object.assign(dentist, { status: 'applied', entity: { type: 'event', id: 'e9', exists: true } });
    Object.assign(note, { kind: 'event', title: 'Gym', status: 'applied', entity: { type: 'event', id: 'e8', exists: false } });
    setup({ inbox });
    expect(within(row('Dentist')).getByText('✓ Added to the calendar')).toBeInTheDocument();
    expect(within(row('Gym')).getByText('Event was deleted')).toBeInTheDocument();
  });

  it('a capture still waiting for the AI can be retried or deleted', async () => {
    const { server, props } = setup({ inbox: waiting(), routes: { 'POST /captures/c1/retry': {}, 'DELETE /captures/c1': { ok: true } } });
    expect(screen.getByText('Waiting for the AI')).toBeInTheDocument();
    expect(screen.getByText('fetch failed')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Try now' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(sent(server, 'POST', '/captures/c1/retry')).toHaveLength(1);
    expect(sent(server, 'DELETE', '/captures/c1')).toHaveLength(1);
    expect(props.refresh).toHaveBeenCalledTimes(2);
  });

  it('a capture waiting without an error just says it is waiting', () => {
    setup({ inbox: waiting({ last_error: null }) });
    expect(screen.getByText('Waiting for the AI')).toBeInTheDocument();
    expect(screen.queryByText('fetch failed')).toBeNull();
  });

  it('a sorted capture can be deleted too', async () => {
    const { server } = setup({ routes: { 'DELETE /captures/c2': { ok: true } } });
    expect(screen.queryByRole('button', { name: 'Try now' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(sent(server, 'DELETE', '/captures/c2')).toHaveLength(1);
  });

  it('a deleted task is reported as such', () => {
    const inbox = sampleInbox();
    inbox.captures[0].items[0].entity.exists = false;
    setup({ inbox });
    expect(within(row('Clean the kitchen')).getByText('Task was deleted')).toBeInTheDocument();
    expect(screen.queryByText('✓ Added to tasks')).toBeNull();
  });

  it('a failed action is reported and the panel stays open', async () => {
    const { props } = setup({ routes: { 'POST /capture-items/i2/apply': fail(409, 'This item was already handled') } });
    await userEvent.click(within(row('Build a weather station')).getByRole('button', { name: 'Make it a task' }));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('This item was already handled'));
    expect(props.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 2, name: 'Inbox' })).toBeInTheDocument();
  });

  it('clicking outside closes the panel', async () => {
    const { props } = setup();
    fireEvent.mouseDown(document.querySelector('.inbox-panel'));
    expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(document.querySelector('.modal-backdrop'));
    expect(props.onClose).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(props.onClose).toHaveBeenCalledTimes(2);
  });
});

describe('<InboxPanel> captures the server refused', () => {
  const long = `${'call the plumber about the leak, '.repeat(300)}end`;
  // Made when a test shows it, at that test's clock (review: not when the file is collected).
  const unsent = () => [{ text: long, source: 'assist_fallback', key: 'k1', queued_at: Date.now() - 5 * MIN, error: 'Text is longer than 8000 characters' }];
  const show = (extra = {}) => {
    installFakeServer();
    const props = {
      inbox: { captures: [], counts: { pending: 0, open_items: 0 } }, onClose: vi.fn(), refresh: vi.fn(), notify: vi.fn(),
      onReviewEvent: vi.fn(), unsent: unsent(), onDiscardUnsent: vi.fn(), ...extra,
    };
    render(<InboxPanel {...props} />);
    return props;
  };

  it('are shown in full with the reason, to copy or discard', async () => {
    const writeText = vi.fn().mockResolvedValue();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const props = show();
    expect(screen.getByText(long)).toBeInTheDocument();
    expect(screen.getByText('Text is longer than 8000 characters')).toBeInTheDocument();
    expect(screen.queryByText(/Nothing here/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith(long);
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('Copied'));
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(props.onDiscardUnsent).toHaveBeenCalledWith('k1');
  });

  it('when copying is not possible it says how to keep the words', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    const props = show();
    await userEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('Could not copy. Select the text and copy it yourself.'));
  });
});

describe('<InboxPanel> captures still on this device', () => {
  // Made when a test shows it, at that test's clock (review: not when the file is collected).
  const queued = () => [
    { text: 'call the plumber', source: 'app', key: 'k1', queued_at: Date.now() - 5 * MIN },
    { text: 'renew the passport', source: 'voice', key: 'k2', queued_at: Date.now() - 2 * MIN },
  ];
  const show = (inbox = { captures: [], counts: { pending: 0, open_items: 0 } }) => {
    installFakeServer();
    render(<InboxPanel inbox={inbox} onClose={vi.fn()} refresh={vi.fn()} notify={vi.fn()} onReviewEvent={vi.fn()} waiting={queued()} />);
  };

  it('are listed with their count and what waiting means', () => {
    show();
    expect(screen.getByRole('heading', { name: 'Waiting on this device (2)' })).toBeInTheDocument();
    expect(screen.getByText('Not sent to your server yet. Flow sends them while it is open and can reach the server.')).toBeInTheDocument();
    expect(screen.getByText('call the plumber')).toBeInTheDocument();
    expect(screen.getByText('renew the passport')).toBeInTheDocument();
    expect(screen.getByText('5m ago')).toBeInTheDocument();
    expect(screen.queryByText(/Nothing here/)).toBeNull();
  });

  it('are shown above what the server already has', () => {
    show(sampleInbox());
    const heading = screen.getByRole('heading', { name: 'Waiting on this device (2)' });
    expect(heading.compareDocumentPosition(screen.getByText(said)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('nothing waiting shows no such section', () => {
    setup();
    expect(screen.queryByRole('heading', { name: /Waiting on this device/ })).toBeNull();
  });
});

describe('<InboxPanel> an idea kept as a project (a server from 8a on)', () => {
  const inboxWith = (items) => ({ captures: [{ id: 'c1', text: 'ideas', source: 'app', status: 'processed', attempts: 1, last_error: null, created_at: Date.now(), processed_at: Date.now(), items }], counts: { pending: 0, open_items: items.length } });
  const render8a = (inbox, routes = {}) => {
    const server = installFakeServer({ routes });
    const props = { inbox, onClose: vi.fn(), refresh: vi.fn(async () => {}), notify: vi.fn(), onReviewEvent: vi.fn(), canProjects: true, onOpenProject: vi.fn() };
    const utils = render(<InboxPanel {...props} />);
    return { server, props, ...utils };
  };

  it('an idea is kept as a project and the row says so, with a way to open it', async () => {
    const inbox = inboxWith([item('i1', 'idea', 'Weather station'), item('i2', 'note', 'Tiles'), item('i3', 'question', 'Which paint'), item('i4', 'task', 'Call Sam')]);
    const { server, props, rerender } = render8a(inbox, { 'POST /capture-items/i1/apply': { item: {}, project: { id: 'p9' }, journal: { id: 'j1', summary: '‘Weather station’ kept as a project idea', undoable: true } } });
    expect(within(row('Weather station')).getByRole('button', { name: 'Keep as project idea' })).toBeInTheDocument();
    expect(within(row('Tiles')).getByRole('button', { name: 'Keep as project idea' })).toBeInTheDocument();
    expect(within(row('Which paint')).getByRole('button', { name: 'Keep as project idea' })).toBeInTheDocument();
    expect(within(row('Call Sam')).queryByRole('button', { name: 'Keep as project idea' })).toBeNull();
    await userEvent.click(within(row('Weather station')).getByRole('button', { name: 'Keep as project idea' }));
    expect(sent(server, 'POST', '/capture-items/i1/apply').map((c) => c.body)).toEqual([{ as: 'project' }]);
    expect(props.refresh).toHaveBeenCalled();
    rerender(<InboxPanel {...props} inbox={inboxWith([item('i1', 'idea', 'Weather station', { status: 'applied', entity: { type: 'project', id: 'p9', exists: true } }), item('i2', 'idea', 'Gone', { status: 'applied', entity: { type: 'project', id: 'p8', exists: false } })])} />);
    expect(within(row('Weather station')).getByText('✓ Kept as a project idea')).toBeInTheDocument();
    await userEvent.click(within(row('Weather station')).getByRole('button', { name: 'Open' }));
    expect(props.onOpenProject).toHaveBeenCalledWith('p9');
    expect(within(row('Gone')).getByText('Project was deleted')).toBeInTheDocument();
  });

  it('a name already used names the project there is', async () => {
    const conflict = () => new Response(JSON.stringify({ error: 'A project with that name exists', current: { id: 'p1', name: 'Weather Station' } }), { status: 409, headers: { 'Content-Type': 'application/json' } });
    const { props } = render8a(inboxWith([item('i1', 'idea', 'weather station')]), { 'POST /capture-items/i1/apply': conflict });
    await userEvent.click(screen.getByRole('button', { name: 'Keep as project idea' }));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('There is a project called “Weather Station” already. Nothing was changed.'));
  });

  it('an older server, or an older page: no such button, and an item kept as a project by another page is said plainly', () => {
    setup({ inbox: inboxWith([item('i1', 'idea', 'Weather station'), item('i2', 'idea', 'Kept', { status: 'applied', entity: { type: 'project', id: 'p9', exists: true } })]) });
    expect(screen.queryByRole('button', { name: 'Keep as project idea' })).toBeNull();
    expect(within(row('Kept')).getByText('✓ Kept as a project idea')).toBeInTheDocument();
    expect(within(row('Kept')).queryByRole('button', { name: 'Open' })).toBeNull();
  });
});

describe('<InboxPanel> Remembered (a server from 9a on, can.memory)', () => {
  const inboxWith = (items) => ({ captures: [{ id: 'c1', text: 'ideas', source: 'app', status: 'processed', attempts: 1, last_error: null, created_at: Date.now(), processed_at: Date.now(), items }], counts: { pending: 0, open_items: items.length } });
  const MEMORIES = { memories: [{ id: 'm1', kind: 'note', text: 'The stopcock is under the sink.', project_id: null, source: 'said', created_at: 0, updated_at: 0 }], count: 1 };
  const render9a = (inbox, routes = {}, over = {}) => {
    const server = installFakeServer({ routes: { 'GET /memories': MEMORIES, ...routes } });
    const props = { inbox, onClose: vi.fn(), refresh: vi.fn(async () => {}), notify: vi.fn(), onReviewEvent: vi.fn(), canProjects: true, canMemory: true, projects: [], ...over };
    const utils = render(<InboxPanel {...props} />);
    return { server, props, ...utils };
  };

  it('two tabs, Inbox first; Remembered lists what is kept and is read only when opened', async () => {
    const { server } = render9a(inboxWith([item('i1', 'idea', 'Weather station')]));
    expect(screen.getByRole('tab', { name: 'Inbox' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Weather station')).toBeInTheDocument();
    expect(server.calls.some((c) => c.path === '/memories')).toBe(false);
    await userEvent.click(screen.getByRole('tab', { name: 'Remembered' }));
    expect(await screen.findByText('The stopcock is under the sink.')).toBeInTheDocument();
    expect(screen.queryByText('Weather station')).toBeNull();
    await userEvent.click(screen.getByRole('tab', { name: 'Inbox' }));
    expect(screen.getByText('Weather station')).toBeInTheDocument();
  });

  it('opened on Remembered (?do=remember): the field to remember has the focus', async () => {
    render9a(inboxWith([]), {}, { tab: 'remembered', focusAdd: true });
    expect(screen.getByRole('tab', { name: 'Remembered' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('textbox', { name: 'Remember' })).toHaveFocus();
  });

  it('an inbox note is remembered in one tap (not an idea, a question or a task); the row says so, with a link that opens it', async () => {
    const inbox = inboxWith([item('i1', 'note', 'Tiles are grey'), item('i2', 'idea', 'Weather station'), item('i3', 'question', 'Which paint'), item('i4', 'task', 'Call Sam')]);
    const { server, props, rerender } = render9a(inbox, { 'POST /memories': { memory: { id: 'm9' }, journal: { id: 'j1', summary: 'A note remembered', undoable: true } } });
    expect(within(row('Tiles are grey')).getByRole('button', { name: 'Remember this' })).toBeInTheDocument();
    for (const title of ['Weather station', 'Which paint', 'Call Sam']) expect(within(row(title)).queryByRole('button', { name: 'Remember this' })).toBeNull();
    await userEvent.click(within(row('Tiles are grey')).getByRole('button', { name: 'Remember this' }));
    expect(sent(server, 'POST', '/memories').map((c) => c.body)).toEqual([{ item_id: 'i1' }]);
    expect(props.refresh).toHaveBeenCalled();
    rerender(<InboxPanel {...props} inbox={inboxWith([item('i1', 'note', 'Tiles are grey', { status: 'applied', entity: { type: 'memory', id: 'm9', exists: true } }), item('i2', 'note', 'Gone', { status: 'applied', entity: { type: 'memory', id: 'm8', exists: false } })])} />);
    expect(within(row('Tiles are grey')).getByText('✓ Remembered')).toBeInTheDocument();
    expect(within(row('Gone')).getByText('No longer remembered')).toBeInTheDocument();
    await userEvent.click(within(row('Tiles are grey')).getByRole('button', { name: 'Open' }));
    expect(await screen.findByText('The stopcock is under the sink.')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Remembered' })).toHaveAttribute('aria-selected', 'true');
  });

  it('an older server: no tabs and no Remember this; an item another page remembered says it was handled', () => {
    setup({ inbox: inboxWith([item('i1', 'note', 'Tiles are grey'), item('i2', 'note', 'Kept', { status: 'applied', entity: { type: 'memory', id: 'm9', exists: true } }), item('i3', 'note', 'Odd', { status: 'applied', entity: { type: 'something_newer', id: 'x', exists: true } })]) });
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remember this' })).toBeNull();
    expect(within(row('Kept')).getByText('✓ Remembered')).toBeInTheDocument();
    expect(within(row('Kept')).queryByRole('button', { name: 'Open' })).toBeNull();
    expect(within(row('Odd')).getByText('✓ Handled')).toBeInTheDocument();
  });
});
