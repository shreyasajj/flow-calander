import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within, waitFor, act, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EventModal, ProjectModal } from '../../src/components/Modals.jsx';
import UndoBar from '../../src/components/UndoBar.jsx';
import { installFakeServer, fail, wayOf, placeRow, placesReply, DENTAL } from '../fakeServer.js';
import { fmtDateTime } from '../../src/utils.js';
import { NOW } from '../clock.js';

const at = (day, hour) => new Date(2030, 0, day, hour).getTime();
const event = { id: 'e1', title: 'Dentist', start_ts: at(9, 9), end_ts: at(9, 10), color: '#0984e3' };
const setDateTime = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('<EventModal> happy paths', () => {
  it('creates an event at the clicked time, one hour long by default', async () => {
    const server = installFakeServer({ routes: { 'POST /events': { event: {} } } });
    const onSaved = vi.fn();
    render(<EventModal defaults={{ start_ts: at(9, 14) }} onClose={vi.fn()} onSaved={onSaved} />);
    expect(screen.getByLabelText('Starts')).toHaveValue('2030-01-09T14:00');
    expect(screen.getByLabelText('Ends')).toHaveValue('2030-01-09T15:00');
    await userEvent.type(screen.getByPlaceholderText(/Event name/), 'Gym');
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(server.calls.find((c) => c.method === 'POST').body).toEqual({ title: 'Gym', start_ts: at(9, 14), end_ts: at(9, 15), color: '#0984e3', repeat: null, fixed: false });
    expect(onSaved).toHaveBeenCalled();
  });

  it('saving a new event reports the saved event', async () => {
    const saved = { id: 'e9', title: 'Gym', start_ts: at(9, 14), end_ts: at(9, 15), color: '#0984e3' };
    installFakeServer({ routes: { 'POST /events': { event: saved, schedule: { blocks: [] } } } });
    const onSaved = vi.fn();
    render(<EventModal defaults={{ start_ts: at(9, 14) }} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByPlaceholderText(/Event name/), 'Gym');
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(onSaved).toHaveBeenCalledWith(saved);
  });

  it('edits and deletes an existing event', async () => {
    const server = installFakeServer({ routes: { 'PATCH /events/e1': { event }, 'DELETE /events/e1': {} } });
    const onSaved = vi.fn();
    render(<EventModal event={event} onClose={vi.fn()} onSaved={onSaved} />);
    setDateTime('Ends', '2030-01-09T11:00');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(server.calls.find((c) => c.method === 'PATCH').body).toMatchObject({ title: 'Dentist', end_ts: at(9, 11) });
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(server.calls.some((c) => c.method === 'DELETE' && c.path === '/events/e1')).toBe(true);
    expect(onSaved).toHaveBeenCalledTimes(2);
  });
});

describe('<EventModal> times and colours', () => {
  it('a new start time and colour are saved', async () => {
    const server = installFakeServer({ routes: { 'PATCH /events/e1': { event } } });
    render(<EventModal event={event} onClose={vi.fn()} onSaved={vi.fn()} />);
    setDateTime('Starts', '2030-01-09T08:30');
    await userEvent.click(document.querySelectorAll('.swatch')[4]);
    expect(document.querySelectorAll('.swatch')[4]).toHaveClass('selected');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(server.calls.find((c) => c.method === 'PATCH').body).toMatchObject({ start_ts: new Date(2030, 0, 9, 8, 30).getTime(), color: '#e84393' });
  });

  it('an imported all-day event shows its date and "all day"', () => {
    installFakeServer();
    render(<EventModal event={{ ...event, source_id: 's1', all_day: 1, start_ts: at(11, 0) }} onClose={vi.fn()} onSaved={vi.fn()} />);
    const day = new Date(at(11, 0)).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
    expect(screen.getByText(`${day} · all day`)).toBeInTheDocument();
  });

  it('an imported event that is not announced says why where it is shown (review M9)', () => {
    installFakeServer();
    const { unmount } = render(<EventModal event={{ ...event, source_id: 's1', transparent: 1 }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByText('Not announced: marked free.')).toBeInTheDocument();
    unmount();
    const again = render(<EventModal dayAware event={{ ...event, source_id: 's1', transparent: 0, own_partstat: 'DECLINED' }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByText('Not announced: declined.')).toBeInTheDocument();
    again.unmount();
    render(<EventModal event={{ ...event, source_id: 's1', transparent: 0, own_partstat: 'TENTATIVE' }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByText(/Not announced/)).toBeNull();
  });

  it('on a server from 8a on it also says Flow plans over it (review: E2 visibility)', () => {
    installFakeServer();
    const { unmount } = render(<EventModal plansOver event={{ ...event, source_id: 's1', transparent: 1 }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByText('Not announced, and Flow plans over it: marked free.')).toBeInTheDocument();
    unmount();
    render(<EventModal plansOver dayAware event={{ ...event, source_id: 's1', own_partstat: 'DECLINED' }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByText('Not announced, and Flow plans over it: declined.')).toBeInTheDocument();
  });
});

describe('<EventModal> unhappy paths', () => {
  it('a rejected event shows the server\'s reason and stays open', async () => {
    installFakeServer({ routes: { 'POST /events': fail(400, 'Title, start and end (after start) are required') } });
    const onSaved = vi.fn();
    render(<EventModal defaults={{ start_ts: at(9, 14) }} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByPlaceholderText(/Event name/), 'Backwards');
    setDateTime('Ends', '2030-01-09T13:00');
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(await screen.findByText('Title, start and end (after start) are required')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a failed delete shows the error', async () => {
    installFakeServer({ routes: { 'DELETE /events/e1': fail(400, 'Synced events are managed by their calendar feed') } });
    const onSaved = vi.fn();
    render(<EventModal event={event} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('Synced events are managed by their calendar feed')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('an imported event is read-only', async () => {
    const synced = { ...event, source_id: 's1' };
    const server = installFakeServer();
    const onClose = vi.fn();
    render(<EventModal event={synced} onClose={onClose} onSaved={vi.fn()} />);
    expect(screen.getByText(/Imported from a synced calendar/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
    expect(server.calls).toHaveLength(0);
  });
});

describe('<ProjectModal>', () => {
  it('creates a project with the chosen colour', async () => {
    const server = installFakeServer({ routes: { 'POST /projects': { id: 'p1' } } });
    const onSaved = vi.fn();
    render(<ProjectModal onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByPlaceholderText('Project name'), 'Launch');
    await userEvent.click(document.querySelectorAll('.swatch')[2]);
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    const body = server.calls.find((c) => c.method === 'POST').body;
    expect(body.name).toBe('Launch');
    expect(body.color).toMatch(/^#/);
    expect(onSaved).toHaveBeenCalled();
  });

  it('deletes a project', async () => {
    const server = installFakeServer({ routes: { 'DELETE /projects/p1': {} } });
    const onSaved = vi.fn();
    render(<ProjectModal project={{ id: 'p1', name: 'Old', color: '#000' }} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(server.calls.some((c) => c.method === 'DELETE' && c.path === '/projects/p1')).toBe(true);
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('shows why a project could not be saved or deleted', async () => {
    installFakeServer({ routes: { 'PATCH /projects/p1': fail(404, 'Not found'), 'DELETE /projects/p1': fail(500, 'Database is locked') } });
    const onSaved = vi.fn();
    render(<ProjectModal project={{ id: 'p1', name: 'Gone', color: '#000' }} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Not found')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('Database is locked')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe('<ProjectModal> with notes (a server from 8a on)', () => {
  const note = (id, text, at, next = null) => ({ id, project_id: 'p1', task_id: null, session_id: null, capture_id: null, text, next, source: 'typed', created_at: at, updated_at: at });
  const project = { id: 'p1', name: 'Launch', color: '#6c5ce7', status: 'active', note: 'Why: the shop opens in May.', done_when: 'The site is live' };
  const journal = (summary) => ({ id: 'j1', summary, undoable: true });
  const sentTo = (server, method, path) => server.calls.filter((c) => c.method === method && c.path === path).map((c) => c.body);

  it('the form saves a note and done-when, and an older server\'s form has neither', async () => {
    const server = installFakeServer({ routes: { 'PATCH /projects/p1': { ...project, journal: null }, 'GET /checkpoints': { checkpoints: [] } } });
    const onSaved = vi.fn();
    const { unmount } = render(<ProjectModal project={project} canProjects onClose={vi.fn()} onSaved={onSaved} />);
    expect(screen.getByLabelText('Note')).toHaveValue('Why: the shop opens in May.');
    expect(screen.getByLabelText('Done when (optional)')).toHaveValue('The site is live');
    await userEvent.clear(screen.getByLabelText('Note'));
    await userEvent.type(screen.getByLabelText('Note'), 'For the spring.');
    await userEvent.clear(screen.getByLabelText('Done when (optional)'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sentTo(server, 'PATCH', '/projects/p1')).toEqual([{ name: 'Launch', color: '#6c5ce7', note: 'For the spring.', done_when: '' }]);
    expect(onSaved).toHaveBeenCalledOnce();
    expect(await screen.findByText('No notes. A note left when stopping is kept here word for word.')).toBeInTheDocument();
    unmount();
    // An older server: no note, no done-when, no notes; the request names only name and colour.
    const older = installFakeServer({ routes: { 'PATCH /projects/p1': {}, 'POST /projects': { id: 'p2' } } });
    const { unmount: gone } = render(<ProjectModal project={{ id: 'p1', name: 'Old', color: '#000' }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByLabelText('Note')).toBeNull();
    expect(screen.queryByText(/No notes/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sentTo(older, 'PATCH', '/projects/p1')).toEqual([{ name: 'Old', color: '#000' }]);
    expect(older.calls.some((c) => c.path === '/checkpoints')).toBe(false);
    gone();
    // A new project made from the form against a newer server carries its note, and has no list yet.
    render(<ProjectModal canProjects onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.type(screen.getByPlaceholderText('Project name'), 'Boat');
    await userEvent.type(screen.getByLabelText('Note'), 'A small one');
    await userEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(sentTo(older, 'POST', '/projects')).toEqual([{ name: 'Boat', color: '#6c5ce7', note: 'A small one', done_when: '' }]);
    expect(screen.queryByText(/No notes/)).toBeNull();
  });

  it('a note is added, edited, deleted, each with undo; newest first', async () => {
    let notes = [note('c2', 'Wrote the intro.', NOW - 60e3), note('c1', 'Picked a theme.', NOW - 3600e3)];
    const server = installFakeServer({ routes: {
      'GET /checkpoints': () => ({ checkpoints: notes }),
      'POST /checkpoints': (req) => { notes = [note('c3', req.body.text, NOW), ...notes]; return { ...notes[0], journal: journal('Note kept for ‘Launch’') }; },
      'PATCH /checkpoints/c2': (req) => { notes = notes.map((n) => (n.id === 'c2' ? { ...n, text: req.body.text } : n)); return { ...notes[1], journal: journal('Note for ‘Launch’ changed') }; },
      'DELETE /checkpoints/c1': () => { notes = notes.filter((n) => n.id !== 'c1'); return { ok: true, journal: journal('Note for ‘Launch’ deleted') }; },
      'POST /journal/j1/undo': { ok: true },
    } });
    render(<><ProjectModal project={project} canProjects focusNote onClose={vi.fn()} onSaved={vi.fn()} /><UndoBar onUndone={() => {}} /></>);
    const list = () => [...document.querySelectorAll('.project-notes li .note-text')].map((n) => n.textContent);
    await waitFor(() => expect(list()).toEqual(['Wrote the intro.', 'Picked a theme.']));
    expect(server.calls.find((c) => c.path === '/checkpoints').url).toMatch(/project_id=p1/);
    const field = screen.getByLabelText('Leave a note');
    expect(field).toHaveFocus();
    await userEvent.type(field, 'Next time I need to send it.');
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    await waitFor(() => expect(list()).toEqual(['Next time I need to send it.', 'Wrote the intro.', 'Picked a theme.']));
    expect(field).toHaveValue('');
    expect(sentTo(server, 'POST', '/checkpoints')).toEqual([{ id: expect.stringMatching(/^[0-9a-f]{32}$/), project_id: 'p1', text: 'Next time I need to send it.' }]);
    expect(screen.getByText(/Note kept for ‘Launch’/)).toBeInTheDocument();
    const second = within(document.querySelectorAll('.project-notes li')[1]);
    await userEvent.click(second.getByRole('button', { name: 'Edit' }));
    await userEvent.clear(second.getByLabelText('Change the note'));
    await userEvent.type(second.getByLabelText('Change the note'), 'Wrote the intro and the outline.');
    await userEvent.click(second.getByRole('button', { name: 'Save note' }));
    await waitFor(() => expect(list()[1]).toBe('Wrote the intro and the outline.'));
    expect(sentTo(server, 'PATCH', '/checkpoints/c2')).toEqual([{ text: 'Wrote the intro and the outline.' }]);
    // Edit, then think better of it: nothing is sent.
    await userEvent.click(within(document.querySelectorAll('.project-notes li')[1]).getByRole('button', { name: 'Edit' }));
    await userEvent.click(within(document.querySelectorAll('.project-notes li')[1]).getByRole('button', { name: 'Cancel' }));
    await userEvent.click(within(document.querySelectorAll('.project-notes li')[2]).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(list()).toEqual(['Next time I need to send it.', 'Wrote the intro and the outline.']));
    expect(sentTo(server, 'PATCH', '/checkpoints/c2')).toHaveLength(1);
    const bar = within(document.querySelector('.undo-bar'));
    expect(bar.getByText(/Note for ‘Launch’ deleted/)).toBeInTheDocument();
    await userEvent.click(bar.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Taken back')).toBeInTheDocument();
  });

  it('a link in a note is a link and a javascript: address is text; a failure is said and the words stay', async () => {
    installFakeServer({ routes: {
      'GET /checkpoints': { checkpoints: [note('c1', 'Read https://example.com/guide. Not javascript:alert(1).', NOW)] },
      'POST /checkpoints': fail(400, 'Invalid text'),
    } });
    render(<ProjectModal project={project} canProjects onClose={vi.fn()} onSaved={vi.fn()} />);
    const link = await screen.findByRole('link', { name: 'https://example.com/guide' });
    expect(link).toHaveAttribute('href', 'https://example.com/guide');
    expect(link).toHaveAttribute('rel', 'noreferrer noopener');
    expect(link).toHaveAttribute('target', '_blank');
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByText(/javascript:alert\(1\)/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Leave a note'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(await screen.findByText("Couldn't keep the note: Invalid text")).toBeInTheDocument();
    expect(screen.getByLabelText('Leave a note')).toHaveValue('x');
  });

  it('Keep sends once while a sending is on its way; sent again after a failure, the same words carry the same id (review M9)', async () => {
    let release;
    let reply = () => new Promise((resolve) => { release = () => resolve(new Response('', { status: 502 })); });
    const server = installFakeServer({ routes: { 'GET /checkpoints': { checkpoints: [] }, 'POST /checkpoints': (req) => reply(req) } });
    render(<ProjectModal project={project} canProjects onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.type(screen.getByLabelText('Leave a note'), 'Halfway.');
    const keep = screen.getByRole('button', { name: 'Keep' });
    await userEvent.click(keep);
    expect(keep).toBeDisabled();
    await userEvent.click(keep);
    expect(sentTo(server, 'POST', '/checkpoints')).toHaveLength(1);
    act(() => release());
    await waitFor(() => expect(keep).toBeEnabled());
    reply = (req) => ({ ...note('c9', req.body.text, NOW), journal: null, repeated: true });
    await userEvent.click(keep);
    await waitFor(() => expect(screen.getByLabelText('Leave a note')).toHaveValue(''));
    const ids = server.calls.filter((c) => c.method === 'POST' && c.path === '/checkpoints').map((c) => c.body.id);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });

  it('notes that cannot be read say so; a note that cannot be changed or deleted says why', async () => {
    let readable = false;
    installFakeServer({ routes: {
      'GET /checkpoints': () => (readable ? { checkpoints: [note('c1', 'One.', NOW)] } : fail(500, 'Database is locked')()),
      'PATCH /checkpoints/c1': fail(404, 'Not found'),
      'DELETE /checkpoints/c1': () => { throw new TypeError('Failed to fetch'); },
    } });
    const { unmount } = render(<ProjectModal project={project} canProjects onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText("Couldn't load the notes")).toBeInTheDocument();
    unmount();
    readable = true;
    render(<ProjectModal project={project} canProjects onClose={vi.fn()} onSaved={vi.fn()} />);
    await screen.findByText('One.');
    const li = within(document.querySelector('.project-notes li'));
    await userEvent.click(li.getByRole('button', { name: 'Edit' }));
    await userEvent.click(li.getByRole('button', { name: 'Save note' }));
    expect(await screen.findByText("Couldn't change the note: Not found")).toBeInTheDocument();
    await userEvent.click(li.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(li.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
  });
});

describe('<EventModal> repeating events', () => {
  const occurrence = {
    ...event, id: 'o1', series_id: 's1', occurrence_day: '2030-01-09', fixed: 0,
    repeat: { freq: 'weekly', interval: 1, days: ['wed'], until: null },
  };
  const sent = (server, method) => server.calls.find((c) => c.method === method).body;
  const repeatSelect = () => screen.getByLabelText('Repeat');

  it('a new event can repeat weekly on chosen days until a date, at a fixed time', async () => {
    const server = installFakeServer({ routes: { 'POST /events': { event: {} } } });
    render(<EventModal defaults={{ start_ts: at(9, 7) }} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.type(screen.getByPlaceholderText(/Event name/), 'Gym');
    expect(screen.queryByLabelText(/Fixed time/)).toBeNull();
    await userEvent.selectOptions(repeatSelect(), 'weekly');
    expect(screen.getByText('week')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Repeat every'), { target: { value: '2' } });
    expect(screen.getByText('weeks')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Mo' }));
    await userEvent.click(screen.getByRole('button', { name: 'Fr' }));
    await userEvent.click(screen.getByRole('button', { name: 'Mo' }));
    await userEvent.click(screen.getByRole('button', { name: 'We' }));
    expect(screen.getByRole('button', { name: 'We' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(screen.getByLabelText('Until (optional)'), { target: { value: '2030-03-01' } });
    await userEvent.click(screen.getByLabelText(/Fixed time/));
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(sent(server, 'POST')).toMatchObject({
      title: 'Gym', repeat: { freq: 'weekly', interval: 2, days: ['fri', 'wed'], until: '2030-03-01' }, fixed: true,
    });
  });

  it('daily and monthly repeats have no day picker and no end by default', async () => {
    const server = installFakeServer({ routes: { 'POST /events': { event: {} } } });
    render(<EventModal defaults={{ start_ts: at(9, 7) }} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.type(screen.getByPlaceholderText(/Event name/), 'Rent');
    await userEvent.selectOptions(repeatSelect(), 'monthly');
    expect(screen.getByText('month')).toBeInTheDocument();
    await userEvent.selectOptions(repeatSelect(), 'daily');
    expect(screen.getByText('day')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Repeat on' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(sent(server, 'POST').repeat).toEqual({ freq: 'daily', interval: 1, days: [], until: null });
  });

  it('editing only this occurrence hides the repeat settings', async () => {
    const server = installFakeServer({ routes: { 'PATCH /events/o1': {} } });
    render(<EventModal event={occurrence} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByLabelText('Apply to')).toHaveValue('this');
    expect(screen.queryByLabelText('Repeat')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const body = sent(server, 'PATCH');
    expect(body.scope).toBe('this');
    expect(body).not.toHaveProperty('repeat');
  });

  it('editing the whole series shows and sends its rule', async () => {
    const server = installFakeServer({ routes: { 'PATCH /events/o1': {} } });
    render(<EventModal event={occurrence} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.selectOptions(screen.getByLabelText('Apply to'), 'series');
    expect(repeatSelect()).toHaveValue('weekly');
    expect(screen.getByRole('button', { name: 'We' })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sent(server, 'PATCH')).toMatchObject({ scope: 'series', repeat: { freq: 'weekly', days: ['wed'] }, fixed: false });
  });

  it('deletes one occurrence or the whole series', async () => {
    const server = installFakeServer({ routes: { 'DELETE /events/o1': {} } });
    const onSaved = vi.fn();
    render(<EventModal event={occurrence} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.click(screen.getByRole('button', { name: 'Delete this one' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete all repeats' }));
    expect(server.calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([
      expect.stringMatching(/\/api\/events\/o1$/), expect.stringMatching(/\/api\/events\/o1\?scope=series$/),
    ]);
    expect(onSaved).toHaveBeenCalledTimes(2);
  });

  it('warns when a repeat could not find free time that day', () => {
    installFakeServer();
    render(<EventModal event={{ ...occurrence, conflict: 1 }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByText(/No free time left that day/)).toBeInTheDocument();
  });
});

describe('<EventModal> AI suggestions', () => {
  it('an AI event draft is shown for review, repeat and all', async () => {
    const server = installFakeServer({ routes: { 'POST /events': { event: {} } } });
    const draft = { title: 'Gym', start_ts: at(10, 7), end_ts: at(10, 8), repeat: { freq: 'daily', interval: 1, days: [], until: null }, fixed: true };
    render(<EventModal draft={draft} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'Review AI event' })).toBeInTheDocument();
    expect(screen.getByText(/Suggested by AI/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Fixed time/)).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(server.calls[0].body).toMatchObject({ title: 'Gym', start_ts: at(10, 7), repeat: { freq: 'daily' }, fixed: true });
  });

  it('AI changes to an event are applied on top of it, with the suggested scope', async () => {
    const server = installFakeServer({ routes: { 'PATCH /events/o1': {} } });
    const occurrence = { ...event, id: 'o1', series_id: 's1', repeat: { freq: 'daily', interval: 1, days: [], until: null } };
    render(<EventModal event={occurrence} changes={{ start_ts: at(9, 18), end_ts: at(9, 19), repeat: null }} scope="series" onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'Review AI change' })).toBeInTheDocument();
    expect(screen.getByLabelText('Starts')).toHaveValue('2030-01-09T18:00');
    expect(repeatSelect()).toHaveValue('none');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(server.calls[0].body).toMatchObject({ title: 'Dentist', start_ts: at(9, 18), scope: 'series', repeat: null });
  });
  const repeatSelect = () => screen.getByLabelText('Repeat');
});

describe('<EventModal> two devices, one event', () => {
  const mine = { ...event, version: 4 };
  const conflict = (current) => () => new Response(JSON.stringify({ error: 'This event was changed somewhere else', code: 'conflict', current }), { status: 409 });
  const patches = (server) => server.calls.filter((c) => c.method === 'PATCH').map((c) => c.body);

  it('the event form sends the version it opened', async () => {
    const server = installFakeServer({ routes: { 'PATCH /events/e1': { event: mine } } });
    render(<EventModal event={mine} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)[0]).toMatchObject({ title: 'Dentist', version: 4 });
  });

  it('an event changed elsewhere is shown as it is now, and what I changed is kept', async () => {
    let refused = false;
    const current = { ...mine, title: 'Orthodontist', start_ts: at(9, 8), version: 5 };
    const server = installFakeServer({ routes: { 'PATCH /events/e1': (req) => {
      if (refused) return { event: { ...current, ...req.body } };
      refused = true;
      return conflict(current)();
    } } });
    const onSaved = vi.fn();
    const onChanged = vi.fn();
    render(<EventModal event={mine} onClose={vi.fn()} onSaved={onSaved} onChanged={onChanged} />);
    await userEvent.click(document.querySelectorAll('.swatch')[4]);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent(/changed on another device while you had it open/);
    expect([...notice.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Title: “Orthodontist”', `Starts: ${fmtDateTime(at(9, 8))}`]);
    expect(screen.getByPlaceholderText(/Event name/)).toHaveValue('Orthodontist');
    expect(screen.getByLabelText('Starts')).toHaveValue('2030-01-09T08:00');
    expect(document.querySelectorAll('.swatch')[4]).toHaveClass('selected');
    expect(onSaved).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledOnce(); // the plan behind the dialog is reloaded
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)[1]).toMatchObject({ title: 'Orthodontist', start_ts: at(9, 8), color: '#e84393', version: 5 });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('a series changed elsewhere names its rule in words, and a clash can take theirs', async () => {
    const occurrence = { ...mine, series_id: 's1', fixed: 0, repeat: { freq: 'weekly', interval: 1, days: ['wed'], until: null } };
    const current = { ...occurrence, end_ts: at(9, 11), color: '#000000', fixed: 1, repeat: { freq: 'daily', interval: 2, days: ['mon', 'fri'], until: '2030-06-01' }, version: 5 };
    installFakeServer({ routes: { 'PATCH /events/e1': conflict(current) } });
    render(<EventModal event={occurrence} scope="series" onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Repeat every'), { target: { value: '3' } });
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const notice = await screen.findByRole('alert');
    expect([...notice.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      `Ends: ${fmtDateTime(at(9, 11))}`, 'Color: a different colour', 'Repeat: Daily', 'Every: 2 (yours is kept)', 'Repeat on: Mo, Fr', 'Until: 2030-06-01', 'Fixed time: yes',
    ]);
    expect(screen.getByLabelText('Repeat every')).toHaveValue(3);
    await userEvent.click(screen.getByRole('button', { name: 'Use theirs instead' }));
    expect(screen.getByLabelText('Repeat every')).toHaveValue(2);
  });

  it('a repeat that was stopped elsewhere says so', async () => {
    const occurrence = { ...mine, series_id: 's1', fixed: 1, repeat: { freq: 'weekly', interval: 1, days: ['wed'], until: '2030-06-01' } };
    installFakeServer({ routes: { 'PATCH /events/e1': conflict({ ...mine, version: 5 }) } });
    render(<EventModal event={occurrence} scope="series" onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const notice = await screen.findByRole('alert');
    expect([...notice.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      "Repeat: Doesn't repeat", 'Repeat on: none', 'Until: no end', 'Fixed time: no',
    ]);
  });

  it('a conflict without details is shown as an error', async () => {
    installFakeServer({ routes: { 'PATCH /events/e1': fail(409, 'Conflict') } });
    render(<EventModal event={mine} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Conflict')).toBeInTheDocument();
    expect(screen.queryAllByRole('alert').filter((a) => a.classList.contains('conflict-notice'))).toEqual([]);
    // The one alert is the error itself.
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('Conflict');
  });
});

describe('<EventModal> an appointment that keeps its time zone', () => {
  const keepsZone = () => screen.queryByLabelText(/Stays in its original time zone/);
  const fixedTime = () => screen.getByLabelText(/Fixed time/);
  const sent = (server) => server.calls.find((c) => c.method === 'POST' || c.method === 'PATCH').body;
  const newRepeat = async (props = {}) => {
    const server = installFakeServer({ routes: { 'POST /events': { event: {} } } });
    render(<EventModal defaults={{ start_ts: at(9, 9) }} onClose={vi.fn()} onSaved={vi.fn()} {...props} />);
    await userEvent.type(screen.getByPlaceholderText(/Event name/), 'Standup');
    await userEvent.selectOptions(screen.getByLabelText('Repeat'), 'daily');
    return server;
  };

  it('a fixed repeat can be told to keep its time zone', async () => {
    const server = await newRepeat({ planning: true });
    await userEvent.click(fixedTime());
    expect(screen.getByText(/a routine like the gym moves with you/)).toBeInTheDocument();
    await userEvent.click(keepsZone());
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(sent(server)).toMatchObject({ repeat: { freq: 'daily' }, fixed: true, keep_zone: true });
  });

  it('the option needs a fixed time', async () => {
    const server = await newRepeat({ planning: true });
    expect(keepsZone()).toBeNull();
    await userEvent.click(fixedTime());
    await userEvent.click(keepsZone());
    await userEvent.click(fixedTime());
    expect(keepsZone()).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(sent(server)).toMatchObject({ fixed: false, keep_zone: false });
  });

  it('a series that keeps its zone opens with the box ticked', async () => {
    const occurrence = { ...event, series_id: 's1', fixed: 1, keep_zone: 1, zone: 'Europe/Berlin', repeat: { freq: 'daily', interval: 1, days: [], until: null } };
    const server = installFakeServer({ routes: { 'PATCH /events/e1': {} } });
    render(<EventModal planning event={occurrence} scope="series" onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(keepsZone()).toBeChecked();
    await userEvent.click(keepsZone());
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sent(server)).toMatchObject({ scope: 'series', fixed: true, keep_zone: false });
  });

  it('an older server is not offered the option and is sent nothing new', async () => {
    const server = await newRepeat();
    await userEvent.click(fixedTime());
    expect(keepsZone()).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(sent(server)).not.toHaveProperty('keep_zone');
  });

  it('an event that does not repeat is sent no zone setting', async () => {
    const server = installFakeServer({ routes: { 'POST /events': { event: {} } } });
    render(<EventModal planning defaults={{ start_ts: at(9, 9) }} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.type(screen.getByPlaceholderText(/Event name/), 'Call');
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(sent(server)).not.toHaveProperty('keep_zone');
  });

  it('switched on elsewhere, it is named in words', async () => {
    const occurrence = { ...event, series_id: 's1', fixed: 1, keep_zone: 0, version: 1, repeat: { freq: 'daily', interval: 1, days: [], until: null } };
    installFakeServer({ routes: { 'PATCH /events/e1': () => new Response(JSON.stringify({ error: 'changed', code: 'conflict', current: { ...occurrence, keep_zone: 1, version: 2 } }), { status: 409 }) } });
    render(<EventModal planning event={occurrence} scope="series" onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const notice = await screen.findByRole('alert');
    expect([...notice.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Stays in its original time zone: yes']);
    expect(keepsZone()).toBeChecked();
  });
});

describe('<EventModal> travel time (a server from P4 on)', () => {
  const more = () => screen.getByText('More').closest('details');
  const patches = (server) => server.calls.filter((c) => c.method === 'PATCH').map((c) => c.body);

  it('travel before and after are saved with an event', async () => {
    const server = installFakeServer({ routes: { 'PATCH /events/e1': { event } } });
    render(<EventModal dayAware event={{ ...event, travel_before_minutes: 0, travel_after_minutes: 0 }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(more()).not.toHaveAttribute('open');
    await userEvent.click(screen.getByText('More'));
    const before = within(more()).getByLabelText('Travel before (minutes)');
    await userEvent.clear(before);
    await userEvent.type(before, '45');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)[0]).toMatchObject({ travel_before_minutes: 45, travel_after_minutes: 0 });
  });

  it('an event that has travel time opens with More open', () => {
    installFakeServer();
    render(<EventModal dayAware event={{ ...event, travel_before_minutes: 0, travel_after_minutes: 30 }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(more()).toHaveAttribute('open');
    expect(screen.getByLabelText('Travel after (minutes)')).toHaveValue(30);
  });

  it('for a repeating event they follow the chosen scope', async () => {
    const server = installFakeServer({ routes: { 'PATCH /events/e1': { event } } });
    const occurrence = { ...event, series_id: 's1', repeat: { freq: 'weekly', interval: 1, days: ['wed'], until: null }, travel_before_minutes: 0, travel_after_minutes: 0 };
    render(<EventModal dayAware event={occurrence} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.selectOptions(screen.getByLabelText('Apply to'), 'series');
    await userEvent.click(screen.getByText('More'));
    const after = screen.getByLabelText('Travel after (minutes)');
    await userEvent.clear(after);
    await userEvent.type(after, '20');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)[0]).toMatchObject({ scope: 'series', travel_before_minutes: 0, travel_after_minutes: 20 });
  });

  it('a new event is created with its travel time', async () => {
    const server = installFakeServer({ routes: { 'POST /events': { event: {} } } });
    render(<EventModal dayAware defaults={{ start_ts: at(9, 14) }} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.type(screen.getByPlaceholderText(/Event name/), 'Dentist');
    await userEvent.click(screen.getByText('More'));
    await userEvent.type(screen.getByLabelText('Travel before (minutes)'), '30');
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(server.calls.find((c) => c.method === 'POST').body).toMatchObject({ title: 'Dentist', travel_before_minutes: 30, travel_after_minutes: 0 });
  });

  it('an imported event can be given travel time and nothing else', async () => {
    const synced = { ...event, source_id: 's1', version: 4, travel_before_minutes: 0, travel_after_minutes: 0 };
    const server = installFakeServer({ routes: { 'PATCH /events/e1': { event: { ...synced, travel_before_minutes: 30 } } } });
    const onSaved = vi.fn();
    render(<EventModal dayAware event={synced} onClose={vi.fn()} onSaved={onSaved} />);
    expect(screen.getByText('Flow keeps this for this event even when the calendar it comes from updates it')).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/Event name/)).toBeNull();
    await userEvent.type(screen.getByLabelText('Travel before (minutes)'), '30');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)).toEqual([{ travel_before_minutes: 30, travel_after_minutes: 0, version: 4 }]);
    expect(onSaved).toHaveBeenCalledWith({ ...synced, travel_before_minutes: 30 });
  });

  it('an imported event whose travel cannot be saved says why', async () => {
    const synced = { ...event, source_id: 's1', travel_before_minutes: 0, travel_after_minutes: 0 };
    const server = installFakeServer({ routes: { 'PATCH /events/e1': fail(400, 'Invalid travel before minutes') } });
    const onSaved = vi.fn();
    render(<EventModal dayAware event={synced} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByLabelText('Travel before (minutes)'), '30');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Invalid travel before minutes')).toBeInTheDocument();
    expect(patches(server)[0]).not.toHaveProperty('version');
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('travel time changed on another device is named and merged', async () => {
    const current = { ...event, travel_before_minutes: 15, travel_after_minutes: 10, version: 3 };
    installFakeServer({ routes: { 'PATCH /events/e1': () => new Response(JSON.stringify({ error: 'changed', code: 'conflict', current }), { status: 409 }) } });
    render(<EventModal dayAware event={{ ...event, version: 2, travel_before_minutes: 0, travel_after_minutes: 0 }} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect([...alert.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Travel before: 15 min', 'Travel after: 10 min']);
    expect(screen.getByLabelText('Travel before (minutes)')).toHaveValue(15);
  });

  it('an older server shows no travel fields', async () => {
    const server = installFakeServer({ routes: { 'PATCH /events/e1': { event } } });
    render(<EventModal event={event} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByText('More')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(patches(server)[0]).not.toHaveProperty('travel_before_minutes');
    cleanupSynced();
  });
});

describe('<EventModal> where it is, and the way remembered for it (a server from 12a on, can.places)', () => {
  const sent = (server, method = 'PATCH') => server.calls.filter((c) => c.method === method && c.path.startsWith('/events')).map((c) => c.body);
  const remembered = wayOf({ before_minutes: 40, after_minutes: 30, from: 'place', label: DENTAL });
  const synced = { ...event, source_id: 's1', version: 4, travel_before_minutes: 0, travel_after_minutes: 0, travel_set: 0, location: DENTAL, way: remembered };
  const LINE = `As last time for ‘${DENTAL}’. Type a number to use another for this event.`;

  it('an imported event shows where it is; a remembered way is shown as the placeholders, with its line', () => {
    installFakeServer();
    render(<EventModal dayAware canPlaces event={synced} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByText(DENTAL)).toBeInTheDocument();
    expect(screen.getByText(LINE)).toBeInTheDocument();
    expect(screen.getByLabelText('Travel before (minutes)')).toHaveValue(null);
    expect(screen.getByLabelText('Travel before (minutes)')).toHaveAttribute('placeholder', '40');
    expect(screen.getByLabelText('Travel after (minutes)')).toHaveAttribute('placeholder', '30');
    expect(screen.queryByRole('button', { name: 'Use the remembered way' })).toBeNull();
  });

  it('a form saved untouched sends no travel field: an imported event sends nothing at all', async () => {
    const server = installFakeServer({ routes: { 'PATCH /events/e1': { event: synced } } });
    const onClose = vi.fn();
    const onSaved = vi.fn();
    render(<EventModal dayAware canPlaces event={synced} onClose={onClose} onSaved={onSaved} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sent(server)).toEqual([]);
    expect(onClose).toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a number typed is sent with the other, stated; an empty field keeps the remembered number', async () => {
    const server = installFakeServer({ routes: { 'PATCH /events/e1': { event: synced } } });
    const onSaved = vi.fn();
    render(<EventModal dayAware canPlaces event={synced} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByLabelText('Travel before (minutes)'), '45');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sent(server)).toEqual([{ travel_before_minutes: 45, travel_after_minutes: 30, travel_set: true, version: 4 }]);
    expect(onSaved).toHaveBeenCalledWith(synced);
  });

  it('a travel field emptied and left empty states nothing', async () => {
    const unknown = { ...synced, way: wayOf({ known: false }) };
    const server = installFakeServer({ routes: { 'PATCH /events/e1': { event: unknown } } });
    const onClose = vi.fn();
    render(<EventModal dayAware canPlaces event={unknown} onClose={onClose} onSaved={vi.fn()} />);
    expect(screen.getByLabelText('Travel before (minutes)')).toHaveValue(0);
    await userEvent.clear(screen.getByLabelText('Travel before (minutes)'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sent(server)).toEqual([]);
    expect(onClose).toHaveBeenCalled();
  });

  it('None needed is offered only where the way is not known', () => {
    installFakeServer({ routes: { 'GET /places': placesReply() } });
    render(<EventModal dayAware canPlaces event={synced} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'None needed' })).toBeNull();
    cleanup();
    render(<EventModal dayAware canPlaces event={{ ...event, location: DENTAL, travel_before_minutes: 20, travel_set: 1, way: wayOf({ before_minutes: 20, from: 'own' }) }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'None needed' })).toBeNull();
  });

  it('an event made in Flow with its own way offers the remembered one, which gives it back to its place', async () => {
    const own = { ...event, version: 2, location: DENTAL, travel_before_minutes: 60, travel_after_minutes: 30, travel_set: 1, way: wayOf({ before_minutes: 60, after_minutes: 30, from: 'own', label: DENTAL }) };
    const back = { ...own, travel_before_minutes: 0, travel_after_minutes: 0, travel_set: 0, way: remembered };
    const server = installFakeServer({ routes: { 'GET /places': placesReply(), 'PATCH /events/e1': { event: back } } });
    const onSaved = vi.fn();
    render(<EventModal dayAware canPlaces event={own} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.click(screen.getByRole('button', { name: 'Use the remembered way' }));
    expect(sent(server)).toEqual([{ travel_set: false, version: 2 }]);
    expect(onSaved).toHaveBeenCalledWith(back);
  });

  it('Use the remembered way refused on Flow\'s own event says why and the form stays', async () => {
    const own = { ...event, location: DENTAL, travel_before_minutes: 60, travel_set: 1, way: wayOf({ before_minutes: 60, from: 'own', label: DENTAL }) };
    installFakeServer({ routes: { 'GET /places': placesReply(), 'PATCH /events/e1': fail(500, 'down') } });
    const onSaved = vi.fn();
    render(<EventModal dayAware canPlaces event={own} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.click(screen.getByRole('button', { name: 'Use the remembered way' }));
    expect(await screen.findByText('down')).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('None needed states 0 and 0', async () => {
    const unknown = { ...synced, way: wayOf({ known: false }) };
    const server = installFakeServer({ routes: { 'PATCH /events/e1': { event: unknown } } });
    render(<EventModal dayAware canPlaces event={unknown} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByText(LINE)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'None needed' }));
    expect(screen.getByLabelText('Travel before (minutes)')).toHaveValue(0);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sent(server)).toEqual([{ travel_before_minutes: 0, travel_after_minutes: 0, travel_set: true, version: 4 }]);
  });

  it('an event with its own way offers the remembered one, which gives it back to its place', async () => {
    const own = { ...synced, travel_before_minutes: 60, travel_after_minutes: 30, travel_set: 1, way: wayOf({ before_minutes: 60, after_minutes: 30, from: 'own', label: DENTAL }) };
    const server = installFakeServer({ routes: { 'PATCH /events/e1': { event: synced } } });
    const onSaved = vi.fn();
    render(<EventModal dayAware canPlaces event={own} onClose={vi.fn()} onSaved={onSaved} />);
    expect(screen.getByLabelText('Travel before (minutes)')).toHaveValue(60);
    expect(screen.queryByText(LINE)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Use the remembered way' }));
    expect(sent(server)).toEqual([{ travel_set: false, version: 4 }]);
    expect(onSaved).toHaveBeenCalledWith(synced);
  });

  it('a save that taught the place says the server\'s sentence, and Done closes the form with the event', async () => {
    const unknown = { ...synced, way: wayOf({ known: false }) };
    const said = `Flow will allow 40 minutes to get to ‘${DENTAL}’ from now on. One other event now has it.`;
    const saved = { ...unknown, travel_before_minutes: 40, travel_set: 1 };
    installFakeServer({ routes: { 'PATCH /events/e1': { event: saved, place: { key: 'k', label: DENTAL, before_minutes: 40, after_minutes: 0, learned: true, also: 1, said } } } });
    const onSaved = vi.fn();
    const onChanged = vi.fn();
    render(<EventModal dayAware canPlaces event={unknown} onClose={vi.fn()} onSaved={onSaved} onChanged={onChanged} />);
    await userEvent.type(screen.getByLabelText('Travel before (minutes)'), '40');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onSaved).toHaveBeenCalledWith(saved);
  });

  it('after an imported event taught a place, the notice offers Only this event, which clears the place and keeps the event\'s number', async () => {
    const unknown = { ...synced, way: wayOf({ known: false }) };
    const said = `Flow will allow 40 minutes to get to ‘${DENTAL}’ from now on. One other event now has it.`;
    const saved = { ...unknown, travel_before_minutes: 40, travel_set: 1 };
    const server = installFakeServer({
      routes: {
        'PATCH /events/e1': { event: saved, place: { key: 'k', label: DENTAL, before_minutes: 40, after_minutes: 0, learned: true, also: 1, said } },
        'POST /places/clear': { ok: true, removed: 1, journal: { id: 'j3', summary: 'Cleared a remembered way there', undoable: false } },
      },
    });
    const onSaved = vi.fn();
    render(<EventModal dayAware canPlaces event={unknown} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByLabelText('Travel before (minutes)'), '40');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Only this event' }));
    expect(server.calls.filter((c) => c.path === '/places/clear').map((c) => [c.method, c.body])).toEqual([['POST', { key: 'k' }]]);
    expect(sent(server)).toHaveLength(1);
    expect(onSaved).toHaveBeenCalledWith(saved);
  });

  it('Only this event refused says why and the notice stays', async () => {
    const unknown = { ...synced, way: wayOf({ known: false }) };
    const said = `Flow will allow 40 minutes to get to ‘${DENTAL}’ from now on.`;
    installFakeServer({ routes: { 'PATCH /events/e1': { event: unknown, place: { key: 'k', label: DENTAL, before_minutes: 40, after_minutes: 0, learned: true, also: 0, said } }, 'POST /places/clear': fail(500, 'down') } });
    const onSaved = vi.fn();
    render(<EventModal dayAware canPlaces event={unknown} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByLabelText('Travel before (minutes)'), '40');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Only this event' }));
    expect(await screen.findByText("Couldn't clear it: down")).toBeInTheDocument();
    expect(screen.getByText(said)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a different number stays the event\'s; the offer puts it on the place, and the undo line can take it back', async () => {
    const offer = `Use 45 minutes for every event at ‘${DENTAL}’`;
    const saved = { ...synced, travel_before_minutes: 45, travel_after_minutes: 30, travel_set: 1 };
    const server = installFakeServer({
      routes: {
        'PATCH /events/e1': { event: saved, place: { key: 'k1', label: DENTAL, before_minutes: 40, after_minutes: 30, learned: false, differs: true, offer } },
        'PUT /places': { place: placeRow({ before_minutes: 45 }), changed_events: 2, journal: { id: 'j1', summary: 'A remembered way there changed', undoable: true } },
      },
    });
    const onSaved = vi.fn();
    render(<><EventModal dayAware canPlaces event={synced} onClose={vi.fn()} onSaved={onSaved} /><UndoBar onUndone={vi.fn()} /></>);
    await userEvent.type(screen.getByLabelText('Travel before (minutes)'), '45');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('button', { name: offer })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Only this event' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: offer }));
    expect(server.calls.find((c) => c.method === 'PUT').body).toEqual({ key: 'k1', before_minutes: 45, after_minutes: 30 });
    expect(onSaved).toHaveBeenCalledWith(saved);
    expect(screen.getByRole('status')).toHaveTextContent('A remembered way there changed · Undo');
  });

  it('the offer refused says why and the form stays', async () => {
    const offer = `Use 45 minutes for every event at ‘${DENTAL}’`;
    installFakeServer({
      routes: {
        'PATCH /events/e1': { event: synced, place: { key: 'k1', label: DENTAL, before_minutes: 40, after_minutes: 30, learned: false, differs: true, offer } },
        'PUT /places': fail(404, 'Not found'),
      },
    });
    const onSaved = vi.fn();
    render(<EventModal dayAware canPlaces event={synced} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.type(screen.getByLabelText('Travel before (minutes)'), '45');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await userEvent.click(await screen.findByRole('button', { name: offer }));
    expect(await screen.findByText("Couldn't change it: Not found")).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(onSaved).toHaveBeenCalledWith(synced);
  });

  it('an event made in Flow has Where under More, with the known places as suggestions; it is sent with the travel stated', async () => {
    const said = `Flow will allow 40 minutes to get to ‘${DENTAL}’ from now on.`;
    const server = installFakeServer({
      routes: {
        'GET /places': placesReply([placeRow(), placeRow({ key: 'harbour offices, room 2', label: 'Harbour Offices, Room 2' })]),
        'POST /events': { event: { id: 'e9' }, place: { learned: true, said }, journal: { id: 'j2', summary: '“Dentist” added', undoable: true } },
      },
    });
    render(<><EventModal dayAware canPlaces defaults={{ start_ts: at(9, 14) }} onClose={vi.fn()} onSaved={vi.fn()} /><UndoBar onUndone={vi.fn()} /></>);
    await userEvent.type(screen.getByPlaceholderText(/Event name/), 'Dentist');
    await userEvent.click(screen.getByText('More'));
    const where = screen.getByLabelText('Where');
    await waitFor(() => expect([...document.getElementById(where.getAttribute('list')).querySelectorAll('option')].map((o) => o.value)).toEqual([DENTAL, 'Harbour Offices, Room 2']));
    await userEvent.type(where, DENTAL);
    await userEvent.type(screen.getByLabelText('Travel before (minutes)'), '40');
    await userEvent.click(screen.getByRole('button', { name: 'Add event' }));
    expect(sent(server, 'POST')[0]).toMatchObject({ title: 'Dentist', location: DENTAL, travel_before_minutes: 40, travel_after_minutes: 0, travel_set: true });
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('“Dentist” added · Undo');
  });

  it('Where is not shown for a repeat, and an edit saved untouched sends neither where nor travel', async () => {
    const server = installFakeServer({ routes: { 'GET /places': fail(500, 'down'), 'PATCH /events/e1': { event } } });
    const own = { ...event, version: 2, travel_before_minutes: 0, travel_after_minutes: 0, travel_set: 0, location: DENTAL, way: wayOf({ known: false }) };
    render(<EventModal dayAware canPlaces event={own} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByText('More').closest('details')).toHaveAttribute('open');
    expect(screen.getByLabelText('Where')).toHaveValue(DENTAL);
    await userEvent.selectOptions(screen.getByLabelText('Repeat'), 'weekly');
    expect(screen.queryByLabelText('Where')).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText('Repeat'), 'none');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const body = sent(server)[0];
    expect(body).not.toHaveProperty('location');
    expect(body).not.toHaveProperty('travel_before_minutes');
    expect(body).not.toHaveProperty('travel_set');
  });

  it('None needed on an event made in Flow states 0 and 0; Done after the sentence closes with the event', async () => {
    const said = `Flow will allow 0 minutes to get to ‘${DENTAL}’ from now on.`;
    const saved = { ...event, location: DENTAL, travel_set: 1 };
    const server = installFakeServer({ routes: { 'GET /places': placesReply(), 'PATCH /events/e1': { event: saved, place: { learned: true, said } } } });
    const onSaved = vi.fn();
    render(<EventModal dayAware canPlaces event={{ ...event, location: DENTAL, way: wayOf({ known: false }) }} onClose={vi.fn()} onSaved={onSaved} />);
    await userEvent.click(screen.getByRole('button', { name: 'None needed' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sent(server)[0]).toMatchObject({ travel_before_minutes: 0, travel_after_minutes: 0, travel_set: true });
    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(onSaved).toHaveBeenCalledWith(saved);
  });

  it('where it is, changed on another device, is named and merged', async () => {
    const current = { ...event, version: 3, location: 'Harbour Offices, Room 2', way: wayOf({ known: false }) };
    installFakeServer({ routes: { 'GET /places': placesReply(), 'PATCH /events/e1': () => new Response(JSON.stringify({ error: 'changed', code: 'conflict', current }), { status: 409 }) } });
    render(<EventModal dayAware canPlaces event={{ ...event, version: 2, location: DENTAL, way: wayOf({ known: false }) }} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.clear(screen.getByLabelText('Where'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect([...alert.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Where: Harbour Offices, Room 2 (yours is kept)']);
    await userEvent.click(screen.getByRole('button', { name: 'Use theirs instead' }));
    expect(screen.getByLabelText('Where')).toHaveValue('Harbour Offices, Room 2');
  });

  it('where it is, cleared on another device, is said as none', async () => {
    const current = { ...event, version: 3, location: null, way: wayOf() };
    installFakeServer({ routes: { 'GET /places': placesReply(), 'PATCH /events/e1': () => new Response(JSON.stringify({ error: 'changed', code: 'conflict', current }), { status: 409 }) } });
    render(<EventModal dayAware canPlaces event={{ ...event, version: 2, location: DENTAL, way: wayOf({ known: false }) }} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect([...alert.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Where: nowhere given']);
  });

  it('Where emptied is sent as none', async () => {
    const server = installFakeServer({ routes: { 'GET /places': placesReply(), 'PATCH /events/e1': { event } } });
    render(<EventModal dayAware canPlaces event={{ ...event, location: DENTAL, way: wayOf() }} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.clear(screen.getByLabelText('Where'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sent(server)[0]).toMatchObject({ location: null });
  });

  it('an occurrence of a repeat has no Where', () => {
    installFakeServer();
    render(<EventModal dayAware canPlaces event={{ ...event, series_id: 's1', repeat: { freq: 'daily', interval: 1, days: [], until: null } }} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByLabelText('Where')).toBeNull();
  });

  it('an older server: the two fields as before, sent as before, and nothing about places is read', async () => {
    const server = installFakeServer({ routes: { 'PATCH /events/e1': { event: synced } } });
    render(<EventModal dayAware event={synced} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByText(DENTAL)).toBeNull();
    expect(screen.queryByText(LINE)).toBeNull();
    expect(screen.queryByRole('button', { name: 'None needed' })).toBeNull();
    expect(screen.getByLabelText('Travel before (minutes)')).toHaveValue(0);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(sent(server)).toEqual([{ travel_before_minutes: 0, travel_after_minutes: 0, version: 4 }]);
    render(<EventModal dayAware defaults={{ start_ts: at(9, 14) }} onClose={vi.fn()} onSaved={vi.fn()} />);
    await userEvent.click(screen.getAllByText('More').at(-1));
    expect(screen.queryByLabelText('Where')).toBeNull();
    expect(server.calls.some((c) => c.path === '/places')).toBe(false);
  });
});

/** An imported event on an older server: read-only, as before. */
function cleanupSynced() {
  render(<EventModal event={{ ...event, source_id: 's1' }} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.queryByLabelText('Travel before (minutes)')).toBeNull();
}

describe('<ProjectModal> what is remembered under it (a server from 9a on, can.memory)', () => {
  const project = { id: 'p1', name: 'Launch', color: '#6c5ce7', status: 'active', note: '', done_when: '' };
  const AT = new Date(2026, 11, 3, 10, 0).getTime();
  const memory = { id: 'm1', kind: 'decision', text: 'We launch on a Tuesday.', project_id: 'p1', source: 'typed', created_at: AT, updated_at: AT };

  it('a project\'s notes list what is remembered under it, read for that project alone', async () => {
    const server = installFakeServer({ routes: { 'GET /checkpoints': { checkpoints: [] }, 'GET /memories': { memories: [memory], count: 1 } } });
    render(<ProjectModal project={project} canProjects canMemory onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText('We launch on a Tuesday.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Remembered' })).toBeInTheDocument();
    expect(screen.getByText(/Decision/)).toBeInTheDocument();
    const asked = new URL(server.calls.find((c) => c.path === '/memories').url).searchParams;
    expect(Object.fromEntries(asked)).toEqual({ project_id: 'p1', limit: '20' });
  });

  it('nothing remembered under it, or a list that cannot be read: no such part', async () => {
    const server = installFakeServer({ routes: { 'GET /checkpoints': { checkpoints: [] }, 'GET /memories': { memories: [], count: 0 } } });
    const { unmount } = render(<ProjectModal project={project} canProjects canMemory onClose={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(server.calls.some((c) => c.path === '/memories')).toBe(true));
    await screen.findByText(/No notes/);
    expect(screen.queryByRole('heading', { name: 'Remembered' })).toBeNull();
    unmount();
    installFakeServer({ routes: { 'GET /checkpoints': { checkpoints: [] }, 'GET /memories': fail(500, 'boom') } });
    render(<ProjectModal project={project} canProjects canMemory onClose={vi.fn()} onSaved={vi.fn()} />);
    await screen.findByText(/No notes/);
    expect(screen.queryByRole('heading', { name: 'Remembered' })).toBeNull();
  });

  it('an older server: nothing is read', async () => {
    const server = installFakeServer({ routes: { 'GET /checkpoints': { checkpoints: [] } } });
    render(<ProjectModal project={project} canProjects onClose={vi.fn()} onSaved={vi.fn()} />);
    await screen.findByText(/No notes/);
    expect(server.calls.some((c) => c.path === '/memories')).toBe(false);
  });
});
