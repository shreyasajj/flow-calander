import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Tasks from '../../src/components/Tasks.jsx';
import { installFakeServer, sampleData, fail, waitingOf } from '../fakeServer.js';

function setup({ routes = {}, tasks, issues, relaxed } = {}) {
  const data = sampleData();
  if (tasks) data.tasks = tasks;
  const server = installFakeServer({ data, routes: { 'PATCH /tasks/t1': (req) => ({ task: { ...data.tasks[0], ...req.body } }), ...routes } });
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
    issues,
    relaxed,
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

  it('a task the server says is not planned says why; one without the field says nothing (review H2)', () => {
    const data = sampleData();
    const [first, ...rest] = data.tasks;
    setup({ tasks: [{ ...first, not_planned: { reason: 'project_paused', project: { id: 'p1', name: 'Launch' } } }, ...rest] });
    const row = screen.getByText('Write report').closest('.task-row');
    expect(within(row).getByText('“Launch” is paused: not planned.')).toBeInTheDocument();
    expect(within(screen.getByText('Mow the lawn').closest('.task-row')).queryByText(/not planned/)).toBeNull();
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

  it('completing a task sends no version', async () => {
    const data = sampleData();
    const { server } = setup({ tasks: data.tasks.map((t) => ({ ...t, version: 7 })) });
    const row = screen.getByText('Write report').closest('.task-row');
    await userEvent.click(within(row).getByTitle('Complete'));
    expect(server.calls.find((c) => c.method === 'PATCH').body).toEqual({ status: 'done' });
  });

  it('a task is opened with Tab and Enter', async () => {
    const { props } = setup();
    const open = screen.getByRole('button', { name: 'Old chore' });
    while (document.activeElement !== open) await userEvent.tab();
    await userEvent.keyboard('{Enter}');
    expect(props.onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 't3' }));
  });

  it('clicking a row opens the editor', async () => {
    const { props } = setup();
    await userEvent.click(screen.getByText('Old chore'));
    expect(props.onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 't3' }));
  });

  it('reopening a completed task PATCHes it back to todo', async () => {
    const { server, props } = setup({ routes: { 'PATCH /tasks/t3': { task: {} } } });
    const row = screen.getByText('Old chore').closest('.task-row');
    await userEvent.click(within(row).getByTitle('Reopen'));
    expect(server.calls.find((c) => c.method === 'PATCH')).toMatchObject({ path: '/tasks/t3', body: { status: 'todo' } });
    expect(props.notify).toHaveBeenCalledWith('Task reopened');
  });

  it('new task and new project buttons call through', async () => {
    const { props } = setup();
    await userEvent.click(screen.getByRole('button', { name: '+ New task' }));
    await userEvent.click(screen.getByRole('button', { name: '+ Project' }));
    expect(props.onNew).toHaveBeenCalled();
    expect(props.onNewProject).toHaveBeenCalled();
  });
});

describe('<Tasks> ordering', () => {
  it('open tasks sort by their next block, then by deadline, then the rest', () => {
    const now = Date.now();
    const H = 60 * 60 * 1000;
    const task = (id, title, extra = {}) => ({ id, title, status: 'todo', priority: 'medium', category: 'work', duration_minutes: 60, deadline_ts: null, project_id: null, ...extra });
    const tasks = [
      task('a', 'No plan'),
      task('b', 'Due soon', { deadline_ts: now + 5 * H }),
      task('c', 'Later block'),
      task('d', 'Next block'),
      task('e', 'Finished launch', { status: 'done', project_id: 'p1' }),
    ];
    const blocks = [
      { id: 'x2', task_id: 'c', start_ts: now + 3 * H, end_ts: now + 4 * H },
      { id: 'x1', task_id: 'd', start_ts: now + H, end_ts: now + 2 * H },
      { id: 'x3', task_id: 'd', start_ts: now + 6 * H, end_ts: now + 7 * H },
    ];
    render(<Tasks tasks={tasks} health={{}} blocks={blocks} projectMap={{ p1: { id: 'p1', name: 'Launch', color: '#e17055' } }}
      refresh={vi.fn()} notify={vi.fn()} onEdit={vi.fn()} onNew={vi.fn()} onNewProject={vi.fn()} />);
    const titles = [...document.querySelectorAll('.task-title')].map((n) => n.textContent);
    expect(titles).toEqual(['Next block', 'Later block', 'Due soon', 'No plan', 'Finished launch']);
    const done = [...document.querySelectorAll('.task-row.done')][0];
    expect(done.querySelector('.dot').style.background).toBe('rgb(225, 112, 85)');
  });
});

describe('<Tasks> what does not fit', () => {
  const lateIssue = {
    kind: 'hard_deadline_miss', task_id: 't2', shortfall_minutes: 45, window: {},
    because: [
      { type: 'event', id: 'e1', title: 'Dentist', minutes: 60 },
      { type: 'task', id: 't1', title: 'Write report', minutes: 30 },
      { type: 'outside_hours', minutes: 120 },
    ],
    options: [{ action: 'reduce_estimate', minutes: 15 }],
  };
  const renderWith = (issues) => {
    const data = sampleData();
    render(<Tasks tasks={data.tasks} health={data.schedule.health} blocks={[]} issues={issues} projectMap={{}} refresh={vi.fn()} notify={vi.fn()} onEdit={vi.fn()} onNew={vi.fn()} onNewProject={vi.fn()} />);
    return screen.getByText('Mow the lawn').closest('.task-row');
  };

  it('a task that cannot meet its deadline says what is in the way', () => {
    const row = renderWith([lateIssue]);
    expect(within(row).getByText(/won't fit/)).toHaveTextContent("⚠ 45m won't fit before the deadline — Dentist (1h), Write report (30m)");
    expect(within(row).getByText(/won't fit/)).toHaveClass('danger');
    expect(within(row).queryByText(/doesn't fit/)).toBeNull();
  });

  it('only two reasons are shown in the row', () => {
    const row = renderWith([lateIssue]);
    expect(within(row).queryByText(/outside your hours/)).toBeNull();
  });

  it('an issue of a kind this app does not know leaves the usual warning', () => {
    const row = renderWith([{ ...lateIssue, kind: 'something_new' }]);
    expect(within(row).getByText(/1h doesn't fit/)).toBeInTheDocument();
  });

  it('an issue without reasons shows its headline alone', () => {
    const row = renderWith([{ ...lateIssue, because: [] }]);
    expect(within(row).getByText(/won't fit/)).toHaveTextContent(/^⚠ 45m won't fit before the deadline$/);
  });
});

describe('<Tasks> unhappy paths', () => {
  it('if completing fails, the user is told and nothing is refreshed', async () => {
    const { props } = setup({ routes: { 'PATCH /tasks/t1': fail(500, 'Database is locked') } });
    const row = screen.getByText('Write report').closest('.task-row');
    await userEvent.click(within(row).getByTitle('Complete'));
    expect(props.notify).toHaveBeenCalledWith("Couldn't update “Write report”: Database is locked");
    expect(props.refresh).not.toHaveBeenCalled();
  });

  it('no tasks shows a friendly empty state', () => {
    setup({ tasks: [] });
    expect(screen.getByText('Up next · 0')).toBeInTheDocument();
    expect(screen.getByText(/Nothing to do/)).toBeInTheDocument();
    expect(screen.queryByText(/Completed/)).toBeNull();
  });

  it('a task that misses its deadline says so', () => {
    const data = sampleData();
    render(<Tasks tasks={[data.tasks[1]]} health={{ t2: { atRisk: true, unscheduledMinutes: 0, missesDeadline: true } }} blocks={[]} projectMap={{}} refresh={vi.fn()} notify={vi.fn()} onEdit={vi.fn()} onNew={vi.fn()} onNewProject={vi.fn()} />);
    expect(screen.getByText(/misses deadline/)).toHaveClass('danger');
    expect(screen.getByText(/^Due /)).toHaveClass('danger');
  });

  it('the tasks view offers the inbox when there is one', async () => {
    const data = sampleData();
    const onInbox = vi.fn();
    render(<Tasks tasks={data.tasks} health={{}} blocks={[]} projectMap={{}} refresh={vi.fn()} notify={vi.fn()} onEdit={vi.fn()} onNew={vi.fn()} onNewProject={vi.fn()} inboxCount={2} onInbox={onInbox} />);
    await userEvent.click(screen.getByRole('button', { name: 'Inbox · 2' }));
    expect(onInbox).toHaveBeenCalledOnce();
  });

  it('...and shows no inbox button otherwise', () => {
    setup();
    expect(screen.queryByRole('button', { name: /Inbox/ })).toBeNull();
  });
});

describe('<Tasks> what day shape did (a server from P4 on)', () => {
  const row = (title) => screen.getByText(title).closest('.task-row');

  it('a task next to a shortened break says so', () => {
    setup({ relaxed: [{ rule: 'recovery', task_ids: ['t2'] }] });
    expect(within(row('Mow the lawn')).getByText(/^Breaks next to “Mow the lawn” are shortened/)).toBeInTheDocument();
    expect(within(row('Write report')).queryByText(/shortened/)).toBeNull();
  });

  it('a task that does not fit because of the night says so', () => {
    setup({ issues: [{ kind: 'no_room_in_horizon', task_id: 't2', shortfall_minutes: 60, window: {}, because: [{ type: 'sleep', minutes: 480 }], options: [] }] });
    expect(within(row('Mow the lawn')).getByText("⚠ 1h doesn't fit — 8h of that is night")).toBeInTheDocument();
  });

  it('a plan from an older server shows neither', () => {
    setup();
    expect(screen.queryByText(/shortened|dropped|kept free|night/)).toBeNull();
  });
});

describe('<Tasks> with projects (a server from 8a on)', () => {
  const base = (over) => {
    const data = sampleData();
    return { tasks: data.tasks, health: {}, blocks: [], projectMap: {}, refresh: vi.fn(), notify: vi.fn(), onEdit: vi.fn(), onNew: vi.fn(), onNewProject: vi.fn(), ...over };
  };

  it('two tabs, Tasks and Projects; the page says which is shown and hears a choice', async () => {
    const onTab = vi.fn();
    const { rerender } = render(<Tasks {...base({ projects: <p>the projects</p>, tab: 'tasks', onTab })} />);
    expect(screen.getAllByRole('tab').map((t) => [t.textContent, t.getAttribute('aria-selected')])).toEqual([['Tasks', 'true'], ['Projects', 'false']]);
    expect(screen.queryByText('the projects')).toBeNull();
    expect(screen.getByText('Up next · 2')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Projects' }));
    expect(onTab).toHaveBeenLastCalledWith('projects');
    rerender(<Tasks {...base({ projects: <p>the projects</p>, tab: 'projects', onTab })} />);
    expect(screen.getByText('the projects')).toBeInTheDocument();
    expect(screen.queryByText('Up next · 2')).toBeNull();
    await userEvent.click(screen.getByRole('tab', { name: 'Tasks' }));
    expect(onTab).toHaveBeenLastCalledWith('tasks');
  });

  it('a third tab, Home, with can.upkeep; it shows what the page gives it', async () => {
    const onTab = vi.fn();
    const { rerender } = render(<Tasks {...base({ projects: <p>the projects</p>, home: <p>the home</p>, tab: 'tasks', onTab })} />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Tasks', 'Projects', 'Home']);
    await userEvent.click(screen.getByRole('tab', { name: 'Home' }));
    expect(onTab).toHaveBeenLastCalledWith('home');
    rerender(<Tasks {...base({ projects: <p>the projects</p>, home: <p>the home</p>, tab: 'home', onTab })} />);
    expect(screen.getByText('the home')).toBeInTheDocument();
    expect(screen.queryByText('Up next · 2')).toBeNull();
    // Home alone (a server with upkeep and no projects tab): two tabs.
    rerender(<Tasks {...base({ home: <p>the home</p>, tab: 'projects', onTab })} />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Tasks', 'Home']);
    expect(screen.getByText('Up next · 2')).toBeInTheDocument();
  });

  it('an older server: no Home tab; a page left on Home shows the list', () => {
    render(<Tasks {...base({ projects: <p>the projects</p>, tab: 'home' })} />);
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Tasks', 'Projects']);
    expect(screen.getByText('Up next · 2')).toBeInTheDocument();
  });

  it('a server without can.projects: no tab, the list as before', () => {
    render(<Tasks {...base({ tab: 'projects' })} />);
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.getByText('Up next · 2')).toBeInTheDocument();
  });
});

describe('<Tasks> a task that waits (a server from 8b on)', () => {
  // Every time is built here from a fixed afternoon (Monday 14:00, local).
  const NOW = new Date(2030, 0, 7, 14, 0).getTime();
  beforeEach(() => vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true }));
  afterEach(() => vi.useRealTimers());
  const DAY = 24 * 60 * 60 * 1000;
  const rowOf = (title) => within(screen.getByText(title).closest('.task-row'));

  it('a waiting row says why, and It\'s here clears the wait, says so and reads again; the undo line follows the reply', async () => {
    const [first, ...rest] = sampleData(NOW).tasks;
    const waiting = { ...first, waiting_on: 'Sam', waiting_since: NOW - 2 * DAY, waiting: waitingOf(NOW, { since: NOW - 2 * DAY, follow_up_ts: NOW + 4 * DAY }), not_planned: { reason: 'waiting' } };
    const { server, props } = setup({ tasks: [waiting, ...rest], routes: { 'PATCH /tasks/t1': (req) => ({ task: { ...first, ...req.body }, journal: { id: 'j1', summary: '“Write report” no longer waits', undoable: true } }) } });
    expect(rowOf('Write report').getByText('Waits on Sam since Sat · I\'ll ask Fri')).toBeInTheDocument();
    expect(rowOf('Write report').getByText('Not planned while it waits.')).toBeInTheDocument();
    await userEvent.click(rowOf('Write report').getByRole('button', { name: 'It\'s here' }));
    expect(server.calls.filter((c) => c.method === 'PATCH').map((c) => [c.path, c.body])).toEqual([['/tasks/t1', { waiting_on: null }]]);
    expect(props.notify).toHaveBeenCalledWith('“Write report” no longer waits.');
    expect(props.refresh).toHaveBeenCalled();
    expect(props.onEdit).not.toHaveBeenCalled();
  });

  it('review L3: It\'s here on a task that also comes after another says, from the reply, what it waits for now', async () => {
    const [first, ...rest] = sampleData(NOW).tasks;
    const after = { id: 't9', title: 'Order parts' };
    const waiting = { ...first, waiting_on: 'Sam', after_task_id: 't9', waiting: waitingOf(NOW, { after }) };
    const still = waitingOf(NOW, { on: null, since: null, after });
    const { props } = setup({ tasks: [waiting, ...rest], routes: { 'PATCH /tasks/t1': (req) => ({ task: { ...first, ...req.body, after_task_id: 't9', waiting: still }, journal: null }) } });
    await userEvent.click(rowOf('Write report').getByRole('button', { name: 'It\'s here' }));
    expect(props.notify).toHaveBeenCalledWith('“Write report” no longer waits on Sam. After “Order parts”.');
  });

  it('It\'s here refused says so and changes nothing', async () => {
    const [first, ...rest] = sampleData(NOW).tasks;
    const { props } = setup({ tasks: [{ ...first, waiting: waitingOf(NOW) }, ...rest], routes: { 'PATCH /tasks/t1': fail(409, 'Changed elsewhere') } });
    await userEvent.click(rowOf('Write report').getByRole('button', { name: 'It\'s here' }));
    expect(props.notify).toHaveBeenCalledWith('Couldn\'t update “Write report”: Changed elsewhere');
    expect(props.refresh).not.toHaveBeenCalled();
  });

  it('a dated waiting row says it stays planned; one after a task has no It\'s here; a circle says it is planned', () => {
    const [first, second, third] = sampleData(NOW).tasks;
    setup({ tasks: [
      { ...first, deadline_ts: NOW + 4 * DAY, waiting: waitingOf(NOW, { planned: true }) },
      { ...second, deadline_ts: null, waiting: waitingOf(NOW, { on: null, after: { id: 't9', title: 'Draft' } }), not_planned: { reason: 'waiting' } },
      { ...third, status: 'todo', title: 'Old chore', waiting: waitingOf(NOW, { on: null, after: { id: 't1', title: 'Write report' }, circular: true, planned: true }) },
    ] });
    expect(rowOf('Write report').getByText('Waits on Sam · planned, it is due Fri')).toBeInTheDocument();
    expect(rowOf('Write report').queryByText(/not planned/i)).toBeNull();
    expect(rowOf('Mow the lawn').getByText('After “Draft”')).toBeInTheDocument();
    expect(rowOf('Mow the lawn').queryByRole('button', { name: 'It\'s here' })).toBeNull();
    expect(rowOf('Old chore').getByText('After “Write report”, which is after this: planned')).toBeInTheDocument();
    expect(rowOf('Old chore').queryByRole('button', { name: 'It\'s here' })).toBeNull();
  });

  it('an 8a server\'s not_planned is drawn as before; a newer server\'s unknown reason draws nothing and breaks nothing; a done task says nothing of a wait', () => {
    const [first, second, third] = sampleData(NOW).tasks;
    setup({ tasks: [
      { ...first, not_planned: { reason: 'project_paused', project: { id: 'p1', name: 'Launch' } } },
      { ...second, not_planned: { reason: 'tide_out', project: { id: 'p1', name: 'Launch' } } },
      { ...third, waiting: waitingOf(NOW), not_planned: { reason: 'waiting' } },
    ] });
    expect(rowOf('Write report').getByText('“Launch” is paused: not planned.')).toBeInTheDocument();
    expect(rowOf('Mow the lawn').queryByText(/planned|Launch/)).toBeNull();
    expect(rowOf('Old chore').queryByText(/Waits|planned/)).toBeNull();
    expect(rowOf('Old chore').queryByRole('button', { name: 'It\'s here' })).toBeNull();
  });
});
