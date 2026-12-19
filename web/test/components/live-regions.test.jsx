// What appears by itself is announced (Phase 14, A4): text the owner did not ask for by the tap just
// made is in a status (polite); a refusal or an error shown after a tap is an alert.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, within, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../../src/App.jsx';
import Settings from '../../src/components/Settings.jsx';
import Session from '../../src/components/Session.jsx';
import { TaskModal } from '../../src/components/Modals.jsx';
import { NudgeList } from '../../src/components/Nudges.jsx';
import { installFakeServer, sampleData, fail } from '../fakeServer.js';

const statusHolding = (words) => screen.queryAllByRole('status').find((s) => s.textContent.includes(words));

describe('what appears by itself is a status', () => {
  it('the toast is a status, there before its words, and holds the sentence', async () => {
    const data = sampleData();
    installFakeServer({ data, routes: { 'PATCH /tasks/t1': (req) => ({ task: { ...data.tasks[0], ...req.body } }) } });
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    const region = document.querySelector('.toast-region');
    expect(region).toHaveAttribute('role', 'status');
    expect(region).toBeEmptyDOMElement();
    await userEvent.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: /Tasks/ }));
    await userEvent.click(within(screen.getByRole('group', { name: 'Write report' })).getByRole('button', { name: 'Complete' }));
    await waitFor(() => expect(region).toHaveTextContent('Task completed 🎉'));
  });

  it('the offline banner is a status', async () => {
    const server = installFakeServer();
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    await act(() => server.idle());
    server.fetch.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await waitFor(() => expect(statusHolding('Offline. Showing your saved plan.')).toBeDefined());
    // The status holds one fixed sentence: no time that changes as it is read, no button.
    const said = statusHolding('Offline.');
    expect(said).toHaveTextContent(/^Offline\. Showing your saved plan\. Changes need a connection\.$/);
    expect(said.textContent).not.toMatch(/ago|Retry/);
    // The banner the eye reads, with its time and Retry, is outside the status.
    const banner = await screen.findByText(/Offline — showing your plan from/);
    expect(banner.closest('[role="status"]')).toBeNull();
    // A minute later, read again (the banner says a new time): the status's words are the same.
    const before = said.textContent;
    vi.setSystemTime(Date.now() + 60 * 1000);
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(() => server.idle());
    expect(statusHolding('Offline.').textContent).toBe(before);
    delete document.visibilityState;
  });
});

describe('what refuses is an alert', () => {
  it('a refused save is an alert', async () => {
    installFakeServer({ routes: { 'POST /tasks': fail(400, 'Title is required') } });
    render(<TaskModal projects={[]} onClose={() => {}} onSaved={() => {}} />);
    await userEvent.type(screen.getByRole('textbox', { name: 'Task name' }), 'x');
    await userEvent.click(screen.getByRole('button', { name: /Save|Create|Add/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Title is required');
  });

  it('"Couldn\'t load…" is an alert', async () => {
    const data = sampleData();
    installFakeServer({ data, routes: { 'GET /tokens': fail(500, 'Internal error') } });
    render(<Settings settings={data.settings} buddies={[]} auth={{ required: true, authenticated: true }} refresh={vi.fn()} notify={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load tokens");
  });

  it('a refused extension\'s reason is an alert', async () => {
    const T = new Date(2030, 0, 7, 14, 0).getTime();
    const session = { id: 's1', task_id: 't1', title: 'Write report', state: 'running', pause_kind: null, ended_how: null, started_at: T - 3600e3, planned_end: T + 2 * 3600e3,
      until: T + 2 * 3600e3, paused_at: null, ended_at: null, active_minutes: 60, extended_minutes: 0, continued_minutes: 0, planned: true, step_minutes: 30, held: true, rest_until: null };
    const late = [{ task_id: 't2', title: 'Tax return', deadline_ts: T + 4 * 3600e3, deadline_kind: 'hard', short_minutes: 30 }];
    installFakeServer({ routes: { 'POST /focus/extend': { ok: false, code: 'not_feasible', verdict: 'no', stop: null, late, largest: { minutes: 15 }, session, journal: { id: 'j1', summary: 'Not extended', undoable: false } } } });
    render(<Session session={session} ended={null} now={T} asOf={T} onChanged={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: '+30 min' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not now: “Tax return” would miss');
  });

  it('an answer Flow\'s list could not send is an alert', async () => {
    const now = Date.now();
    const nudge = { id: 'n1', kind: 'start', level: 1, status: 'sent', quiet: false, subject: { type: 'task', id: 't1', title: 'Report' }, detail: '‘Report’ is due soon.', reason: [],
      actions: [{ verb: 'start', title: 'Start' }], due_at: now, expires_at: now + 3600e3, sent_at: now, answered_at: null, answer: null, answered_via: null, read: false, estimated: false };
    installFakeServer({ routes: { 'GET /nudges': { nudges: [nudge], more: false, unread: 1, quiet_until: null }, 'POST /nudges/answer': fail(409, 'It has already been answered') } });
    render(<NudgeList onClose={vi.fn()} onCleared={vi.fn()} onAnswered={vi.fn()} onQuiet={vi.fn()} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Start' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('It has already been answered');
  });
});
