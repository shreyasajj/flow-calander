import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Calendar from '../../src/components/Calendar.jsx';
import { installFakeServer, dayInfo, fail, sampleData } from '../fakeServer.js';
import App from '../../src/App.jsx';
import { fmtTime } from '../../src/utils.js';

// Wednesday 9 January 2030, 08:00 local time. jsdom is 1024px wide → week view (Mon 7 – Sun 13).
const NOW = new Date(2030, 0, 9, 8).getTime();
const at = (day, hour, min = 0) => new Date(2030, 0, day, hour, min).getTime();
const H = 60 * 60 * 1000;

const tasks = {
  t1: { id: 't1', title: 'Write report', duration_minutes: 60, project_id: 'p1' },
  t2: { id: 't2', title: 'Tax return', duration_minutes: 120, project_id: null },
};
const projectMap = { p1: { id: 'p1', name: 'Launch', color: '#e17055' } };

let lastProps;
function cleanupAndRender(width) {
  cleanup();
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  render(<Calendar {...lastProps} />);
}

function setup(overrides = {}) {
  const props = {
    events: [
      { id: 'e1', title: 'Standup', start_ts: at(9, 9), end_ts: at(9, 9, 30), color: '#0984e3' },
      { id: 'e2', title: 'Imported sync', start_ts: at(10, 14), end_ts: at(10, 15), color: '#636e72', source_id: 's1' },
      { id: 'e3', title: 'Holiday', start_ts: at(11, 0), end_ts: at(12, 0), all_day: 1 },
    ],
    blocks: [
      { id: 'b1', task_id: 't1', start_ts: at(9, 10), end_ts: at(9, 11) },
      { id: 'b2', task_id: 't2', start_ts: at(10, 9), end_ts: at(10, 11) },
    ],
    health: {},
    taskMap: tasks,
    projectMap,
    onEditTask: vi.fn(),
    onEditEvent: vi.fn(),
    onCreateEvent: vi.fn(),
    onTogglePin: vi.fn(),
    ...overrides,
  };
  lastProps = props;
  render(<Calendar {...props} />);
  return props;
}

const shownDates = () => [...document.querySelectorAll('.cal-day-header .dom')].map((n) => Number(n.textContent));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe('<Calendar> happy paths', () => {
  it('shows the current week, Monday first, with today highlighted', () => {
    setup();
    expect(screen.getByRole('heading', { name: 'January 2030' })).toBeInTheDocument();
    expect(shownDates()).toEqual([7, 8, 9, 10, 11, 12, 13]);
    expect(document.querySelector('.cal-day-header.today .dom')).toHaveTextContent('9');
  });

  it('draws planned blocks, events, synced events and all-day events', () => {
    setup();
    expect(screen.getByTitle('Write report (1h)')).toBeInTheDocument();
    expect(screen.getByTitle('Tax return (2h)')).toBeInTheDocument();
    expect(screen.getByTitle('Standup')).toBeInTheDocument();
    expect(screen.getByTitle('Imported sync')).toHaveTextContent('⇅ Imported sync');
    expect(screen.getByRole('button', { name: 'Holiday' })).toHaveClass('allday-chip');
  });

  it('marks repeating events, and ones that could not avoid a clash', () => {
    setup({
      events: [
        { id: 'r1', title: 'Gym', start_ts: at(9, 7), end_ts: at(9, 8), color: '#000', series_id: 's1', conflict: 0 },
        { id: 'r2', title: 'Swim', start_ts: at(10, 7), end_ts: at(10, 8), color: '#000', series_id: 's2', conflict: 1 },
      ],
    });
    expect(screen.getByTitle('Gym')).toHaveTextContent('↻ Gym');
    expect(screen.getByTitle('Gym')).not.toHaveClass('at-risk');
    const swim = screen.getByTitle('Swim — no free time that day, overlaps another event');
    expect(swim).toHaveTextContent('⚠ ↻ Swim');
    expect(swim).toHaveClass('at-risk');
  });

  it('uses the project colour for a block and places it at its start time', () => {
    setup();
    const block = screen.getByTitle('Write report (1h)');
    expect(block.style.borderLeftColor).toBe('rgb(225, 112, 85)');
    expect(block.style.top).toBe(`${10 * 48}px`); // 10:00 at 48px per hour
  });

  it('overlapping items are laid out side by side', () => {
    setup({
      events: [{ id: 'e1', title: 'Clash', start_ts: at(9, 10, 30), end_ts: at(9, 11, 30), color: '#000' }],
    });
    expect(screen.getByTitle('Write report (1h)').style.width).toBe('calc(50% - 4px)');
    expect(screen.getByTitle('Clash').style.left).toBe('50%');
  });

  it('clicking items opens them for editing', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const props = setup();
    await user.click(within(screen.getByTitle('Write report (1h)')).getByRole('button', { name: 'Write report' }));
    // The block clicked comes too, so the form can say why it is there (P5).
    expect(props.onEditTask).toHaveBeenCalledWith(tasks.t1, expect.objectContaining({ id: 'b1' }));
    await user.click(screen.getByTitle('Standup'));
    expect(props.onEditEvent).toHaveBeenCalledWith(expect.objectContaining({ id: 'e1' }));
    await user.click(screen.getByRole('button', { name: 'Holiday' }));
    expect(props.onEditEvent).toHaveBeenCalledWith(expect.objectContaining({ id: 'e3' }));
    expect(props.onCreateEvent).not.toHaveBeenCalled();
  });

  it('clicking an empty slot creates an event at that half hour', () => {
    const props = setup();
    const wednesday = document.querySelectorAll('.cal-col')[2];
    wednesday.getBoundingClientRect = () => ({ top: 0, left: 0 });
    fireEvent.click(wednesday, { clientY: 14.5 * 48 }); // 14:30
    expect(props.onCreateEvent).toHaveBeenCalledWith(at(9, 14, 30));
  });

  it('navigates by week and back to today', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    setup();
    await user.click(screen.getByRole('button', { name: 'Later' }));
    expect(shownDates()).toEqual([14, 15, 16, 17, 18, 19, 20]);
    expect(screen.queryByTitle('Write report (1h)')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Earlier' }));
    await user.click(screen.getByRole('button', { name: 'Earlier' }));
    expect(shownDates()).toEqual([31, 1, 2, 3, 4, 5, 6]);
    expect(screen.getByRole('heading', { name: 'December 2029' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Today' }));
    expect(shownDates()).toEqual([7, 8, 9, 10, 11, 12, 13]);
  });
});

describe('<Calendar> pinning', () => {
  const blocks = [
    { id: 'b1', task_id: 't1', start_ts: at(9, 10), end_ts: at(9, 11), locked: 0 },
    { id: 'b2', task_id: 't2', start_ts: at(10, 9), end_ts: at(10, 11), locked: 1 },
  ];

  it('a planned block can be pinned without opening its task', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const props = setup({ blocks });
    const pin = within(screen.getByTitle('Write report (1h)')).getByRole('button', { name: 'Keep here' });
    expect(pin).toHaveAttribute('aria-pressed', 'false');
    await user.click(pin);
    expect(props.onTogglePin).toHaveBeenCalledWith(blocks[0]);
    expect(props.onEditTask).not.toHaveBeenCalled();
  });

  it('a pinned block shows its mark and offers to be released', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const props = setup({ blocks });
    const block = screen.getByTitle('Tax return (2h) — pinned');
    expect(block).toHaveTextContent('▣ Tax return');
    const release = within(block).getByRole('button', { name: 'Let Flow move it' });
    expect(release).toHaveAttribute('aria-pressed', 'true');
    await user.click(release);
    expect(props.onTogglePin).toHaveBeenCalledWith(blocks[1]);
  });

  it('blocks from an older server have no pin', () => {
    setup();
    expect(screen.queryByRole('button', { name: 'Keep here' })).toBeNull();
    expect(screen.getByTitle('Write report (1h)')).not.toHaveTextContent('▣');
  });

  it('events have no pin', () => {
    setup({ blocks: [], events: [{ id: 'e1', title: 'Standup', start_ts: at(9, 9), end_ts: at(9, 10), color: '#000', locked: 0 }] });
    expect(within(screen.getByTitle('Standup')).queryByRole('button')).toBeNull();
  });
});

describe('<Calendar> unhappy paths', () => {
  it('an empty plan still renders the grid', () => {
    setup({ events: [], blocks: [] });
    expect(document.querySelectorAll('.cal-col')).toHaveLength(7);
    expect(document.querySelectorAll('.cal-item')).toHaveLength(0);
    expect(document.querySelector('.allday-row')).toBeNull();
  });

  it('a block whose task no longer exists is skipped instead of crashing', () => {
    setup({ blocks: [{ id: 'b9', task_id: 'deleted', start_ts: at(9, 13), end_ts: at(9, 14) }], events: [] });
    expect(document.querySelectorAll('.cal-item')).toHaveLength(0);
  });

  it('items outside the visible week are not drawn', () => {
    setup({
      events: [{ id: 'old', title: 'Last year', start_ts: at(9, 9) - 365 * 24 * H, end_ts: at(9, 10) - 365 * 24 * H, color: '#000' }],
      blocks: [{ id: 'far', task_id: 't1', start_ts: at(30, 9), end_ts: at(30, 10) }],
    });
    expect(screen.queryByTitle('Last year')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Write report (1h)')).not.toBeInTheDocument();
  });

  it('a block that misses its deadline is flagged', () => {
    setup({ health: { t2: { atRisk: true, missesDeadline: true } } });
    const block = screen.getByTitle('Tax return (2h) — misses deadline');
    expect(block).toHaveClass('at-risk');
    expect(block).toHaveTextContent('⚠ Tax return');
  });

  it('a pinned block under an event is flagged with the reason', () => {
    setup({
      blocks: [{ id: 'b1', task_id: 't1', start_ts: at(9, 10), end_ts: at(9, 11), locked: 1 }],
      issues: [
        { kind: 'locked_conflict', task_id: 't1', block_id: 'b1', shortfall_minutes: 30, window: {}, because: [{ type: 'event', id: 'e9', title: 'Dentist', minutes: 30 }], options: [] },
        { kind: 'something_new', task_id: 't1', block_id: 'b1' },
      ],
    });
    const block = screen.getByTitle('Write report (1h) — Pinned here, but it overlaps Dentist');
    expect(block).toHaveClass('at-risk');
    expect(block).toHaveTextContent('⚠ ');
  });

  it('an event crossing midnight is clipped to each day', () => {
    setup({ events: [{ id: 'late', title: 'Night shift', start_ts: at(9, 22), end_ts: at(10, 6), color: '#000' }], blocks: [] });
    const parts = screen.getAllByTitle('Night shift');
    expect(parts).toHaveLength(2);
    expect(parts[0].style.top).toBe(`${22 * 48}px`);
    expect(parts[1].style.top).toBe('0px');
  });
});

const resizeTo = (width) => act(() => {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
  window.dispatchEvent(new Event('resize'));
});

describe('<Calendar> on smaller screens', () => {
  afterEach(() => { delete window.innerWidth; });

  it('a phone shows one day and a tablet three, starting today', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    Object.defineProperty(window, 'innerWidth', { value: 500, configurable: true });
    setup();
    expect(shownDates()).toEqual([9]);
    cleanupAndRender(800);
    expect(shownDates()).toEqual([9, 10, 11]);
    await user.click(screen.getByRole('button', { name: 'Later' }));
    expect(shownDates()).toEqual([12, 13, 14]);
    await user.click(screen.getByRole('button', { name: 'Today' }));
    expect(shownDates()).toEqual([9, 10, 11]);
  });

  it('resizing changes how many days show, and only re-anchors when that number changes', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    setup();
    expect(shownDates()).toEqual([7, 8, 9, 10, 11, 12, 13]);
    resizeTo(500);
    expect(shownDates()).toEqual([9]);
    await user.click(screen.getByRole('button', { name: 'Later' }));
    resizeTo(600); // still one day: stay where the user navigated
    expect(shownDates()).toEqual([10]);
    resizeTo(1200);
    expect(shownDates()).toEqual([7, 8, 9, 10, 11, 12, 13]);
  });
});

describe('<Calendar> layout details', () => {
  it('items starting together put the longer one first', () => {
    setup({ events: [{ id: 'long', title: 'Workshop', start_ts: at(9, 10), end_ts: at(9, 12), color: '#000' }] });
    expect(screen.getByTitle('Workshop').style.left).toBe('0%');
    expect(screen.getByTitle('Write report (1h)').style.left).toBe('50%');
  });

  it('an item reuses a column once the item above it has ended', () => {
    setup({
      events: [
        { id: 'a', title: 'Early', start_ts: at(9, 10), end_ts: at(9, 10, 30), color: '#000' },
        { id: 'c', title: 'After early', start_ts: at(9, 10, 30), end_ts: at(9, 10, 45), color: '#000' },
      ],
    });
    // "Write report" (10–11) overlaps both; "After early" slots back under "Early" in column 1.
    expect(screen.getByTitle('Write report (1h)').style.left).toBe('0%');
    expect(screen.getByTitle('Early').style.left).toBe('50%');
    expect(screen.getByTitle('After early').style.left).toBe('50%');
  });

  it('opens scrolled to 7am', () => {
    setup();
    expect(document.querySelector('.cal-scroll').scrollTop).toBe(7 * 48);
  });

  it('the now-line sits at the current time and moves every minute', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(NOW);
    setup();
    const line = () => document.querySelector('.now-line');
    expect(line().style.top).toBe(`${8 * 48}px`);
    act(() => { vi.advanceTimersByTime(30 * 60 * 1000); });
    expect(line().style.top).toBe(`${8.5 * 48}px`);
  });
});

describe('<Calendar> the day and its type (a server from P4 on)', () => {
  const OFF = { id: 'day_off', name: 'Day off', kind: 'day_off' };
  const OFFICE = { id: 'office', name: 'Office day', kind: 'office_workday' };
  const PROFILES = {
    profiles: [{ id: 'usual', name: 'Usual', kind: 'usual' }, OFFICE, OFF, { id: 'travel', name: 'Travel day', kind: 'travel_day' }],
    weekdays: {}, overrides: {},
  };
  const header = (dom) => [...document.querySelectorAll('.cal-day-header')].find((h) => h.querySelector('.dom').textContent === String(dom));

  it('an ordinary week shows the day headers as before', () => {
    setup({ dayInfo: dayInfo(NOW) });
    expect(shownDates()).toEqual([7, 8, 9, 10, 11, 12, 13]);
    for (const dom of [7, 8, 9, 10, 11, 12, 13]) expect(header(dom).textContent).toMatch(/^[A-Z][a-z]{2}\d+$/);
    expect(document.querySelector('.cal-day-header.today .dom')).toHaveTextContent('9');
  });

  it('a past day has no menu', () => {
    setup({ dayInfo: dayInfo(NOW) });
    expect(within(header(8)).queryByRole('button')).toBeNull();
    expect(within(header(7)).queryByRole('button')).toBeNull();
    expect(within(header(9)).getByRole('button')).toHaveAttribute('aria-haspopup', 'menu');
  });

  it('a day off shows its name and offers the way back', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const server = installFakeServer({ routes: { 'GET /day-profiles': PROFILES } });
    setup({ dayInfo: dayInfo(NOW, { days: (d) => (d.day === '2030-01-10' ? { ...d, profile: OFF, override: true } : d) }) });
    expect(header(10)).toHaveTextContent('Day off');
    await user.click(within(header(10)).getByRole('button'));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitemradio', { name: 'Day off' })).toHaveAttribute('aria-checked', 'true');
    expect(within(menu).getByRole('menuitemradio', { name: 'Usual' })).toHaveAttribute('aria-checked', 'false');
    expect(within(menu).getByRole('menuitem', { name: 'Back to usual' })).toBeInTheDocument();
    expect(server.calls.filter((c) => c.path === '/day-profiles')).toHaveLength(1);
  });

  it('choosing "Office day" for tomorrow asks the server and shows the new plan', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const reply = { day: { ...dayInfo(NOW).days[1], profile: OFFICE }, schedule: { blocks: [], health: {} } };
    const server = installFakeServer({ routes: { 'GET /day-profiles': PROFILES, 'PUT /day/2030-01-10/profile': reply } });
    const props = setup({ dayInfo: dayInfo(NOW), onDayChanged: vi.fn(), notify: vi.fn() });
    await user.click(within(header(10)).getByRole('button'));
    expect(screen.queryByRole('menuitem', { name: 'Back to usual' })).toBeNull();
    await user.click(await screen.findByRole('menuitemradio', { name: 'Office day' }));
    expect(server.calls.find((c) => c.method === 'PUT').body).toEqual({ day_profile_id: 'office' });
    expect(props.onDayChanged).toHaveBeenCalledWith(reply);
    expect(props.notify).toHaveBeenCalledWith('Thursday is now an office day — plan updated');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('choosing the type the day already has closes the menu and asks nothing', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const server = installFakeServer({ routes: { 'GET /day-profiles': PROFILES } });
    const props = setup({ dayInfo: dayInfo(NOW), onDayChanged: vi.fn(), notify: vi.fn() });
    await user.click(within(header(10)).getByRole('button'));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Usual' }));
    expect(screen.queryByRole('menu')).toBeNull();
    expect(server.calls.filter((c) => c.method === 'PUT')).toEqual([]);
    expect(props.onDayChanged).not.toHaveBeenCalled();
    expect(props.notify).not.toHaveBeenCalled();
  });

  it('back to usual sends no day type', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const reply = { day: dayInfo(NOW).days[1], schedule: { blocks: [], health: {} } };
    const server = installFakeServer({ routes: { 'GET /day-profiles': PROFILES, 'PUT /day/2030-01-10/profile': reply } });
    const props = setup({ dayInfo: dayInfo(NOW, { days: (d) => (d.day === '2030-01-10' ? { ...d, profile: OFF, override: true } : d) }), onDayChanged: vi.fn(), notify: vi.fn() });
    await user.click(within(header(10)).getByRole('button'));
    await user.click(await screen.findByRole('menuitem', { name: 'Back to usual' }));
    expect(server.calls.find((c) => c.method === 'PUT').body).toEqual({ day_profile_id: null });
    expect(props.notify).toHaveBeenCalledWith('Thursday is back to usual — plan updated');
  });

  it('a change that fails is reported and nothing changes', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    installFakeServer({ routes: { 'GET /day-profiles': PROFILES, 'PUT /day/2030-01-10/profile': fail(500, 'Something went wrong') } });
    const props = setup({ dayInfo: dayInfo(NOW), onDayChanged: vi.fn(), notify: vi.fn() });
    await user.click(within(header(10)).getByRole('button'));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Day off' }));
    expect(props.notify).toHaveBeenCalledWith("Couldn't change the day: Something went wrong");
    expect(props.onDayChanged).not.toHaveBeenCalled();
  });

  it('extra hours taken on a day (a server from P5 on) are listed in its menu and can be removed', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const reply = { day: dayInfo(NOW).days[1], schedule: { blocks: [], health: {} } };
    const server = installFakeServer({ routes: { 'GET /day-profiles': PROFILES, 'DELETE /day/2030-01-10/windows/w1': reply } });
    const extra = [{ id: 'w1', start_minute: 1020, end_minute: 1110, area: 'work', discretionary: false, source: 'option' }];
    const props = setup({ dayInfo: dayInfo(NOW, { days: (d) => (d.day === '2030-01-10' ? { ...d, extra_windows: extra } : { ...d, extra_windows: [] }) }), onDayChanged: vi.fn(), notify: vi.fn() });
    await user.click(within(header(10)).getByRole('button'));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByText('Extra hours 17:00–18:30')).toBeInTheDocument();
    await user.click(within(menu).getByRole('menuitem', { name: 'Remove the extra hours 17:00–18:30' }));
    expect(server.calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/day/2030-01-10/windows/w1']);
    expect(props.onDayChanged).toHaveBeenCalledWith(reply);
    expect(props.notify).toHaveBeenCalledWith("Thursday's extra hours are removed — plan updated");
    expect(screen.queryByRole('menu')).toBeNull();
    await user.click(within(header(11)).getByRole('button'));
    expect(within(await screen.findByRole('menu')).queryByText(/Extra hours/)).toBeNull();
  });

  it('extra hours that cannot be removed say so; an older server lists none', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    installFakeServer({ routes: { 'GET /day-profiles': PROFILES, 'DELETE /day/2030-01-10/windows/w1': fail(404, 'Not found') } });
    const extra = [{ id: 'w1', start_minute: 1020, end_minute: 1110, area: 'work', discretionary: false, source: 'option' }];
    const props = setup({ dayInfo: dayInfo(NOW, { days: (d) => (d.day === '2030-01-10' ? { ...d, extra_windows: extra } : d) }), onDayChanged: vi.fn(), notify: vi.fn() });
    await user.click(within(header(11)).getByRole('button'));
    expect(within(await screen.findByRole('menu')).queryByText(/Extra hours/)).toBeNull();
    await user.click(within(header(11)).getByRole('button'));
    await user.click(within(header(10)).getByRole('button'));
    await user.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: /Remove the extra hours/ }));
    expect(props.notify).toHaveBeenCalledWith("Couldn't remove the extra hours: Not found");
    expect(props.onDayChanged).not.toHaveBeenCalled();
  });

  it('day types that cannot be loaded leave only the way back', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    installFakeServer({ routes: { 'GET /day-profiles': fail(500, 'Something went wrong') } });
    setup({ dayInfo: dayInfo(NOW, { days: (d) => (d.day === '2030-01-10' ? { ...d, profile: OFF, override: true } : d) }), onDayChanged: vi.fn(), notify: vi.fn() });
    await user.click(within(header(10)).getByRole('button'));
    const menu = await screen.findByRole('menu');
    expect(await within(menu).findByText("Couldn't load the day types")).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Back to usual' })).toBeInTheDocument();
  });

  it('the day-type menu is opened, walked with the arrow keys and closed with Escape', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    installFakeServer({ routes: { 'GET /day-profiles': PROFILES } });
    setup({ dayInfo: dayInfo(NOW), onDayChanged: vi.fn(), notify: vi.fn() });
    const trigger = screen.getByRole('button', { name: 'Day type for Thursday 10 January: Usual' });
    trigger.focus();
    await user.keyboard('{Enter}');
    const menu = await screen.findByRole('menu', { name: 'Day type for Thursday 10 January' });
    const items = await within(menu).findAllByRole('menuitemradio');
    const names = items.map((i) => i.textContent);
    const focused = () => document.activeElement.textContent;
    expect(focused()).toBe('Usual');
    const from = names.indexOf('Usual');
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe(names[(from + 1) % names.length]);
    await user.keyboard('{ArrowUp}');
    expect(focused()).toBe('Usual');
    await user.keyboard('{End}');
    expect(focused()).toBe(names[names.length - 1]);
    await user.keyboard('{ArrowDown}');
    expect(focused()).toBe(names[0]); // round from the last to the first
    await user.keyboard('{ArrowUp}');
    expect(focused()).toBe(names[names.length - 1]);
    await user.keyboard('{Home}');
    expect(focused()).toBe(names[0]);
    await user.keyboard('a'); // any other key does nothing
    expect(focused()).toBe(names[0]);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('the menu is reachable by keyboard and names the day', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    installFakeServer({ routes: { 'GET /day-profiles': PROFILES } });
    setup({ dayInfo: dayInfo(NOW), onDayChanged: vi.fn(), notify: vi.fn() });
    const trigger = screen.getByRole('button', { name: 'Day type for Thursday 10 January: Usual' });
    trigger.focus();
    await user.keyboard('{Enter}');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const menu = await screen.findByRole('menu', { name: 'Day type for Thursday 10 January' });
    await within(menu).findByRole('menuitemradio', { name: 'Office day' });
    expect(within(menu).getByRole('menuitemradio', { name: 'Usual' })).toHaveFocus();
    await user.keyboard('{Tab}');
    expect(within(menu).getByRole('menuitemradio', { name: 'Office day' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(trigger).toHaveFocus();
    // A second menu replaces the first; opening the same one again closes it.
    await user.click(trigger);
    await user.click(screen.getByRole('button', { name: 'Day type for Friday 11 January: Usual' }));
    expect(screen.getAllByRole('menu')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Day type for Friday 11 January: Usual' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it("Monday's day type shows on a Wednesday", async () => {
    // The days the page loaded start today (Wednesday); Monday and Tuesday are read for the week shown.
    const info = dayInfo(NOW, { days: (d) => (d.day === '2030-01-07' ? { ...d, profile: OFFICE, override: true } : d) });
    const server = installFakeServer({ data: { day: info } });
    setup({ dayInfo: info });
    expect(await screen.findByText('Office day')).toBeInTheDocument();
    expect(header(7)).toHaveTextContent('Office day');
    expect(server.calls.filter((c) => c.path === '/day').map((c) => new URL(c.url).search)).toEqual(['?day=2030-01-07&count=7']);
  });

  it('moving to the week after next reads those days once and shows their day types', async () => {
    const info = dayInfo(NOW, { days: (d) => (d.day === '2030-01-22' ? { ...d, profile: OFF, override: true } : d) });
    const loaded = info.range('2030-01-07', 14);
    const server = installFakeServer({ data: { day: info } });
    setup({ dayInfo: loaded });
    const reads = () => server.calls.filter((c) => c.path === '/day').map((c) => new URL(c.url).search);
    fireEvent.click(screen.getByText('›'));
    expect(reads()).toEqual([]);
    fireEvent.click(screen.getByText('›'));
    expect(await screen.findByText('Day off')).toBeInTheDocument();
    expect(header(22)).toHaveTextContent('Day off');
    expect(reads()).toEqual(['?day=2030-01-21&count=7']);
    // Back and forth: nothing is read again.
    fireEvent.click(screen.getByText('‹'));
    fireEvent.click(screen.getByText('›'));
    expect(await screen.findByText('Day off')).toBeInTheDocument();
    expect(reads()).toEqual(['?day=2030-01-21&count=7']);
  });

  it('moving back reads nothing again', async () => {
    const info = dayInfo(NOW);
    const server = installFakeServer({ data: { day: info } });
    setup({ dayInfo: info.range('2030-01-07', 14) });
    fireEvent.click(screen.getByText('‹'));
    await screen.findAllByRole('button', { name: /^Day type for/ }).catch(() => []);
    fireEvent.click(screen.getByText('›'));
    fireEvent.click(screen.getByText('‹'));
    const reads = server.calls.filter((c) => c.path === '/day').map((c) => new URL(c.url).search);
    expect(reads).toEqual(['?day=2029-12-31&count=7']);
  });

  it('a failed read for a later week shows the week without day types', async () => {
    const server = installFakeServer({ routes: { 'GET /day': fail(500, 'Something went wrong') } });
    setup({ dayInfo: dayInfo(NOW).range('2030-01-07', 14) });
    fireEvent.click(screen.getByText('›'));
    fireEvent.click(screen.getByText('›'));
    await vi.waitFor(() => expect(server.calls.filter((c) => c.path === '/day')).toHaveLength(1));
    expect(shownDates()).toEqual([21, 22, 23, 24, 25, 26, 27]);
    expect(screen.queryAllByRole('button', { name: /^Day type for/ })).toEqual([]);
  });

  it('an older server is asked nothing more', () => {
    const server = installFakeServer();
    setup({ dayInfo: null });
    fireEvent.click(screen.getByText('›'));
    fireEvent.click(screen.getByText('›'));
    expect(server.calls).toEqual([]);
  });

  it('"Start my day" is offered only when asked for, and starts it', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    setup();
    expect(screen.queryByRole('button', { name: 'Start my day' })).toBeNull();
    cleanup();
    const props = setup({ dayInfo: dayInfo(NOW), onStartDay: vi.fn() });
    await user.click(screen.getByRole('button', { name: 'Start my day' }));
    expect(props.onStartDay).toHaveBeenCalled();
    cleanup();
    setup({ dayInfo: dayInfo(NOW), onStartDay: vi.fn(), starting: true });
    expect(screen.getByRole('button', { name: 'Starting…' })).toBeDisabled();
  });
});

describe('<Calendar> breaks, buffers and working hours (a server from P4 on)', () => {
  const times = (from, to) => `${fmtTime(from)} to ${fmtTime(to)}`;
  const shaped = (over = {}) => dayInfo(NOW, { shape: { on: true }, ...over });

  it('a break is shown as a break and cannot be opened', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const props = setup({ shape: [{ kind: 'recovery', start_ts: at(9, 11), end_ts: at(9, 11, 45), task_id: 't1' }], dayInfo: shaped() });
    const brk = screen.getByRole('img', { name: `Break, ${times(at(9, 11), at(9, 11, 45))}` });
    expect(brk).toHaveTextContent(`Break until ${fmtTime(at(9, 11, 45))}`);
    expect(brk.style.top).toBe(`${11 * 48}px`);
    await user.click(brk);
    expect(props.onEditTask).not.toHaveBeenCalled();
    expect(props.onCreateEvent).not.toHaveBeenCalled();
    // It takes no column: the block beside it keeps the whole width.
    expect(screen.getByTitle('Write report (1h)').style.width).toBe('calc(100% - 4px)');
  });

  it('a shortened break says so', () => {
    setup({ shape: [{ kind: 'recovery', start_ts: at(9, 11), end_ts: at(9, 11, 15), task_id: 't1', relaxed: true }], dayInfo: shaped() });
    expect(screen.getByRole('img', { name: `Shortened break, ${times(at(9, 11), at(9, 11, 15))}` })).toHaveTextContent('shortened');
  });

  it('travel before a meeting is shown next to it', () => {
    setup({
      events: [{ id: 'e1', title: 'Dentist', start_ts: at(9, 14), end_ts: at(9, 15), color: '#000', travel_before_minutes: 45, travel_after_minutes: 30 }],
      shape: [
        { kind: 'travel', start_ts: at(9, 13, 15), end_ts: at(9, 14), event_id: 'e1' },
        { kind: 'travel', start_ts: at(9, 15), end_ts: at(9, 15, 30), event_id: 'e1' },
        { kind: 'travel', start_ts: at(10, 8), end_ts: at(10, 9), task_id: 't2' },
      ],
    });
    const before = screen.getByRole('img', { name: `Travel for “Dentist”, ${times(at(9, 13, 15), at(9, 14))}` });
    expect(before.style.top).toBe(`${13.25 * 48}px`);
    expect(before.style.height).toBe(`${0.75 * 48}px`);
    expect(screen.getByRole('img', { name: `Travel for “Dentist”, ${times(at(9, 15), at(9, 15, 30))}` })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: `Travel for “Tax return”, ${times(at(10, 8), at(10, 9))}` })).toBeInTheDocument();
    expect(screen.getByTitle('Dentist · +45 min before · +30 min after')).toBeInTheDocument();
  });

  it('an event going by its place\'s way (12a) is shown with that way, said as last time', () => {
    const way = { before_minutes: 40, after_minutes: 30, from: 'place', label: 'Greenway Dental, 4 Mill Lane, Anytown', known: true };
    setup({
      events: [
        { id: 'e1', title: 'Dentist', start_ts: at(9, 14), end_ts: at(9, 15), color: '#000', travel_before_minutes: 0, travel_after_minutes: 0, way },
        { id: 'e2', title: 'Physio', start_ts: at(9, 16), end_ts: at(9, 17), color: '#000', travel_before_minutes: 20, travel_after_minutes: 0, way: { ...way, before_minutes: 20, after_minutes: 0, from: 'own' } },
      ],
    });
    expect(screen.getByTitle('Dentist · +40 min before · +30 min after (as last time)')).toBeInTheDocument();
    expect(screen.getByTitle('Physio · +20 min before')).toBeInTheDocument();
  });

  it('a switching gap is a thin band named only on hover', () => {
    setup({ shape: [{ kind: 'transition', start_ts: at(9, 11), end_ts: at(9, 11, 15), task_id: 't2' }], dayInfo: shaped() });
    const band = screen.getByRole('img', { name: `Switching, ${times(at(9, 11), at(9, 11, 15))}` });
    expect(band).toHaveTextContent('');
    expect(band).toHaveAttribute('title', `Switching, ${times(at(9, 11), at(9, 11, 15))}`);
  });

  it('a kind of row this UI does not know is not drawn', () => {
    setup({ shape: [{ kind: 'lunch', start_ts: at(9, 12), end_ts: at(9, 13) }] });
    expect(document.querySelectorAll('.shape-item')).toHaveLength(0);
  });

  it('a break crossing midnight is drawn in both days', () => {
    setup({ shape: [{ kind: 'recovery', start_ts: at(9, 23, 30), end_ts: at(10, 0, 15), task_id: 't1' }] });
    const parts = screen.getAllByRole('img', { name: /^Break,/ });
    expect(parts).toHaveLength(2);
    expect(parts[0].style.top).toBe(`${23.5 * 48}px`);
    expect(parts[1].style.top).toBe('0px');
  });

  it('work hours, a discretionary window and the night are tinted on a server that describes its days', () => {
    const day = (d) => ({
      ...d,
      windows: [...d.windows, { start_ts: d.windows[0].end_ts, end_ts: d.windows[0].end_ts + 2 * H, area: 'work', discretionary: true },
        { start_ts: d.windows[0].end_ts + 2 * H, end_ts: d.windows[0].end_ts + 4 * H, area: 'personal', discretionary: false }],
      // As the server clips it to the day (04:00 to 04:00): the end of last night, the start of tonight.
      busy: [{ start_ts: d.from, end_ts: d.from + 3.5 * H, type: 'sleep' }, { start_ts: d.from + 19.5 * H, end_ts: d.to, type: 'sleep' }],
    });
    setup({ dayInfo: shaped({ days: day }) });
    const col = document.querySelectorAll('.cal-col')[2]; // Wednesday 9
    expect(col.querySelectorAll('.avail.work')).toHaveLength(1);
    expect(col.querySelector('.avail.work').style.top).toBe(`${9 * 48}px`);
    expect(col.querySelectorAll('.avail.discretionary')).toHaveLength(1);
    expect(col.querySelectorAll('.avail.sleep')).toHaveLength(2); // the night before ends, this one begins
    expect(col.querySelectorAll('.avail.personal')).toHaveLength(0); // free personal time is just the background
    expect(document.querySelectorAll('.cal-col')[0].querySelectorAll('.avail')).toHaveLength(0); // a day it does not describe
  });

  it('with day shape off nothing is tinted and nothing is joined', () => {
    setup({
      dayInfo: dayInfo(NOW),
      blocks: [{ id: 'a', task_id: 't1', start_ts: at(9, 9), end_ts: at(9, 10) }, { id: 'b', task_id: 't2', start_ts: at(9, 10), end_ts: at(9, 11) }],
    });
    expect(document.querySelectorAll('.avail')).toHaveLength(0);
    expect(document.querySelectorAll('.joined')).toHaveLength(0);
  });

  it('three blocks of one session are drawn joined and each still opens its task', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const props = setup({
      dayInfo: shaped(),
      blocks: [
        { id: 'a', task_id: 't1', start_ts: at(9, 9), end_ts: at(9, 10) },
        { id: 'b', task_id: 't2', start_ts: at(9, 10), end_ts: at(9, 10, 30) },
        { id: 'c', task_id: 't1', start_ts: at(9, 10, 40), end_ts: at(9, 11, 30) },
        { id: 'd', task_id: 't2', start_ts: at(9, 13), end_ts: at(9, 14) },
      ],
    });
    const items = [...document.querySelectorAll('.cal-item.block')];
    expect(items.map((el) => [...el.classList].filter((c) => c.startsWith('joined')).join(' '))).toEqual([
      'joined joined-first', 'joined', 'joined joined-last', '',
    ]);
    for (const el of items.slice(0, 3)) await user.click(within(el).getByRole('button', { name: /Write report|Tax return/ }));
    expect(props.onEditTask.mock.calls.map(([t]) => t.id)).toEqual(['t1', 't2', 't1']);
  });

  it('without a shape the calendar is unchanged', () => {
    setup({ dayInfo: null });
    expect(document.querySelectorAll('.shape-item, .avail, .joined')).toHaveLength(0);
    expect(screen.getByTitle('Standup')).toBeInTheDocument();
  });
});

describe('<Calendar> blocks that may still move (a server from P5 on)', () => {
  const blocks = [
    { id: 'b1', task_id: 't1', start_ts: at(9, 9), end_ts: at(9, 10), locked: 0 }, // within the next two hours
    { id: 'b2', task_id: 't1', start_ts: at(9, 13), end_ts: at(9, 14), locked: 0 }, // later: may still move
    { id: 'b3', task_id: 't1', start_ts: at(9, 15), end_ts: at(9, 16), locked: 1 }, // pinned
    { id: 'b4', task_id: 't3', start_ts: at(9, 17), end_ts: at(9, 18), locked: 0 }, // a hard date
  ];
  const taskMap = { ...tasks, t3: { id: 't3', title: 'Filing', duration_minutes: 60, project_id: null, deadline_ts: at(10, 12), deadline_kind: 'hard' } };

  it('past the next two hours, a block not pinned and without a hard date is drawn lighter and says it may still move', async () => {
    const props = setup({ blocks, taskMap, firmUntil: NOW + 2 * H });
    const items = [...document.querySelectorAll('.cal-item.block')];
    expect(items.map((el) => el.classList.contains('tentative'))).toEqual([false, true, false, false]);
    expect(items[1]).toHaveAttribute('title', 'Write report (1h) — may still move');
    fireEvent.click(within(items[1]).getByRole('button', { name: 'Write report' }));
    expect(props.onEditTask).toHaveBeenCalledWith(taskMap.t1, blocks[1]);
  });

  it('without Today (an older server) nothing is said to move', () => {
    setup({ blocks, taskMap });
    expect(document.querySelectorAll('.cal-item.block.tentative')).toHaveLength(0);
  });

  it('the block of a running session is marked, says until when, and is not tentative (6b)', () => {
    const session = { id: 's1', task_id: 't1', state: 'running', until: at(9, 14) };
    setup({ blocks, taskMap, firmUntil: NOW + 2 * H, session });
    const items = [...document.querySelectorAll('.cal-item.block')];
    expect(items.map((el) => el.classList.contains('running'))).toEqual([false, true, false, false]);
    expect(items[1].classList.contains('tentative')).toBe(false);
    expect(items[1]).toHaveAttribute('title', `Write report (1h) — running until ${fmtTime(at(9, 14))}`);
  });

  it('a session that holds no time (interrupted) marks nothing', () => {
    setup({ blocks, taskMap, firmUntil: NOW + 2 * H, session: { id: 's1', task_id: 't1', state: 'paused', until: null } });
    expect(document.querySelectorAll('.cal-item.block.running')).toHaveLength(0);
  });
});

describe('<Calendar> a day weeks ahead gets its type from the calendar (R-11-02)', () => {
  const OFF = { id: 'day_off', name: 'Day off', kind: 'day_off' };
  const PROFILES = { profiles: [{ id: 'usual', name: 'Usual', kind: 'usual' }, OFF], weekdays: {}, overrides: {} };

  it('moving three weeks ahead and choosing "Day off" for a day there asks the server for that date and shows it', async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const data = sampleData(NOW);
    // The server's days: a day set off is off from then on, in every reading of it.
    const off = new Set();
    data.day = dayInfo(NOW, { days: (d) => (off.has(d.day) ? { ...d, profile: OFF, override: true } : d) });
    const server = installFakeServer({ data, routes: {
      'GET /day-profiles': PROFILES,
      'PUT /day/2030-01-31/profile': () => {
        off.add('2030-01-31');
        return { day: data.day.range('2030-01-31', 1).days[0], schedule: data.schedule };
      },
    } });
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    for (let i = 0; i < 3; i += 1) await user.click(screen.getByRole('button', { name: 'Later' }));
    // The week of Monday 28 January is read once, and its days have their menu.
    await waitFor(() => expect(server.calls.some((c) => c.path === '/day' && c.url.includes('day=2030-01-28'))).toBe(true));
    await user.click(await screen.findByRole('button', { name: 'Day type for Thursday 31 January: Usual' }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'Day off' }));
    expect(server.calls.filter((c) => c.method === 'PUT')).toEqual([expect.objectContaining({ path: '/day/2030-01-31/profile', body: { day_profile_id: 'day_off' } })]);
    expect(await screen.findByRole('button', { name: 'Day type for Thursday 31 January: Day off' })).toBeInTheDocument();
  });
});
