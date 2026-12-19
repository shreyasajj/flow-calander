import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskModal } from '../../src/components/Modals.jsx';
import { installFakeServer, fail, offline, overLimit } from '../fakeServer.js';
import { fmtDateTime, toLocalInput, fmtWhen } from '../../src/utils.js';

const projects = [{ id: 'p1', name: 'Launch', color: '#000' }];

describe('<TaskModal>', () => {
  it('creates a task with the form values', async () => {
    const server = installFakeServer({ routes: { 'POST /tasks': { task: { id: 'new' } } } });
    const onSaved = vi.fn();
    render(<TaskModal projects={projects} onClose={vi.fn()} onSaved={onSaved} />);
    expect(screen.getByText('New task')).toBeInTheDocument();
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'Plan sprint');
    await userEvent.selectOptions(screen.getByLabelText('Life area'), 'personal');
    await userEvent.selectOptions(screen.getByLabelText('Project'), 'p1');
    await userEvent.click(screen.getByRole('button', { name: /schedule|save|add/i }));
    const post = server.calls.find((c) => c.method === 'POST');
    expect(post.path).toBe('/tasks');
    expect(post.body).toMatchObject({ title: 'Plan sprint', category: 'personal', project_id: 'p1', status: 'todo' });
    expect(onSaved).toHaveBeenCalled();
  });

  it('a task\'s own notes are listed, added, changed and deleted in its form on a server from 8a on; an older one shows none (review: task-only notes)', async () => {
    const at = Date.now() - 3600e3;
    let notes = [{ id: 'c1', project_id: null, task_id: 't9', session_id: 's1', capture_id: null, text: 'Left at the parser.', next: null, source: 'phone', created_at: at, updated_at: at }];
    const server = installFakeServer({ routes: {
      'GET /checkpoints': () => ({ checkpoints: notes }),
      'POST /checkpoints': (req) => { notes = [{ ...notes[0], id: 'c2', text: req.body.text }, ...notes]; return { ...notes[0], journal: null }; },
      'PATCH /checkpoints/c1': (req) => { notes = notes.map((n) => (n.id === 'c1' ? { ...n, text: req.body.text } : n)); return { ...notes.at(-1), journal: null }; },
      'DELETE /checkpoints/c1': () => { notes = notes.filter((n) => n.id !== 'c1'); return { ok: true, journal: null }; },
    } });
    const task = { id: 't9', title: 'Parser', status: 'todo', duration_minutes: 60, priority: 'medium', category: 'work', project_id: null, version: 1 };
    const { unmount } = render(<TaskModal task={task} projects={projects} canProjects onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText('Left at the parser.')).toBeInTheDocument();
    expect(server.calls.find((c) => c.path === '/checkpoints').url).toMatch(/task_id=t9/);
    await userEvent.type(screen.getByLabelText('Leave a note'), 'Grammar next.');
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(await screen.findByText('Grammar next.')).toBeInTheDocument();
    expect(server.calls.filter((c) => c.method === 'POST' && c.path === '/checkpoints').map((c) => c.body)).toEqual([{ id: expect.any(String), task_id: 't9', text: 'Grammar next.' }]);
    const first = within(screen.getByText('Left at the parser.').closest('li'));
    await userEvent.click(first.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('Left at the parser.')).toBeNull());
    unmount();
    const older = installFakeServer();
    render(<TaskModal task={task} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByLabelText('Leave a note')).toBeNull();
    expect(older.calls.some((c) => c.path === '/checkpoints')).toBe(false);
  });

  it('the project list marks projects that are not active, and a task put in one with no date is said not to be planned (review H2)', async () => {
    installFakeServer({ routes: { 'POST /tasks': { task: { id: 'new' } } } });
    const states = [
      { id: 'p1', name: 'Launch', color: '#000', status: 'active' }, { id: 'p2', name: 'Garden', color: '#000', status: 'paused' },
      { id: 'p3', name: 'Boat', color: '#000', status: 'idea' }, { id: 'p4', name: 'Shed', color: '#000', status: 'done' },
      { id: 'p5', name: 'Kiln', color: '#000', status: 'dropped' }, { id: 'p6', name: 'Odd', color: '#000', status: 'someday' },
    ];
    render(<TaskModal projects={states} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect([...screen.getByLabelText('Project').options].map((o) => o.textContent))
      .toEqual(['No project', 'Launch', 'Garden (paused)', 'Boat (idea)', 'Shed (finished)', 'Kiln (dropped)', 'Odd (someday)']);
    expect(screen.queryByText(/not planned/)).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText('Project'), 'p2');
    expect(screen.getByText('“Garden” is paused: not planned.')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Project'), 'p6');
    expect(screen.getByText('“Odd” is not active: not planned.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Deadline'), { target: { value: '2030-04-30T17:00' } });
    expect(screen.queryByText(/not planned/)).toBeNull();
  });

  it('an older server\'s projects have no state: the list and the form are as before (review H2)', async () => {
    installFakeServer();
    render(<TaskModal projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.selectOptions(screen.getByLabelText('Project'), 'p1');
    expect([...screen.getByLabelText('Project').options].map((o) => o.textContent)).toEqual(['No project', 'Launch']);
    expect(screen.queryByText(/not planned/)).toBeNull();
  });

  it('sends every field the user fills in', async () => {
    const server = installFakeServer({ routes: { 'POST /tasks': { task: { id: 'new' } } } });
    render(<TaskModal projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'Tax return');
    await userEvent.type(screen.getByPlaceholderText('Notes (optional)'), 'receipts in the drawer');
    await userEvent.selectOptions(screen.getByLabelText('Priority'), 'asap');
    await userEvent.selectOptions(screen.getByLabelText('Duration'), '120');
    await userEvent.selectOptions(screen.getByLabelText('Min block size'), '60');
    fireEvent.change(screen.getByLabelText('Deadline'), { target: { value: '2030-04-30T17:00' } });
    await userEvent.click(screen.getByRole('button', { name: 'Add & schedule' }));
    expect(server.calls.find((c) => c.method === 'POST').body).toMatchObject({
      title: 'Tax return', description: 'receipts in the drawer', priority: 'asap',
      duration_minutes: 120, min_chunk_minutes: 60, deadline_ts: new Date(2030, 3, 30, 17).getTime(),
    });
  });

  it('a click outside the dialog closes it; a click inside does not', () => {
    installFakeServer();
    const onClose = vi.fn();
    render(<TaskModal projects={projects} onClose={onClose} onSaved={vi.fn()} />);
    fireEvent.mouseDown(document.querySelector('.modal'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(document.querySelector('.modal-backdrop'));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('prefills an AI draft for review', () => {
    installFakeServer();
    render(
      <TaskModal
        projects={projects}
        draft={{ title: 'Pricing deck', priority: 'high', duration_minutes: 120, category: 'work', project_id: 'p1' }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByText('Review AI task')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Task name')).toHaveValue('Pricing deck');
    expect(screen.getByLabelText('Priority')).toHaveValue('high');
  });

  it('a project the AI proposes is offered and created only on save', async () => {
    const server = installFakeServer({ routes: { 'POST /tasks': { task: { id: 'new' } } } });
    render(
      <TaskModal
        projects={projects}
        draft={{ title: 'Sprint review', project_id: null, new_project: 'Q3 Sprint' }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    const select = screen.getByLabelText('Project');
    expect(screen.getByRole('option', { name: '＋ New project: Q3 Sprint' }).selected).toBe(true);
    expect(select).toHaveDisplayValue('＋ New project: Q3 Sprint');
    expect(server.calls.some((c) => c.method === 'POST')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Add & schedule' }));
    const post = server.calls.find((c) => c.method === 'POST');
    expect(post.body).toMatchObject({ title: 'Sprint review', project_id: null, new_project: 'Q3 Sprint' });
  });

  it('choosing another project drops the proposal', async () => {
    const server = installFakeServer({ routes: { 'POST /tasks': { task: { id: 'new' } } } });
    render(
      <TaskModal
        projects={projects}
        draft={{ title: 'Sprint review', project_id: null, new_project: 'Q3 Sprint' }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    await userEvent.selectOptions(screen.getByLabelText('Project'), 'p1');
    await userEvent.click(screen.getByRole('button', { name: 'Add & schedule' }));
    const body = server.calls.find((c) => c.method === 'POST').body;
    expect(body.project_id).toBe('p1');
    expect(body).not.toHaveProperty('new_project');
  });

  it('a draft from an older server keeps its project', async () => {
    const server = installFakeServer({ routes: { 'POST /tasks': { task: { id: 'new' } } } });
    render(
      <TaskModal projects={projects} draft={{ title: 'Pricing deck', project_id: 'p1' }} onClose={vi.fn()} onSaved={vi.fn()} />,
    );
    expect(screen.queryByRole('option', { name: /New project/ })).toBeNull();
    expect(screen.getByLabelText('Project')).toHaveValue('p1');
    await userEvent.click(screen.getByRole('button', { name: 'Add & schedule' }));
    const body = server.calls.find((c) => c.method === 'POST').body;
    expect(body.project_id).toBe('p1');
    expect(body).not.toHaveProperty('new_project');
  });

  it('shows server validation errors and stays open', async () => {
    installFakeServer({ routes: { 'POST /tasks': () => new Response(JSON.stringify({ error: 'Invalid priority' }), { status: 400 }) } });
    const onSaved = vi.fn();
    render(<TaskModal projects={projects} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'X');
    await userEvent.click(screen.getByRole('button', { name: /schedule|save|add/i }));
    expect(await screen.findByText('Invalid priority')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('sends a task to a buddy instead of my calendar', async () => {
    const server = installFakeServer({ routes: { 'POST /buddies/b1/propose': { ok: true } } });
    const onSaved = vi.fn();
    render(<TaskModal projects={projects} buddies={[{ id: 'b1', name: 'Bob' }]} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'Review PR');
    await userEvent.selectOptions(screen.getByLabelText(/schedule on/i), 'b1');
    await userEvent.click(screen.getByRole('button', { name: /schedule|save|add|send/i }));
    expect(server.calls.find((c) => c.method === 'POST').path).toBe('/buddies/b1/propose');
    expect(onSaved).toHaveBeenCalledWith("Scheduled on Bob's calendar ✔");
  });

  it('edits an existing task with PATCH and can delete it', async () => {
    const task = { id: 't1', title: 'Old title', priority: 'low', duration_minutes: 30, min_chunk_minutes: 30, status: 'todo', category: 'work' };
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': { task }, 'DELETE /tasks/t1': { schedule: {} } } });
    const onSaved = vi.fn();
    render(<TaskModal task={task} projects={projects} onClose={vi.fn()} onSaved={onSaved} />);
    expect(screen.getByText('Edit task')).toBeInTheDocument();
    const title = screen.getByPlaceholderText('Task name');
    await userEvent.clear(title);
    await userEvent.type(title, 'New title');
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'in_progress');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(server.calls.find((c) => c.method === 'PATCH').body).toMatchObject({ title: 'New title', status: 'in_progress', priority: 'low' });
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(server.calls.some((c) => c.method === 'DELETE' && c.path === '/tasks/t1')).toBe(true);
    expect(onSaved).toHaveBeenCalledTimes(2);
  });
});

describe('<TaskModal> unhappy paths', () => {
  const buddies = [{ id: 'b1', name: 'Sam' }];

  it('when a buddy has no room, the dialog closes with a pointer to the alert', async () => {
    installFakeServer({ routes: { 'POST /buddies/b1/propose': { ok: false, reason: 'their schedule has no room before the deadline' } } });
    const onSaved = vi.fn();
    render(<TaskModal projects={projects} buddies={buddies} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'Review PR');
    await userEvent.selectOptions(screen.getByLabelText('Schedule on'), 'b1');
    await userEvent.click(screen.getByRole('button', { name: 'Send to buddy' }));
    expect(onSaved).toHaveBeenCalledWith("Sam couldn't fit it — check Alerts");
  });

  it('a dropped connection shows an error and keeps the form', async () => {
    installFakeServer({ routes: { 'POST /tasks': offline() } });
    const onSaved = vi.fn();
    render(<TaskModal projects={projects} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'Plan sprint');
    await userEvent.click(screen.getByRole('button', { name: 'Add & schedule' }));
    expect(await screen.findByText('Failed to fetch')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Task name')).toHaveValue('Plan sprint');
    expect(screen.getByRole('button', { name: 'Add & schedule' })).toBeEnabled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a failed delete shows the error and keeps the dialog open', async () => {
    const task = { id: 't1', title: 'Keep me', status: 'todo' };
    installFakeServer({ routes: { 'DELETE /tasks/t1': fail(500, 'Database is locked') } });
    const onSaved = vi.fn();
    render(<TaskModal task={task} projects={projects} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('Database is locked')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a session that expired while editing is reported', async () => {
    localStorage.setItem('flow_token', 'old');
    installFakeServer({ routes: { 'POST /tasks': () => new Response('{}', { status: 401 }) } });
    const signedOut = vi.fn();
    window.addEventListener('flow:unauthorized', signedOut, { once: true });
    render(<TaskModal projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Add & schedule' }));
    expect(await screen.findByText('Unauthorized')).toBeInTheDocument();
    expect(signedOut).toHaveBeenCalled();
    expect(localStorage.getItem('flow_token')).toBeNull();
  });
});

describe('<TaskModal> must be done by then', () => {
  const hardTask = { id: 't1', title: 'Tax return', priority: 'high', duration_minutes: 60, min_chunk_minutes: 30, status: 'todo', category: 'work', deadline_ts: new Date(2030, 3, 30, 17).getTime(), deadline_kind: 'hard', version: 2 };
  const setDeadline = (value) => fireEvent.change(screen.getByLabelText('Deadline'), { target: { value } });
  const mustBeDone = () => screen.queryByLabelText(/Must be done by then/);

  it('a deadline can be marked as one that must be met', async () => {
    const server = installFakeServer({ routes: { 'POST /tasks': { task: { id: 'new' } } } });
    render(<TaskModal planning projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'File taxes');
    setDeadline('2030-04-30T17:00');
    await userEvent.click(mustBeDone());
    await userEvent.click(screen.getByRole('button', { name: 'Add & schedule' }));
    expect(server.calls.find((c) => c.method === 'POST').body).toMatchObject({ deadline_ts: new Date(2030, 3, 30, 17).getTime(), deadline_kind: 'hard' });
  });

  it('unticking it makes the deadline one that only orders the work', async () => {
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': { task: hardTask } } });
    render(<TaskModal planning task={hardTask} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(mustBeDone());
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(server.calls.find((c) => c.method === 'PATCH').body.deadline_kind).toBe('soft');
  });

  it('the switch appears only with a deadline', async () => {
    const server = installFakeServer({ routes: { 'POST /tasks': { task: { id: 'new' } } } });
    render(<TaskModal planning projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(mustBeDone()).toBeNull();
    setDeadline('2030-04-30T17:00');
    await userEvent.click(mustBeDone());
    setDeadline('');
    expect(mustBeDone()).toBeNull();
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'Someday');
    await userEvent.click(screen.getByRole('button', { name: 'Add & schedule' }));
    expect(server.calls.find((c) => c.method === 'POST').body).toMatchObject({ deadline_ts: null, deadline_kind: 'soft' });
  });

  it('an older server shows no switch and is sent no deadline kind', async () => {
    const server = installFakeServer({ routes: { 'POST /tasks': { task: { id: 'new' } } } });
    render(<TaskModal projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'File taxes');
    setDeadline('2030-04-30T17:00');
    expect(mustBeDone()).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Add & schedule' }));
    expect(server.calls.find((c) => c.method === 'POST').body).not.toHaveProperty('deadline_kind');
  });

  it('a hard task opens with the box ticked', () => {
    installFakeServer();
    render(<TaskModal planning task={hardTask} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(mustBeDone()).toBeChecked();
  });
});

describe('<TaskModal> why it does not fit', () => {
  const deadline = new Date(2030, 3, 30, 17).getTime();
  const later = new Date(2030, 4, 2, 15).getTime();
  const task = { id: 't1', title: 'Tax return', priority: 'high', duration_minutes: 120, min_chunk_minutes: 60, status: 'todo', category: 'work', deadline_ts: deadline, deadline_kind: 'hard', version: 3 };
  const other = { id: 't2', title: 'Write report', version: 5 };
  const taskMap = { t1: task, t2: other };
  const issue = (fields = {}) => ({
    kind: 'hard_deadline_miss', task_id: 't1', shortfall_minutes: 45, window: {},
    because: [{ type: 'event', id: 'e1', title: 'Dentist', minutes: 60 }, { type: 'task', id: 't2', title: 'Write report', minutes: 30 }],
    options: [{ action: 'extend_deadline', to: later }, { action: 'reduce_estimate', minutes: 75 }, { action: 'defer_task', task_id: 't2', until: deadline, frees_minutes: 30 }],
    ...fields,
  });
  const panel = () => screen.queryByRole('region', { name: "Why it doesn't fit" });
  const open = (issues, extra = {}) => {
    const onChanged = vi.fn();
    const onSaved = vi.fn();
    render(<TaskModal planning task={task} taskMap={taskMap} issues={issues} projects={projects} onClose={vi.fn()} onSaved={onSaved} onChanged={onChanged} {...extra} />);
    return { onChanged, onSaved };
  };
  const patched = (server, path) => server.calls.filter((c) => c.method === 'PATCH' && c.path === path).map((c) => c.body);

  it('the reasons and options are listed for a task that does not fit', () => {
    installFakeServer();
    open([issue({ task_id: 'other' }), issue()]);
    const why = within(panel());
    expect(why.getByText("⚠ 45m won't fit before the deadline")).toBeInTheDocument();
    expect(why.getByText('Dentist (1h)')).toBeInTheDocument();
    expect(why.getByText('Write report (30m)')).toBeInTheDocument();
    expect(why.getAllByRole('button').map((b) => b.textContent)).toEqual([
      `Move the deadline to ${fmtDateTime(later)}`, 'Cut it to 1h 15m', 'Start “Write report” after this deadline',
    ]);
  });

  it('a task without an issue shows no panel', () => {
    installFakeServer();
    open([issue({ task_id: 't2' }), { kind: 'something_new', task_id: 't1' }]);
    expect(panel()).toBeNull();
  });

  it('a new task shows no panel', () => {
    installFakeServer();
    render(<TaskModal planning issues={[issue()]} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(panel()).toBeNull();
  });

  it('moving the deadline saves it at once and the form shows the new deadline', async () => {
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': (req) => ({ task: { ...task, ...req.body, version: 4 } }) } });
    const { onChanged, onSaved } = open([issue()]);
    await userEvent.click(screen.getByRole('button', { name: /Move the deadline/ }));
    expect(patched(server, '/tasks/t1')).toEqual([{ deadline_ts: later, version: 3 }]);
    expect(await screen.findByText(`✓ The deadline is now ${fmtDateTime(later)}`)).toBeInTheDocument();
    expect(screen.getByLabelText('Deadline')).toHaveValue(toLocalInput(later));
    expect(onChanged).toHaveBeenCalledOnce();
    expect(onSaved).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patched(server, '/tasks/t1')[1]).toMatchObject({ deadline_ts: later, version: 4 });
  });

  it('cutting the estimate saves it at once and the form shows it', async () => {
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': (req) => ({ task: { ...task, ...req.body, version: 4 } }) } });
    open([issue()]);
    await userEvent.click(screen.getByRole('button', { name: 'Cut it to 1h 15m' }));
    expect(patched(server, '/tasks/t1')).toEqual([{ duration_minutes: 75, version: 3 }]);
    await waitFor(() => expect(screen.getByLabelText('Duration')).toHaveDisplayValue('1h 15m'));
  });

  it('allowing shorter blocks saves it at once and the form shows it', async () => {
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': (req) => ({ task: { ...task, ...req.body, version: 4 } }) } });
    open([issue({ kind: 'window_too_small', options: [{ action: 'reduce_min_chunk', minutes: 15 }] })]);
    expect(within(panel()).getByText('⚠ The free time before the deadline is in pieces shorter than its 1h minimum')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Allow blocks as short as 15m' }));
    expect(patched(server, '/tasks/t1')).toEqual([{ min_chunk_minutes: 15, version: 3 }]);
    await waitFor(() => expect(screen.getByLabelText('Min block size')).toHaveValue('15'));
  });

  it('an option taken after typing keeps what was typed', async () => {
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': (req) => ({ task: { ...task, ...req.body, version: 4 } }) } });
    open([issue()]);
    const title = screen.getByPlaceholderText('Task name');
    await userEvent.clear(title);
    await userEvent.type(title, 'Tax return 2029');
    await userEvent.click(screen.getByRole('button', { name: 'Cut it to 1h 15m' }));
    await screen.findByText('✓ It is now 1h 15m');
    expect(screen.getByPlaceholderText('Task name')).toHaveValue('Tax return 2029');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patched(server, '/tasks/t1')[1]).toMatchObject({ title: 'Tax return 2029', duration_minutes: 75, version: 4 });
  });

  it('deferring another task patches that task and refreshes', async () => {
    const server = installFakeServer({ routes: { 'PATCH /tasks/t2': { task: other } } });
    const { onChanged } = open([issue()]);
    await userEvent.click(screen.getByRole('button', { name: 'Start “Write report” after this deadline' }));
    expect(patched(server, '/tasks/t2')).toEqual([{ earliest_start_ts: deadline, version: 5 }]);
    expect(await screen.findByText('✓ “Write report” now starts after this deadline')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('a failed deferral says so', async () => {
    installFakeServer({ routes: { 'PATCH /tasks/t2': fail(500, 'Database is locked') } });
    const { onChanged } = open([issue()]);
    await userEvent.click(screen.getByRole('button', { name: 'Start “Write report” after this deadline' }));
    expect(await screen.findByText("Couldn't do that: Database is locked")).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledOnce(); // the plan may have moved on: reload it
  });

  it('a pinned block under a meeting can be released from the form', async () => {
    const server = installFakeServer({ routes: { 'PATCH /blocks/b1': { block: {}, schedule: {} } } });
    open([issue({ kind: 'locked_conflict', block_id: 'b1', because: [{ type: 'event', id: 'e1', title: 'Dentist', minutes: 30 }], options: [{ action: 'unlock', block_id: 'b1' }] })]);
    expect(within(panel()).getByText('⚠ Pinned here, but it overlaps Dentist')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Unpin it' }));
    expect(patched(server, '/blocks/b1')).toEqual([{ locked: false }]);
    expect(await screen.findByText('✓ Unpinned — Flow can move it again')).toBeInTheDocument();
  });

  it('working longer on one day (a server from P5 on) takes the extra hours with a POST, and says where to remove them', async () => {
    const server = installFakeServer({ routes: { 'POST /day/2030-01-10/windows': { day: {}, schedule: {} } } });
    const { onChanged } = open([issue({ because: [{ type: 'outside_hours', minutes: 90 }], options: [{ action: 'add_window', day: '2030-01-10', start_minute: 1020, end_minute: 1110, area: 'work', minutes: 90 }, { action: 'a_newer_action' }] })]);
    expect(within(panel()).getAllByRole('button').map((b) => b.textContent)).toEqual(['Work until 18:30 on Thursday (1 h 30 min more)']);
    await userEvent.click(screen.getByRole('button', { name: 'Work until 18:30 on Thursday (1 h 30 min more)' }));
    expect(server.calls.filter((c) => c.method === 'POST').map((c) => [c.path, c.body])).toEqual([
      ['/day/2030-01-10/windows', { start_minute: 1020, end_minute: 1110, area: 'work', source: 'option' }],
    ]);
    expect(server.calls.filter((c) => c.method === 'PATCH')).toEqual([]);
    expect(await screen.findByText("✓ Extra hours on Thursday until 18:30 — remove them from that day's menu")).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('extra hours the server refuses say why', async () => {
    installFakeServer({ routes: { 'POST /day/2030-01-11/windows': fail(400, 'Too many windows') } });
    open([issue({ options: [{ action: 'add_window', day: '2030-01-11', start_minute: 1260, end_minute: 1320, area: 'personal', minutes: 60 }] })]);
    await userEvent.click(screen.getByRole('button', { name: 'Keep going until 22:00 on Friday (1 h more)' }));
    expect(await screen.findByText("Couldn't do that: Too many windows")).toBeInTheDocument();
  });

  it('without a way to reload, an option still applies', async () => {
    installFakeServer({ routes: { 'PATCH /blocks/b1': { block: {}, schedule: {} } } });
    open([issue({ kind: 'locked_conflict', block_id: 'b1', because: [], options: [{ action: 'unlock', block_id: 'b1' }] })], { onChanged: undefined });
    await userEvent.click(screen.getByRole('button', { name: 'Unpin it' }));
    expect(await screen.findByText('✓ Unpinned — Flow can move it again')).toBeInTheDocument();
  });
});

describe('<TaskModal> two devices, one task', () => {
  const task = { id: 't1', title: 'Write report', description: '', project_id: null, priority: 'medium', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, status: 'todo', category: 'work', version: 2 };
  const conflict = (current) => () => new Response(JSON.stringify({ error: 'This task was changed somewhere else', code: 'conflict', current }), { status: 409 });
  const notice = () => screen.queryAllByRole('alert').find((a) => a.classList.contains('conflict-notice')) ?? null;
  const patches = (server) => server.calls.filter((c) => c.method === 'PATCH').map((c) => c.body);

  /** The first save is refused with `current`; the next one goes through. */
  function twoDevices(current) {
    let refused = false;
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': (req) => {
      if (refused) return { task: { ...current, ...req.body, version: current.version + 1 } };
      refused = true;
      return conflict(current)();
    } } });
    const onSaved = vi.fn();
    const onChanged = vi.fn();
    render(<TaskModal task={task} projects={projects} onClose={vi.fn()} onSaved={onSaved} onChanged={onChanged} />);
    return { server, onSaved, onChanged };
  }

  it('the form sends the version it opened', async () => {
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': { task } } });
    render(<TaskModal task={task} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)[0]).toMatchObject({ title: 'Write report', version: 2 });
  });

  it('S-15: a task changed elsewhere is shown as it is now, what I typed is kept, and saving again works', async () => {
    const { server, onSaved, onChanged } = twoDevices({ ...task, title: 'Write the annual report', priority: 'high', version: 3 });
    await userEvent.selectOptions(screen.getByLabelText('Duration'), '120');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/changed on another device while you had it open/)).toBeInTheDocument();
    expect(within(notice()).getByText('Title: “Write the annual report”')).toBeInTheDocument();
    expect(within(notice()).getByText('Priority: High')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Task name')).toHaveValue('Write the annual report');
    expect(screen.getByLabelText('Duration')).toHaveValue('120'); // what I changed is still there
    expect(onSaved).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledOnce(); // the lists behind the dialog are reloaded
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)[1]).toMatchObject({ title: 'Write the annual report', priority: 'high', duration_minutes: 120, version: 3 });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('when both devices changed the same field, mine is kept and theirs is one tap away', async () => {
    const { server } = twoDevices({ ...task, title: 'Theirs', deadline_ts: new Date(2030, 0, 9, 17).getTime(), version: 3 });
    const title = screen.getByPlaceholderText('Task name');
    await userEvent.clear(title);
    await userEvent.type(title, 'Mine');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await within(notice()).findByText('Title: “Theirs” (yours is kept)')).toBeInTheDocument();
    expect(within(notice()).getByText(`Deadline: ${fmtDateTime(new Date(2030, 0, 9, 17).getTime())}`)).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Task name')).toHaveValue('Mine');
    await userEvent.click(screen.getByRole('button', { name: 'Use theirs instead' }));
    expect(screen.getByPlaceholderText('Task name')).toHaveValue('Theirs');
    expect(notice()).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)[1]).toMatchObject({ title: 'Theirs', version: 3 });
  });

  it('every field of a task is named in words when it changed elsewhere', async () => {
    const current = {
      ...task, description: 'With charts', project_id: 'p1', duration_minutes: 90, min_chunk_minutes: 60, status: 'in_progress', category: 'personal',
      deadline_ts: new Date(2030, 0, 9, 17).getTime(), deadline_kind: 'hard', version: 3,
    };
    installFakeServer({ routes: { 'PATCH /tasks/t1': conflict(current) } });
    render(<TaskModal planning task={task} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('alert');
    expect([...notice().querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'Notes: “With charts”', 'Project: Launch', 'Duration: 1h 30m', 'Min block size: 1h', `Deadline: ${fmtDateTime(current.deadline_ts)}`,
      'Status: In progress', 'Life area: Personal', 'Must be done by then: yes',
    ]);
  });

  it('a field cleared elsewhere is named as cleared', async () => {
    const withDeadline = { ...task, description: 'Notes', project_id: 'p1', deadline_ts: new Date(2030, 0, 9, 17).getTime() };
    installFakeServer({ routes: { 'PATCH /tasks/t1': conflict({ ...withDeadline, description: '', project_id: null, deadline_ts: null, version: 3 }) } });
    render(<TaskModal task={withDeadline} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('alert');
    expect([...notice().querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Notes: none', 'Project: none', 'Deadline: none']);
  });

  it('a task from an older server is saved without a version', async () => {
    const { version: _none, ...old } = task;
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': { task: old } } });
    render(<TaskModal task={old} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)[0]).not.toHaveProperty('version');
  });

  it('a conflict without details is shown as an error', async () => {
    installFakeServer({ routes: { 'PATCH /tasks/t1': fail(409, 'Already applied') } });
    render(<TaskModal task={task} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Already applied')).toBeInTheDocument();
    expect(notice()).toBeNull();
    // The one alert is the error itself.
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('Already applied');
  });

  it('a conflict while taking an option shows the latest and keeps what was typed', async () => {
    const issue = { kind: 'no_room_in_horizon', task_id: 't1', shortfall_minutes: 30, window: {}, because: [], options: [{ action: 'reduce_estimate', minutes: 30 }] };
    installFakeServer({ routes: { 'PATCH /tasks/t1': conflict({ ...task, priority: 'low', version: 3 }) } });
    render(<TaskModal planning task={task} issues={[issue]} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.type(screen.getByPlaceholderText('Notes (optional)'), 'charts');
    await userEvent.click(screen.getByRole('button', { name: 'Cut it to 30m' }));
    expect(await within(notice()).findByText('Priority: Low')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Notes (optional)')).toHaveValue('charts');
    expect(screen.getByLabelText('Priority')).toHaveValue('low');
    expect(screen.queryByText(/✓/)).toBeNull();
  });
});

describe('<TaskModal> "More": kind of activity and travel time (a server from P4 on)', () => {
  const task = {
    id: 't1', title: 'Pick up parcel', description: '', project_id: null, priority: 'medium', duration_minutes: 30, min_chunk_minutes: 30,
    deadline_ts: null, status: 'todo', category: 'personal', version: 2, context: null, travel_before_minutes: 0, travel_after_minutes: 0,
  };
  const more = () => screen.getByText('More').closest('details');
  const patches = (server) => server.calls.filter((c) => c.method === 'PATCH').map((c) => c.body);

  it('the kind of activity and travel time are hidden until More is opened', async () => {
    installFakeServer();
    render(<TaskModal dayAware task={task} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(more()).not.toHaveAttribute('open');
    await userEvent.click(screen.getByText('More'));
    expect(more()).toHaveAttribute('open');
    expect(within(more()).getByLabelText('Kind of activity')).toHaveValue('');
    expect(within(more()).getByLabelText('Time to get started or get there (minutes)')).toHaveValue(0);
    expect(within(more()).getByLabelText('Time to get back (minutes)')).toHaveValue(0);
  });

  it('they are saved with the task', async () => {
    const server = installFakeServer({ routes: { 'POST /tasks': { task: {} } } });
    render(<TaskModal dayAware projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'Post office');
    await userEvent.click(screen.getByText('More'));
    await userEvent.selectOptions(screen.getByLabelText('Kind of activity'), 'errand');
    const there = screen.getByLabelText('Time to get started or get there (minutes)');
    await userEvent.clear(there);
    await userEvent.type(there, '20');
    const back = screen.getByLabelText('Time to get back (minutes)');
    await userEvent.clear(back);
    await userEvent.type(back, '15');
    await userEvent.click(screen.getByRole('button', { name: 'Add & schedule' }));
    expect(server.calls.find((c) => c.method === 'POST').body).toMatchObject({ context: 'errand', travel_before_minutes: 20, travel_after_minutes: 15 });
  });

  it('a task with nothing set sends none set', async () => {
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': { task } } });
    render(<TaskModal dayAware task={{ ...task, travel_before_minutes: undefined, travel_after_minutes: undefined }} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)[0]).toMatchObject({ context: null, travel_before_minutes: 0, travel_after_minutes: 0 });
  });

  it('a guessed kind says so until it is changed', async () => {
    installFakeServer();
    render(<TaskModal dayAware guessedContext="household" task={{ ...task, context: 'household' }} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(within(more()).getByText('(guessed)')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Kind of activity'), 'errand');
    expect(within(more()).queryByText('(guessed)')).toBeNull();
  });

  it('a kind that is not the guess is not called guessed', () => {
    installFakeServer();
    render(<TaskModal dayAware guessedContext="household" task={{ ...task, context: 'errand' }} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByText('(guessed)')).toBeNull();
  });

  it('a task that has them opens with More open', () => {
    installFakeServer();
    render(<TaskModal dayAware task={{ ...task, travel_after_minutes: 10 }} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(more()).toHaveAttribute('open');
  });

  it('an older server shows no More and the save sends none of them', async () => {
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': { task } } });
    render(<TaskModal task={task} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByText('More')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    for (const key of ['context', 'travel_before_minutes', 'travel_after_minutes']) expect(patches(server)[0]).not.toHaveProperty(key);
  });

  it('another device changing the kind is merged like any field', async () => {
    let refused = false;
    const current = { ...task, context: 'household', travel_before_minutes: 15, version: 3 };
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': (req) => {
      if (refused) return { task: { ...current, ...req.body } };
      refused = true;
      return new Response(JSON.stringify({ error: 'changed', code: 'conflict', current }), { status: 409 });
    } } });
    render(<TaskModal dayAware task={task} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByText('More'));
    const back = screen.getByLabelText('Time to get back (minutes)');
    await userEvent.clear(back);
    await userEvent.type(back, '25');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect([...alert.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Kind of activity: Housework', 'Time to get started or get there: 15 min']);
    expect(screen.getByLabelText('Kind of activity')).toHaveValue('household');
    expect(screen.getByLabelText('Time to get back (minutes)')).toHaveValue(25);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)[1]).toMatchObject({ context: 'household', travel_before_minutes: 15, travel_after_minutes: 25, version: 3 });
  });

  it('a kind cleared elsewhere is named as not set', async () => {
    const current = { ...task, context: null, travel_after_minutes: 5, version: 3 };
    installFakeServer({ routes: { 'PATCH /tasks/t1': () => new Response(JSON.stringify({ error: 'changed', code: 'conflict', current }), { status: 409 }) } });
    render(<TaskModal dayAware task={{ ...task, context: 'rest' }} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect([...alert.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Kind of activity: not set', 'Time to get back: 5 min']);
  });
});

describe('<TaskModal> what day shape did (a server from P4 on)', () => {
  const task = { id: 't1', title: 'Report', description: '', project_id: null, priority: 'high', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: new Date(2030, 0, 9, 16).getTime(), status: 'todo', category: 'work', version: 2 };

  it('a task next to a shortened break says so', () => {
    installFakeServer();
    render(<TaskModal task={task} relaxed={[{ rule: 'recovery', task_ids: ['t1'] }, { rule: 'utilisation', task_ids: ['t9'] }]} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByText('Breaks next to “Report” are shortened, so that more work with a deadline is done in time')).toBeInTheDocument();
    expect(screen.queryByText(/kept free/)).toBeNull();
  });

  it('a plan from an older server says nothing of it', () => {
    installFakeServer();
    render(<TaskModal task={task} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByText(/shortened|dropped|kept free/)).toBeNull();
  });
});

describe('<TaskModal> why here (a server from P5 on)', () => {
  const task = { id: 't1', title: 'Report', description: '', project_id: null, priority: 'high', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, status: 'todo', category: 'work', version: 2 };
  const explained = (reasons) => ({ type: 'block', subject: { kind: 'block', block_id: 'b1', task_id: 't1' }, reasons, facts: null, status: 'confirmed', unknowns: [] });

  it('opened from a block, the form says why the block is where it is', async () => {
    const server = installFakeServer({ routes: { 'GET /explain': explained([{ term: 'order', by: 'priority', task_id: 't2' }, { term: 'tentative' }]) } });
    render(<TaskModal task={task} explainBlock="b 1" taskMap={{ t2: { id: 't2', title: 'Expenses' } }} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText('Why here: it matters more than “Expenses”, which could also use this time; it may still move: only the next two hours are fixed.')).toBeInTheDocument();
    expect(server.calls.find((c) => c.path === '/explain').url).toMatch(/\/api\/explain\?type=block&id=b%201$/);
  });

  it('a server without it, or reasons this UI does not know, say nothing; opened otherwise nothing is asked', async () => {
    const server = installFakeServer();
    const { unmount } = render(<TaskModal task={task} explainBlock="b1" projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(server.calls.filter((c) => c.path === '/explain')).toHaveLength(1));
    expect(screen.queryByText(/Why here/)).toBeNull();
    unmount();
    installFakeServer({ routes: { 'GET /explain': explained([{ term: 'a_newer_term' }]) } });
    const again = render(<TaskModal task={task} explainBlock="b1" projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/Why here/)).toBeNull();
    again.unmount();
    const plain = installFakeServer();
    render(<TaskModal task={task} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(plain.calls.filter((c) => c.path === '/explain')).toHaveLength(0);
  });

  it('a block says since when it is there; without placed the line is as before', async () => {
    const at = Date.now();
    installFakeServer({ routes: { 'GET /explain': { ...explained([{ term: 'pinned' }]), placed: { at, reason: 'calendar.synced', journal_id: null }, newer: 1 } } });
    const { unmount } = render(<TaskModal task={task} explainBlock="b1" projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText(`Why here: you put it here. Here since ${fmtWhen(at)}, after a calendar changed.`)).toBeInTheDocument();
    unmount();
    // A server from P5 (no placed), or a plan no longer kept (null): the line as it was.
    for (const placed of [undefined, null]) {
      installFakeServer({ routes: { 'GET /explain': { ...explained([{ term: 'pinned' }]), placed } } });
      const again = render(<TaskModal task={task} explainBlock="b1" projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
      expect(await screen.findByText('Why here: you put it here.')).toBeInTheDocument();
      again.unmount();
    }
    // Reasons this UI does not know, but a placed: since when, alone.
    installFakeServer({ routes: { 'GET /explain': { ...explained([{ term: 'a_newer_term' }]), placed: { at, reason: 'day.reset', journal_id: 'j1' } } } });
    render(<TaskModal task={task} explainBlock="b1" projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText(`Here since ${fmtWhen(at)}, when you planned the rest of the day again.`)).toBeInTheDocument();
  });

  it('closed before the answer comes, nothing is set', async () => {
    let answer;
    installFakeServer({ routes: { 'GET /explain': () => new Promise((resolve) => { answer = resolve; }) } });
    const { unmount } = render(<TaskModal task={task} explainBlock="b1" projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(answer).toBeDefined());
    unmount();
    answer(explained([{ term: 'pinned' }]));
    await new Promise((r) => setTimeout(r, 20));
  });
});

describe('<TaskModal> Start now (a server with focus sessions, 6b)', () => {
  const task = { id: 't1', title: 'Write report', status: 'todo', priority: 'medium', category: 'work', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null, project_id: null, description: '', version: 1 };

  it('a task can be started from its form; a refusal is said there', async () => {
    installFakeServer();
    const onStart = vi.fn().mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(Object.assign(new Error('That task is done'), { status: 409 }))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<TaskModal task={task} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} onStart={onStart} />);
    await userEvent.click(screen.getByRole('button', { name: 'Start now' }));
    expect(onStart).toHaveBeenCalledWith('t1');
    await userEvent.click(screen.getByRole('button', { name: 'Start now' }));
    expect(screen.getByText("Couldn't start it: That task is done")).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Start now' }));
    expect(screen.getByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
  });

  it('not while it is running or done, not for a new task, not on an older server', () => {
    installFakeServer();
    const { rerender } = render(<TaskModal task={task} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Start now' })).toBeNull();
    rerender(<TaskModal task={{ ...task, status: 'done' }} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} onStart={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Start now' })).toBeNull();
    rerender(<TaskModal projects={projects} onClose={vi.fn()} onSaved={vi.fn()} onStart={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Start now' })).toBeNull();
  });
});

describe('<TaskModal> waiting (a server from 8b on, can.waiting)', () => {
  // Every time is built here from a fixed afternoon (Monday 14:00, local).
  const NOW = new Date(2030, 0, 7, 14, 0).getTime();
  beforeEach(() => vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());
  const task = {
    id: 't1', title: 'Report', description: '', project_id: 'p1', priority: 'medium', duration_minutes: 60, min_chunk_minutes: 30, deadline_ts: null,
    status: 'todo', category: 'work', version: 2, context: null, travel_before_minutes: 0, travel_after_minutes: 0,
    waiting_on: null, waiting_since: null, follow_up_ts: null, after_task_id: null,
  };
  const taskMap = {
    t1: task,
    t2: { id: 't2', title: 'Draft', status: 'todo', project_id: null },
    t3: { id: 't3', title: 'Budget', status: 'in_progress', project_id: 'p1' },
    t4: { id: 't4', title: 'Archive', status: 'done', project_id: 'p1' },
  };
  const refused = (fields) => () => new Response(JSON.stringify({ error: 'Not saved', code: 'invalid', fields }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  const patches = (server, path = '/tasks/t1') => server.calls.filter((c) => c.method === 'PATCH' && c.path === path).map((c) => c.body);
  const more = () => screen.getByText('More').closest('details');

  it('the three fields are saved, and a server without can.waiting shows none', async () => {
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': (req) => ({ task: { ...task, ...req.body } }) } });
    const onSaved = vi.fn();
    const { unmount } = render(<TaskModal dayAware canWaiting task={task} taskMap={taskMap} projects={projects} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.click(screen.getByText('More'));
    // "After": the open tasks but this one, those of its project first, "–" for none; a done task is not offered.
    expect([...within(more()).getByLabelText('After').options].map((o) => o.textContent)).toEqual(['–', 'Budget', 'Draft']);
    await userEvent.type(within(more()).getByLabelText('Waiting on'), 'Sam');
    const ask = new Date(2030, 0, 11, 10, 0).getTime();
    fireEvent.change(within(more()).getByLabelText('Ask me on'), { target: { value: toLocalInput(ask) } });
    await userEvent.selectOptions(within(more()).getByLabelText('After'), 't2');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)).toEqual([expect.objectContaining({ waiting_on: 'Sam', follow_up_ts: ask, after_task_id: 't2', version: 2 })]);
    expect(onSaved).toHaveBeenCalled();
    unmount();
    const older = installFakeServer({ routes: { 'PATCH /tasks/t1': (req) => ({ task: { ...task, ...req.body } }) } });
    render(<TaskModal dayAware task={task} taskMap={taskMap} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByText('More'));
    expect(screen.queryByLabelText('Waiting on')).toBeNull();
    expect(screen.queryByLabelText('After')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const [body] = patches(older);
    for (const key of ['waiting_on', 'follow_up_ts', 'after_task_id', 'waiting_since']) expect(body).not.toHaveProperty(key);
  });

  it('a waiting task opens with More open and its fields as they are; cleared, it is sent as no longer waiting', async () => {
    const ask = new Date(2030, 0, 11, 10, 0).getTime();
    const waiting = { ...task, waiting_on: 'Sam', waiting_since: NOW - 86400e3, follow_up_ts: ask, after_task_id: 't4' };
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': (req) => ({ task: { ...waiting, ...req.body } }) } });
    render(<TaskModal canWaiting task={waiting} taskMap={taskMap} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(more()).toHaveAttribute('open');
    expect(screen.queryByLabelText('Kind of activity')).toBeNull();
    expect(screen.getByLabelText('Waiting on')).toHaveValue('Sam');
    expect(screen.getByLabelText('Ask me on')).toHaveValue(toLocalInput(ask));
    // The task it is after was done since: it stays chosen as it is, so saving changes nothing about it.
    expect(screen.getByLabelText('After')).toHaveValue('t4');
    expect([...screen.getByLabelText('After').options].map((o) => o.textContent)).toEqual(['–', 'Budget', 'Draft', 'Archive']);
    await userEvent.clear(screen.getByLabelText('Waiting on'));
    expect(screen.queryByLabelText('Ask me on')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)).toEqual([expect.objectContaining({ waiting_on: null, follow_up_ts: null, after_task_id: 't4' })]);
  });

  it('an awaited task this page does not hold is kept, named as another task', () => {
    installFakeServer();
    render(<TaskModal canWaiting task={{ ...task, after_task_id: 'gone' }} taskMap={taskMap} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByLabelText('After')).toHaveValue('gone');
    expect([...screen.getByLabelText('After').options].map((o) => o.textContent)).toContain('Another task');
  });

  it('"Ask me on" appears only with a name, and a time in the past is said at the field', async () => {
    const server = installFakeServer({ routes: { 'POST /tasks': refused({ follow_up_ts: 'invalid' }) } });
    const onSaved = vi.fn();
    render(<TaskModal canWaiting taskMap={taskMap} projects={projects} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByPlaceholderText('Task name'), 'Invoice');
    await userEvent.click(screen.getByText('More'));
    expect(screen.queryByLabelText('Ask me on')).toBeNull();
    await userEvent.type(screen.getByLabelText('Waiting on'), '   ');
    expect(screen.queryByLabelText('Ask me on')).toBeNull();
    await userEvent.type(screen.getByLabelText('Waiting on'), 'Sam');
    const past = new Date(2030, 0, 6, 10, 0).getTime();
    fireEvent.change(screen.getByLabelText('Ask me on'), { target: { value: toLocalInput(past) } });
    await userEvent.click(screen.getByRole('button', { name: 'Add & schedule' }));
    expect(server.calls.find((c) => c.method === 'POST').body).toMatchObject({ waiting_on: 'Sam', follow_up_ts: past, after_task_id: null });
    const said = await screen.findByText('Pick a time after now and within a year.');
    expect(said.closest('label')).toBe(screen.getByLabelText('Ask me on').closest('label'));
    expect(screen.queryByText('Not saved')).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a circle is refused at the field with the server\'s word, and the fold opens to show it', async () => {
    installFakeServer({ routes: { 'PATCH /tasks/t1': refused({ after_task_id: 'circular', title: 'invalid' }) } });
    render(<TaskModal canWaiting task={{ ...task, after_task_id: 't2' }} taskMap={taskMap} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByText('More'));
    expect(more()).not.toHaveAttribute('open');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const said = await screen.findByText('That task comes after this one: they would wait on each other (circular).');
    expect(more()).toHaveAttribute('open');
    expect(said.closest('label')).toBe(screen.getByLabelText('After').closest('label'));
    // A field this form does not show is said as the server's error.
    expect(screen.getByText('Not saved')).toBeInTheDocument();
  });

  it('the name of who or what is refused at its field', async () => {
    installFakeServer({ routes: { 'PATCH /tasks/t1': refused({ waiting_on: 'invalid' }) } });
    render(<TaskModal canWaiting task={task} taskMap={taskMap} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByText('More'));
    await userEvent.type(screen.getByLabelText('Waiting on'), 'S'.repeat(5));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const said = await screen.findByText('Say who or what, in up to 120 characters.');
    expect(said.closest('label')).toBe(screen.getByLabelText('Waiting on').closest('label'));
  });

  it('a change of the wait made on another device is named like any field', async () => {
    const ask = new Date(2030, 0, 11, 10, 0).getTime();
    const current = { ...task, version: 3, waiting_on: 'Kim', follow_up_ts: ask, after_task_id: 't3' };
    installFakeServer({ routes: { 'PATCH /tasks/t1': () => new Response(JSON.stringify({ error: 'Changed', current }), { status: 409, headers: { 'Content-Type': 'application/json' } }) } });
    render(<TaskModal canWaiting task={task} taskMap={taskMap} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} onChanged={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const notice = within(await screen.findByRole('alert'));
    expect(notice.getByText('Waiting on: Kim')).toBeInTheDocument();
    expect(notice.getByText(`Ask me on: ${fmtDateTime(ask)}`)).toBeInTheDocument();
    expect(notice.getByText('After: “Budget”')).toBeInTheDocument();
    expect(screen.getByLabelText('Waiting on')).toHaveValue('Kim');
  });

  it('a wait cleared on another device is named as none', async () => {
    const was = { ...task, waiting_on: 'Sam', follow_up_ts: new Date(2030, 0, 11, 10, 0).getTime(), after_task_id: 'gone' };
    const current = { ...was, version: 3, waiting_on: null, follow_up_ts: null, after_task_id: null };
    installFakeServer({ routes: { 'PATCH /tasks/t1': () => new Response(JSON.stringify({ error: 'Changed', current }), { status: 409, headers: { 'Content-Type': 'application/json' } }) } });
    render(<TaskModal canWaiting task={was} taskMap={taskMap} projects={projects} onClose={vi.fn()} onSaved={vi.fn()} onChanged={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const notice = within(await screen.findByRole('alert'));
    expect(notice.getByText('Waiting on: nobody')).toBeInTheDocument();
    expect(notice.getByText('Ask me on: none')).toBeInTheDocument();
    expect(notice.getByText('After: none')).toBeInTheDocument();
  });

  describe('beside an issue', () => {
    const issue = { kind: 'no_room_in_horizon', task_id: 't1', shortfall_minutes: 60, window: {}, because: [], options: [] };
    const states = [{ id: 'p1', name: 'Launch', color: '#000', status: 'active' }, { id: 'p2', name: 'Garden', color: '#000', status: 'paused' }];

    it('Mark as waiting opens More with the field focused; Pause “Launch” pauses its project and says what left the plan', async () => {
      const server = installFakeServer({ routes: { 'PATCH /projects/p1': () => ({ project: { ...states[0], status: 'paused' }, left: { unplanned: 2, dated: [] }, journal: null }) } });
      const onChanged = vi.fn();
      render(<TaskModal planning canWaiting canProjects task={task} taskMap={taskMap} issues={[issue]} projects={states} onClose={vi.fn()} onSaved={vi.fn()} onChanged={onChanged} />);
      const other = within(screen.getByRole('group', { name: 'Other ways' }));
      expect(other.getAllByRole('button').map((b) => b.textContent)).toEqual(['Mark as waiting', 'Pause “Launch”']);
      expect(more()).not.toHaveAttribute('open');
      await userEvent.click(other.getByRole('button', { name: 'Mark as waiting' }));
      expect(more()).toHaveAttribute('open');
      expect(screen.getByLabelText('Waiting on')).toHaveFocus();
      await userEvent.click(other.getByRole('button', { name: 'Pause “Launch”' }));
      expect(patches(server, '/projects/p1')).toEqual([{ status: 'paused' }]);
      expect(await screen.findByText('✓ 2 tasks left the plan.')).toBeInTheDocument();
      expect(onChanged).toHaveBeenCalled();
    });

    it('a pause that leaves nothing says it is paused; a refused one says why', async () => {
      let answer = () => ({ project: { ...states[0], status: 'paused' }, journal: null });
      installFakeServer({ routes: { 'PATCH /projects/p1': () => answer() } });
      render(<TaskModal planning canProjects task={task} taskMap={taskMap} issues={[issue]} projects={states} onClose={vi.fn()} onSaved={vi.fn()} onChanged={vi.fn()} />);
      const other = within(screen.getByRole('group', { name: 'Other ways' }));
      expect(other.queryByRole('button', { name: 'Mark as waiting' })).toBeNull();
      await userEvent.click(other.getByRole('button', { name: 'Pause “Launch”' }));
      expect(await screen.findByText('✓ “Launch” is paused.')).toBeInTheDocument();
      answer = () => { throw new TypeError('Failed to fetch'); };
      await userEvent.click(other.getByRole('button', { name: 'Pause “Launch”' }));
      expect(await screen.findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
    });

    it('a task in a project that is not active, or in none, has no Pause; an older server has neither', () => {
      installFakeServer();
      const { unmount } = render(<TaskModal planning canWaiting canProjects task={{ ...task, project_id: 'p2' }} taskMap={taskMap} issues={[issue]} projects={states} onClose={vi.fn()} onSaved={vi.fn()} />);
      expect(within(screen.getByRole('group', { name: 'Other ways' })).getAllByRole('button').map((b) => b.textContent)).toEqual(['Mark as waiting']);
      unmount();
      render(<TaskModal planning task={task} taskMap={taskMap} issues={[issue]} projects={states} onClose={vi.fn()} onSaved={vi.fn()} />);
      expect(screen.queryByRole('group', { name: 'Other ways' })).toBeNull();
    });
  });
});

describe('<TaskModal> a new project at the limit (a server from 9a on, can.assistant)', () => {
  const draft = { title: 'Sprint review', project_id: null, new_project: 'Q3 Sprint' };
  const bodies = (server) => server.calls.filter((c) => c.method === 'POST' && c.path === '/tasks').map((c) => c.body);
  const open = (routes, over = {}) => {
    const server = installFakeServer({ routes });
    const onSaved = vi.fn();
    render(<TaskModal projects={projects} draft={draft} canAssistant onClose={vi.fn()} onSaved={onSaved} {...over} />);
    return { server, onSaved };
  };
  const atLimitOnce = () => {
    let asked = false;
    return () => {
      if (asked) return { task: { id: 'new' } };
      asked = true;
      return overLimit();
    };
  };
  const save = () => userEvent.click(screen.getByRole('button', { name: 'Add & schedule' }));

  it('asks; Keep “Q3 Sprint” as an idea saves the task under it, and the reply says it is not planned', async () => {
    const { server, onSaved } = open({ 'POST /tasks': atLimitOnce() });
    await save();
    const question = await screen.findByRole('dialog', { name: 'Over the limit' });
    expect(within(question).getByText(/That would be 4 active projects/)).toBeInTheDocument();
    expect(within(question).queryByRole('button', { name: 'Activate instead' })).toBeNull();
    await userEvent.click(within(question).getByRole('button', { name: 'Keep “Q3 Sprint” as an idea' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('“Sprint review” is saved under “Q3 Sprint”, an idea for now, so it is not planned.'));
    expect(bodies(server).map((b) => [b.new_project, b.ask_limit, b.as_idea, b.force])).toEqual([['Q3 Sprint', true, undefined, undefined], ['Q3 Sprint', true, true, undefined]]);
  });

  it('Activate anyway makes it active', async () => {
    const { server, onSaved } = open({ 'POST /tasks': atLimitOnce() });
    await save();
    await userEvent.click(await screen.findByRole('button', { name: 'Activate anyway' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(undefined));
    expect(bodies(server)[1]).toMatchObject({ new_project: 'Q3 Sprint', force: true });
  });

  it('No project saves the task without one', async () => {
    const { server, onSaved } = open({ 'POST /tasks': atLimitOnce() });
    await save();
    await userEvent.click(await screen.findByRole('button', { name: 'No project' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(bodies(server)[1]).not.toHaveProperty('new_project');
    expect(bodies(server)[1]).toMatchObject({ title: 'Sprint review', project_id: null });
  });

  it('a way on that fails is said in the form, and the question is gone', async () => {
    let calls = 0;
    open({ 'POST /tasks': () => (calls++ ? offline()() : overLimit()) });
    await save();
    await userEvent.click(await screen.findByRole('button', { name: 'Activate anyway' }));
    expect(await screen.findByText('Failed to fetch')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Over the limit' })).toBeNull();
  });

  it('an existing project, or an older server: no ask_limit, saved as before', async () => {
    const { server } = open({ 'POST /tasks': { task: { id: 'new' } } });
    await userEvent.selectOptions(screen.getByLabelText('Project'), 'p1');
    await save();
    await waitFor(() => expect(bodies(server)).toHaveLength(1));
    expect(bodies(server)[0]).not.toHaveProperty('ask_limit');
    cleanup();
    const older = installFakeServer({ routes: { 'POST /tasks': { task: { id: 'new' } } } });
    const onSaved = vi.fn();
    render(<TaskModal projects={projects} draft={draft} onClose={vi.fn()} onSaved={onSaved} />);
    await save();
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(bodies(older)[0]).toMatchObject({ new_project: 'Q3 Sprint' });
    expect(bodies(older)[0]).not.toHaveProperty('ask_limit');
  });
});
