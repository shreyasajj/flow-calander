import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, act, within, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Today from '../../src/components/Today.jsx';
import { todayInfo, installFakeServer, fail, offline as unreachable, waitingOf, upkeepToday, weekReply } from '../fakeServer.js';
import UndoBar from '../../src/components/UndoBar.jsx';
import { setPlatform } from '../../src/platform.js';
import { MIN, fmtTime, fmtWhen } from '../../src/utils.js';

const H = 60 * MIN;
afterEach(() => vi.useRealTimers());
// Every case of this file but those with their own clock runs at a fixed afternoon (Monday 14:00, local):
// a time a few hours from now then never falls on another day, where it is written with its weekday.
beforeEach(() => vi.useFakeTimers({ now: new Date(2030, 0, 7, 14, 0).getTime(), shouldAdvanceTime: true }));

describe('<Today>', () => {
  it('answers what now and why, in plain words, with at most two alternatives and one primary action', async () => {
    const now = Date.now();
    const onOpenTask = vi.fn();
    const onStartDay = vi.fn();
    const alternatives = ['A', 'B', 'C'].map((t, i) => ({ kind: 'task', task_id: `a${i}`, title: t, until: i ? now + H : null, minutes: i ? 60 : null, reason: [] }));
    const today = todayInfo(now);
    render(<Today today={{ ...today, next_action: { ...today.next_action, alternatives } }} onOpenTask={onOpenTask} onStartDay={onStartDay} />);
    expect(screen.getByRole('heading', { name: 'Today' })).toBeInTheDocument();
    // The task planned now is the recommendation: it is said once, with its time in the why.
    expect(screen.queryByText(`Write report, until ${fmtTime(now + H)}`)).toBeNull();
    expect(screen.getAllByText(/Write report/)).toHaveLength(1);
    expect(screen.getByText(/^It is planned now, until .*; it must be done by/)).toBeInTheDocument();
    expect(screen.getByText(`Working hours until ${fmtTime(now + 2 * H)}`)).toBeInTheDocument();
    expect(screen.getByText(`Dentist ${fmtTime(now + 3 * H)} · leave by ${fmtTime(now + 2.5 * H)}`)).toBeInTheDocument();
    expect(screen.getByText('2 h 15 min open, 1 h planned for things that can move.')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['or: A', `or: B · until ${fmtTime(now + H)}`]);
    // The time it could take, not its length: "until", never "N min".
    expect(screen.queryByText(/ min$/)).toBeNull();
    expect(screen.getAllByRole('button', { name: /start my day/i })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Write report' }));
    await userEvent.click(screen.getByRole('button', { name: 'B' }));
    expect(onOpenTask.mock.calls).toEqual([['t1'], ['a1']]);
    await userEvent.click(screen.getByRole('button', { name: 'Start my day' }));
    expect(onStartDay).toHaveBeenCalled();
  });

  it('while the day is starting the button says so; without start there is no button', () => {
    const today = todayInfo();
    const { rerender } = render(<Today today={today} onOpenTask={() => {}} onStartDay={() => {}} starting />);
    expect(screen.getByRole('button', { name: 'Starting…' })).toBeDisabled();
    rerender(<Today today={today} onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: /start/i })).toBeNull();
  });

  it('free time says until when, what ends it, and counts down by the local clock alone', () => {
    vi.useFakeTimers({ now: new Date(2030, 0, 7, 17, 0) });
    const now = Date.now();
    const today = todayInfo(now, {
      current: null,
      next_action: { kind: 'free', title: null, until: now + 90 * MIN, reason: [{ term: 'time_is_yours', until: now + 90 * MIN }], alternatives: [] },
      freedom: { free: true, context: 'own_time', until: now + 90 * MIN, because: { kind: 'event', title: 'Dinner', at: now + 90 * MIN, leave: true }, caution: [], open_minutes_today: 0, flexible_minutes_today: 0 },
      next_commitment: null,
    });
    const fetch = vi.spyOn(globalThis, 'fetch');
    render(<Today today={today} onOpenTask={() => {}} />);
    expect(screen.getByText(`This time is yours until ${fmtTime(now + 90 * MIN)}.`)).toBeInTheDocument();
    expect(screen.getByText(`Free until ${fmtTime(now + 90 * MIN)} · 1 h 30 min left — then leave for “Dinner”`)).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(31 * MIN); });
    expect(screen.getByText(`Free until ${fmtTime(now + 90 * MIN)} · 59 min left — then leave for “Dinner”`)).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByText(/Now/)).toBeNull();
    expect(screen.queryByText(/open/)).toBeNull();
    fetch.mockRestore();
  });

  it('free for the rest of the day has no countdown and no boundary', () => {
    const now = Date.now();
    render(<Today today={todayInfo(now, { freedom: { free: true, context: 'own_time', until: null, because: null, caution: [], open_minutes_today: 0, flexible_minutes_today: 0 } })} onOpenTask={() => {}} />);
    expect(screen.getByText('Free for the rest of today')).toBeInTheDocument();
  });

  it('free until another day (day shape off: no bedtime) is the rest of today, with no countdown beyond it', () => {
    vi.useFakeTimers({ now: new Date(2030, 0, 7, 20, 0) });
    const now = Date.now();
    const tomorrow = new Date(2030, 0, 8, 9, 0).getTime();
    render(<Today today={todayInfo(now, { current: null, freedom: { free: true, context: 'own_time', until: tomorrow, because: { kind: 'work_hours', at: tomorrow }, caution: [], open_minutes_today: 0, flexible_minutes_today: 0 } })} onOpenTask={() => {}} />);
    expect(screen.getByText('Free for the rest of today')).toBeInTheDocument();
    expect(screen.queryByText(/left|then work starts/)).toBeNull();
  });

  it('another task planned now is said as what covers now; the same one only once', () => {
    const now = Date.now();
    const block = { free: false, context: 'own_time', until: null, because: { kind: 'block', id: 't1', title: 'Write report', at: now + H, firm: false }, caution: [], open_minutes_today: 0, flexible_minutes_today: 0 };
    const { rerender } = render(<Today today={todayInfo(now, { freedom: block })} onOpenTask={() => {}} />);
    expect(screen.getAllByText(/Write report/)).toHaveLength(1);
    expect(screen.getByText(`Planned until ${fmtTime(now + H)}`)).toBeInTheDocument();
    const other = todayInfo(now, { freedom: block });
    rerender(<Today today={{ ...other, next_action: { ...other.next_action, task_id: 't2', title: 'Mow the lawn' } }} onOpenTask={() => {}} />);
    expect(screen.getByText(`Write report, until ${fmtTime(now + H)}`)).toBeInTheDocument();
    expect(screen.getByText(`“Write report” is planned until ${fmtTime(now + H)}`)).toBeInTheDocument();
  });

  it('times are on the clock of the zone the server plans in, when it says which', () => {
    const now = Date.now();
    const time = (ts) => new Date(ts).toLocaleTimeString([], { timeZone: 'Pacific/Kiritimati', hour: 'numeric', minute: '2-digit' });
    const { unmount } = render(<Today today={todayInfo(now, { zone: 'Pacific/Kiritimati', current: null })} onOpenTask={() => {}} />);
    expect(screen.getByText(new RegExp(`^Working hours until (\\w+ )?${time(now + 2 * H)}$`))).toBeInTheDocument();
    unmount();
    render(<Today today={todayInfo(now, { current: null })} onOpenTask={() => {}} />);
    expect(screen.getByText(`Working hours until ${fmtTime(now + 2 * H)}`)).toBeInTheDocument();
  });

  it('a short deadline is a caution; an estimate says what Flow is missing behind a fold', () => {
    const now = Date.now();
    const base = todayInfo(now);
    const today = { ...base, status: 'estimated', unknowns: [{ type: 'inbox_open', count: 2 }, { type: 'a_newer_unknown' }], freedom: { ...base.freedom, caution: [{ task_id: 't9', title: 'Tax', short_minutes: 30, deadline_ts: now + H }] } };
    const { rerender } = render(<Today today={today} onOpenTask={() => {}} />);
    expect(screen.getByText(`⚠ “Tax” is 30 min short for ${fmtTime(now + H)}.`)).toBeInTheDocument();
    expect(screen.getByText('Estimate')).toBeInTheDocument();
    expect(screen.getByText('Flow is missing something: 2 items in the inbox are open.')).toBeInTheDocument();
    rerender(<Today today={{ ...today, unknowns: [{ type: 'a_newer_unknown' }] }} onOpenTask={() => {}} />);
    expect(screen.getByText('Flow is missing something it cannot name yet.')).toBeInTheDocument();
  });

  it('offline it shows the answer as of when it was read, without a countdown', () => {
    const read = Date.now() - 2 * H;
    const today = todayInfo(read, { freedom: { free: true, context: 'own_time', until: read + 3 * H, because: { kind: 'sleep' }, caution: [], open_minutes_today: 0, flexible_minutes_today: 0 } });
    render(<Today today={today} offline onOpenTask={() => {}} />);
    expect(screen.getByText(`as of ${fmtTime(read)}`)).toBeInTheDocument();
    expect(screen.getByText(`Free until ${fmtTime(read + 3 * H)} — then it is bedtime`)).toBeInTheDocument();
  });

  it('what this UI does not know says nothing rather than something wrong', () => {
    const now = Date.now();
    render(<Today today={todayInfo(now, {
      current: { kind: 'a_newer_kind', start_ts: now, end_ts: now + H },
      next_action: { kind: 'a_newer_kind', until: null, reason: [] },
      freedom: { free: false, context: 'a_newer_context', until: null, because: null },
      next_commitment: null,
    })} onOpenTask={() => {}} />);
    expect(screen.getByRole('heading', { name: 'Today' })).toBeInTheDocument();
    expect(screen.queryByText(/Now|until|free/i)).toBeNull();
  });
});

describe('<Today> deadlines and taking time off', () => {
  const ob = (id, over = {}) => ({ type: 'task', id, title: `Task ${id}`, class: 'commitment', deadline_ts: Date.now() + 26 * H, deadline_kind: 'hard', remaining_minutes: 60, margin_minutes: 15, latest_start: null, recommended_start: null, planned_start: null, planned_end: null, state: 'protected', short_minutes: 0, ...over });
  const fold = (name) => screen.getByText(name).closest('details');
  const calls = (server, path) => server.calls.filter((c) => c.path === path);

  it('the first three deadlines sit behind a fold, all of them on asking', async () => {
    const server = installFakeServer({ routes: { 'GET /obligations': { now: Date.now(), status: 'confirmed', unknowns: [], obligations: [ob('a'), ob('b'), ob('c'), ob('d', { state: 'a_newer_state' }), ob('e', { deadline_kind: 'soft', state: 'at_risk', short_minutes: 30 })] } } });
    render(<Today today={todayInfo(Date.now(), { obligations: [ob('a'), ob('b', { state: 'behind', short_minutes: 45 }), ob('c')] })} onOpenTask={() => {}} />);
    const box = fold('Deadlines');
    expect(box).not.toHaveAttribute('open');
    expect(within(box).getAllByRole('listitem')).toHaveLength(3);
    expect(within(box).getByText(/^“Task b” — must be done by .* · no longer fits, 45 min short$/)).toBeInTheDocument();
    await userEvent.click(screen.getByText('Deadlines'));
    await userEvent.click(within(box).getByRole('button', { name: 'All deadlines' }));
    expect(await within(box).findByText(/^“Task e” — meant for .* · later than you meant, by 30 min$/)).toBeInTheDocument();
    expect(within(box).getAllByRole('listitem')).toHaveLength(4);
    expect(within(box).queryByRole('button', { name: 'All deadlines' })).toBeNull();
    expect(calls(server, '/obligations')).toHaveLength(1);
  });

  it('a server without GET /obligations loses the button; one that fails says so', async () => {
    installFakeServer();
    const { unmount } = render(<Today today={todayInfo(Date.now(), { obligations: [ob('a')] })} onOpenTask={() => {}} />);
    await userEvent.click(screen.getByText('Deadlines'));
    await userEvent.click(screen.getByRole('button', { name: 'All deadlines' }));
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'All deadlines' })).toBeNull());
    unmount();
    installFakeServer({ routes: { 'GET /obligations': fail(500, 'busy') } });
    render(<Today today={todayInfo(Date.now(), { obligations: [ob('a')] })} onOpenTask={() => {}} />);
    await userEvent.click(screen.getByText('Deadlines'));
    await userEvent.click(screen.getByRole('button', { name: 'All deadlines' }));
    expect(await screen.findByText("Couldn't load the deadlines")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'All deadlines' })).toBeEnabled();
  });

  it('overload is said in the fold, even without deadlines; with neither there is no fold; offline there is no button', () => {
    const overload = { work: { needed_minutes: 600, available_minutes: 300 }, personal: { needed_minutes: 0, available_minutes: 300 }, at_risk: 0, unplanned_minutes: 0 };
    const { rerender } = render(<Today today={todayInfo(Date.now(), { overload })} onOpenTask={() => {}} />);
    expect(screen.getByText('More is asked than there is time for: work needs 10 h and 5 h are free.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'All deadlines' })).toBeInTheDocument();
    rerender(<Today today={todayInfo(Date.now(), { overload, obligations: undefined })} offline onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: 'All deadlines' })).toBeNull();
    rerender(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} />);
    expect(screen.queryByText('Deadlines')).toBeNull();
  });

  it('"Could I take … off?" asks, answers, and says nothing was changed or reserved', async () => {
    // A fixed afternoon: every time below falls on the same day, so none is written with its weekday.
    vi.useFakeTimers({ now: new Date(2030, 0, 7, 14, 0).getTime(), shouldAdvanceTime: true });
    const now = Date.now();
    const answer = (query) => ({
      ok: true, verdict: query.span ? 'no' : 'yes', span: { from: now, to: now + (query.span ? 4 : 1) * H, name: query.span ?? null },
      moved: [], moved_count: 0, late: query.span ? [{ task_id: 't1', title: 'Report', deadline_ts: now + 5 * H, deadline_kind: 'hard', short_minutes: 60 }] : [],
      unplanned_minutes: 0, pinned_inside: [], largest: query.span ? { from: now, to: now + H, minutes: 60 } : null, status: 'confirmed', unknowns: [], caution: [],
    });
    const server = installFakeServer({ routes: { 'GET /freedom/check': (req) => answer(Object.fromEntries(new URL(req.url).searchParams)) } });
    render(<Today today={todayInfo(now)} onOpenTask={() => {}} />);
    await userEvent.click(screen.getByText('Could I take time off?'));
    await userEvent.click(screen.getByRole('button', { name: 'The next hour' }));
    const said = await screen.findByRole('status');
    expect(said).toHaveTextContent(`The next hour, ${fmtTime(now)}–${fmtTime(now + H)}: Yes. Nothing would be late.`);
    expect(said).toHaveTextContent('Nothing has been changed or reserved.');
    expect(said).not.toHaveTextContent(/reserved for you|booked|taken off/i);
    await userEvent.click(screen.getByRole('button', { name: 'Tonight' }));
    // Tonight is one sentence: its name, its hours and the answer.
    expect(await screen.findByText(`No, not tonight (${fmtTime(now)}–${fmtTime(now + 4 * H)}): “Report” must be done by ${fmtTime(now + 5 * H)} and would be 1 h short.`)).toBeInTheDocument();
    expect(screen.queryByText(/^Tonight,/)).toBeNull();
    expect(screen.getByText(`You could take 1 h, until ${fmtTime(now + H)}.`)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'The next two hours' }));
    expect(server.calls.filter((c) => c.path === '/freedom/check').map((c) => c.url.split('?')[1])).toEqual(['minutes=60', 'span=tonight', 'minutes=120']);
    expect(server.calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('a day with no evening after work says so, and "Tonight" goes', async () => {
    installFakeServer({ routes: { 'GET /freedom/check': () => new Response(JSON.stringify({ error: 'Invalid span', code: 'invalid_request', fields: { span: 'none' } }), { status: 400, headers: { 'Content-Type': 'application/json' } }) } });
    render(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} />);
    await userEvent.click(screen.getByText('Could I take time off?'));
    await userEvent.click(screen.getByRole('button', { name: 'Tonight' }));
    expect(await screen.findByText('Your hours today have no evening after work.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Tonight' })).toBeNull();
  });

  it('once tonight has ended, "Tonight" goes; a failure says so; a server without the check has no fold', async () => {
    const refused = (error, fields) => new Response(JSON.stringify({ error, code: 'invalid_request', fields }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    let reply = () => refused('Tonight has ended', { span: 'over' });
    installFakeServer({ routes: { 'GET /freedom/check': () => reply() } });
    const { unmount } = render(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} />);
    await userEvent.click(screen.getByText('Could I take time off?'));
    await userEvent.click(screen.getByRole('button', { name: 'Tonight' }));
    expect(await screen.findByText('Tonight has already ended.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Tonight' })).toBeNull();
    reply = () => refused('minutes out of range', { minutes: 'out of range' });
    await userEvent.click(screen.getByRole('button', { name: 'The next hour' }));
    expect(await screen.findByText("Couldn't check: minutes out of range")).toBeInTheDocument();
    unmount();
    installFakeServer();
    render(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} />);
    await userEvent.click(screen.getByText('Could I take time off?'));
    await userEvent.click(screen.getByRole('button', { name: 'The next hour' }));
    await vi.waitFor(() => expect(screen.queryByText('Could I take time off?')).toBeNull());
  });

  it('offline there is nothing to ask', () => {
    render(<Today today={todayInfo(Date.now())} offline onOpenTask={() => {}} />);
    expect(screen.queryByText('Could I take time off?')).toBeNull();
  });
});

// ---------- 6a: plan the rest of today again, and take the time a check found ----------
describe('<Today> acting on the day (a server from 6a on)', () => {
  const T = new Date(2030, 0, 7, 14, 0).getTime(); // Monday 14:00, local: no test here depends on the hour it runs
  const clock = () => vi.useFakeTimers({ now: T, shouldAdvanceTime: true });

  it('a started day offers to plan the rest again; a day that can be started offers only to start', async () => {
    const onReset = vi.fn();
    const { rerender } = render(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} onStartDay={() => {}} onReset={onReset} />);
    expect(screen.getByRole('button', { name: 'Start my day' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Plan the rest of today again' })).toBeNull();
    rerender(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} onReset={onReset} />);
    expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull();
    const link = screen.getByRole('button', { name: 'Plan the rest of today again' });
    expect(link).toHaveClass('link-btn'); // quiet: never a second primary button
    await userEvent.click(link);
    expect(onReset).toHaveBeenCalledOnce();
    rerender(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} onReset={onReset} resetting />);
    expect(screen.getByRole('button', { name: 'Planning again…' })).toBeDisabled();
    // An older server, or offline: nothing to offer.
    rerender(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: /Plan the rest/ })).toBeNull();
  });

  it('the answer of a reset replaces the link, with a hard date it cannot meet as a caution', () => {
    const note = { said: 'Planned the rest of today again. 2 things moved to another day.', cautions: ['“Tax return” is 1 h short for Fri 12:00.'] };
    render(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} onReset={() => {}} resetNote={note} />);
    expect(screen.queryByRole('button', { name: 'Plan the rest of today again' })).toBeNull();
    expect(screen.getByText(note.said)).toBeInTheDocument();
    expect(screen.getByText('⚠ “Tax return” is 1 h short for Fri 12:00.')).toHaveClass('today-caution');
  });

  const check = (verdict, over = {}) => ({
    ok: true, verdict, span: { from: T + 4 * H, to: T + 9 * H, name: 'tonight' }, moved: [], moved_count: 0,
    late: verdict === 'no' ? [{ task_id: 't1', title: 'Report', deadline_ts: T + 9.5 * H, deadline_kind: 'hard', short_minutes: 90 }] : [],
    unplanned_minutes: 0, pinned_inside: [], largest: verdict === 'no' ? { from: T + 4 * H, to: T + 5 * H, minutes: 60, exact: true } : null, status: 'confirmed', unknowns: [], caution: [], ...over,
  });
  const held = (over = {}) => ({ ok: true, verdict: 'yes', event: { id: 'e9', title: 'Time off', start_ts: T + 4 * H, end_ts: T + 9 * H }, moved: [], moved_count: 0, late: [], unplanned_minutes: 0, pinned_inside: [], schedule: { blocks: [] }, journal: { id: 'j1', summary: 'Time off 6 PM–11 PM', undoable: true }, ...over });
  const created = (body) => () => new Response(JSON.stringify(body), { status: 201, headers: { 'Content-Type': 'application/json' } });
  const askTonight = async () => {
    await userEvent.click(screen.getByText('Could I take time off?'));
    await userEvent.click(screen.getByRole('button', { name: 'Tonight' }));
  };

  it('a yes can be taken and the evening is held; a yes_but is taken and its cost is said', async () => {
    clock();
    let verdict = 'yes';
    const server = installFakeServer({ routes: {
      'GET /freedom/check': () => check(verdict),
      'POST /freedom/take': () => (verdict === 'yes' ? created(held())() : created(held({ verdict, moved_count: 1, moved: [{ task_id: 't2', title: 'Expenses', minutes: 60, to_ts: T + 24 * H, later_day: true }] }))()),
    } });
    const onChanged = vi.fn();
    render(<Today today={todayInfo(T)} onOpenTask={() => {}} canTake onChanged={onChanged} />);
    await askTonight();
    await userEvent.click(await screen.findByRole('button', { name: 'Take it' }));
    const said = await screen.findByText(`Taken. “Time off” is on your calendar, ${fmtTime(T + 4 * H)}–${fmtTime(T + 9 * H)}.`);
    expect(said.closest('.today-check')).not.toHaveTextContent('Nothing has been changed or reserved.');
    expect(server.calls.find((c) => c.path === '/freedom/take').body).toEqual({ span: 'tonight' });
    expect(onChanged).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Take it' })).toBeNull();
    verdict = 'yes_but';
    await userEvent.click(screen.getByRole('button', { name: 'The next hour' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Take it' }));
    expect(await screen.findByText('1 thing planned then moved, to another day.')).toBeInTheDocument();
    expect(server.calls.filter((c) => c.path === '/freedom/take').at(-1).body).toEqual({ minutes: 60 });
  });

  it('a no can only be taken anyway, and anyway says what it costs', async () => {
    clock();
    const server = installFakeServer({ routes: {
      'GET /freedom/check': () => check('no'),
      'POST /freedom/take': created(held({ verdict: 'no', forced: true, late: check('no').late })),
    } });
    render(<Today today={todayInfo(T)} onOpenTask={() => {}} canTake onChanged={() => {}} />);
    await askTonight();
    await screen.findByText(/^No, not tonight/);
    expect(screen.queryByRole('button', { name: 'Take it' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Take it anyway' }));
    expect(server.calls.find((c) => c.path === '/freedom/take').body).toEqual({ span: 'tonight', force: true });
    expect(await screen.findByText(`Taken anyway. “Time off” is on your calendar, ${fmtTime(T + 4 * H)}–${fmtTime(T + 9 * H)}.`)).toBeInTheDocument();
    expect(screen.getByText(`“Report” must be done by ${fmtTime(T + 9.5 * H)} and is now 1 h 30 min short.`)).toBeInTheDocument();
  });

  it('a take the plan now refuses shows the new no; already held says so; a failure says so', async () => {
    clock();
    let take = () => ({ ...check('no'), ok: false, code: 'not_feasible' });
    installFakeServer({ routes: { 'GET /freedom/check': () => check('yes'), 'POST /freedom/take': () => take() } });
    const onChanged = vi.fn();
    render(<Today today={todayInfo(T)} onOpenTask={() => {}} canTake onChanged={onChanged} />);
    await askTonight();
    await userEvent.click(await screen.findByRole('button', { name: 'Take it' }));
    expect(await screen.findByText(/^No, not tonight/)).toBeInTheDocument();
    expect(screen.getByText('Nothing has been changed or reserved.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Take it anyway' })).toBeInTheDocument();
    take = () => ({ ok: true, already: true, event: held().event });
    await userEvent.click(screen.getByRole('button', { name: 'Tonight' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Take it' }));
    expect(await screen.findByText(`That time is already yours: “Time off”, ${fmtTime(T + 4 * H)}–${fmtTime(T + 9 * H)}.`)).toBeInTheDocument();
    take = fail(500, 'Database is locked');
    await userEvent.click(screen.getByRole('button', { name: 'Tonight' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Take it' }));
    expect(await screen.findByText("Couldn't take it: Database is locked")).toBeInTheDocument();
    take = () => new Response(JSON.stringify({ error: 'Tonight has ended', code: 'invalid_request', fields: { span: 'over' } }), { status: 400 });
    await userEvent.click(screen.getByRole('button', { name: 'Tonight' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Take it' }));
    expect(await screen.findByText('Tonight has already ended.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Tonight' })).toBeNull();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('an older server (or one without taking) has no Take it; the check is as it was', async () => {
    clock();
    installFakeServer({ routes: { 'GET /freedom/check': () => check('yes') } });
    render(<Today today={todayInfo(T)} onOpenTask={() => {}} />);
    await askTonight();
    expect(await screen.findByText('Nothing has been changed or reserved.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Take it/ })).toBeNull();
  });
});


describe('<Today> with focus sessions (a server from 6b on)', () => {
  const T = new Date(2030, 0, 7, 14, 0).getTime(); // Monday 14:00, local
  beforeEach(() => vi.useFakeTimers({ now: T, shouldAdvanceTime: true }));
  const running = { id: 's1', task_id: 't1', title: 'Write report', state: 'running', pause_kind: null, ended_how: null, started_at: T - H, planned_end: T + H,
    until: T + H, paused_at: null, ended_at: null, active_minutes: 60, extended_minutes: 0, continued_minutes: 0, planned: true, step_minutes: 30, held: true, rest_until: null };

  it('the recommendation has Start, the button of the view, and it starts that task', async () => {
    const reply = { session: running, already_running: false, schedule: { blocks: [] }, journal: { id: 'j1', summary: 'Started', undoable: true } };
    const server = installFakeServer({ routes: { 'POST /focus/start': reply } });
    const onFocusChanged = vi.fn();
    const { rerender } = render(<Today today={todayInfo(T)} onOpenTask={() => {}} canFocus onFocusChanged={onFocusChanged} />);
    const start = screen.getByRole('button', { name: 'Start Write report' });
    expect(start).toHaveClass('primary');
    await userEvent.click(start);
    expect(server.calls.at(-1)).toMatchObject({ method: 'POST', path: '/focus/start', body: { task_id: 't1' } });
    expect(onFocusChanged).toHaveBeenCalledWith(reply);
    // While "Start my day" is offered, Start is not a second primary button.
    rerender(<Today today={todayInfo(T)} onOpenTask={() => {}} onStartDay={() => {}} canFocus onFocusChanged={onFocusChanged} />);
    expect(screen.getByRole('button', { name: 'Start Write report' })).not.toHaveClass('primary');
  });

  it('an alternative can be started instead; a start refused or offline says so and reads Today again', async () => {
    const server = installFakeServer({ routes: { 'POST /focus/start': { session: running, schedule: { blocks: [] } } } });
    const onFocusChanged = vi.fn();
    render(<Today today={todayInfo(T)} onOpenTask={() => {}} canFocus onFocusChanged={onFocusChanged} />);
    await userEvent.click(screen.getByRole('button', { name: 'Start Mow the lawn' }));
    expect(server.calls.at(-1).body).toEqual({ task_id: 't2' });
    installFakeServer({ routes: { 'POST /focus/start': () => new Response(JSON.stringify({ error: 'That task is done', code: 'task_closed' }), { status: 409 }) } });
    await userEvent.click(screen.getByRole('button', { name: 'Start Mow the lawn' }));
    expect(screen.getByText("Couldn't start it: That task is done")).toBeInTheDocument();
    expect(onFocusChanged).toHaveBeenLastCalledWith(null);
    installFakeServer({ routes: { 'POST /focus/start': () => { throw new TypeError('Failed to fetch'); } } });
    await userEvent.click(screen.getByRole('button', { name: 'Start Write report' }));
    expect(screen.getByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
  });

  it('an older server shows no Start and no session; offline there is no Start', () => {
    const today = todayInfo(T, { session: running, session_ended: null });
    const { rerender } = render(<Today today={today} onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: /^Start/ })).toBeNull();
    expect(screen.queryByLabelText('Focus session')).toBeNull();
    rerender(<Today today={todayInfo(T)} onOpenTask={() => {}} canFocus offline onFocusChanged={() => {}} />);
    expect(screen.queryByRole('button', { name: /^Start/ })).toBeNull();
  });

  it('in a session the Now line replaces the plain one, the task is said once, and nothing else is offered to start', () => {
    const today = todayInfo(T, {
      session: running, session_ended: null, current: { ...todayInfo(T).current, session_id: 's1' },
      next_action: { ...todayInfo(T).next_action, reason: [{ term: 'in_session', until: T + H }] },
    });
    render(<Today today={today} onOpenTask={() => {}} canFocus onFocusChanged={() => {}} />);
    expect(screen.getByText(`Write report · 1 h · until ${fmtTime(T + H)}`)).toBeInTheDocument();
    expect(screen.getAllByText(/Write report/)).toHaveLength(1);
    expect(screen.queryByText(/^or:/)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Start/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Done' })).toHaveClass('primary');
  });

  it('in a session, a recommendation of something else (an event) is still said', () => {
    const today = todayInfo(T, {
      session: running, session_ended: null,
      next_action: { kind: 'event', event_id: 'e1', title: 'Standup', until: T + 15 * MIN, reason: [{ term: 'event_now', end_ts: T + 15 * MIN }], alternatives: [] },
    });
    render(<Today today={today} onOpenTask={() => {}} canFocus onFocusChanged={() => {}} />);
    expect(screen.getByText(`Standup until ${fmtTime(T + 15 * MIN)}`)).toBeInTheDocument();
    expect(screen.getByLabelText('Focus session')).toBeInTheDocument();
  });
});

describe('<Today> what Flow says (7a)', () => {
  it('the nudge waits above what covers now only on a server that says it can (canNudges)', () => {
    const now = Date.now();
    const coaching = { nudge: { id: 'n1', kind: 'leave', level: 2, detail: '‘Dentist’ at 3 PM.', actions: [{ verb: 'ack', title: 'OK' }] }, waiting: 1, quiet_until: null };
    const { rerender } = render(<Today today={todayInfo(now, { coaching })} onOpenTask={() => {}} />);
    expect(screen.queryByText('‘Dentist’ at 3 PM.')).toBeNull();
    rerender(<Today today={todayInfo(now, { coaching })} onOpenTask={() => {}} canNudges onNudgeAnswered={() => {}} />);
    expect(screen.getByRole('region', { name: 'Flow says' })).toHaveTextContent('‘Dentist’ at 3 PM.OK');
  });
});

describe('<Today> what is in the way of a date (7a)', () => {
  it('a cautioned date has "What is in the way" on a server with nudges, and not before', async () => {
    const now = Date.now();
    installFakeServer({ routes: { 'GET /explain': { issue: { kind: 'no_room_in_horizon', task_id: 't9', shortfall_minutes: 30, because: [], options: [] }, reasons: [], options: [] } } });
    const base = todayInfo(now);
    const today = { ...base, freedom: { ...base.freedom, caution: [{ task_id: 't9', title: 'Tax', short_minutes: 30, deadline_ts: now + H }] } };
    const { rerender } = render(<Today today={today} onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: 'What is in the way' })).toBeNull();
    rerender(<Today today={today} onOpenTask={() => {}} canNudges />);
    await userEvent.click(screen.getByRole('button', { name: 'What is in the way' }));
    expect(await screen.findByText("30m doesn't fit")).toBeInTheDocument();
  });
});

describe('<Today> the day in brief (7b, can.brief)', () => {
  const spoken = 'One commitment: ‘Dentist’ at 3 PM. Work from 9 AM to 5 PM.';
  // The plan's clock is UTC here; Date alone is faked, so the hour is fixed and nothing else waits.
  const at = (h) => vi.useFakeTimers({ now: Date.UTC(2030, 0, 7, h), toFake: ['Date'] });

  it('a quiet link, read only when opened (each time), showing the server\'s words; asked again it closes', async () => {
    at(9);
    const server = installFakeServer({ routes: { 'GET /briefing': (req) => ({ kind: new URL(req.url).searchParams.get('kind'), lines: [], spoken }) } });
    render(<Today today={todayInfo(Date.now(), { zone: 'UTC' })} onOpenTask={() => {}} canBrief />);
    const link = screen.getByRole('button', { name: 'Today in brief' });
    expect(server.calls.filter((c) => c.path === '/briefing')).toHaveLength(0);
    await userEvent.click(link);
    expect(await screen.findByText(spoken)).toBeInTheDocument();
    expect(server.calls.filter((c) => c.path === '/briefing').map((c) => new URL(c.url).searchParams.get('kind'))).toEqual(['morning']);
    await userEvent.click(link);
    expect(screen.queryByText(spoken)).toBeNull();
    await userEvent.click(link);
    expect(await screen.findByText(spoken)).toBeInTheDocument();
    expect(server.calls.filter((c) => c.path === '/briefing')).toHaveLength(2);
  });

  it('from 5 PM on the plan\'s clock it is the day in review', async () => {
    at(18);
    const server = installFakeServer({ routes: { 'GET /briefing': { kind: 'evening', lines: [], spoken: 'Done today: ‘Report’.' } } });
    render(<Today today={todayInfo(Date.now(), { zone: 'UTC' })} onOpenTask={() => {}} canBrief />);
    await userEvent.click(screen.getByRole('button', { name: 'The day in review' }));
    expect(await screen.findByText('Done today: ‘Report’.')).toBeInTheDocument();
    expect(new URL(server.calls.find((c) => c.path === '/briefing').url).searchParams.get('kind')).toBe('evening');
  });

  it('at 1 AM, before the day\'s rollover, the day before is still the owner\'s: its review (review L7)', async () => {
    at(1);
    const server = installFakeServer({ routes: { 'GET /briefing': { kind: 'evening', lines: [], spoken: 'Done today: ‘Report’.' } } });
    render(<Today today={{ ...todayInfo(Date.now(), { zone: 'UTC' }), day: '2030-01-06' }} onOpenTask={() => {}} canBrief />);
    expect(screen.queryByRole('button', { name: 'Today in brief' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'The day in review' }));
    expect(new URL(server.calls.find((c) => c.path === '/briefing').url).searchParams.get('kind')).toBe('evening');
  });

  it('a failure is said; a server without the route loses the link; offline, or an older server, there is none', async () => {
    at(9);
    installFakeServer({ routes: { 'GET /briefing': fail(500, 'boom') } });
    const { unmount } = render(<Today today={todayInfo(Date.now(), { zone: 'UTC' })} onOpenTask={() => {}} canBrief />);
    await userEvent.click(screen.getByRole('button', { name: 'Today in brief' }));
    expect(await screen.findByText("Couldn't read it: boom")).toBeInTheDocument();
    unmount();
    installFakeServer({ routes: { 'GET /briefing': () => { throw new TypeError('Failed to fetch'); } } });
    const second = render(<Today today={todayInfo(Date.now(), { zone: 'UTC' })} onOpenTask={() => {}} canBrief />);
    await userEvent.click(screen.getByRole('button', { name: 'Today in brief' }));
    expect(await screen.findByText('Flow could not reach the server.')).toBeInTheDocument();
    second.unmount();
    installFakeServer();
    const third = render(<Today today={todayInfo(Date.now(), { zone: 'UTC' })} onOpenTask={() => {}} canBrief />);
    await userEvent.click(screen.getByRole('button', { name: 'Today in brief' }));
    await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Today in brief' })).toBeNull());
    third.unmount();
    render(<Today today={todayInfo(Date.now(), { zone: 'UTC' })} onOpenTask={() => {}} canBrief offline />);
    expect(screen.queryByRole('button', { name: 'Today in brief' })).toBeNull();
  });

  it('nothing about a brief without can.brief', () => {
    at(9);
    render(<Today today={todayInfo(Date.now(), { zone: 'UTC' })} onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: /in brief|in review/ })).toBeNull();
  });
});

describe('<Today> where work was left (a server from 8a on, can.projects)', () => {
  const T = new Date(2030, 0, 7, 14, 0).getTime(); // Monday 14:00, local
  beforeEach(() => vi.useFakeTimers({ now: T, shouldAdvanceTime: true }));
  const resume = { checkpoint_id: 'c1', at: T - 22 * H, text: 'Checked the proxy.\nThe certificate is fine.', next: null, said: '…' };
  const withResume = (over = {}) => todayInfo(T, { next_action: { ...todayInfo(T).next_action, resume: { ...resume, ...over } }, session: null, session_ended: null });

  it('the next action shows where it was left and opens to the whole note', async () => {
    const { rerender } = render(<Today today={withResume()} onOpenTask={() => {}} canProjects />);
    const line = screen.getByText(`Last time, ${fmtWhen(T - 22 * H, T)}: Checked the proxy.`);
    const fold = line.closest('details');
    expect(fold).not.toHaveAttribute('open');
    expect(line.compareDocumentPosition(screen.getByText(/^It is planned now/)) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    await userEvent.click(line);
    expect(fold).toHaveAttribute('open');
    expect(within(fold).getByText(/The certificate is fine\./)).toBeInTheDocument();
    // With a next step, the step is the line.
    rerender(<Today today={withResume({ next: 'The certificate is fine' })} onOpenTask={() => {}} canProjects />);
    expect(screen.getByText(`Last time, ${fmtWhen(T - 22 * H, T)}: The certificate is fine`)).toBeInTheDocument();
  });

  it('an older server: no line, no field', () => {
    render(<Today today={withResume()} onOpenTask={() => {}} canFocus onFocusChanged={() => {}} />);
    expect(screen.queryByText(/^Last time/)).toBeNull();
    expect(screen.queryByLabelText('Where did you leave “Write report”? (optional)')).toBeNull();
  });

  it('a session that ended lately offers the note field; asked to, it takes the focus', () => {
    const ended = { id: 's9', task_id: 't1', title: 'Write report', state: 'ended', ended_how: 'lapsed', ended_at: T - 10 * MIN, active_minutes: 50, noted: false };
    render(<Today today={todayInfo(T, { session: null, session_ended: ended })} onOpenTask={() => {}} canFocus canProjects focusNote onFocusChanged={() => {}} />);
    expect(screen.getByLabelText('Where did you leave “Write report”? (optional)')).toHaveFocus();
  });
});

describe('<Today> the recommended task waits (a server from 8b on)', () => {
  it('says so under the next action, with its date when it has one; an older server says nothing', () => {
    const now = Date.now();
    const DAY = 24 * H;
    const waiting = waitingOf(now, { since: now - 2 * DAY, planned: true });
    const taskMap = { t1: { id: 't1', title: 'Write report', deadline_ts: now + 4 * DAY } };
    const { unmount } = render(<Today today={todayInfo(now, { next_action: { ...todayInfo(now).next_action, waiting } })} taskMap={taskMap} onOpenTask={() => {}} />);
    expect(screen.getByText('Waits on Sam · planned, it is due Fri')).toBeInTheDocument();
    unmount();
    render(<Today today={todayInfo(now, { next_action: { ...todayInfo(now).next_action, waiting } })} onOpenTask={() => {}} />);
    expect(screen.getByText('Waits on Sam · planned while its session is open')).toBeInTheDocument();
    cleanup();
    render(<Today today={todayInfo(now)} taskMap={taskMap} onOpenTask={() => {}} />);
    expect(screen.queryByText(/Waits on/)).toBeNull();
  });

  it("review M5: It's here beside the hint ends the wait; the reply says what it waits for now; none offline, for a wait on a task alone or a circle", async () => {
    const now = Date.now();
    const onChanged = vi.fn();
    const next = (waiting) => todayInfo(now, { next_action: { ...todayInfo(now).next_action, waiting } });
    const server = installFakeServer({ routes: { 'PATCH /tasks/t1': { task: { id: 't1', title: 'Write report' } } } });
    const { rerender } = render(<Today today={next(waitingOf(now))} onOpenTask={() => {}} onChanged={onChanged} />);
    await userEvent.click(screen.getByRole('button', { name: "It's here" }));
    expect(server.calls.at(-1)).toMatchObject({ method: 'PATCH', path: '/tasks/t1', body: { waiting_on: null } });
    expect(screen.getByText('“Write report” no longer waits.')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(1);
    installFakeServer({ routes: { 'PATCH /tasks/t1': { task: { id: 't1', waiting: waitingOf(now, { on: null, since: null, after: { id: 't9', title: 'Order parts' } }) } } } });
    await userEvent.click(screen.getByRole('button', { name: "It's here" }));
    expect(screen.getByText('“Write report” no longer waits on Sam. After “Order parts”.')).toBeInTheDocument();
    installFakeServer({ routes: { 'PATCH /tasks/t1': fail(409, 'This task was changed somewhere else') } });
    await userEvent.click(screen.getByRole('button', { name: "It's here" }));
    expect(screen.getByText("Couldn't update it: This task was changed somewhere else")).toBeInTheDocument();
    installFakeServer({ routes: { 'PATCH /tasks/t1': () => { throw new TypeError('Failed to fetch'); } } });
    await userEvent.click(screen.getByRole('button', { name: "It's here" }));
    expect(screen.getByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(2);
    rerender(<Today today={next(waitingOf(now))} offline onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: "It's here" })).toBeNull();
    rerender(<Today today={next(waitingOf(now, { on: null, after: { id: 't9', title: 'Order parts' } }))} onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: "It's here" })).toBeNull();
    rerender(<Today today={next(waitingOf(now, { circular: true, after: { id: 't9', title: 'Order parts' } }))} onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: "It's here" })).toBeNull();
  });
});

describe('<Today> "Am I forgetting anything?" (a server from 8b on, can.loops)', () => {
  it('a quiet link in the fold beside the brief, read only when asked; an item opens its task or project; none without can.loops or offline', async () => {
    const now = Date.now();
    const server = installFakeServer({ routes: { 'GET /open-loops': { at: now, complete: true, unknowns: [], homes: {}, said: 'Nothing I know of is open. 3 tasks are planned.', groups: [
      { kind: 'unplaced', count: 1, items: [{ task_id: 't7', title: 'Tiles' }] }, { kind: 'projects', count: 1, items: [{ project_id: 'p2', name: 'Garden', mark: 'no_next', said: 'No next step.' }] },
    ] } } });
    const onOpenTask = vi.fn();
    const onOpenProject = vi.fn();
    const { unmount } = render(<Today today={todayInfo(now)} canBrief canLoops onOpenTask={onOpenTask} onOpenProject={onOpenProject} />);
    const brief = screen.getByRole('button', { name: 'Today in brief' });
    const loops = screen.getByRole('button', { name: 'Am I forgetting anything?' });
    expect(brief.compareDocumentPosition(loops) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(server.calls.some((c) => c.path === '/open-loops')).toBe(false);
    await userEvent.click(loops);
    await userEvent.click(await screen.findByRole('button', { name: '“Tiles”' }));
    expect(onOpenTask).toHaveBeenCalledWith('t7');
    await userEvent.click(screen.getByRole('button', { name: '“Garden”: No next step.' }));
    expect(onOpenProject).toHaveBeenCalledWith('p2');
    unmount();
    const { unmount: gone } = render(<Today today={todayInfo(now)} onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Am I forgetting anything?' })).toBeNull();
    gone();
    render(<Today today={todayInfo(now)} canLoops offline onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Am I forgetting anything?' })).toBeNull();
  });
});

describe('<Today> at home, and a tired day (a server from Phase 10 on, can.upkeep, can.energy)', () => {
  const NORMAL = { low: false, since: null, until: null };
  const home = (upkeep = upkeepToday(), over = {}) => todayInfo(Date.now(), { upkeep, energy: NORMAL, ...over });
  const doneReply = (today) => ({ item: { id: 'u1', name: 'Trash' }, today, journal: { id: 'j1', summary: '‘Trash’ done', undoable: true } });

  it('two due: a line under the next action, "At home", a tick each with its minutes, and the total', () => {
    installFakeServer();
    render(<Today today={home()} canUpkeep onOpenTask={() => {}} />);
    const line = screen.getByRole('group', { name: 'At home' });
    expect(within(line).getAllByRole('checkbox').map((c) => c.closest('label').textContent)).toEqual(['Trash · 5 min', 'Dishes · 5 min']);
    expect(within(line).getAllByRole('checkbox').every((c) => !c.checked && !c.disabled)).toBe(true);
    expect(line).toHaveTextContent(/^At home.*· 10 min$/);
    // Under the next action.
    const next = screen.getByRole('button', { name: 'Write report' });
    expect(next.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('a tick removes it at once, the rest of the line stays as it was, and Undo is offered with the act\'s line', async () => {
    const after = upkeepToday({ session: [{ id: 'u2', name: 'Dishes', minutes: 5 }], session_minutes: 5, done_minutes: 5, done_today: [{ id: 'u1', name: 'Trash', minutes: 5 }] });
    const server = installFakeServer({ routes: { 'POST /upkeep/u1/done': doneReply(after) } });
    const onChanged = vi.fn();
    render(<><Today today={home()} canUpkeep onOpenTask={() => {}} onChanged={onChanged} /><UndoBar onUndone={() => {}} /></>);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Trash · 5 min' }));
    expect(await screen.findByText(/‘Trash’ done/)).toBeInTheDocument();
    expect(within(screen.getByRole('status')).getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Trash · 5 min' })).toBeNull();
    const line = screen.getByRole('group', { name: 'At home' });
    expect(within(line).getAllByRole('checkbox').map((c) => c.closest('label').textContent)).toEqual(['Dishes · 5 min']);
    expect(line).toHaveTextContent(/· 5 min$/);
    expect(server.calls.filter((c) => c.method === 'POST').map((c) => [c.path, c.body])).toEqual([['/upkeep/u1/done', {}]]);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('the line the server sends next replaces the one a tick showed (an undo, a refresh)', async () => {
    const after = upkeepToday({ session: [{ id: 'u2', name: 'Dishes', minutes: 5 }], session_minutes: 5, done_minutes: 5, done_today: [{ id: 'u1', name: 'Trash', minutes: 5 }] });
    installFakeServer({ routes: { 'POST /upkeep/u1/done': doneReply(after) } });
    const { rerender } = render(<Today today={home()} canUpkeep onOpenTask={() => {}} onChanged={() => {}} />);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Trash · 5 min' }));
    await waitForGone('Trash · 5 min');
    // An undo (the page's count of undos moves) brings it back at once; so does a reading that holds none of the ticks.
    rerender(<Today today={home(upkeepToday())} canUpkeep onOpenTask={() => {}} onChanged={() => {}} undone={1} />);
    expect(screen.getByRole('checkbox', { name: 'Trash · 5 min' })).toBeInTheDocument();
  });

  // Review L7 (Phase 11, E2): a second tick before the reading asked for after the first returns.
  const three = (ids) => upkeepToday({
    session: [{ id: 'u1', name: 'Trash', minutes: 5 }, { id: 'u2', name: 'Dishes', minutes: 5 }, { id: 'u3', name: 'Plants', minutes: 5 }].filter((x) => ids.includes(x.id)),
    session_minutes: 5 * ids.length,
  });
  const names = () => within(screen.getByRole('group', { name: 'At home' })).getAllByRole('checkbox').map((c) => c.closest('label').textContent);
  const ticks = () => installFakeServer({ routes: { 'POST /upkeep/u1/done': doneReply(three(['u2', 'u3'])), 'POST /upkeep/u2/done': doneReply(three(['u3'])) } });

  it('two ticks before the first reading returns: the second item does not come back', async () => {
    ticks();
    const props = { canUpkeep: true, onOpenTask: () => {}, onChanged: () => {} };
    const { rerender } = render(<Today today={home(three(['u1', 'u2', 'u3']))} {...props} />);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Trash · 5 min' }));
    await waitForGone('Trash · 5 min');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Dishes · 5 min' }));
    await waitForGone('Dishes · 5 min');
    // The reading asked for after the first tick arrives late: it still holds Dishes, which was ticked after it was read.
    rerender(<Today today={home(three(['u2', 'u3']))} {...props} />);
    expect(names()).toEqual(['Plants · 5 min']);
    // The reading after the second tick: shown as it is.
    rerender(<Today today={home(three(['u3']))} {...props} />);
    expect(names()).toEqual(['Plants · 5 min']);
  });

  it('after Undo the item is back at once', async () => {
    ticks();
    const props = { canUpkeep: true, onOpenTask: () => {}, onChanged: () => {} };
    const { rerender } = render(<Today today={home(three(['u1', 'u2', 'u3']))} {...props} undone={0} />);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Trash · 5 min' }));
    await waitForGone('Trash · 5 min');
    // The undo bar took it back and the page read Today again: the reading holds Trash, and it is shown.
    rerender(<Today today={home(three(['u1', 'u2', 'u3']))} {...props} undone={1} />);
    expect(names()).toEqual(['Trash · 5 min', 'Dishes · 5 min', 'Plants · 5 min']);
  });

  it('a reading from another device that brings an item back is shown', async () => {
    ticks();
    const props = { canUpkeep: true, onOpenTask: () => {}, onChanged: () => {} };
    const { rerender } = render(<Today today={home(three(['u1', 'u2', 'u3']))} {...props} />);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Trash · 5 min' }));
    await waitForGone('Trash · 5 min');
    // The reading after the tick holds none of this page's ticks: shown, and the page forgets them.
    rerender(<Today today={home(three(['u2', 'u3']))} {...props} />);
    expect(names()).toEqual(['Dishes · 5 min', 'Plants · 5 min']);
    // Then another device takes Trash back: the reading that brings it is shown.
    rerender(<Today today={home(three(['u1', 'u2', 'u3']))} {...props} />);
    expect(names()).toEqual(['Trash · 5 min', 'Dishes · 5 min', 'Plants · 5 min']);
  });

  it('a tick that fails says so and changes nothing; out of reach it says nothing was changed', async () => {
    let reply = fail(409, 'Not found');
    installFakeServer({ routes: { 'POST /upkeep/u1/done': (req) => reply(req) } });
    const onChanged = vi.fn();
    render(<Today today={home()} canUpkeep onOpenTask={() => {}} onChanged={onChanged} />);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Trash · 5 min' }));
    expect(await screen.findByText("Couldn't mark it done: Not found")).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Trash · 5 min' })).not.toBeChecked();
    reply = unreachable();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Trash · 5 min' }));
    expect(await screen.findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('past its longest gap is said plainly beside the line, with a tick each and no warning sign', () => {
    installFakeServer();
    const deep = { id: 'u9', name: 'Deep clean', minutes: 60 };
    const { rerender } = render(<Today today={home(upkeepToday({ past: [deep] }))} canUpkeep onOpenTask={() => {}} />);
    const past = screen.getByRole('group', { name: 'Past its longest gap' });
    expect(past).toHaveTextContent('Past its longest gap: Deep clean · 1 h');
    expect(within(past).getByRole('checkbox', { name: 'Deep clean · 1 h' })).toBeInTheDocument();
    expect(past.textContent).not.toMatch(/⚠|overdue|late|behind/i);
    // Alone, with nothing in today's session.
    rerender(<Today today={home(upkeepToday({ session: [], session_minutes: 0, past: [deep] }))} canUpkeep onOpenTask={() => {}} />);
    expect(screen.queryByRole('group', { name: 'At home' })).toBeNull();
    expect(screen.getByRole('group', { name: 'Past its longest gap' })).toBeInTheDocument();
    // At most two named, then how many more (review M4).
    const more = ['Windows', 'Garage', 'Attic'].map((name, i) => ({ id: `p${i}`, name, minutes: 20 }));
    rerender(<Today today={home(upkeepToday({ past: [deep, ...more] }))} canUpkeep onOpenTask={() => {}} />);
    const four = screen.getByRole('group', { name: 'Past its longest gap' });
    expect(within(four).getAllByRole('checkbox')).toHaveLength(2);
    expect(four).toHaveTextContent('Past its longest gap: Deep clean · 1 hWindows · 20 min and 2 more');
  });

  it('done for today says so; nothing kept up, or nothing due and nothing done: no line', () => {
    installFakeServer();
    const { rerender } = render(<Today today={home(upkeepToday({ session: [], session_minutes: 0, done_minutes: 5, done_today: [{ id: 'u1', name: 'Trash', minutes: 5 }] }))} canUpkeep onOpenTask={() => {}} />);
    expect(screen.getByText('At home: done for today.')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
    rerender(<Today today={home(null)} canUpkeep onOpenTask={() => {}} />);
    expect(screen.queryByText(/At home/)).toBeNull();
    rerender(<Today today={home(upkeepToday({ session: [], session_minutes: 0, more_due: 1 }))} canUpkeep onOpenTask={() => {}} />);
    expect(screen.queryByText(/At home/)).toBeNull();
  });

  it('offline: the ticks are off, with no line about it (review L10)', () => {
    installFakeServer();
    render(<Today today={home(upkeepToday({ past: [{ id: 'u9', name: 'Deep clean', minutes: 60 }] }))} canUpkeep offline onOpenTask={() => {}} />);
    expect(screen.getAllByRole('checkbox').every((c) => c.disabled)).toBe(true);
    expect(screen.queryByText(/connection/)).toBeNull();
  });

  it('tired: a quiet link "Something easier" under the next action, not in the fold; while low, a line above it with Back to normal (review Decision 5)', async () => {
    const server = installFakeServer({ routes: { 'POST /day/energy': (req) => ({ energy: req.body.level === 'low' ? { low: true, since: Date.now(), until: Date.now() + 14 * H } : NORMAL, journal: { id: 'j2', summary: 'Taking it easy today', undoable: true } }) } });
    const onChanged = vi.fn();
    const { rerender } = render(<Today today={home()} canEnergy onOpenTask={() => {}} onChanged={onChanged} />);
    expect(screen.queryByText('Taking it easy today')).toBeNull();
    const easier = screen.getByRole('button', { name: 'Something easier' });
    expect(easier).toHaveClass('link-btn');
    const first = screen.getByRole('button', { name: 'Write report' });
    expect(first.compareDocumentPosition(easier) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(easier.compareDocumentPosition(screen.getByRole('button', { name: 'Mow the lawn' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await userEvent.click(screen.getByText('Could I take time off?'));
    expect(screen.queryByRole('button', { name: 'I\'m tired today' })).toBeNull();
    await userEvent.click(easier);
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    rerender(<Today today={home(upkeepToday(), { energy: { low: true, since: Date.now(), until: Date.now() + 14 * H } })} canEnergy onOpenTask={() => {}} onChanged={onChanged} />);
    const easy = screen.getByText('Taking it easy today');
    const next = screen.getByRole('button', { name: 'Write report' });
    expect(easy.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Something easier' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Back to normal' }));
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
    expect(server.calls.filter((c) => c.path === '/day/energy').map((c) => c.body)).toEqual([{ level: 'low' }, { level: 'normal' }]);
  });

  it('"Something easier" only for a task, with can.energy, online', () => {
    installFakeServer();
    const now = Date.now();
    const free = home(upkeepToday(), { next_action: { kind: 'free', until: now + H, minutes: 60, reason: [], alternatives: [] } });
    const { rerender } = render(<Today today={free} canEnergy onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Something easier' })).toBeNull();
    rerender(<Today today={home()} canEnergy offline onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Something easier' })).toBeNull();
    rerender(<Today today={home()} onOpenTask={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Something easier' })).toBeNull();
  });

  it('low is over at its until, read on the page\'s own minute with no new read of Today (review probe)', () => {
    vi.useFakeTimers({ now: new Date('2030-01-09T03:58:30Z') });
    try {
      installFakeServer();
      const at = Date.UTC(2030, 0, 9, 3, 58, 30);
      render(<Today today={home(upkeepToday(), { energy: { low: true, since: at - 30 * MIN, until: Date.UTC(2030, 0, 9, 4) } })} canEnergy onOpenTask={() => {}} />);
      expect(screen.getByText('Taking it easy today')).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(MIN); });
      expect(screen.getByText('Taking it easy today')).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(MIN); });
      expect(screen.queryByText('Taking it easy today')).toBeNull();
      expect(screen.getByRole('button', { name: 'Something easier' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a tired day that cannot be said says why; offline there is no Back to normal', async () => {
    installFakeServer({ routes: { 'POST /day/energy': unreachable() } });
    const low = { low: true, since: Date.now(), until: Date.now() + 14 * H };
    const { rerender } = render(<Today today={home(upkeepToday(), { energy: low })} canEnergy onOpenTask={() => {}} onChanged={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'Back to normal' }));
    expect(await screen.findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
    rerender(<Today today={home(upkeepToday(), { energy: low })} canEnergy offline onOpenTask={() => {}} />);
    expect(screen.getByText('Taking it easy today')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back to normal' })).toBeNull();
  });

  it('an easy reason is said under the recommendation', () => {
    installFakeServer();
    const now = Date.now();
    const today = home(upkeepToday(), { next_action: { kind: 'task', task_id: 't3', title: 'Pay the invoice', until: now + H, minutes: 15, reason: [{ term: 'easy_now' }, { term: 'fits_before', at: now + H }], alternatives: [] } });
    render(<Today today={today} canEnergy onOpenTask={() => {}} />);
    expect(screen.getByText(`It is easy, for a tired day; it fits before ${fmtTime(now + H)}.`)).toBeInTheDocument();
  });

  it('an older server: no line, no button, no call, whatever the answer holds', async () => {
    const server = installFakeServer({ routes: { 'GET /freedom/check': { ok: true, verdict: 'yes', span: { from: 0, to: 1, name: null }, moved: [], late: [] } } });
    render(<Today today={home(upkeepToday(), { energy: { low: true, since: Date.now(), until: Date.now() + H } })} onOpenTask={() => {}} onChanged={() => {}} />);
    expect(screen.queryByText(/At home/)).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByText('Taking it easy today')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Something easier' })).toBeNull();
    expect(server.calls.some((c) => c.path.startsWith('/upkeep') || c.path === '/day/energy')).toBe(false);
  });
});

/** Waits until the tick of that name has left the page. */
const waitForGone = (name) => vi.waitFor(() => expect(screen.queryByRole('checkbox', { name })).toBeNull());

describe('<Today> why a start is earlier, and the last seven days (Phase 11, can.week)', () => {
  // The plan's clock is UTC here; Date alone is faked, so the hour is fixed and nothing else waits.
  beforeEach(() => vi.useFakeTimers({ now: Date.UTC(2030, 0, 7, 9), toFake: ['Date'] }));
  const LEARNED = 'Flow allows 50% more time here: when this was set on Monday 14 January, the last 6 finished tasks in ‘Shed repairs’ had taken about 1.5 times their estimates.';
  const learned = { scope: 'project', key: 'p1', name: 'Shed repairs', percent: 50, observed: 6, median_x100: 150, changed_at: Date.UTC(2030, 0, 7, 4), said: LEARNED };
  const ob = (id, over = {}) => ({ type: 'task', id, title: `Task ${id}`, class: 'commitment', deadline_ts: Date.now() + 26 * H, deadline_kind: 'hard', remaining_minutes: 60, margin_minutes: 30, margin_percent: 50, latest_start: null, recommended_start: null, planned_start: null, planned_end: null, state: 'protected', short_minutes: 0, ...over });
  const briefRoute = (week = weekReply(Date.now())) => (req) => {
    const kind = new URL(req.url).searchParams.get('kind');
    return kind === 'week' ? (typeof week === 'function' ? week() : week) : { kind, lines: [], spoken: 'Work from 9 AM to 5 PM.' };
  };
  const kinds = (server) => server.calls.filter((c) => c.path === '/briefing').map((c) => new URL(c.url).searchParams.get('kind'));
  const today = (over = {}) => todayInfo(Date.now(), { zone: 'UTC', ...over });

  it('a deadline with a learned margin says why under it, in the server\'s words; one without says nothing more', async () => {
    render(<Today today={today({ obligations: [ob('a', { margin_learned: learned }), ob('b', { margin_percent: 25 })] })} onOpenTask={() => {}} />);
    await userEvent.click(screen.getByText('Deadlines'));
    const [a, b] = within(screen.getByText('Deadlines').closest('details')).getAllByRole('listitem');
    expect(within(a).getByText(LEARNED)).toHaveClass('today-why');
    expect(within(a).getAllByText(/./)).toHaveLength(2); // the row's words and the sentence: no badge, no number of its own, no control
    expect(within(a).queryByRole('button')).toBeNull();
    expect(b.children).toHaveLength(0);
    expect(b.textContent).toMatch(/^“Task b” — must be done by /);
  });

  it('review H2: a newer server\'s short form is shown under the row; the full sentence stays for why', async () => {
    const SHORT = 'Earlier because work in ‘Shed repairs’ has run about 1.5 times over.';
    render(<Today today={today({ obligations: [ob('a', { margin_learned: { ...learned, short: SHORT } })] })} onOpenTask={() => {}} />);
    await userEvent.click(screen.getByText('Deadlines'));
    const [a] = within(screen.getByText('Deadlines').closest('details')).getAllByRole('listitem');
    expect(within(a).getByText(SHORT)).toHaveClass('today-why');
    expect(within(a).queryByText(LEARNED)).toBeNull();
  });

  it('the next action\'s why says the learned sentence last', () => {
    const base = today().next_action;
    render(<Today today={today({ next_action: { ...base, reason: [{ term: 'learned_margin', scope: 'project', name: 'Shed repairs', percent: 50, said: LEARNED }, ...base.reason] } })} onOpenTask={() => {}} />);
    expect(screen.getByText(/^It is planned now, until .*; it must be done by .*\. Flow allows 50% more time here: .*estimates\.$/)).toBeInTheDocument();
  });

  it('the week is a quiet link at the foot of the opened brief, read each time it is opened, shown as sentences with the suggestion last', async () => {
    const server = installFakeServer({ routes: { 'GET /briefing': briefRoute() } });
    render(<Today today={today()} onOpenTask={() => {}} canBrief canWeek />);
    // Closed, Today gains nothing.
    expect(screen.queryByRole('button', { name: 'The last seven days' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Today in brief' }));
    const link = await screen.findByRole('button', { name: 'The last seven days' });
    expect(kinds(server)).toEqual(['morning']);
    await userEvent.click(link);
    const answer = await screen.findByRole('region', { name: 'The last seven days' });
    expect([...answer.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
      'In the last seven days: 3 tasks done, 2 of them in ‘Shed repairs’.', 'At home: 2 things done.',
      '‘Garden plan’ has not been touched for 4 weeks. You could pause it. Pause it',
    ]);
    expect(link).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(link);
    expect(screen.queryByRole('region', { name: 'The last seven days' })).toBeNull();
    await userEvent.click(link);
    await screen.findByRole('region', { name: 'The last seven days' });
    expect(kinds(server)).toEqual(['morning', 'week', 'week']);
    // Closing the brief closes the week with it.
    await userEvent.click(screen.getByRole('button', { name: 'Today in brief' }));
    expect(screen.queryByRole('button', { name: 'The last seven days' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'The last seven days' })).toBeNull();
  });

  it('Pause it pauses the project through its own act and the undo line offers Undo', async () => {
    const onChanged = vi.fn();
    const server = installFakeServer({
      routes: {
        'GET /briefing': briefRoute(),
        'PATCH /projects/p2': { project: { id: 'p2', status: 'paused' }, journal: { id: 'j1', summary: '‘Garden plan’ paused', undoable: true } },
      },
    });
    render(<><Today today={today()} onOpenTask={() => {}} canBrief canWeek onChanged={onChanged} /><UndoBar onUndone={() => {}} /></>);
    await userEvent.click(screen.getByRole('button', { name: 'Today in brief' }));
    await userEvent.click(await screen.findByRole('button', { name: 'The last seven days' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Pause it' }));
    expect(server.calls.find((c) => c.method === 'PATCH').body).toEqual({ status: 'paused' });
    expect(await screen.findByText('Paused.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pause it' })).toBeNull();
    expect(screen.getByText(/‘Garden plan’ paused/).closest('.undo-bar')).toHaveTextContent('‘Garden plan’ paused · Undo');
    expect(onChanged).toHaveBeenCalled();
  });

  it('Pause it refused or out of reach says so and changes nothing', async () => {
    installFakeServer({ routes: { 'GET /briefing': briefRoute(), 'PATCH /projects/p2': fail(409, 'It changed') } });
    const { unmount } = render(<Today today={today()} onOpenTask={() => {}} canBrief canWeek />);
    await userEvent.click(screen.getByRole('button', { name: 'Today in brief' }));
    await userEvent.click(await screen.findByRole('button', { name: 'The last seven days' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Pause it' }));
    expect(await screen.findByText("Couldn't pause it: It changed")).toBeInTheDocument();
    unmount();
    installFakeServer({ routes: { 'GET /briefing': briefRoute(), 'PATCH /projects/p2': unreachable() } });
    render(<Today today={today()} onOpenTask={() => {}} canBrief canWeek />);
    await userEvent.click(screen.getByRole('button', { name: 'Today in brief' }));
    await userEvent.click(await screen.findByRole('button', { name: 'The last seven days' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Pause it' }));
    expect(await screen.findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pause it' })).toBeEnabled();
  });

  it('a suggestion about a date opens the task; one about a project opens the project; more to do than time is said plainly', async () => {
    let suggestion = { term: 'suggest_date', task_id: 't9', said: '‘Quarterly report’ no longer fits before its date. Open it to see what would make room.' };
    installFakeServer({ routes: { 'GET /briefing': briefRoute(() => weekReply(Date.now(), { suggestion })) } });
    const onOpenTask = vi.fn();
    const onOpenProject = vi.fn();
    render(<Today today={today()} onOpenTask={onOpenTask} onOpenProject={onOpenProject} canBrief canWeek />);
    await userEvent.click(screen.getByRole('button', { name: 'Today in brief' }));
    const link = await screen.findByRole('button', { name: 'The last seven days' });
    const reopen = async () => {
      await userEvent.click(link);
      await userEvent.click(link);
      await screen.findByRole('region', { name: 'The last seven days' });
    };
    await userEvent.click(link);
    await userEvent.click(await screen.findByRole('button', { name: suggestion.said }));
    expect(onOpenTask).toHaveBeenCalledWith('t9');
    for (const term of ['suggest_finish', 'suggest_time']) {
      suggestion = { term, project_id: 'p4', said: `Said of ‘Shed repairs’ (${term}).` };
      await reopen();
      await userEvent.click(await screen.findByRole('button', { name: suggestion.said }));
    }
    expect(onOpenProject.mock.calls).toEqual([['p4'], ['p4']]);
    suggestion = { term: 'overload', said: 'There is more to do than time to do it in.' };
    await reopen();
    expect(await screen.findByText(suggestion.said)).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'The last seven days' })).queryByRole('button')).toBeNull();
  });

  it('a week with nothing to say has its one sentence; a failure is said', async () => {
    let week = weekReply(Date.now(), { lines: [], suggestion: null, spoken: 'There is nothing to say about the last seven days.' });
    installFakeServer({ routes: { 'GET /briefing': briefRoute(() => (week instanceof Function ? week() : week)) } });
    render(<Today today={today()} onOpenTask={() => {}} canBrief canWeek />);
    await userEvent.click(screen.getByRole('button', { name: 'Today in brief' }));
    const link = await screen.findByRole('button', { name: 'The last seven days' });
    await userEvent.click(link);
    expect(await screen.findByText('There is nothing to say about the last seven days.')).toBeInTheDocument();
    await userEvent.click(link);
    week = fail(500, 'boom');
    await userEvent.click(link);
    expect(await screen.findByText("Couldn't read it: boom")).toBeInTheDocument();
    await userEvent.click(link);
    week = () => { throw new TypeError('Failed to fetch'); };
    await userEvent.click(link);
    expect(await screen.findByText('Flow could not reach the server.')).toBeInTheDocument();
  });

  it('asked from outside (weekAsked moves), the brief opens with the week read', async () => {
    const server = installFakeServer({ routes: { 'GET /briefing': briefRoute() } });
    const { rerender } = render(<Today today={today()} onOpenTask={() => {}} canBrief canWeek weekAsked={0} />);
    expect(kinds(server)).toEqual([]);
    rerender(<Today today={today()} onOpenTask={() => {}} canBrief canWeek weekAsked={1} />);
    expect(await screen.findByText('At home: 2 things done.')).toBeInTheDocument();
    expect(await screen.findByText('Work from 9 AM to 5 PM.')).toBeInTheDocument();
    expect(kinds(server).sort()).toEqual(['morning', 'week']);
  });

  it('an older server (no can.week): no link and no request for the week, also when asked; offline: no link', async () => {
    const server = installFakeServer({ routes: { 'GET /briefing': briefRoute() } });
    const { unmount } = render(<Today today={today({ obligations: [ob('a')] })} onOpenTask={() => {}} canBrief weekAsked={1} />);
    await userEvent.click(screen.getByRole('button', { name: 'Today in brief' }));
    expect(await screen.findByText('Work from 9 AM to 5 PM.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'The last seven days' })).toBeNull();
    expect(kinds(server)).toEqual(['morning']);
    unmount();
    render(<Today today={today()} onOpenTask={() => {}} canBrief canWeek offline />);
    expect(screen.queryByRole('button', { name: 'The last seven days' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Today in brief' })).toBeNull();
  });
});

describe('<Today> the way there (a server from 12a on, can.places)', () => {
  const DENTAL = 'Greenway Dental, 4 Mill Lane, Anytown';
  afterEach(() => setPlatform({ navigate: false }));
  const withWay = (now, over) => {
    const today = todayInfo(now);
    return { ...today, next_commitment: { ...today.next_commitment, ...over } };
  };
  const line = (now) => `Dentist ${fmtTime(now + 3 * H)} · leave by ${fmtTime(now + 2.5 * H)}`;

  it('as last time is shown only for a remembered way', () => {
    const now = Date.now();
    const { rerender } = render(<Today today={withWay(now, { way: { minutes: 30, from: 'place', label: DENTAL } })} canPlaces />);
    expect(screen.getByText(`${line(now)} (30 min, as last time)`)).toBeInTheDocument();
    rerender(<Today today={withWay(now, { way: { minutes: 30, from: 'own', label: null } })} canPlaces />);
    expect(screen.getByText(line(now))).toBeInTheDocument();
    expect(screen.queryByText(/as last time/)).toBeNull();
  });

  it('an unknown place shows the link, which opens the event\'s travel; offline it is not offered', async () => {
    const now = Date.now();
    const onOpenEvent = vi.fn();
    const today = withWay(now, { leave_at: now + 3 * H, location: DENTAL, way: { minutes: 0, from: null, label: null }, way_unknown: true });
    const { rerender } = render(<Today today={today} canPlaces onOpenEvent={onOpenEvent} />);
    expect(screen.getByText(`Dentist ${fmtTime(now + 3 * H)}`)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Add the way there' }));
    expect(onOpenEvent).toHaveBeenCalledWith('e1');
    expect(screen.queryByRole('link', { name: 'Navigate' })).toBeNull();
    rerender(<Today today={today} canPlaces onOpenEvent={onOpenEvent} offline />);
    expect(screen.queryByRole('button', { name: 'Add the way there' })).toBeNull();
  });

  it('an online meeting shows neither the link nor Navigate', () => {
    setPlatform({ navigate: true });
    const now = Date.now();
    render(<Today today={withWay(now, { title: 'Stand-up', leave_at: now + 3 * H, way: { minutes: 0, from: null, label: null } })} canPlaces onOpenEvent={vi.fn()} />);
    expect(screen.getByText(`Stand-up ${fmtTime(now + 3 * H)}`)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add the way there' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Navigate' })).toBeNull();
  });

  it('Navigate is a geo link with the text encoded, on a phone; absent on a desktop', () => {
    const now = Date.now();
    const today = withWay(now, { location: DENTAL, way: { minutes: 30, from: 'place', label: DENTAL } });
    setPlatform({ navigate: true });
    const { rerender } = render(<Today today={today} canPlaces />);
    expect(screen.getByRole('link', { name: 'Navigate' })).toHaveAttribute('href', 'geo:0,0?q=Greenway%20Dental%2C%204%20Mill%20Lane%2C%20Anytown');
    setPlatform({ navigate: false });
    rerender(<Today today={{ ...today }} canPlaces />);
    expect(screen.queryByRole('link', { name: 'Navigate' })).toBeNull();
  });

  it('an older server: the line as before, and nothing more', () => {
    setPlatform({ navigate: true });
    const now = Date.now();
    const { rerender } = render(<Today today={todayInfo(now)} onOpenEvent={vi.fn()} />);
    expect(screen.getByText(line(now))).toBeInTheDocument();
    // A newer answer read by a page that was not told the server can (unknown fields): still the line alone.
    rerender(<Today today={withWay(now, { location: DENTAL, way: { minutes: 30, from: 'place', label: DENTAL }, way_unknown: true })} onOpenEvent={vi.fn()} />);
    expect(screen.getByText(line(now))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add the way there' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Navigate' })).toBeNull();
  });
});

describe('<Today> a day two signals started (a server from 12b on, can.signals)', () => {
  const at = () => Date.now() - 2 * H;
  const LINE = () => `Day started at ${fmtWhen(at(), Date.now())}, from two signals`;
  const status = () => screen.getByText(LINE()).closest('[role="status"]');

  it('one quiet line where the button was, with Undo; no button, no badge', async () => {
    const server = installFakeServer({ routes: { 'POST /journal/j7/undo': { ok: true } } });
    const onStartUndone = vi.fn();
    render(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} onReset={() => {}} signalStart={{ at: at(), undo: 'j7' }} onStartUndone={onStartUndone} />);
    expect(screen.getByRole('heading', { name: 'Today' }).closest('header')).toContainElement(status());
    // The live region is the sentence alone; Undo sits beside it on the line, outside it.
    expect(status()).toHaveTextContent(new RegExp(`^${LINE()}$`));
    const line = status().closest('.today-started');
    expect(line).not.toBeNull();
    expect(line).not.toHaveAttribute('role');
    expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull();
    expect(within(status()).queryByRole('button')).toBeNull();
    const undo = within(line).getByRole('button', { name: 'Undo' });
    expect(undo).toHaveClass('link-btn');
    await userEvent.click(undo);
    expect(server.calls.filter((c) => c.method === 'POST').map((c) => c.path)).toEqual(['/journal/j7/undo']);
    expect(onStartUndone).toHaveBeenCalledOnce();
  });

  it('once it can no longer be undone, or offline: the line without Undo', () => {
    const { rerender } = render(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} signalStart={{ at: at(), undo: null }} />);
    expect(status()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    rerender(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} offline signalStart={{ at: at(), undo: 'j7' }} />);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('an Undo refused, or with no connection, says so on the line', async () => {
    installFakeServer({ routes: { 'POST /journal/j7/undo': fail(409, 'This can no longer be taken back') } });
    const onStartUndone = vi.fn();
    render(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} signalStart={{ at: at(), undo: 'j7' }} onStartUndone={onStartUndone} />);
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText("Couldn't take it back: This can no longer be taken back")).toBeInTheDocument();
    cleanup();
    installFakeServer({ routes: { 'POST /journal/j7/undo': unreachable() } });
    render(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} signalStart={{ at: at(), undo: 'j7' }} onStartUndone={onStartUndone} />);
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
    expect(onStartUndone).not.toHaveBeenCalled();
  });

  it('no sensor start: no line', () => {
    render(<Today today={todayInfo(Date.now())} onOpenTask={() => {}} onStartDay={() => {}} />);
    expect(screen.queryByText(/from two signals/)).toBeNull();
  });
});
