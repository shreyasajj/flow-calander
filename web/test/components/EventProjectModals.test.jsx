import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EventModal, ProjectModal } from '../../src/components/Modals.jsx';
import { installFakeServer, fail } from '../fakeServer.js';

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
