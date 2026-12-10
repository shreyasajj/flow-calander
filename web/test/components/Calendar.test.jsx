import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Calendar from '../../src/components/Calendar.jsx';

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
    await user.click(screen.getByTitle('Write report (1h)'));
    expect(props.onEditTask).toHaveBeenCalledWith(tasks.t1);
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
    await user.click(screen.getByRole('button', { name: '›' }));
    expect(shownDates()).toEqual([14, 15, 16, 17, 18, 19, 20]);
    expect(screen.queryByTitle('Write report (1h)')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '‹' }));
    await user.click(screen.getByRole('button', { name: '‹' }));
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
    await user.click(screen.getByRole('button', { name: '›' }));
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
    await user.click(screen.getByRole('button', { name: '›' }));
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
