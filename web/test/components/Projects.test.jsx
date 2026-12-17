// The Projects tab (a server from 8a on, `can.projects`): what is active, paused, an idea or finished
// lately; the question asked at the limit; a pause that says what left the plan and can be undone.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Projects from '../../src/components/Projects.jsx';
import UndoBar from '../../src/components/UndoBar.jsx';
import { installFakeServer, projectRow, overLimit, fail, offline, H } from '../fakeServer.js';

const DAY = 24 * H;
const journal = (summary) => ({ id: 'j1', summary, undoable: true });

function setup({ projects, routes = {}, limit = 3, ...props } = {}) {
  const server = installFakeServer({ routes });
  const handlers = { refresh: vi.fn(async () => {}), notify: vi.fn(), onEdit: vi.fn(), onStart: vi.fn() };
  const utils = render(<><Projects projects={projects} limit={limit} {...handlers} {...props} /><UndoBar onUndone={() => {}} /></>);
  return { server, ...handlers, ...utils };
}
const group = (title) => within(screen.getByRole('region', { name: title }));
const row = (name) => within(screen.getByText(name, { selector: '.project-name' }).closest('.project-item'));
const sent = (server, method, path) => server.calls.filter((c) => c.method === method && c.path === path).map((c) => c.body);

describe('<Projects>', () => {
  it('the groups, in order, empty ones hidden; the count against the limit in plain words', () => {
    const now = Date.now();
    const { rerender } = setup({
      projects: [
        projectRow({ id: 'p1', name: 'Launch', last_checkpoint: { id: 'c1', at: now - H, text: 'Wrote the intro.\nNext time I need to send it.', next: 'Next time I need to send it' } }),
        projectRow({ id: 'p2', name: 'Garden', status: 'paused', dated_tasks: 1 }),
        projectRow({ id: 'p3', name: 'Novel', status: 'idea', note: 'A story about a lighthouse.\nMaybe a sequel.', next_task: null, open_tasks: 0 }),
        projectRow({ id: 'p4', name: 'Taxes', status: 'done', status_at: now - 2 * DAY }),
        projectRow({ id: 'p5', name: 'Old', status: 'dropped', status_at: now - 40 * DAY }),
      ],
    });
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual(['Active', 'Paused', 'Ideas', 'Finished lately']);
    expect(group('Active').getByText('1 active · limit 3')).toBeInTheDocument();
    expect(row('Launch').getByText('Write report')).toBeInTheDocument();
    expect(row('Launch').getByText(/Next time I need to send it$/)).toBeInTheDocument();
    expect(row('Garden').getByText('1 task with a date stays planned')).toBeInTheDocument();
    expect(row('Garden').getByRole('button', { name: 'Activate' })).toBeInTheDocument();
    expect(row('Novel').getByText('A story about a lighthouse.')).toBeInTheDocument();
    expect(row('Novel').getByRole('button', { name: 'Drop' })).toBeInTheDocument();
    expect(row('Taxes').getByText('Finished')).toBeInTheDocument();
    // Dropped more than thirty days ago: in the Earlier fold, closed, still in reach (review M5).
    const earlier = screen.getByText('Earlier · 1').closest('details');
    expect(earlier).not.toHaveAttribute('open');
    expect(within(earlier).getByText('Old', { selector: '.project-name' })).toBeInTheDocument();
    // Over the limit: the same plain words, no colour of alarm.
    rerender(<Projects projects={['a', 'b', 'c', 'd'].map((id) => projectRow({ id, name: id }))} limit={3} refresh={vi.fn()} notify={vi.fn()} onEdit={vi.fn()} />);
    const over = screen.getByText('4 active · limit 3');
    expect(over.className).not.toMatch(/danger|warn/);
    expect(screen.queryByRole('region', { name: 'Paused' })).toBeNull();
    // Without the limit (a server that does not send it): the count alone.
    rerender(<Projects projects={[projectRow()]} refresh={vi.fn()} notify={vi.fn()} onEdit={vi.fn()} />);
    expect(screen.getByText('1 active')).toBeInTheDocument();
    rerender(<Projects projects={[]} refresh={vi.fn()} notify={vi.fn()} onEdit={vi.fn()} />);
    expect(screen.getByText('No projects. A new one starts active; an idea can wait here without being planned.')).toBeInTheDocument();
  });

  it('a project finished long ago opens from the Earlier fold, and can be activated again (review M5)', async () => {
    const now = Date.now();
    const old = projectRow({ id: 'p5', name: 'Old', status: 'done', status_at: now - 90 * DAY });
    const { server, onEdit } = setup({
      projects: [projectRow(), old],
      routes: { 'PATCH /projects/p5': (req) => ({ ...old, ...req.body, journal: journal('‘Old’ activated') }) },
    });
    await userEvent.click(screen.getByText('Earlier · 1'));
    expect(screen.getByText('Earlier · 1').closest('details')).toHaveAttribute('open');
    await userEvent.click(row('Old').getByText('Old'));
    expect(onEdit).toHaveBeenCalledWith(old);
    await userEvent.click(row('Old').getByRole('button', { name: 'Activate' }));
    await waitFor(() => expect(sent(server, 'PATCH', '/projects/p5')).toEqual([{ status: 'active' }]));
  });

  it('a fourth activation shows the facts and keeps it as an idea by default', async () => {
    const { server, refresh } = setup({
      projects: [projectRow()],
      routes: { 'POST /projects': (req) => (req.body.status === 'active' ? overLimit() : { ...projectRow({ id: 'p9', name: req.body.name, status: 'idea' }), journal: journal('Project ‘Boat’ added') }) },
    });
    await userEvent.click(screen.getByRole('button', { name: 'New project' }));
    await userEvent.type(screen.getByLabelText('Name'), 'Boat');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Over the limit' }));
    expect(dialog.getByText(/That would be 4 active projects; your limit is 3\./)).toBeInTheDocument();
    expect(dialog.getByText('“Launch”')).toBeInTheDocument();
    expect(dialog.getByText(/45 min left · worked on today/)).toBeInTheDocument();
    expect(dialog.getByText('It would add 2 h of work in the next seven days.')).toBeInTheDocument();
    const keep = dialog.getByRole('button', { name: 'Keep as an idea' });
    expect(keep).toHaveFocus();
    expect(dialog.getAllByRole('button')[0]).toBe(keep);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent(server, 'POST', '/projects')).toEqual([{ name: 'Boat', status: 'active' }, { name: 'Boat', status: 'idea' }]);
    expect(refresh).toHaveBeenCalled();
    expect(await screen.findByText(/Project ‘Boat’ added/)).toBeInTheDocument();
  });

  it('a new project at the limit, made instead of one or anyway; an empty name sends nothing; an idea dropped', async () => {
    const { server } = setup({
      projects: [projectRow({ id: 'p8', name: 'Novel', status: 'idea' })],
      routes: {
        'POST /projects': (req) => (req.body.instead || req.body.force ? { ...projectRow({ id: 'p9', name: req.body.name }), journal: journal('Project added') } : overLimit()),
        'PATCH /projects/p8': () => ({ ...projectRow({ id: 'p8', name: 'Novel', status: 'dropped' }), journal: journal('‘Novel’ dropped'), left: { unplanned: 0, dated: [] } }),
      },
    });
    await userEvent.click(screen.getByRole('button', { name: 'New project' }));
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(sent(server, 'POST', '/projects')).toEqual([]);
    for (const [name, way] of [['Boat', 'Activate instead'], ['Shed', 'Activate anyway']]) {
      if (!screen.queryByLabelText('Name')) await userEvent.click(screen.getByRole('button', { name: 'New project' }));
      await userEvent.type(screen.getByLabelText('Name'), name);
      await userEvent.click(screen.getByRole('button', { name: 'Create' }));
      await userEvent.click(within(await screen.findByRole('dialog', { name: 'Over the limit' })).getByRole('button', { name: way }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.queryByLabelText('Name')).toBeNull();
    }
    expect(sent(server, 'POST', '/projects')).toEqual([
      { name: 'Boat', status: 'active' }, { name: 'Boat', status: 'active', instead: 'p2' }, { name: 'Shed', status: 'active' }, { name: 'Shed', status: 'active', force: true },
    ]);
    await userEvent.click(row('Novel').getByRole('button', { name: 'Drop' }));
    await waitFor(() => expect(sent(server, 'PATCH', '/projects/p8')).toEqual([{ status: 'dropped' }]));
  });

  it('instead pauses the chosen one, the one longest untouched chosen first', async () => {
    const { server } = setup({
      projects: [projectRow({ id: 'p4', name: 'Boat', status: 'paused' })],
      routes: { 'PATCH /projects/p4': (req) => (req.body.instead ? { ...projectRow({ id: 'p4', name: 'Boat' }), journal: journal('‘Boat’ activated instead of ‘Taxes’'), left: { unplanned: 0, dated: [] } } : overLimit()) },
    });
    await userEvent.click(row('Boat').getByRole('button', { name: 'Activate' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Over the limit' }));
    expect(dialog.getByRole('button', { name: 'Leave it paused' })).toHaveFocus();
    const choice = dialog.getByLabelText('Instead of');
    expect(choice).toHaveValue('p2');
    await userEvent.selectOptions(choice, 'p3');
    await userEvent.click(dialog.getByRole('button', { name: 'Activate instead' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent(server, 'PATCH', '/projects/p4')).toEqual([{ status: 'active' }, { status: 'active', instead: 'p3' }]);
    expect(await screen.findByText(/‘Boat’ activated instead of ‘Taxes’/)).toBeInTheDocument();
  });

  it('anyway forces; leaving it as it is sends nothing more; an idea is left an idea', async () => {
    const { server } = setup({
      projects: [projectRow({ id: 'p4', name: 'Boat', status: 'idea' })],
      routes: { 'PATCH /projects/p4': (req) => (req.body.force ? { ...projectRow({ id: 'p4', name: 'Boat' }), journal: journal('‘Boat’ activated') } : overLimit(Date.now(), { suggest: { finish: null, pause: null }, said: undefined, impact: null })) },
    });
    await userEvent.click(row('Boat').getByRole('button', { name: 'Activate' }));
    let dialog = within(await screen.findByRole('dialog', { name: 'Over the limit' }));
    expect(dialog.getByText('That would be 4 active projects. Your limit is 3.')).toBeInTheDocument();
    await userEvent.click(dialog.getByRole('button', { name: 'Keep as an idea' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(row('Boat').getByRole('button', { name: 'Activate' }));
    dialog = within(await screen.findByRole('dialog', { name: 'Over the limit' }));
    expect(dialog.getByLabelText('Instead of')).toHaveValue('p1');
    await userEvent.click(dialog.getByRole('button', { name: 'Activate anyway' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent(server, 'PATCH', '/projects/p4')).toEqual([{ status: 'active' }, { status: 'active' }, { status: 'active', force: true }]);
  });

  it('a pause says what left the plan and can be undone', async () => {
    const now = Date.now();
    const { server, refresh } = setup({
      projects: [projectRow()],
      routes: {
        'PATCH /projects/p1': () => ({ ...projectRow({ status: 'paused' }), journal: journal('‘Launch’ paused'), schedule: { blocks: [] }, left: { unplanned: 2, dated: [{ task_id: 't2', title: 'Report', deadline_ts: now + DAY }] } }),
        'POST /journal/j1/undo': { ok: true, schedule: { blocks: [] } },
      },
    });
    await userEvent.click(row('Launch').getByText('More'));
    await userEvent.click(row('Launch').getByRole('button', { name: 'Pause' }));
    expect(await screen.findByText('2 tasks left the plan. “Report” has a date and stays planned.')).toBeInTheDocument();
    expect(sent(server, 'PATCH', '/projects/p1')).toEqual([{ status: 'paused' }]);
    expect(refresh).toHaveBeenCalled();
    const bar = within(document.querySelector('.undo-bar'));
    expect(bar.getByText(/‘Launch’ paused/)).toBeInTheDocument();
    await userEvent.click(bar.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Taken back')).toBeInTheDocument();
    expect(server.calls.some((c) => c.method === 'POST' && c.path === '/journal/j1/undo')).toBe(true);
  });

  it('Finish and Drop change the state; Note and Edit open the project; a failure is said', async () => {
    const { server, onEdit, notify } = setup({
      projects: [projectRow()],
      routes: { 'PATCH /projects/p1': (req) => (req.body.status === 'dropped' ? fail(400, 'Invalid status')() : { ...projectRow({ status: req.body.status }), journal: journal('‘Launch’ finished'), left: { unplanned: 1, dated: [] } }) },
    });
    const more = () => userEvent.click(row('Launch').getByText('More'));
    await more();
    await userEvent.click(row('Launch').getByRole('button', { name: 'Note' }));
    expect(onEdit).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'p1' }), { note: true });
    await userEvent.click(row('Launch').getByRole('button', { name: 'Edit' }));
    expect(onEdit).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'p1' }));
    await userEvent.click(row('Launch').getByRole('button', { name: 'Drop' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith("Couldn't change “Launch”: Invalid status"));
    await userEvent.click(row('Launch').getByRole('button', { name: 'Finish' }));
    await userEvent.click(row('Launch').getByRole('button', { name: 'Finish it' }));
    expect(await screen.findByText('1 task left the plan.')).toBeInTheDocument();
    expect(sent(server, 'PATCH', '/projects/p1')).toEqual([{ status: 'dropped' }, { status: 'done' }]);
  });

  it('finishing with tasks open says how many stay open, and "done when" when it was said; with neither it finishes at once', async () => {
    const { server } = setup({
      projects: [projectRow({ open_tasks: 3, done_when: 'The site is live' }), projectRow({ id: 'p2', name: 'Shed', open_tasks: 0, next_task: null })],
      routes: { 'PATCH /projects/p1': () => ({ ...projectRow({ status: 'done' }), journal: journal('‘Launch’ finished') }), 'PATCH /projects/p2': () => ({ ...projectRow({ id: 'p2', status: 'done' }), journal: journal('‘Shed’ finished') }) },
    });
    await userEvent.click(row('Launch').getByText('More'));
    await userEvent.click(row('Launch').getByRole('button', { name: 'Finish' }));
    expect(row('Launch').getByText('Done when: The site is live')).toBeInTheDocument();
    expect(row('Launch').getByText('3 tasks stay open. They leave the plan unless they have a date.')).toBeInTheDocument();
    await userEvent.click(row('Launch').getByRole('button', { name: 'Cancel' }));
    expect(row('Launch').queryByText(/Done when/)).toBeNull();
    expect(sent(server, 'PATCH', '/projects/p1')).toEqual([]);
    await userEvent.click(row('Shed').getByText('More'));
    await userEvent.click(row('Shed').getByRole('button', { name: 'Finish' }));
    await waitFor(() => expect(sent(server, 'PATCH', '/projects/p2')).toEqual([{ status: 'done' }]));
  });

  it('Finish and Drop with tasks that have a date ask once what becomes of them, keeping them planned first (review M6)', async () => {
    const { server } = setup({
      canDated: true,
      projects: [projectRow({ open_tasks: 2, dated_tasks: 2 }), projectRow({ id: 'p2', name: 'Shed', open_tasks: 1, dated_tasks: 1, next_task: null })],
      routes: {
        'PATCH /projects/p1': (req) => ({ ...projectRow({ status: req.body.status }), journal: journal('‘Launch’ finished') }),
        'PATCH /projects/p2': (req) => ({ ...projectRow({ id: 'p2', status: req.body.status }), journal: journal('‘Shed’ dropped') }),
      },
    });
    await userEvent.click(row('Launch').getByText('More'));
    await userEvent.click(row('Launch').getByRole('button', { name: 'Finish' }));
    const finish = within(row('Launch').getByRole('group', { name: 'Finish' }));
    expect(finish.getByText('2 tasks have a date, and stay planned unless you say otherwise.')).toBeInTheDocument();
    expect(finish.getByRole('button', { name: 'Keep them planned' })).toHaveFocus();
    await userEvent.click(finish.getByRole('button', { name: 'Mark them done' }));
    await waitFor(() => expect(sent(server, 'PATCH', '/projects/p1')).toEqual([{ status: 'done', dated: 'done' }]));
    await userEvent.click(row('Launch').getByRole('button', { name: 'Finish' }));
    await userEvent.click(row('Launch').getByRole('button', { name: 'Keep them planned' }));
    await waitFor(() => expect(sent(server, 'PATCH', '/projects/p1')).toHaveLength(2));
    expect(sent(server, 'PATCH', '/projects/p1')[1]).toEqual({ status: 'done', dated: 'keep' });
    await userEvent.click(row('Shed').getByText('More'));
    await userEvent.click(row('Shed').getByRole('button', { name: 'Drop' }));
    const drop = within(row('Shed').getByRole('group', { name: 'Drop' }));
    expect(drop.getByText('1 task has a date, and stays planned unless you say otherwise.')).toBeInTheDocument();
    expect(drop.getByRole('button', { name: 'Mark it done' })).toBeInTheDocument();
    await userEvent.click(drop.getByRole('button', { name: 'Cancel' }));
    expect(sent(server, 'PATCH', '/projects/p2')).toEqual([]);
    await userEvent.click(row('Shed').getByRole('button', { name: 'Drop' }));
    await userEvent.click(row('Shed').getByRole('button', { name: 'Remove its date' }));
    await waitFor(() => expect(sent(server, 'PATCH', '/projects/p2')).toEqual([{ status: 'dropped', dated: 'undate' }]));
  });

  it('a server that cannot be asked about dated tasks: Drop is at once and Finish asks as before', async () => {
    const { server } = setup({ projects: [projectRow({ open_tasks: 0, dated_tasks: 1, next_task: null })], routes: { 'PATCH /projects/p1': () => ({ ...projectRow({ status: 'dropped' }), journal: journal('‘Launch’ dropped') }) } });
    await userEvent.click(row('Launch').getByText('More'));
    await userEvent.click(row('Launch').getByRole('button', { name: 'Drop' }));
    await waitFor(() => expect(sent(server, 'PATCH', '/projects/p1')).toEqual([{ status: 'dropped' }]));
  });

  it('Start starts a session on the next task; without sessions or offline there is none', async () => {
    const { onStart, rerender } = setup({ projects: [projectRow()] });
    await userEvent.click(row('Launch').getByRole('button', { name: 'Start Write report' }));
    expect(onStart).toHaveBeenCalledWith('t1');
    rerender(<Projects projects={[projectRow()]} refresh={vi.fn()} notify={vi.fn()} onEdit={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /^Start/ })).toBeNull();
    rerender(<Projects projects={[projectRow()]} offline refresh={vi.fn()} notify={vi.fn()} onEdit={vi.fn()} onStart={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /^Start/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'New project' })).toBeDisabled();
    // An active project with nothing open says so.
    rerender(<Projects projects={[projectRow({ next_task: null, open_tasks: 0 })]} refresh={vi.fn()} notify={vi.fn()} onEdit={vi.fn()} />);
    expect(screen.getByText('Nothing open')).toBeInTheDocument();
  });

  it('a new project: asked for by the page, cancelled, refused, or out of reach', async () => {
    const { server, notify, refresh, rerender } = setup({
      projects: [],
      routes: { 'POST /projects': (req) => (req.body.name === 'Down' ? offline()() : req.body.name === 'Bad' ? fail(400, 'Name is required')() : { ...projectRow({ id: 'p9', name: req.body.name }), journal: journal('Project added') }) },
    });
    // The page asks (the sidebar's +): the field opens with the name focused.
    rerender(<Projects projects={[]} asked={1} refresh={refresh} notify={notify} onEdit={vi.fn()} />);
    expect(screen.getByLabelText('Name')).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Name')).toBeNull();
    for (const name of ['Bad', 'Down']) {
      await userEvent.click(screen.getByRole('button', { name: 'New project' }));
      await userEvent.clear(screen.getByLabelText('Name'));
      await userEvent.type(screen.getByLabelText('Name'), name);
      await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    }
    await waitFor(() => expect(notify).toHaveBeenCalledWith('Flow could not reach the server. Nothing was changed.'));
    expect(notify).toHaveBeenCalledWith("Couldn't make “Bad”: Name is required");
    expect(screen.getByLabelText('Name')).toHaveValue('Down'); // the name stays to send again
    await userEvent.clear(screen.getByLabelText('Name'));
    await userEvent.type(screen.getByLabelText('Name'), 'Boat{Enter}');
    await waitFor(() => expect(screen.queryByLabelText('Name')).toBeNull());
    expect(sent(server, 'POST', '/projects').map((b) => b.name)).toEqual(['Bad', 'Down', 'Boat']);
  });

  it('a newer server\'s unknown state is listed under its own word and breaks nothing', () => {
    setup({ projects: [projectRow({ id: 'p7', name: 'Shed', status: 'waiting' }), projectRow()] });
    expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual(['Active', 'Waiting']);
    expect(row('Shed').queryAllByRole('button').map((b) => b.textContent)).toEqual(['Shed']);
  });
});

describe('<Projects> what an active project lacks (a server from 8b on)', () => {
  it('a mark is one quiet line, nearly done beside it, with what waits; a paused project has none; an 8a row has none', () => {
    setup({ projects: [
      projectRow({ id: 'p1', name: 'Launch', waiting_tasks: 2, next_block_at: null, marks: [{ kind: 'nearly_done', said: 'Nearly done: 45 minutes left in 1 task.', open_tasks: 1, left_minutes: 45 }, { kind: 'untouched', said: 'Not touched for 3 weeks.', days: 22 }] }),
      projectRow({ id: 'p2', name: 'Garden', status: 'paused', waiting_tasks: 1, marks: [{ kind: 'no_next', said: 'No next step.' }] }),
      projectRow({ id: 'p3', name: 'Boat' }),
      projectRow({ id: 'p4', name: 'Kiln', waiting_tasks: 1, marks: [] }),
    ] });
    const line = row('Launch').getByText('Not touched for 3 weeks. · Nearly done: 45 minutes left in 1 task. · 2 waiting');
    expect(line).toHaveClass('hint');
    expect(line).not.toHaveClass('danger');
    expect(row('Garden').queryByText(/No next step|waiting/)).toBeNull();
    expect(row('Boat').queryByText(/waiting|touched|next step/i)).toBeNull();
    expect(row('Kiln').getByText('1 waiting')).toBeInTheDocument();
  });

  it('Phase 11\'s two marks are said in the server\'s words, with the view\'s new counts, and a later kind or one without words breaks nothing', () => {
    const counts = { focus_minutes_14d: 320, done_14d: 0, added_14d: 6 };
    setup({ projects: [
      projectRow({ id: 'p1', name: 'Launch', waiting_tasks: 0, ...counts, marks: [{ kind: 'no_finish', said: 'Time has gone in and nothing was finished in two weeks.', focus_minutes: 320 }] }),
      projectRow({ id: 'p2', name: 'Shed', waiting_tasks: 0, ...counts, done_14d: 2, marks: [{ kind: 'growing', said: 'Growing: 6 tasks added in two weeks, 2 done.', added: 6, done: 2 }, { kind: 'nearly_done', said: 'Nearly done: 45 minutes left in 1 task.' }] }),
      projectRow({ id: 'p3', name: 'Boat', waiting_tasks: 1, marks: [{ kind: 'a_later_kind', facts: { n: 1 } }, { kind: 'another_later_kind', said: 'Something later.' }] }),
    ] });
    expect(row('Launch').getByText('Time has gone in and nothing was finished in two weeks.')).toHaveClass('hint');
    expect(row('Shed').getByText('Growing: 6 tasks added in two weeks, 2 done. · Nearly done: 45 minutes left in 1 task.')).toBeInTheDocument();
    expect(row('Boat').getByText('Something later. · 1 waiting')).toBeInTheDocument();
  });

  it('a newer server\'s mark this page does not know prints its words and breaks nothing', () => {
    setup({ projects: [projectRow({ id: 'p1', name: 'Launch', waiting_tasks: 0, marks: [{ kind: 'gathering_dust', said: 'Dusty.' }] })] });
    expect(row('Launch').getByText('Dusty.')).toBeInTheDocument();
  });
});
