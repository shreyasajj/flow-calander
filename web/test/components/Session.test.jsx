// The focus session on Today (a server from 6b on): one line that counts up by this device's clock,
// three buttons, what is behind More, a refused extension, and a session changed elsewhere.
// Dates are local and the clock is fixed, so these pass at any hour and in any zone.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, act, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Session, { noteWordsFor } from '../../src/components/Session.jsx';
import UndoBar from '../../src/components/UndoBar.jsx';
import { installFakeServer, fail, offline } from '../fakeServer.js';
import { MIN, fmtTime } from '../../src/utils.js';

const T = new Date(2030, 0, 7, 14, 0).getTime(); // Monday 14:00, local
const at = (h, m = 0) => new Date(2030, 0, 7, h, m).getTime();
const session = (over = {}) => ({
  id: 's1', task_id: 't1', title: 'Write report', state: 'running', pause_kind: null, ended_how: null, started_at: at(13), planned_end: at(16),
  until: at(16), paused_at: null, ended_at: null, active_minutes: 60, extended_minutes: 0, continued_minutes: 0, planned: true, step_minutes: 30, held: true, rest_until: null, ...over,
});
const NOT_KEPT_WORDS = 'Flow could not reach the server. The note was not kept; the words are here to send.';
const journal = (summary, undoable = true) => ({ id: `j-${summary}`, summary, undoable });
const conflict = (code) => () => new Response(JSON.stringify({ error: 'changed', code }), { status: 409, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  vi.useFakeTimers({ now: T, shouldAdvanceTime: true });
  localStorage.clear();
});
afterEach(() => vi.useRealTimers());

/** Session with its props; `now` follows the fake clock as Today's minute does, re-rendered by `tick`. */
function show(props = {}) {
  const onChanged = vi.fn();
  const view = (over = {}) => <><Session session={session()} ended={null} now={Date.now()} asOf={T} onChanged={onChanged} {...props} {...over} /><UndoBar onUndone={() => {}} /></>;
  const r = render(view());
  return { onChanged, rerender: (over) => r.rerender(view(over)) };
}

describe('<Session>', () => {
  it('the running session counts up by the local clock and stops counting when paused', () => {
    const { rerender } = show();
    expect(screen.getByText(`Write report · 1 h · until ${fmtTime(at(16))}`)).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(12 * MIN); });
    rerender({ now: Date.now() });
    expect(screen.getByText(`Write report · 1 h 12 min · until ${fmtTime(at(16))}`)).toBeInTheDocument();
    rerender({ now: Date.now(), session: session({ state: 'paused', pause_kind: 'pause', paused_at: at(14, 12), active_minutes: 72 }), asOf: at(14, 12) });
    act(() => { vi.advanceTimersByTime(10 * MIN); });
    rerender({ now: Date.now(), session: session({ state: 'paused', pause_kind: 'pause', paused_at: at(14, 12), active_minutes: 72 }), asOf: at(14, 12) });
    expect(screen.getByText(`Write report · paused since ${fmtTime(at(14, 12))} · held until ${fmtTime(at(16))}`)).toBeInTheDocument();
  });

  it('three buttons while it runs; Stop for now and Discard are behind More', async () => {
    const server = installFakeServer({ routes: {
      'POST /focus/stop': { session: null, ended: session({ state: 'ended', ended_how: 'stopped' }), schedule: { blocks: [] }, journal: journal('Stopped “Write report” after 1 h', false) },
      'POST /focus/abandon': { session: null, ended: session({ state: 'ended', ended_how: 'abandoned' }), schedule: { blocks: [] }, journal: journal('Discarded', false) },
    } });
    const { onChanged } = show();
    expect(['Done', '+30 min', 'Pause'].every((name) => screen.getByRole('button', { name }))).toBe(true);
    expect(screen.getByRole('button', { name: 'Done' })).toHaveClass('primary');
    expect(screen.getByText('More').closest('details')).not.toHaveAttribute('open');
    expect(screen.getByRole('button', { name: 'Stop for now', hidden: true }).closest('details')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /interrupted/i, hidden: true })).toBeNull();
    await userEvent.click(screen.getByText('More'));
    await userEvent.click(screen.getByRole('button', { name: 'Stop for now' }));
    expect(server.calls.at(-1)).toMatchObject({ path: '/focus/stop', body: { session_id: 's1' } });
    expect(onChanged).toHaveBeenCalledOnce();
    // A record of time worked: no undo line.
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    // Discard is two steps: the second names the minutes it takes back, and Keep it asks nothing.
    const calls = server.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Discard this session' }));
    expect(server.calls.length).toBe(calls);
    await userEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.queryByRole('button', { name: 'Discard 1 h?' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Discard this session' }));
    expect(server.calls.length).toBe(calls);
    await userEvent.click(screen.getByRole('button', { name: 'Discard 1 h?' }));
    expect(server.calls.at(-1)).toMatchObject({ path: '/focus/abandon', body: { session_id: 's1' } });
  });

  it('the second step of Discard names the minutes as they are now, and says when none are counted yet', async () => {
    const { rerender } = show();
    act(() => { vi.advanceTimersByTime(20 * MIN); });
    rerender({ now: Date.now() });
    await userEvent.click(screen.getByText('More'));
    await userEvent.click(screen.getByRole('button', { name: 'Discard this session' }));
    expect(screen.getByRole('button', { name: 'Discard 1 h 20 min?' })).toBeInTheDocument();
    rerender({ session: session({ active_minutes: 0 }), asOf: Date.now(), now: Date.now() });
    expect(screen.getByRole('button', { name: 'Discard it? Nothing is counted yet' })).toBeInTheDocument();
  });

  it('Done finishes the task and offers Undo', async () => {
    const server = installFakeServer({ routes: {
      'POST /focus/complete': { session: null, ended: session({ state: 'ended', ended_how: 'done' }), task: { id: 't1', status: 'done' }, schedule: { blocks: [] }, journal: journal('Marked “Write report” done after 1 h') },
    } });
    const { onChanged } = show();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(server.calls.at(-1)).toMatchObject({ method: 'POST', path: '/focus/complete', body: { session_id: 's1' } });
    expect(onChanged.mock.calls[0][0].task.status).toBe('done');
    expect(screen.getByText(/Marked “Write report” done after 1 h/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
  });

  it('+30 min granted moves until, sends the until it saw, and offers Undo', async () => {
    const server = installFakeServer({ routes: {
      'POST /focus/extend': { ok: true, granted_minutes: 30, verdict: 'yes', forced: false, session: session({ until: at(16, 30) }), schedule: { blocks: [] }, moved: [], late: [], journal: journal('“Write report” until 4:30 PM') },
    } });
    const { onChanged, rerender } = show();
    await userEvent.click(screen.getByRole('button', { name: '+30 min' }));
    expect(server.calls.at(-1)).toMatchObject({ path: '/focus/extend', body: { session_id: 's1', until: at(16), minutes: 30 } });
    expect(onChanged).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    rerender({ session: session({ until: at(16, 30) }) });
    expect(screen.getByText(`Write report · 1 h · until ${fmtTime(at(16, 30))}`)).toBeInTheDocument();
  });

  it('a refusal says why, offers what fits, and Extend anyway only when a hard date is what it costs', async () => {
    const late = [{ task_id: 't2', title: 'Tax return', deadline_ts: at(18), deadline_kind: 'hard', short_minutes: 30 }];
    let reply = { ok: false, code: 'not_feasible', verdict: 'no', stop: null, late, largest: { minutes: 15 }, session: session(), journal: journal('Not extended', false) };
    const server = installFakeServer({ routes: { 'POST /focus/extend': (req) => (req.body.force || req.body.minutes === 15 ? { ok: true, granted_minutes: req.body.minutes, verdict: 'no', forced: Boolean(req.body.force), session: session(), schedule: { blocks: [] }, late, journal: journal('anyway') } : reply) } });
    const { onChanged, rerender } = show();
    await userEvent.click(screen.getByRole('button', { name: '+30 min' }));
    expect(screen.getByText(`Not now: “Tax return” would miss ${fmtTime(at(18))} by 30 min.`)).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
    const anyway = screen.getByRole('button', { name: 'Extend anyway' });
    expect(anyway).toHaveClass('link-btn'); // a quiet second step, never the button of the view
    await userEvent.click(screen.getByRole('button', { name: '+15 min' }));
    expect(server.calls.at(-1).body).toEqual({ session_id: 's1', until: at(16), minutes: 15 });
    expect(screen.queryByText(/Not now/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '+30 min' }));
    await userEvent.click(screen.getByRole('button', { name: 'Extend anyway' }));
    expect(server.calls.at(-1).body).toEqual({ session_id: 's1', until: at(16), minutes: 30, force: true });
    // Refused by something fixed (an appointment): no "anyway", and nothing fits.
    reply = { ...reply, stop: { at: at(16), kind: 'event', title: 'Dentist' }, late: [], largest: null };
    await userEvent.click(screen.getByRole('button', { name: '+30 min' }));
    expect(screen.getByText(`Not now: “Dentist” needs you from ${fmtTime(at(16))}.`)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Extend anyway' })).toBeNull();
    expect(screen.queryByRole('button', { name: '+15 min' })).toBeNull();
    // Once the session has another until, the refusal is old and goes.
    rerender({ session: session({ until: at(16, 15) }) });
    expect(screen.queryByText(/Not now/)).toBeNull();
  });

  it('paused offers Resume and Done', async () => {
    const server = installFakeServer({ routes: { 'POST /focus/resume': { session: session(), ended: null, schedule: { blocks: [] }, journal: journal('Back to', false) } } });
    show({ session: session({ state: 'paused', pause_kind: 'interruption', paused_at: at(13, 30), held: false, until: null }) });
    expect(screen.getByText(`Write report · paused since ${fmtTime(at(13, 30))}`)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
    expect(screen.queryByRole('button', { name: /min$/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Resume' })).toHaveClass('primary');
    expect(screen.getByRole('button', { name: 'Done' })).not.toHaveClass('primary');
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(server.calls.at(-1)).toMatchObject({ path: '/focus/resume', body: { session_id: 's1' } });
  });

  it('Pause is asked with the session it names', async () => {
    const server = installFakeServer({ routes: { 'POST /focus/pause': { session: session({ state: 'paused' }), ended: null, schedule: { blocks: [] }, journal: journal('Paused', false) } } });
    const { onChanged } = show();
    await userEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(server.calls.at(-1)).toMatchObject({ path: '/focus/pause', body: { session_id: 's1' } });
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('a session ended by time offers I kept working, and OK hides it on this device', async () => {
    const ended = session({ state: 'ended', ended_how: 'lapsed', ended_at: at(13, 50), until: at(13, 50) });
    const server = installFakeServer({ routes: { 'POST /focus/start': { session: session(), already_running: false, schedule: { blocks: [] }, journal: journal('Started') } } });
    const { onChanged, rerender } = show({ session: null, ended });
    expect(screen.getByText(`“Write report” ended at ${fmtTime(at(13, 50))}.`)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'I kept working' }));
    expect(server.calls.at(-1)).toMatchObject({ path: '/focus/start', body: { task_id: 't1', since: 's1' } });
    expect(onChanged).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(screen.queryByText(/ended at/)).toBeNull();
    rerender({ session: null, ended });
    expect(screen.queryByText(/ended at/)).toBeNull();
    // Nothing ended: nothing shown.
    rerender({ session: null, ended: null });
    expect(screen.queryByText(/ended/)).toBeNull();
  });

  it('a session changed elsewhere is read again and says so; offline or refused, it says that', async () => {
    const routes = { 'POST /focus/pause': conflict('not_current'), 'POST /focus/complete': conflict('no_session'), 'POST /focus/extend': conflict('not_current') };
    installFakeServer({ routes });
    const { onChanged } = show();
    await userEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(screen.getByText('That session had already changed.')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledWith(null);
    await userEvent.click(screen.getByRole('button', { name: '+30 min' }));
    expect(onChanged).toHaveBeenCalledTimes(2);
    installFakeServer({ routes: { 'POST /focus/complete': offline() } });
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
    installFakeServer({ routes: { 'POST /focus/complete': fail(500, 'Disk full') } });
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getByText('Disk full')).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it('a state or an ending this UI does not know shows the title and no buttons; offline there are no buttons', () => {
    const { rerender } = show({ session: session({ state: 'hovering' }) });
    expect(screen.getByText('Write report')).toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    rerender({ session: session(), readOnly: true });
    expect(screen.getByText(/Write report · 1 h/)).toBeInTheDocument();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    rerender({ session: null, ended: session({ state: 'ended', ended_how: 'lapsed', ended_at: at(13) }), readOnly: true });
    expect(screen.queryByText(/ended/)).toBeNull();
    rerender({ session: null, ended: session({ state: 'ended', ended_how: 'melted', ended_at: at(13) }) });
    expect(screen.getByText('“Write report” ended.')).toBeInTheDocument();
  });
});

describe('<Session> where it was left (a server from 8a on, can.projects)', () => {
  const resume = { checkpoint_id: 'c1', at: at(11), text: 'Wrote the intro.\nNext time I need to send it.', next: 'Next time I need to send it', said: '…' };
  const stopped = session({ state: 'ended', ended_how: 'stopped', ended_at: at(14) });
  const stopReply = { session: null, ended: stopped, schedule: { blocks: [] }, journal: journal('Stopped “Write report” after 1 h', false) };
  const field = () => screen.queryByLabelText(/^Where did you leave .*\? \(optional\)$/);

  it('a running session shows where it was left, folded, opening to the whole note', async () => {
    show({ session: session({ resume }), canProjects: true });
    const line = screen.getByText(`Last time, ${fmtTime(at(11))}: Next time I need to send it`);
    expect(line.closest('details')).not.toHaveAttribute('open');
    await userEvent.click(line);
    expect(line.closest('details')).toHaveAttribute('open');
    expect(screen.getByText(/^Wrote the intro\./)).toBeInTheDocument();
  });

  it('after Stop the field is offered, Keep posts it with the session\'s id, and it is gone', async () => {
    const server = installFakeServer({ routes: {
      'POST /focus/stop': stopReply,
      'POST /checkpoints': (req) => ({ id: 'c2', ...req.body, journal: journal('Note kept for ‘Launch’') }),
    } });
    const { onChanged, rerender } = show({ canProjects: true });
    await userEvent.click(screen.getByText('More'));
    await userEvent.click(screen.getByRole('button', { name: 'Stop for now' }));
    rerender({ session: null, ended: null, now: Date.now() });
    expect(field()).toBeInTheDocument();
    await userEvent.type(field(), 'Next time I need to send it.');
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(await screen.findByText(/Note kept for ‘Launch’/)).toBeInTheDocument();
    expect(field()).toBeNull();
    expect(server.calls.filter((c) => c.path === '/checkpoints').map((c) => c.body)).toEqual([{ id: expect.stringMatching(/^[0-9a-f]{32}$/), text: 'Next time I need to send it.', session_id: 's1', task_id: 't1', source: 'typed' }]);
    expect(onChanged).toHaveBeenLastCalledWith(null);
    rerender({ session: null, ended: null, now: Date.now() });
    expect(field()).toBeNull();
  });

  it('after Done, and after a session the clock ended, the field is offered too', async () => {
    installFakeServer({ routes: { 'POST /focus/complete': { ...stopReply, ended: { ...stopped, ended_how: 'completed' } } } });
    const { rerender } = show({ canProjects: true });
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    rerender({ session: null, ended: null, now: Date.now() });
    expect(field()).toBeInTheDocument();
    sessionStorage.clear();
    const lapsed = session({ id: 's2', state: 'ended', ended_how: 'lapsed', ended_at: at(13, 50), noted: false });
    rerender({ session: null, ended: lapsed, now: Date.now() });
    expect(screen.getByText(`“Write report” ended at ${fmtTime(at(13, 50))}.`)).toBeInTheDocument();
    expect(field()).toBeInTheDocument();
    // OK on what ended hides the field with it.
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(field()).toBeNull();
  });

  it('it is not offered once noted, after thirty minutes, or when dismissed', async () => {
    const { rerender } = show({ canProjects: true, session: null, ended: session({ id: 's2', state: 'ended', ended_how: 'lapsed', ended_at: at(13, 50), noted: true }) });
    expect(field()).toBeNull();
    rerender({ session: null, ended: session({ id: 's3', state: 'ended', ended_how: 'lapsed', ended_at: at(13, 29), noted: false }) });
    expect(field()).toBeNull();
    rerender({ session: null, ended: session({ id: 's4', state: 'ended', ended_how: 'lapsed', ended_at: at(13, 55), noted: false }) });
    expect(field()).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(field()).toBeNull();
    // Dismissed for that session on this device, also after the page is drawn again.
    rerender({ session: null, ended: session({ id: 's4', state: 'ended', ended_how: 'lapsed', ended_at: at(13, 55), noted: false }) });
    expect(field()).toBeNull();
    act(() => { vi.advanceTimersByTime(0); });
    rerender({ session: null, ended: session({ id: 's5', state: 'ended', ended_how: 'lapsed', ended_at: at(13, 55), noted: false }), readOnly: true });
    expect(field()).toBeNull();
    // What this device kept is unreadable: nothing is offered, nothing breaks.
    sessionStorage.setItem('flow_session_stopped', '{not json');
    rerender({ session: null, ended: null, readOnly: false });
    expect(field()).toBeNull();
  });

  it('a failed save keeps the words in the field and says so', async () => {
    let reply = fail(400, 'Invalid text');
    installFakeServer({ routes: { 'POST /checkpoints': (req) => reply(req) } });
    show({ canProjects: true, session: null, ended: session({ id: 's2', state: 'ended', ended_how: 'lapsed', ended_at: at(13, 50), noted: false }) });
    await userEvent.type(field(), 'Halfway through.');
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(await screen.findByText("Couldn't keep the note: Invalid text")).toBeInTheDocument();
    expect(field()).toHaveValue('Halfway through.');
    reply = offline();
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(await screen.findByText('Flow could not reach the server. The note was not kept; the words are here to send.')).toBeInTheDocument();
    expect(field()).toHaveValue('Halfway through.');
  });

  it('typed words stay: offline (Keep waits, and says why), past the thirty minutes, after OK, and in a page drawn again (review M2)', async () => {
    const server = installFakeServer({ routes: { 'POST /checkpoints': (req) => ({ id: 'c2', ...req.body, journal: journal('Note kept') }) } });
    const lapsed = session({ id: 's2', state: 'ended', ended_how: 'lapsed', ended_at: at(13, 50), noted: false });
    const { rerender } = show({ canProjects: true, session: null, ended: lapsed });
    await userEvent.type(field(), 'Halfway through the intro.');
    rerender({ session: null, ended: lapsed, readOnly: true });
    expect(field()).toHaveValue('Halfway through the intro.');
    expect(screen.getByRole('button', { name: 'Keep' })).toBeDisabled();
    expect(screen.getByText('Offline: Keep comes back with the server. The words stay here.')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(40 * MIN); });
    rerender({ session: null, ended: lapsed, readOnly: false, now: Date.now() });
    expect(field()).toHaveValue('Halfway through the intro.');
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(field()).toHaveValue('Halfway through the intro.');
    cleanup();
    show({ canProjects: true, session: null, ended: null, now: Date.now() });
    expect(field()).toHaveValue('Halfway through the intro.');
    expect(field().labels[0]).toHaveTextContent('Where did you leave “Write report”? (optional)');
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    await screen.findByText(/Note kept/);
    expect(server.calls.filter((c) => c.path === '/checkpoints').map((c) => c.body)).toEqual([{ id: expect.stringMatching(/^[0-9a-f]{32}$/), text: 'Halfway through the intro.', session_id: 's2', task_id: 't1', source: 'typed' }]);
    // Kept: the words are gone with the field.
    cleanup();
    show({ canProjects: true, session: null, ended: null, now: Date.now() });
    expect(field()).toBeNull();
  });

  it('words cleared, or the field closed with ×, leave nothing behind', async () => {
    const lapsed = session({ id: 's2', state: 'ended', ended_how: 'lapsed', ended_at: at(13, 50), noted: false });
    const { rerender } = show({ canProjects: true, session: null, ended: lapsed });
    await userEvent.type(field(), 'ab');
    await userEvent.clear(field());
    act(() => { vi.advanceTimersByTime(40 * MIN); });
    rerender({ session: null, ended: lapsed, now: Date.now() });
    expect(field()).toBeNull();
    cleanup();
    const later = session({ id: 's3', state: 'ended', ended_how: 'lapsed', ended_at: Date.now() - MIN, noted: false });
    show({ canProjects: true, session: null, ended: later });
    await userEvent.type(field(), 'Maybe.');
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    cleanup();
    show({ canProjects: true, session: null, ended: null });
    expect(field()).toBeNull();
  });

  it('what ended is the only subject: the session stopped earlier is not offered in its place, and none is once a session starts (review M7)', async () => {
    installFakeServer({ routes: { 'POST /focus/stop': stopReply } });
    const { rerender } = show({ canProjects: true });
    await userEvent.click(screen.getByText('More'));
    await userEvent.click(screen.getByRole('button', { name: 'Stop for now' }));
    // A later session of another task ended and was noted: nothing is offered, not the stopped one.
    const other = session({ id: 's7', task_id: 't7', title: 'Plan the trip', state: 'ended', ended_how: 'lapsed', ended_at: Date.now() - MIN, noted: true });
    rerender({ session: null, ended: other, now: Date.now() });
    expect(field()).toBeNull();
    rerender({ session: null, ended: { ...other, noted: false }, now: Date.now() });
    expect(field().labels[0]).toHaveTextContent('Where did you leave “Plan the trip”? (optional)');
    // A session starts: the one stopped before is no longer offered when it ends.
    rerender({ session: session({ id: 's8' }), ended: null, now: Date.now() });
    expect(field()).toBeNull();
    rerender({ session: null, ended: null, now: Date.now() });
    expect(field()).toBeNull();
  });

  it('the phone\'s words that could not be sent wait under the open session, named, and are kept on it (review M3)', async () => {
    const server = installFakeServer({ routes: { 'POST /checkpoints': (req) => ({ id: 'c2', ...req.body, journal: journal('Note kept') }) } });
    noteWordsFor('s1', 'Stuck on the parser.');
    noteWordsFor('s1', 'Try the other grammar.');
    noteWordsFor(undefined, 'nothing');
    noteWordsFor('s1', '');
    show({ canProjects: true, session: session({ state: 'paused', paused_at: at(13, 40) }) });
    expect(field()).toHaveValue('Stuck on the parser.\nTry the other grammar.');
    expect(field().labels[0]).toHaveTextContent('Where did you leave “Write report”? (optional)');
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    await screen.findByText(/Note kept/);
    expect(server.calls.filter((c) => c.path === '/checkpoints').map((c) => c.body)).toEqual([{ id: expect.stringMatching(/^[0-9a-f]{32}$/), text: 'Stuck on the parser.\nTry the other grammar.', session_id: 's1', task_id: 't1', source: 'typed' }]);
    expect(field()).toBeNull();
    // Words for another session than the one open wait under it too, as they came.
    noteWordsFor('s0', 'Left at page 3.');
    cleanup();
    show({ canProjects: true, readOnly: true });
    expect(field()).toHaveValue('Left at page 3.');
    expect(field().labels[0]).toHaveTextContent('Where did you leave it? (optional)');
  });

  it('a reply lost on the way: Keep again sends the same id, also from a page drawn again; other words, another id (review M9)', async () => {
    let reply = offline();
    const server = installFakeServer({ routes: { 'POST /checkpoints': (req) => reply(req) } });
    const lapsed = session({ id: 's2', state: 'ended', ended_how: 'lapsed', ended_at: at(13, 50), noted: false });
    show({ canProjects: true, session: null, ended: lapsed });
    await userEvent.type(field(), 'Halfway.');
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    await screen.findByText(NOT_KEPT_WORDS);
    cleanup();
    show({ canProjects: true, session: null, ended: lapsed });
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    await userEvent.type(field(), ' Then lunch.');
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    const ids = server.calls.filter((c) => c.path === '/checkpoints').map((c) => c.body.id);
    expect(ids).toHaveLength(3);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    reply = (req) => ({ id: req.body.id, ...req.body, journal: null, repeated: true });
    await userEvent.click(screen.getByRole('button', { name: 'Keep' }));
    await waitFor(() => expect(field()).toBeNull());
    expect(server.calls.filter((c) => c.path === '/checkpoints').at(-1).body.id).toBe(ids[2]);
  });

  it('an older server: no line, no field; asked to, the field takes the focus', async () => {
    installFakeServer({ routes: { 'POST /focus/stop': stopReply } });
    const { rerender } = show({ session: session({ resume }) });
    expect(screen.queryByText(/^Last time/)).toBeNull();
    await userEvent.click(screen.getByText('More'));
    await userEvent.click(screen.getByRole('button', { name: 'Stop for now' }));
    rerender({ session: null, ended: null, now: Date.now() });
    expect(field()).toBeNull();
    rerender({ session: null, ended: null, now: Date.now(), canProjects: true, focusNote: true });
    expect(field()).toHaveFocus();
  });
});
