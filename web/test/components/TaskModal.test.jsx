import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TaskModal } from '../../src/components/Modals.jsx';
import { installFakeServer } from '../fakeServer.js';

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
});
