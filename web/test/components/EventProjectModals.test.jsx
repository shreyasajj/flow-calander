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
    expect(server.calls.find((c) => c.method === 'POST').body).toEqual({ title: 'Gym', start_ts: at(9, 14), end_ts: at(9, 15), color: '#0984e3' });
    expect(onSaved).toHaveBeenCalled();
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
