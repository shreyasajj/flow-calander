import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskModal } from '../../src/components/Modals.jsx';
import { installFakeServer, fail, offline } from '../fakeServer.js';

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
