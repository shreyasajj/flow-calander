import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Today from '../../src/components/Today.jsx';
import { todayInfo } from '../fakeServer.js';
import { MIN, fmtTime } from '../../src/utils.js';

const H = 60 * MIN;
afterEach(() => vi.useRealTimers());

describe('<Today>', () => {
  it('answers what now and why, in plain words, with at most two alternatives and one primary action', async () => {
    const now = Date.now();
    const onOpenTask = vi.fn();
    const onStartDay = vi.fn();
    const alternatives = ['A', 'B', 'C'].map((t, i) => ({ kind: 'task', task_id: `a${i}`, title: t, until: now + H, minutes: i ? 30 : 0, reason: [] }));
    const today = todayInfo(now);
    render(<Today today={{ ...today, next_action: { ...today.next_action, alternatives } }} onOpenTask={onOpenTask} onStartDay={onStartDay} />);
    expect(screen.getByRole('heading', { name: 'Today' })).toBeInTheDocument();
    expect(screen.getByText(`Write report, until ${fmtTime(now + H)}`)).toBeInTheDocument();
    expect(screen.getByText(/^It is planned now, until .*; it must be done by/)).toBeInTheDocument();
    expect(screen.getByText(`Working hours until ${fmtTime(now + 2 * H)}`)).toBeInTheDocument();
    expect(screen.getByText(`Dentist ${fmtTime(now + 3 * H)} · leave by ${fmtTime(now + 2.5 * H)}`)).toBeInTheDocument();
    expect(screen.getByText('2 h 15 min open, 1 h planned for things that can move.')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['or: A', 'or: B · 30 min']);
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
    expect(screen.getByText('Free for the rest of the day')).toBeInTheDocument();
  });

  it('a short deadline is a caution; an estimate says what Flow is missing behind a fold', () => {
    const now = Date.now();
    const base = todayInfo(now);
    const today = { ...base, status: 'estimated', unknowns: [{ type: 'inbox_open', count: 2 }, { type: 'a_newer_unknown' }], freedom: { ...base.freedom, caution: [{ task_id: 't9', title: 'Tax', short_minutes: 30, deadline_ts: now + H }] } };
    const { rerender } = render(<Today today={today} onOpenTask={() => {}} />);
    expect(screen.getByText(`⚠ “Tax” is 30 min short for ${fmtTime(now + H)}.`)).toBeInTheDocument();
    expect(screen.getByText('Estimate')).toBeInTheDocument();
    expect(screen.getByText('Flow is missing something: 2 items in the inbox are still open.')).toBeInTheDocument();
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
