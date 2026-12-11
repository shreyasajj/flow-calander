import { describe, it, expect, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import DayShape from '../../src/components/DayShape.jsx';
import { installFakeServer, fail } from '../fakeServer.js';

const DEFAULTS = {
  day_shape: true, 'focus.preferred_minutes': 150, 'focus.min_minutes': 60, 'focus.max_minutes': 180, 'recovery.minutes': 45,
  'recovery.min_minutes': 15, 'small_task.minutes': 30, 'utilisation.percent': 65, 'sleep.bedtime_minute': 1410, 'sleep.minutes': 480,
  'day.rollover_minute': 240, 'transition.same_context_minutes': 10, 'transition.default_minutes': 15,
};

/** GET /profile as the server answers it: every key at its default unless `values` says otherwise. */
function profile({ version = 3, values = {}, transitions } = {}) {
  return {
    version,
    values: Object.fromEntries(Object.entries(DEFAULTS).map(([k, d]) => [k, k in values
      ? { value: values[k], source: 'stated', default: d }
      : { value: d, source: 'default', default: d }])),
    transitions: transitions ?? [
      { from: 'work_computer', to: 'personal_computer', minutes: 25, source: 'default' },
      { from: 'errand', to: '*', minutes: 55, source: 'default' },
    ],
  };
}

const MODEL = {
  profiles: [
    { id: 'usual', name: 'Usual', kind: 'usual', commute_before_minutes: 0, commute_after_minutes: 0 },
    { id: 'office', name: 'Office day', kind: 'office_workday', commute_before_minutes: 30, commute_after_minutes: 45 },
  ],
  weekdays: { 0: 'usual', 1: 'usual', 2: 'office', 3: 'usual', 4: 'usual', 5: 'usual', 6: 'usual' },
  overrides: {},
};

function setup({ prof = profile(), routes = {} } = {}) {
  const server = installFakeServer({ routes: { 'GET /profile': prof, 'GET /day-profiles': MODEL, ...routes } });
  const props = { refresh: vi.fn().mockResolvedValue(), notify: vi.fn() };
  render(<DayShape {...props} />);
  return { server, props };
}
const calls = (server, method, path) => server.calls.filter((c) => c.method === method && c.path === path);
const sw = () => screen.findByRole('checkbox', { name: 'Plan my day in sessions with breaks' });
const advanced = async () => {
  await userEvent.click(await screen.findByText('Advanced'));
  return screen.getByText('Advanced').closest('details');
};

describe('<DayShape>', () => {
  it('with day shape off the section is one switch', async () => {
    setup({ prof: profile({ values: { day_shape: false } }) });
    expect(await sw()).not.toBeChecked();
    expect(screen.getByRole('heading', { name: 'Day shape' })).toBeInTheDocument();
    expect(screen.queryByText('Advanced')).toBeNull();
    expect(screen.queryByText(/Sessions of about/)).toBeNull();
    expect(screen.queryAllByRole('spinbutton')).toHaveLength(0);
  });

  it('with it on it says what it does in one sentence and hides the numbers', async () => {
    setup();
    expect(await sw()).toBeChecked();
    expect(screen.getByText('Sessions of about 2½ hours, 45-minute breaks, 65% of personal time planned, nothing between 23:30 and 07:30.')).toBeInTheDocument();
    expect(screen.getByText('Advanced').closest('details')).not.toHaveAttribute('open');
  });

  it('the switch turns day shape on at once and the plan is rebuilt', async () => {
    const { server, props } = setup({ prof: profile({ values: { day_shape: false } }), routes: { 'PUT /profile': { ...profile(), version: 4, schedule: {} } } });
    await userEvent.click(await sw());
    expect(calls(server, 'PUT', '/profile')[0].body).toEqual({ version: 3, values: { day_shape: true } });
    expect(await screen.findByText(/Sessions of about/)).toBeInTheDocument();
    expect(props.refresh).toHaveBeenCalled();
    expect(props.notify).toHaveBeenCalledWith('Day shape is on — plan rebuilt');
  });

  it('switching it off says so', async () => {
    const { props } = setup({ routes: { 'PUT /profile': { ...profile({ values: { day_shape: false } }), schedule: {} } } });
    await userEvent.click(await sw());
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('Day shape is off — plan rebuilt'));
    expect(screen.queryByText('Advanced')).toBeNull();
  });

  it('a switch that fails says why and stays as it was', async () => {
    const { props } = setup({ routes: { 'PUT /profile': fail(500, 'Something went wrong') } });
    await userEvent.click(await sw());
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith("Couldn't change day shape: Something went wrong"));
    expect(await sw()).toBeChecked();
  });

  it('opening Advanced shows each number with its default', async () => {
    setup({ prof: profile({ values: { 'recovery.minutes': 30 } }) });
    const box = await advanced();
    const preferred = within(box).getByLabelText('Preferred session (minutes)');
    expect(preferred).toHaveValue(150);
    expect(preferred).toHaveAttribute('placeholder', '150');
    expect(within(box).getByLabelText('Break after a session (minutes)')).toHaveValue(30);
    expect(within(box).getByLabelText('Bedtime')).toHaveValue('23:30');
    expect(within(box).getByLabelText('Hours of sleep')).toHaveValue(8);
    expect(within(box).getByLabelText('My day turns over at')).toHaveValue('04:00');
    expect(within(box).getByLabelText('Share of personal time planned (%)')).toHaveValue(65);
    // Only the number that differs from its default offers the way back.
    expect(within(box).getAllByRole('button', { name: /^Default/ })).toHaveLength(1);
    expect(within(box).getByRole('button', { name: 'Default (45)' })).toBeInTheDocument();
  });

  it('a changed number is saved with the version that was loaded', async () => {
    const { server, props } = setup({ routes: { 'PUT /profile': (req) => ({ ...profile({ version: 4, values: req.body.values }), schedule: {} }) } });
    const box = await advanced();
    const preferred = within(box).getByLabelText('Preferred session (minutes)');
    await userEvent.clear(preferred);
    await userEvent.type(preferred, '120');
    await userEvent.clear(within(box).getByLabelText('Bedtime'));
    await userEvent.type(within(box).getByLabelText('Bedtime'), '00:30');
    await userEvent.clear(within(box).getByLabelText('Hours of sleep'));
    await userEvent.type(within(box).getByLabelText('Hours of sleep'), '7.5');
    await userEvent.click(within(box).getByRole('button', { name: 'Save' }));
    expect(calls(server, 'PUT', '/profile')[0].body).toEqual({
      version: 3, values: { 'focus.preferred_minutes': 120, 'sleep.bedtime_minute': 1470, 'sleep.minutes': 450 },
    });
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('Day shape saved — plan updated'));
    expect(props.refresh).toHaveBeenCalled();
    expect(calls(server, 'PUT', '/weekdays')).toHaveLength(0);
    expect(calls(server, 'PATCH', '/day-profiles/office')).toHaveLength(0);
    expect(screen.getByText('Sessions of about 2 hours, 45-minute breaks, 65% of personal time planned, nothing between 00:30 and 08:00.')).toBeInTheDocument();
  });

  it('a server from P5 on adds the safety margin before a deadline; an older one has no such row', async () => {
    const withMargin = (version, value = 25) => {
      const p = profile({ version });
      p.values['obligation.margin_percent'] = { value, source: value === 25 ? 'default' : 'stated', default: 25 };
      return p;
    };
    const { server } = setup({ prof: withMargin(3), routes: { 'PUT /profile': (req) => ({ ...withMargin(4, req.body.values['obligation.margin_percent']), schedule: {} }) } });
    const box = await advanced();
    const margin = within(box).getByLabelText('Safety margin before a deadline (%)');
    expect(margin).toHaveValue(25);
    await userEvent.clear(margin);
    await userEvent.type(margin, '40');
    await userEvent.click(within(box).getByRole('button', { name: 'Save' }));
    expect(calls(server, 'PUT', '/profile')[0].body).toEqual({ version: 3, values: { 'obligation.margin_percent': 40 } });
    expect(await within(box).findByRole('button', { name: 'Default (25)' })).toBeInTheDocument();
  });

  it('a server before P5 has no safety margin row', async () => {
    setup();
    const box = await advanced();
    expect(within(box).queryByLabelText('Safety margin before a deadline (%)')).toBeNull();
  });

  it('nothing changed saves nothing', async () => {
    const { server, props } = setup();
    const box = await advanced();
    await userEvent.click(within(box).getByRole('button', { name: 'Save' }));
    expect(server.calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
    expect(props.notify).toHaveBeenCalledWith('Nothing to save');
  });

  it('a refused number is marked where it is', async () => {
    const refusal = () => new Response(JSON.stringify({
      error: 'Invalid focus.min_minutes', code: 'invalid_request',
      fields: { 'focus.min_minutes': 'above focus.preferred_minutes', 'transitions.0.minutes': 'out of range' },
    }), { status: 400 });
    const { props } = setup({ routes: { 'PUT /profile': refusal } });
    const box = await advanced();
    const shortest = within(box).getByLabelText('Shortest session (minutes)');
    await userEvent.clear(shortest);
    await userEvent.type(shortest, '165');
    const pair = within(box).getByLabelText('Work on a computer → Personal computer (minutes)');
    await userEvent.clear(pair);
    await userEvent.type(pair, '300');
    await userEvent.click(within(box).getByRole('button', { name: 'Save' }));
    expect(await within(box).findByText('More than the preferred session')).toBeInTheDocument();
    expect(shortest).toHaveAttribute('aria-invalid', 'true');
    expect(pair).toHaveAttribute('aria-invalid', 'true');
    expect(within(box).getByText('Out of range')).toBeInTheDocument();
    expect(within(box).getByLabelText('Preferred session (minutes)')).not.toHaveAttribute('aria-invalid');
    expect(props.notify).toHaveBeenCalledWith("Couldn't save day shape: check the marked numbers");
    expect(props.refresh).not.toHaveBeenCalled();
  });

  it('a change made elsewhere reloads the values and says so', async () => {
    const theirs = profile({ version: 7, values: { 'recovery.minutes': 60 } });
    const { server } = setup({ routes: { 'PUT /profile': () => new Response(JSON.stringify({ error: 'stale', code: 'conflict', current: theirs }), { status: 409 }) } });
    const box = await advanced();
    const brk = within(box).getByLabelText('Break after a session (minutes)');
    await userEvent.clear(brk);
    await userEvent.type(brk, '30');
    await userEvent.click(within(box).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Changed on another device — showing the latest')).toBeInTheDocument();
    expect(brk).toHaveValue(60);
    // Saving again names the version it now holds.
    await userEvent.clear(brk);
    await userEvent.type(brk, '30');
    await userEvent.click(within(box).getByRole('button', { name: 'Save' }));
    expect(calls(server, 'PUT', '/profile')[1].body.version).toBe(7);
  });

  it('"Default" clears one value', async () => {
    const { server } = setup({ prof: profile({ values: { 'recovery.minutes': 30, 'small_task.minutes': 45 } }), routes: { 'PUT /profile': { ...profile(), schedule: {} } } });
    const box = await advanced();
    await userEvent.click(within(box).getByRole('button', { name: 'Default (45)' }));
    expect(within(box).getByLabelText('Break after a session (minutes)')).toHaveValue(null);
    await userEvent.click(within(box).getByRole('button', { name: 'Save' }));
    expect(calls(server, 'PUT', '/profile')[0].body).toEqual({ version: 3, values: { 'recovery.minutes': null } });
  });

  it('office days are saved as weekdays and the commute as minutes', async () => {
    const { server } = setup({
      routes: {
        'PUT /weekdays': { weekdays: {}, schedule: {} },
        'PATCH /day-profiles/office': { profile: MODEL.profiles[1], schedule: {} },
      },
    });
    const box = await advanced();
    const days = within(box).getByRole('group', { name: 'Office days' });
    expect(within(days).getByLabelText('Tue')).toBeChecked();
    await userEvent.click(within(days).getByLabelText('Tue'));
    await userEvent.click(within(days).getByLabelText('Thu'));
    const before = within(box).getByLabelText('Commute to the office (minutes)');
    expect(before).toHaveValue(30);
    await userEvent.clear(before);
    await userEvent.type(before, '60');
    await userEvent.click(within(box).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(calls(server, 'PATCH', '/day-profiles/office')).toHaveLength(1));
    expect(calls(server, 'PUT', '/weekdays')[0].body).toEqual({ 2: 'usual', 4: 'office' });
    expect(calls(server, 'PATCH', '/day-profiles/office')[0].body).toEqual({ commute_before_minutes: 60, commute_after_minutes: 45 });
    expect(calls(server, 'PUT', '/profile')).toHaveLength(0);
  });

  it('a commute that is refused is marked', async () => {
    const refusal = () => new Response(JSON.stringify({ error: 'Invalid', code: 'invalid_request', fields: { commute_before_minutes: 'out of range' } }), { status: 400 });
    setup({ routes: { 'PATCH /day-profiles/office': refusal } });
    const box = await advanced();
    const before = within(box).getByLabelText('Commute to the office (minutes)');
    await userEvent.clear(before);
    await userEvent.type(before, '999');
    await userEvent.click(within(box).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(before).toHaveAttribute('aria-invalid', 'true'));
  });

  it('a switching cost can be changed', async () => {
    const { server } = setup({ routes: { 'PUT /profile': { ...profile(), schedule: {} } } });
    const box = await advanced();
    const pair = within(box).getByLabelText('Errand → anything (minutes)');
    expect(pair).toHaveValue(55);
    await userEvent.clear(pair);
    await userEvent.type(pair, '30');
    const same = within(box).getByLabelText('Between two tasks of the same kind (minutes)');
    await userEvent.clear(same);
    await userEvent.type(same, '5');
    await userEvent.click(within(box).getByRole('button', { name: 'Save' }));
    expect(calls(server, 'PUT', '/profile')[0].body).toEqual({
      version: 3, values: { 'transition.same_context_minutes': 5 }, transitions: [{ from: 'errand', to: '*', minutes: 30 }],
    });
  });

  it('an older server shows no section', async () => {
    const { server } = setup({ routes: { 'GET /profile': undefined } });
    await waitFor(() => expect(server.calls.some((c) => c.path === '/profile')).toBe(true));
    expect(screen.queryByRole('heading', { name: 'Day shape' })).toBeNull();
  });

  it('a profile that cannot be loaded does not break Settings', async () => {
    setup({ routes: { 'GET /profile': fail(500, 'Something went wrong') } });
    expect(await screen.findByText("Couldn't load day shape")).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('without the day types, office days and the commute are left out', async () => {
    setup({ routes: { 'GET /day-profiles': fail(500, 'Something went wrong') } });
    const box = await advanced();
    expect(within(box).getByLabelText('Preferred session (minutes)')).toBeInTheDocument();
    expect(within(box).queryByRole('group', { name: 'Office days' })).toBeNull();
    expect(within(box).queryByLabelText('Commute to the office (minutes)')).toBeNull();
  });
});
