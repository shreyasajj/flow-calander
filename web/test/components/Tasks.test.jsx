import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Tasks from '../../src/components/Tasks.jsx';
import { installFakeServer, sampleData } from '../fakeServer.js';

function setup() {
  const data = sampleData();
  const server = installFakeServer({ data, routes: { 'PATCH /tasks/t1': (req) => ({ task: { ...data.tasks[0], ...req.body } }) } });
  const props = {
    tasks: data.tasks,
    health: data.schedule.health,
    blocks: data.schedule.blocks,
    projectMap: { p1: data.projects[0] },
    refresh: vi.fn(),
    notify: vi.fn(),
    onEdit: vi.fn(),
    onNew: vi.fn(),
    onNewProject: vi.fn(),
  };
  render(<Tasks {...props} />);
  return { server, props };
}

describe('<Tasks>', () => {
  it('lists open tasks, scheduled first, and completed tasks separately', () => {
    setup();
    expect(screen.getByText('Up next · 2')).toBeInTheDocument();
    expect(screen.getByText('Completed · 1')).toBeInTheDocument();
    const titles = [...document.querySelectorAll('.task-title')].map((n) => n.textContent);
    expect(titles).toEqual(['Write report', 'Mow the lawn', 'Old chore']);
  });

  it('warns about tasks that do not fit', () => {
    setup();
    const row = screen.getByText('Mow the lawn').closest('.task-row');
    expect(within(row).getByText(/doesn't fit/)).toBeInTheDocument();
    expect(within(row).getByText('🏠')).toBeInTheDocument();
  });

  it('completing a task PATCHes it and refreshes', async () => {
    const { server, props } = setup();
    const row = screen.getByText('Write report').closest('.task-row');
    await userEvent.click(within(row).getByTitle('Complete'));
    expect(server.calls.find((c) => c.method === 'PATCH')).toMatchObject({ path: '/tasks/t1', body: { status: 'done' } });
    expect(props.refresh).toHaveBeenCalled();
    expect(props.notify).toHaveBeenCalledWith('Task completed 🎉');
    expect(props.onEdit).not.toHaveBeenCalled(); // the click doesn't also open the editor
  });

  it('clicking a row opens the editor', async () => {
    const { props } = setup();
    await userEvent.click(screen.getByText('Old chore'));
    expect(props.onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 't3' }));
  });
});
