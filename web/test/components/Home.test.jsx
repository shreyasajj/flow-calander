// Tasks → Home (a server from Phase 10 on, can.upkeep): what is kept up at home, a starter list to
// confirm once, and the daily budget, against the fake server's shapes of GET /upkeep.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Home from '../../src/components/Home.jsx';
import UndoBar from '../../src/components/UndoBar.jsx';
import { installFakeServer, fail, offline, upkeepList, upkeepItem } from '../fakeServer.js';

const refused = (status, code, fields, error = 'Refused') => () =>
  new Response(JSON.stringify({ error, code, fields }), { status, headers: { 'Content-Type': 'application/json' } });
const rowOf = (name) => screen.getByRole('button', { name }).closest('li');

describe('<Home>', () => {
  it('no item: ten ticked rows, each said as text; two unticked, eight added as listed in one request, with Undo; each editable after', async () => {
    let items = [];
    const server = installFakeServer({ routes: {
      'GET /upkeep': () => upkeepList(items),
      'POST /upkeep': (req) => {
        items = req.body.items.map((x, i) => upkeepItem({ ...x, id: `u${i}` }));
        return new Response(JSON.stringify({ items, journal: { id: 'j1', summary: '8 things to keep up at home added', undoable: true } }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      },
    } });
    const refresh = vi.fn();
    render(<><Home refresh={refresh} /><UndoBar onUndone={() => {}} /></>);
    const rows = await screen.findAllByRole('checkbox');
    expect(rows).toHaveLength(10);
    expect(rows.every((c) => c.checked)).toBe(true);
    // Each row is a tick and its interval and minutes as text: nothing to type before adding (review trim).
    expect(screen.queryAllByRole('spinbutton')).toEqual([]);
    expect(within(screen.getByRole('checkbox', { name: 'Kitchen' }).closest('li')).getByText('every 3 days · 10 min')).toBeInTheDocument();
    expect(within(screen.getByRole('checkbox', { name: 'Dishes' }).closest('li')).getByText('every day · 5 min')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Plants' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Appliance care' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add these' }));
    const posts = server.calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(1);
    const sent = posts[0].body.items;
    expect(sent.map((x) => x.name)).toEqual(['Dishes', 'Trash', 'Kitchen', 'Tidying', 'Laundry', 'Vacuuming', 'Bathroom', 'Bedroom']);
    // Each as the list has it, with the first due day the list spreads (review M4).
    expect(sent[2]).toEqual({ name: 'Kitchen', every_days: 3, max_days: 6, minutes: 10, due_in_days: 1 });
    expect(sent[4]).toEqual({ name: 'Laundry', every_days: 7, max_days: 10, minutes: 20, due_in_days: 4 });
    expect(await screen.findByText(/8 things to keep up at home added/)).toBeInTheDocument();
    expect(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(await screen.findAllByRole('button', { name: 'Done' })).toHaveLength(8);
    expect(refresh).toHaveBeenCalled();
    // Changed after adding, in its own form.
    await userEvent.click(screen.getByRole('button', { name: 'Kitchen' }));
    expect(screen.getByRole('spinbutton', { name: 'Every … days' })).toHaveValue(3);
  });

  it('a starter row refused is said at its row, a name taken too (review L2); nothing ticked adds nothing', async () => {
    let answer = refused(409, 'taken', { 'items.4.name': 'taken' }, 'An item of that name is already kept');
    installFakeServer({ routes: {
      'GET /upkeep': upkeepList(),
      'POST /upkeep': () => answer(),
    } });
    render(<Home refresh={() => {}} />);
    await screen.findAllByRole('checkbox');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Dishes' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add these' }));
    // Index 4 of what was sent (Dishes was left out) is Laundry: kept on another device meanwhile.
    expect(within(screen.getByRole('checkbox', { name: 'Laundry' }).closest('li')).getByText('Another thing at home has that name.')).toBeInTheDocument();
    // Any field of a row is said there; a refusal with none is said under the list.
    answer = refused(400, 'invalid', { 'items.0.every_days': 'invalid' }, 'The items were not added');
    await userEvent.click(screen.getByRole('button', { name: 'Add these' }));
    expect(within(screen.getByRole('checkbox', { name: 'Trash' }).closest('li')).getByText('1 to 365 days.')).toBeInTheDocument();
    expect(screen.queryByText('Another thing at home has that name.')).toBeNull();
    answer = refused(409, 'full', undefined, 'Too many things kept');
    await userEvent.click(screen.getByRole('button', { name: 'Add these' }));
    expect(screen.getByText("Couldn't save it: Too many things kept")).toBeInTheDocument();
    for (const name of ['Trash', 'Kitchen', 'Plants', 'Tidying', 'Laundry', 'Vacuuming', 'Bathroom', 'Bedroom', 'Appliance care']) {
      await userEvent.click(screen.getByRole('checkbox', { name }));
    }
    expect(screen.getByRole('button', { name: 'Add these' })).toBeDisabled();
  });

  it('with items: the list in the server\'s order, each state in words, and the load against the budget', async () => {
    installFakeServer({ routes: { 'GET /upkeep': upkeepList([
      upkeepItem({ id: 'u1', name: 'Deep clean', state: 'over', every_days: 30, minutes: 60, days_since: 50 }),
      upkeepItem({ id: 'u2', name: 'Kitchen', state: 'due', days_since: 7, every_days: 3 }),
      upkeepItem({ id: 'u3', name: 'Trash', state: 'due', days_since: 3, every_days: 3, minutes: 5 }),
      upkeepItem({ id: 'u4', name: 'Dishes', state: 'done_today', days_since: 0, every_days: 1, minutes: 5 }),
      upkeepItem({ id: 'u5', name: 'Laundry', state: 'fresh', days_since: 4, every_days: 7, minutes: 20 }),
      upkeepItem({ id: 'u6', name: 'Bedroom', state: 'fresh', days_since: 6, every_days: 7 }),
      upkeepItem({ id: 'u7', name: 'Appliance care', state: 'paused', paused: true, every_days: 90, minutes: 30 }),
    ], { load_minutes: 24 }) } });
    render(<Home refresh={() => {}} />);
    expect(await screen.findByText('About 24 of your 25 minutes a day')).toBeInTheDocument();
    const names = screen.getAllByRole('listitem').map((li) => li.querySelector('.home-name').textContent);
    expect(names).toEqual(['Deep clean', 'Kitchen', 'Trash', 'Dishes', 'Laundry', 'Bedroom', 'Appliance care']);
    const said = screen.getAllByRole('listitem').map((li) => li.querySelector('.home-state').textContent);
    expect(said).toEqual([
      'past its longest gap · every 30 days · 1 h', 'due · every 3 days · 10 min', 'due today · every 3 days · 5 min', 'done today · every day · 5 min',
      'due in 3 days · every 7 days · 20 min', 'due tomorrow · every 7 days · 10 min', 'paused · every 90 days · 30 min',
    ]);
    // Done where it can be: not on what is done today or paused.
    expect(within(rowOf('Dishes')).queryByRole('button', { name: 'Done' })).toBeNull();
    expect(within(rowOf('Appliance care')).queryByRole('button', { name: 'Done' })).toBeNull();
    expect(screen.getByRole('list').textContent).not.toMatch(/⚠|overdue|late|behind/i);
  });

  it('a load over the budget is said in one plain line', async () => {
    installFakeServer({ routes: { 'GET /upkeep': upkeepList([upkeepItem()], { load_minutes: 33 }) } });
    render(<Home refresh={() => {}} />);
    expect(await screen.findByText('About 33 minutes a day; your budget is 25.')).toBeInTheDocument();
  });

  it('Done reads the list again, which moves the row down, and offers Undo', async () => {
    let done = false;
    const kitchen = upkeepItem({ id: 'u1', name: 'Kitchen' });
    const trash = upkeepItem({ id: 'u2', name: 'Trash', minutes: 5 });
    const server = installFakeServer({ routes: {
      'GET /upkeep': () => upkeepList(done ? [trash, { ...kitchen, state: 'done_today', days_since: 0 }] : [kitchen, trash]),
      'POST /upkeep/u1/done': () => { done = true; return { item: kitchen, today: null, journal: { id: 'j1', summary: '‘Kitchen’ done', undoable: true } }; },
    } });
    const refresh = vi.fn();
    render(<><Home refresh={refresh} /><UndoBar onUndone={() => {}} /></>);
    await userEvent.click(within(await waitFor(() => rowOf('Kitchen'))).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.getAllByRole('listitem').map((li) => li.querySelector('.home-name').textContent)).toEqual(['Trash', 'Kitchen']));
    expect(screen.getByText(/‘Kitchen’ done/)).toBeInTheDocument();
    expect(server.calls.filter((c) => c.method === 'POST').map((c) => [c.path, c.body])).toEqual([['/upkeep/u1/done', {}]]);
    expect(refresh).toHaveBeenCalled();
  });

  it('a tap opens the form; a name already there is refused at its field; a change sends only what changed', async () => {
    let reply = refused(409, 'taken', { name: 'taken' }, 'An item of that name is already kept');
    const server = installFakeServer({ routes: {
      'GET /upkeep': upkeepList([upkeepItem(), upkeepItem({ id: 'u2', name: 'Trash' })]),
      'PATCH /upkeep/u1': (req) => reply(req),
    } });
    render(<Home refresh={() => {}} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Kitchen' }));
    const name = screen.getByRole('textbox', { name: 'Name' });
    expect(name).toHaveValue('Kitchen');
    expect(screen.getByRole('spinbutton', { name: 'Every … days' })).toHaveValue(3);
    expect(screen.getByRole('spinbutton', { name: 'Minutes' })).toHaveValue(10);
    await userEvent.clear(name);
    await userEvent.type(name, 'Trash');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Another thing at home has that name.')).toBeInTheDocument();
    reply = (req) => ({ item: upkeepItem({ ...req.body }), journal: { id: 'j2', summary: '‘Kitchen’ changed', undoable: true } });
    await userEvent.clear(name);
    await userEvent.type(name, 'Kitchen floor');
    await userEvent.clear(screen.getByRole('spinbutton', { name: 'Minutes' }));
    await userEvent.type(screen.getByRole('spinbutton', { name: 'Minutes' }), '15');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull());
    expect(server.calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([{ name: 'Trash' }, { name: 'Kitchen floor', minutes: 15 }]);
  });

  it('each field out of range is said at the field; Cancel closes the form', async () => {
    installFakeServer({ routes: {
      'GET /upkeep': upkeepList([upkeepItem()]),
      'PATCH /upkeep/u1': refused(400, 'invalid', { name: 'invalid', every_days: 'invalid', minutes: 'invalid', max_days: 'below every_days', note: 'invalid', paused: 'invalid' }, 'The item was not changed'),
    } });
    render(<Home refresh={() => {}} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Kitchen' }));
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    await userEvent.type(screen.getByRole('spinbutton', { name: 'At most … days' }), '1');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    for (const words of ['Give it a name, up to 60 characters.', '1 to 365 days.', '5 to 240 minutes, in fives.', 'At least every … days, at most 730.', 'Up to 200 characters.', "Couldn't save it: The item was not changed"]) {
      expect(await screen.findByText(words)).toBeInTheDocument();
    }
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull();
  });

  it('More holds at most, the note, Pause and Remove; Pause and Remove act at once and offer Undo', async () => {
    let paused = false;
    let gone = false;
    const server = installFakeServer({ routes: {
      'GET /upkeep': () => upkeepList(gone ? [] : [upkeepItem({ paused, state: paused ? 'paused' : 'due', note: 'Descaler under the sink' })]),
      'PATCH /upkeep/u1': (req) => { paused = req.body.paused; return { item: upkeepItem(), journal: { id: 'j3', summary: '‘Kitchen’ changed', undoable: true } }; },
      'DELETE /upkeep/u1': () => { gone = true; return { ok: true, journal: { id: 'j4', summary: '‘Kitchen’ removed', undoable: true } }; },
    } });
    render(<><Home refresh={() => {}} /><UndoBar onUndone={() => {}} /></>);
    await userEvent.click(await screen.findByRole('button', { name: 'Kitchen' }));
    expect(screen.queryByRole('spinbutton', { name: 'At most … days' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByRole('spinbutton', { name: 'At most … days' })).toHaveValue(6);
    expect(screen.getByRole('textbox', { name: 'Note' })).toHaveValue('Descaler under the sink');
    await userEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(await screen.findByText(/‘Kitchen’ changed/)).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Kitchen' }));
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Kitchen' }));
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText(/‘Kitchen’ removed/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Add these' })).toBeInTheDocument();
    expect(server.calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([{ paused: true }, { paused: false }]);
  });

  it('Add opens the same form empty and sends one item; a note and at most only when given', async () => {
    const server = installFakeServer({ routes: {
      'GET /upkeep': upkeepList([upkeepItem()]),
      'POST /upkeep': (req) => new Response(JSON.stringify({ items: [upkeepItem({ id: 'u9', ...req.body })], journal: { id: 'j5', summary: '‘Plants’ added', undoable: true } }), { status: 201, headers: { 'Content-Type': 'application/json' } }),
    } });
    render(<Home refresh={() => {}} />);
    // Saved with nothing changed, a form closes and sends nothing; Cancel closes the empty one.
    await userEvent.click(await screen.findByRole('button', { name: 'Kitchen' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Add' }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    await userEvent.click(await screen.findByRole('button', { name: 'Add' }));
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('');
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Plants');
    await userEvent.type(screen.getByRole('spinbutton', { name: 'Every … days' }), '3');
    await userEvent.type(screen.getByRole('spinbutton', { name: 'Minutes' }), '5');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Add' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Filter');
    await userEvent.type(screen.getByRole('spinbutton', { name: 'Every … days' }), '30');
    await userEvent.type(screen.getByRole('spinbutton', { name: 'Minutes' }), '10');
    await userEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
    await userEvent.type(screen.getByRole('spinbutton', { name: 'At most … days' }), '60');
    await userEvent.type(screen.getByRole('textbox', { name: 'Note' }), 'Size 20');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(server.calls.filter((c) => c.method === 'POST')).toHaveLength(2));
    expect(server.calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
      { name: 'Plants', every_days: 3, minutes: 5 },
      { name: 'Filter', every_days: 30, minutes: 10, max_days: 60, note: 'Size 20' },
    ]);
  });

  it('the budget is changed where it is said, through the profile; a refusal is said', async () => {
    let budget = 25;
    let refuse = true;
    const server = installFakeServer({ routes: {
      'GET /upkeep': () => upkeepList([upkeepItem()], { budget_minutes: budget, load_minutes: 4 }),
      'PUT /profile': (req) => {
        if (refuse) return refused(400, 'invalid_request', { 'upkeep.minutes': 'invalid' }, 'Invalid upkeep.minutes')();
        budget = req.body.values['upkeep.minutes'];
        return { version: 2, values: {}, transitions: [] };
      },
    } });
    const refresh = vi.fn();
    render(<Home refresh={refresh} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Change' }));
    const field = screen.getByRole('spinbutton', { name: 'Minutes a day' });
    expect(field).toHaveValue(25);
    await userEvent.clear(field);
    await userEvent.type(field, '7');
    await userEvent.click(screen.getByRole('button', { name: 'Save budget' }));
    expect(await screen.findByText('5 to 120 minutes, in fives.')).toBeInTheDocument();
    refuse = false;
    await userEvent.clear(field);
    await userEvent.type(field, '30');
    await userEvent.click(screen.getByRole('button', { name: 'Save budget' }));
    expect(await screen.findByText('About 4 of your 30 minutes a day')).toBeInTheDocument();
    expect(server.calls.filter((c) => c.method === 'PUT').map((c) => c.body)).toEqual([{ values: { 'upkeep.minutes': 7 } }, { values: { 'upkeep.minutes': 30 } }]);
    expect(refresh).toHaveBeenCalled();
  });

  it('a write that fails is said in plain words; out of reach, nothing was changed', async () => {
    let reply = fail(500, 'Database is locked');
    installFakeServer({ routes: { 'GET /upkeep': upkeepList([upkeepItem()]), 'POST /upkeep/u1/done': (req) => reply(req) } });
    render(<Home refresh={() => {}} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Done' }));
    expect(await screen.findByText("Couldn't save it: Database is locked")).toBeInTheDocument();
    reply = offline();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
  });

  it('a list that cannot be read says so; an undo elsewhere reads it again', async () => {
    let up = false;
    const server = installFakeServer({ routes: { 'GET /upkeep': () => (up ? upkeepList([upkeepItem()]) : fail(500, 'busy')()) } });
    const { rerender } = render(<Home refresh={() => {}} changed={0} />);
    expect(await screen.findByText("Couldn't load what is kept up at home.")).toBeInTheDocument();
    up = true;
    rerender(<Home refresh={() => {}} changed={1} />);
    expect(await screen.findByRole('button', { name: 'Kitchen' })).toBeInTheDocument();
    expect(server.calls.filter((c) => c.path === '/upkeep')).toHaveLength(2);
  });
});
