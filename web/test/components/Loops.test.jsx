// "Am I forgetting anything?" (a server from 8b on, `can.loops`): a quiet link on Today that reads
// GET /open-loops when opened, each time, and closes when asked a second time. An answer, never an
// alert: nothing is read until it is asked for. Every time is built here from a fixed afternoon.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Loops from '../../src/components/Loops.jsx';
import { installFakeServer, fail, offline } from '../fakeServer.js';

const NOW = new Date(2030, 0, 7, 14, 0).getTime(); // Monday 14:00, local
const DAY = 24 * 60 * 60 * 1000;
beforeEach(() => vi.useFakeTimers({ now: NOW, shouldAdvanceTime: true }));
afterEach(() => vi.useRealTimers());

const HOMES = { planned: 14, waiting: 3, project_not_active: 6, no_room: 2, nothing_left: 0, unplaced: 0 };
const answer = (over = {}) => ({
  at: NOW, complete: true, unknowns: [], homes: HOMES,
  groups: [
    { kind: 'dates', count: 1, items: [{ task_id: 't4', title: 'Report', deadline_ts: NOW + 4 * DAY, deadline_kind: 'hard', short_minutes: 45, waiting: false }] },
    { kind: 'waiting', count: 7, items: ['a', 'b', 'c', 'd', 'e'].map((id, i) => ({ task_id: `w${id}`, title: `Wait ${i + 1}`, on: 'Sam', after: null, since: NOW - 2 * DAY, follow_up_ts: null, deadline_ts: null, flags: [] })) },
    { kind: 'projects', count: 2, items: [{ mark: 'over_limit', active: 4, limit: 3 }, { project_id: 'p2', name: 'Garden', mark: 'no_next', said: 'No next step.' }] },
  ],
  said: '1 date does not fit: ‘Report’, Friday. 7 things wait, the first ‘Wait 1’ on Sam. 4 projects are active, over the limit of 3. More in Flow.',
  ...over,
});
const reads = (server) => server.calls.filter((c) => c.path === '/open-loops');
/** Lets a reply on its way land (its JSON read, its state set). */
const settle = () => act(() => new Promise((resolve) => { setTimeout(resolve, 30); }));
const link = () => screen.getByRole('button', { name: 'Am I forgetting anything?' });

function show(routes, props = {}) {
  const server = installFakeServer({ routes });
  const handlers = { onOpenTask: vi.fn(), onOpenProject: vi.fn() };
  const view = render(<Loops now={NOW} {...handlers} {...props} />);
  return { server, ...handlers, ...view };
}

describe('<Loops>', () => {
  it('the link reads when opened and not before, each time, and closes when asked a second time', async () => {
    const { server } = show({ 'GET /open-loops': answer() });
    expect(reads(server)).toHaveLength(0);
    expect(link()).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(link());
    expect(await screen.findByText(/^1 date does not fit/)).toBeInTheDocument();
    expect(link()).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(link());
    expect(screen.queryByText(/^1 date does not fit/)).toBeNull();
    await userEvent.click(link());
    await screen.findByText(/^1 date does not fit/);
    expect(reads(server)).toHaveLength(2);
  });

  it('each group with its count and at most what the server listed, "and N more", and an item opens its task or its project', async () => {
    const { onOpenTask, onOpenProject } = show({ 'GET /open-loops': answer() });
    await userEvent.click(link());
    const dates = within(await screen.findByRole('region', { name: 'Dates that do not fit' }));
    expect(dates.getByText('Dates that do not fit · 1')).toBeInTheDocument();
    await userEvent.click(dates.getByRole('button', { name: '“Report”, due Fri · 45 min short' }));
    expect(onOpenTask).toHaveBeenCalledWith('t4');
    const waiting = within(screen.getByRole('region', { name: 'Waiting' }));
    expect(waiting.getByText('Waiting · 7')).toBeInTheDocument();
    expect(waiting.getAllByRole('listitem')).toHaveLength(5);
    expect(waiting.getByText('and 2 more')).toBeInTheDocument();
    const projects = within(screen.getByRole('region', { name: 'Projects' }));
    expect(projects.getByText('4 projects are active; the limit is 3.')).toBeInTheDocument();
    expect(projects.queryByRole('button', { name: /limit/ })).toBeNull();
    await userEvent.click(projects.getByRole('button', { name: '“Garden”: No next step.' }));
    expect(onOpenProject).toHaveBeenCalledWith('p2');
  });

  it('not complete: the reason is the first line, and nothing says that nothing is open', async () => {
    show({ 'GET /open-loops': answer({
      complete: false, unknowns: [{ type: 'captures_pending', count: 2 }], groups: [],
      said: 'I cannot be sure: 2 thoughts are not sorted. Nothing I know of is open.',
    }) });
    await userEvent.click(link());
    const said = await screen.findByRole('status');
    expect(said.firstChild).toHaveTextContent('Flow cannot be sure: 2 things you said are not sorted.');
    expect(screen.queryByText(/Nothing I know of is open/)).toBeNull();
  });

  it('complete and empty: the server\'s "Nothing I know of is open."', async () => {
    show({ 'GET /open-loops': answer({ groups: [], said: 'Nothing I know of is open. 14 tasks are planned.' }) });
    await userEvent.click(link());
    expect(await screen.findByText('Nothing I know of is open. 14 tasks are planned.')).toBeInTheDocument();
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('an item of the inbox and a group this page does not know are listed plainly, and break nothing', async () => {
    show({ 'GET /open-loops': answer({ groups: [
      { kind: 'inbox', count: 1, items: [{ id: 'i1', kind: 'idea', title: 'A boat', created_at: NOW - DAY }] },
      { kind: 'side_quests', count: 1, items: [{ task_id: 't9', title: 'Kite' }] },
    ] }) });
    await userEvent.click(link());
    expect(within(await screen.findByRole('region', { name: 'In the inbox' })).getByText('“A boat” (idea)')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Side quests' })).getByRole('button', { name: '“Kite”' })).toBeInTheDocument();
  });

  it('review M1: tasks with no time left, in finished projects, and the count in paused ones are shown; a count alone has no list', async () => {
    const { onOpenTask } = show({ 'GET /open-loops': answer({ groups: [
      { kind: 'nothing_left', count: 1, items: [{ task_id: 't1', title: 'Tiles' }] },
      { kind: 'closed_projects', count: 1, items: [{ task_id: 't2', title: 'Paint', project: { id: 'p', name: 'Kitchen', status: 'done' } }] },
      { kind: 'resting_projects', count: 3, items: [] },
    ], said: '1 task has no time left and is not marked done: ‘Tiles’. More in Flow.' }) });
    await userEvent.click(link());
    await userEvent.click(within(await screen.findByRole('region', { name: 'No time left, not marked done' })).getByRole('button', { name: '“Tiles”' }));
    expect(onOpenTask).toHaveBeenCalledWith('t1');
    expect(within(screen.getByRole('region', { name: 'In finished or dropped projects' })).getByRole('button', { name: '“Paint” · in “Kitchen”, finished' })).toBeInTheDocument();
    const resting = within(screen.getByRole('region', { name: 'In paused projects or ideas' }));
    expect(resting.getByText('In paused projects or ideas · 3')).toBeInTheDocument();
    expect(resting.queryByRole('list')).toBeNull();
    expect(resting.queryByText(/more/)).toBeNull();
  });

  it('review L4: a slow first reply does not replace a later one, nor open what was closed', async () => {
    const releases = [];
    const { server } = show({ 'GET /open-loops': () => new Promise((resolve) => { releases.push(resolve); }) });
    await userEvent.click(link()); // opened: read 1
    await userEvent.click(link()); // closed
    await userEvent.click(link()); // opened again: read 2
    expect(reads(server)).toHaveLength(2);
    releases[1](answer({ said: 'The later answer.' }));
    expect(await screen.findByText('The later answer.')).toBeInTheDocument();
    releases[0](answer({ said: 'The first answer.' }));
    await settle();
    expect(screen.queryByText('The first answer.')).toBeNull();
    expect(screen.getByText('The later answer.')).toBeInTheDocument();
    // Closed while a read is on its way: the reply opens nothing.
    await userEvent.click(link());
    await userEvent.click(link());
    await userEvent.click(link());
    releases[2](answer({ said: 'Too late.' }));
    await settle();
    expect(screen.queryByText('Too late.')).toBeNull();
    expect(link()).toHaveAttribute('aria-expanded', 'false');
  });

  it('review L4: after an item was opened, the next change of the data reads the answer again; with nothing opened, no read', async () => {
    let said = 'Before.';
    const { server, onOpenTask, rerender } = show({ 'GET /open-loops': () => answer({ said }) }, { seen: 1 });
    await userEvent.click(link());
    await screen.findByText('Before.');
    rerender(<Loops now={NOW} seen={2} onOpenTask={onOpenTask} onOpenProject={() => {}} />);
    expect(reads(server)).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: /Report/ }));
    expect(onOpenTask).toHaveBeenCalledWith('t4');
    said = 'After.';
    rerender(<Loops now={NOW} seen={3} onOpenTask={onOpenTask} onOpenProject={() => {}} />);
    expect(await screen.findByText('After.')).toBeInTheDocument();
    expect(reads(server)).toHaveLength(2);
    rerender(<Loops now={NOW} seen={4} onOpenTask={onOpenTask} onOpenProject={() => {}} />);
    expect(reads(server)).toHaveLength(2);
  });

  it('asked from outside (?do=loops) it reads at once', async () => {
    const { server } = show({ 'GET /open-loops': answer() }, { asked: 1 });
    expect(await screen.findByText(/^1 date does not fit/)).toBeInTheDocument();
    expect(reads(server)).toHaveLength(1);
  });

  it('a server that answers 404 loses the link', async () => {
    const { container } = show({});
    await userEvent.click(link());
    await vi.waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('offline: "Flow could not reach the server."; another failure says so; reading says it reads', async () => {
    let reply = offline();
    show({ 'GET /open-loops': (req) => reply(req) });
    await userEvent.click(link());
    expect(await screen.findByText('Flow could not reach the server.')).toBeInTheDocument();
    await userEvent.click(link());
    reply = fail(500, 'Broken');
    await userEvent.click(link());
    expect(await screen.findByText('Couldn\'t read it: Broken')).toBeInTheDocument();
    await userEvent.click(link());
    let release;
    reply = () => new Promise((resolve) => { release = () => resolve(answer()); });
    await userEvent.click(link());
    expect(screen.getByText('Reading…')).toBeInTheDocument();
    release();
    expect(await screen.findByText(/^1 date does not fit/)).toBeInTheDocument();
  });
});
