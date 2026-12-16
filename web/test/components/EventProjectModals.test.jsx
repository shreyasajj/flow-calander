import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EventModal, ProjectModal } from '../../src/components/Modals.jsx';
import { installFakeServer, fail } from '../fakeServer.js';
import { fmtDateTime } from '../../src/utils.js';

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
    expect(screen.queryByRole('alert')).toBeNull();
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

/** An imported event on an older server: read-only, as before. */
function cleanupSynced() {
  render(<EventModal event={{ ...event, source_id: 's1' }} onClose={vi.fn()} onSaved={vi.fn()} />);
  expect(screen.queryByLabelText('Travel before (minutes)')).toBeNull();
}
