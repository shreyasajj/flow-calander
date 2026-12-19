// What Flow said (a server from 7a on): the one that waits on Today with its buttons, Flow's list
// with the buttons that still apply, and quiet. The words and the buttons are the server's.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NudgeLine, NudgeList, Quiet } from '../../src/components/Nudges.jsx';
import { installFakeServer, fail, offline } from '../fakeServer.js';
import { fmtWhen, fmtDateTime } from '../../src/utils.js';

// The clock of each test, read when it starts (review: no fixture is built when the file is collected).
let NOW = Date.now();
beforeEach(() => { NOW = Date.now(); });
const MIN = 60 * 1000;
const ACTIONS = {
  task: [{ verb: 'start', title: 'Start' }, { verb: 'not_now', title: 'Not now' }, { verb: 'done', title: 'Done' }],
  call: [{ verb: 'start', title: 'Start' }, { verb: 'let_slip', title: 'Let it slip' }],
  leave: [{ verb: 'ack', title: 'OK' }],
};
const nudge = (id, over = {}) => ({
  id, kind: 'start', level: 1, status: 'sent', quiet: false, subject: { type: 'task', id: 't1', title: 'Report' },
  title: 'A good time to start', body: 'Something with a date is best started now.',
  detail: '‘Report’ is due Friday 12 PM. Starting now leaves room to spare.', reason: [], actions: ACTIONS.task,
  due_at: NOW - MIN, expires_at: NOW + 60 * MIN, sent_at: NOW - MIN, answered_at: null, answer: null, answered_via: null, read: false, estimated: false, ...over,
});
const answered = (n, verb) => ({ ...n, status: 'answered', answer: verb, answered_at: NOW, answered_via: 'page', actions: [] });

function line(coaching, routes = {}, props = {}) {
  const server = installFakeServer({ routes });
  const handlers = { onAnswered: vi.fn(), onOpenList: vi.fn(), onQuiet: vi.fn() };
  const view = render(<NudgeLine coaching={coaching} now={NOW} {...handlers} {...props} />);
  return { server, ...handlers, ...view };
}
const posted = (server, path) => server.calls.filter((c) => c.method === 'POST' && c.path === path).map((c) => c.body);

describe('<NudgeLine>', () => {
  it('the waiting nudge is one line with its buttons, the first primary', () => {
    line({ nudge: nudge('n1'), waiting: 1, quiet_until: null });
    const region = screen.getByRole('region', { name: 'Flow says' });
    expect(within(region).getByText('‘Report’ is due Friday 12 PM. Starting now leaves room to spare.')).toBeInTheDocument();
    const buttons = within(region).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Start', 'Not now', 'Done', 'Why?']);
    expect(buttons[0]).toHaveClass('primary');
    expect(buttons[1]).not.toHaveClass('primary');
    expect(within(region).queryByText(/more/)).toBeNull();
  });

  it('a last call said now: Tab reaches Start before Let it slip, both are named for the task, and Enter on Start starts it (on Today\'s line and in the bell list)', async () => {
    const n = nudge('n1', {
      kind: 'last_call', level: 3, title: 'The last moment to start', body: 'Starting now keeps a fixed date. Any later and it does not fit.',
      detail: 'Starting ‘Report’ now keeps Friday 12 PM. Any later and it does not fit.', reason: [{ term: 'latest_start', at: NOW, now: true, firm: true }], actions: ACTIONS.call,
    });
    const reply = { ok: true, already: false, said: 'Started.', nudge: answered(n, 'start') };
    // Today's line: the region says the task by name, and its first two stops are Start, then Let it slip.
    const { server, unmount } = line({ nudge: n, waiting: 1, quiet_until: null }, { 'POST /nudges/answer': reply });
    const region = screen.getByRole('region', { name: 'Flow says' });
    expect(region).toHaveTextContent('‘Report’');
    await userEvent.tab();
    expect(within(region).getByRole('button', { name: 'Start' })).toHaveFocus();
    await userEvent.tab();
    expect(within(region).getByRole('button', { name: 'Let it slip' })).toHaveFocus();
    await userEvent.tab({ shift: true });
    await userEvent.keyboard('{Enter}');
    expect(posted(server, '/nudges/answer')).toEqual([{ id: 'n1', verb: 'start', via: 'page' }]);
    unmount();
    // The bell list: the row is a group named by the task; the same order and the same Enter.
    const listed = installFakeServer({ routes: { 'GET /nudges': { nudges: [n], more: false, unread: 1, quiet_until: null }, 'POST /nudges/answer': reply } });
    render(<NudgeList onClose={vi.fn()} onCleared={vi.fn()} onAnswered={vi.fn()} onQuiet={vi.fn()} />);
    const row = await screen.findByRole('group', { name: 'Report' });
    const start = within(row).getByRole('button', { name: 'Start' });
    while (document.activeElement !== start) await userEvent.tab();
    await userEvent.tab();
    expect(within(row).getByRole('button', { name: 'Let it slip' })).toHaveFocus();
    await userEvent.tab({ shift: true });
    await userEvent.keyboard('{Enter}');
    expect(posted(listed, '/nudges/answer')).toEqual([{ id: 'n1', verb: 'start', via: 'page' }]);
  });

  it('a last call said now offers Start first, then Let it slip', async () => {
    // The server's words for a last call whose moment is now (Phase 13: said once the planner is asked).
    const n = nudge('n1', {
      kind: 'last_call', level: 3, title: 'The last moment to start', body: 'Starting now keeps a fixed date. Any later and it does not fit.',
      detail: 'Starting ‘Report’ now keeps Friday 12 PM. Any later and it does not fit.', reason: [{ term: 'latest_start', at: NOW, now: true, firm: true }], actions: ACTIONS.call,
    });
    const { server } = line({ nudge: n, waiting: 1, quiet_until: null }, { 'POST /nudges/answer': { ok: true, already: false, said: 'OK.', nudge: answered(n, 'let_slip') } });
    const region = screen.getByRole('region', { name: 'Flow says' });
    expect(within(region).getByText('Starting ‘Report’ now keeps Friday 12 PM. Any later and it does not fit.')).toBeInTheDocument();
    const buttons = within(region).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Start', 'Let it slip', 'Why?']);
    expect(buttons[0]).toHaveClass('primary');
    await userEvent.click(within(region).getByRole('button', { name: 'Let it slip' }));
    expect(posted(server, '/nudges/answer')).toEqual([{ id: 'n1', verb: 'let_slip', via: 'page' }]);
  });

  it('nothing waiting and no quiet: nothing is shown', () => {
    const { container } = line({ nudge: null, waiting: 0, quiet_until: null });
    expect(container).toBeEmptyDOMElement();
    const { container: none } = render(<NudgeLine coaching={undefined} onAnswered={vi.fn()} />);
    expect(none).toBeEmptyDOMElement();
  });

  it('Start posts the answer and hands on the reply with its session; the line goes', async () => {
    const n = nudge('n1');
    const reply = { ok: true, already: false, said: 'Started ‘Report’.', nudge: answered(n, 'start'), journal: { id: 'j1', summary: 'Started', undoable: true }, session: { id: 's1' }, schedule: { blocks: [] } };
    const { server, onAnswered } = line({ nudge: n, waiting: 1, quiet_until: null }, { 'POST /nudges/answer': reply });
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(posted(server, '/nudges/answer')).toEqual([{ id: 'n1', verb: 'start', via: 'page' }]);
    expect(onAnswered).toHaveBeenCalledWith(reply);
    expect(screen.queryByRole('region', { name: 'Flow says' })).toBeNull();
  });

  it('Not now posts the answer and hands on what Flow said back; the line goes', async () => {
    const n = nudge('n1');
    const said = "OK. I'll say it once more at 3:25 PM, the last moment that keeps Friday.";
    const { onAnswered } = line({ nudge: n, waiting: 1, quiet_until: null }, { 'POST /nudges/answer': { ok: true, said, nudge: answered(n, 'not_now'), journal: null } });
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(onAnswered.mock.calls[0][0].said).toBe(said);
    expect(screen.queryByText(/Report/)).toBeNull();
  });

  it('a refusal is said and the line stays; no connection says nothing was changed', async () => {
    let answer = fail(409, 'That task is done');
    const { onAnswered } = line({ nudge: nudge('n1'), waiting: 1, quiet_until: null }, { 'POST /nudges/answer': (req) => answer(req) });
    await userEvent.click(screen.getByRole('button', { name: 'Start' }));
    expect(await screen.findByText('That task is done')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled();
    answer = offline();
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
    expect(onAnswered).not.toHaveBeenCalled();
  });

  it('offline, the buttons are disabled', () => {
    line({ nudge: nudge('n1'), waiting: 1, quiet_until: NOW + 60 * MIN }, {}, { offline: true });
    for (const b of screen.getAllByRole('button')) expect(b).toBeDisabled();
  });

  it('and 1 more opens the list', async () => {
    const { onOpenList } = line({ nudge: nudge('n1', { kind: 'leave', level: 2, actions: ACTIONS.leave }), waiting: 2, quiet_until: null });
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['OK', 'Why?', 'and 1 more']);
    await userEvent.click(screen.getByRole('button', { name: 'and 1 more' }));
    expect(onOpenList).toHaveBeenCalled();
  });

  it('a kind and a verb this page does not know are shown in the server\'s words, at most three buttons', async () => {
    const n = nudge('n1', { kind: 'a_later_kind', detail: 'Something new.', actions: [...ACTIONS.task, { verb: 'later_verb', title: 'Later' }] });
    const { server } = line({ nudge: n, waiting: 1, quiet_until: null }, { 'POST /nudges/answer': { ok: true, said: 'OK.', nudge: answered(n, 'start') } });
    expect(screen.getByText('Something new.')).toBeInTheDocument();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Start', 'Not now', 'Done', 'Why?']);
    await userEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(posted(server, '/nudges/answer')[0].verb).toBe('done');
  });

  it('while quiet, a line says until when, with end; end posts off', async () => {
    const until = NOW + 90 * MIN;
    const reply = { quiet_until: null, said: "I'll speak up when something needs you.", journal: null };
    const { server, onQuiet } = line({ nudge: null, waiting: 0, quiet_until: until }, { 'POST /nudges/quiet': reply });
    expect(screen.getByText(`Quiet until ${fmtWhen(until, NOW)} ·`, { exact: false })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'end' }));
    expect(posted(server, '/nudges/quiet')).toEqual([{ off: true }]);
    expect(onQuiet).toHaveBeenCalledWith(reply);
  });
});

describe('<Quiet>', () => {
  it('Quiet until tonight posts quiet with nothing in it; a refusal is said', async () => {
    const server = installFakeServer({ routes: { 'POST /nudges/quiet': fail(400, 'Invalid quiet') } });
    const onChanged = vi.fn();
    render(<Quiet until={null} offer onChanged={onChanged} />);
    await userEvent.click(screen.getByRole('button', { name: 'Quiet until tonight' }));
    expect(posted(server, '/nudges/quiet')).toEqual([{}]);
    expect(await screen.findByText('Invalid quiet')).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('without an offer and without quiet, nothing', () => {
    const { container } = render(<Quiet until={null} onChanged={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('<NudgeList>', () => {
  let said;
  beforeEach(() => { said = [
    nudge('n3', { kind: 'leave', level: 2, detail: '‘Dentist’ at 3 PM. Leave by 2:20 PM.', actions: ACTIONS.leave, sent_at: NOW - MIN }),
    answered(nudge('n2', { detail: '‘Shelf’ 7 PM to 8 PM.', sent_at: NOW - 5 * MIN }), 'not_now'),
    nudge('m1', { kind: 'message', level: 0, subject: null, detail: 'Sam added ‘Cake’.', actions: [], sent_at: NOW - 3 * 60 * MIN, status: 'sent' }),
  ]; });
  function list(routes = {}) {
    const server = installFakeServer({ routes: { 'GET /nudges': { nudges: said, more: false, unread: 2, quiet_until: null }, ...routes } });
    const handlers = { onClose: vi.fn(), onCleared: vi.fn(), onAnswered: vi.fn(), onQuiet: vi.fn() };
    render(<NudgeList {...handlers} />);
    return { server, ...handlers };
  }
  const rows = () => document.querySelectorAll('.nudge-row');

  it('the list shows what was said, newest first, with the buttons that still apply; an answered row has none', async () => {
    list();
    await screen.findByText('‘Dentist’ at 3 PM. Leave by 2:20 PM.');
    expect([...rows()].map((r) => r.firstChild.textContent)).toEqual(['‘Dentist’ at 3 PM. Leave by 2:20 PM.', '‘Shelf’ 7 PM to 8 PM.', 'Sam added ‘Cake’.']);
    expect(within(rows()[0]).getByRole('button', { name: 'OK' })).not.toHaveClass('primary');
    expect(within(rows()[0]).getByText('1m ago')).toBeInTheDocument();
    expect(within(rows()[1]).queryByRole('button')).toBeNull();
    expect(within(rows()[2]).queryByRole('button')).toBeNull();
    expect(screen.getByRole('button', { name: 'Quiet until tonight' })).toBeInTheDocument();
  });

  it('an answer in the list updates its row and is handed on; a refusal is said on the row', async () => {
    const reply = { ok: true, said: 'OK.', nudge: answered(said[0], 'ack'), journal: null };
    let answer = fail(409, 'A leave nudge does not offer that');
    const { server, onAnswered } = list({ 'POST /nudges/answer': (req) => answer(req) });
    await userEvent.click(await screen.findByRole('button', { name: 'OK' }));
    expect(await within(rows()[0]).findByText('A leave nudge does not offer that')).toBeInTheDocument();
    answer = () => reply;
    await userEvent.click(screen.getByRole('button', { name: 'OK' }));
    await waitFor(() => expect(within(rows()[0]).queryByRole('button')).toBeNull());
    expect(within(rows()[0]).queryByText('A leave nudge does not offer that')).toBeNull();
    expect(posted(server, '/nudges/answer')[1]).toEqual({ id: 'n3', verb: 'ack', via: 'page' });
    expect(onAnswered).toHaveBeenCalledWith(reply);
  });

  it('a follow-up (8b) shows the server\'s two buttons, It\'s here first, and answers with the nudge\'s id', async () => {
    const follow = nudge('f1', {
      kind: 'follow_up', level: 1, title: 'A follow-up you asked for', body: 'Something you are waiting for: has it come?',
      detail: '‘Report’ waits on Sam since Tuesday. Has it come?', actions: [{ verb: 'arrived', title: 'It\'s here' }, { verb: 'later', title: 'Ask in a week' }],
    });
    said = [follow];
    const reply = { ok: true, already: false, said: 'OK. ‘Report’ no longer waits.', nudge: answered(follow, 'arrived'), journal: { id: 'j2', summary: '‘Report’ no longer waits', undoable: true } };
    const { server, onAnswered } = list({ 'POST /nudges/answer': reply });
    await screen.findByText('‘Report’ waits on Sam since Tuesday. Has it come?');
    expect(within(rows()[0]).getAllByRole('button').map((b) => b.textContent)).toEqual(['It\'s here', 'Ask in a week']);
    await userEvent.click(within(rows()[0]).getByRole('button', { name: 'Ask in a week' }));
    expect(posted(server, '/nudges/answer')).toEqual([{ id: 'f1', verb: 'later', via: 'page' }]);
    expect(onAnswered).toHaveBeenCalledWith(reply);
  });

  it('Quiet until tonight posts quiet and says until when; end posts off', async () => {
    const until = NOW + 5 * 60 * MIN;
    let state = until;
    const { server, onQuiet } = list({ 'POST /nudges/quiet': () => ({ quiet_until: state, said: `Quiet until ${fmtWhen(until)}, except when it is time to leave or a fixed date is at stake.`, journal: null }) });
    await userEvent.click(await screen.findByRole('button', { name: 'Quiet until tonight' }));
    expect(onQuiet.mock.calls[0][0].said).toMatch(/^Quiet until /);
    expect(await screen.findByText(`Quiet until ${fmtWhen(until)} ·`, { exact: false })).toBeInTheDocument();
    state = null;
    await userEvent.click(screen.getByRole('button', { name: 'end' }));
    expect(posted(server, '/nudges/quiet')).toEqual([{}, { off: true }]);
    expect(await screen.findByRole('button', { name: 'Quiet until tonight' })).toBeInTheDocument();
  });

  it('Clear all empties it; nothing said yet says so; a list that cannot be read says so', async () => {
    const { server, onCleared } = list({ 'DELETE /nudges': { ok: true } });
    await userEvent.click(await screen.findByRole('button', { name: 'Clear all' }));
    expect(server.calls.filter((c) => c.method === 'DELETE' && c.path === '/nudges')).toHaveLength(1);
    expect(onCleared).toHaveBeenCalled();
  });

  it('an empty list says nothing yet; one that cannot be read says so; it closes outside, not inside', async () => {
    installFakeServer({ routes: { 'GET /nudges': { nudges: [], more: false, unread: 0, quiet_until: null } } });
    const onClose = vi.fn();
    const { unmount } = render(<NudgeList onClose={onClose} onCleared={vi.fn()} onAnswered={vi.fn()} onQuiet={vi.fn()} />);
    expect(await screen.findByText('Nothing yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear all' })).toBeNull();
    await userEvent.click(screen.getByText('Nothing yet.'));
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(document.querySelector('.modal-backdrop'));
    await userEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    expect(onClose).toHaveBeenCalledTimes(2);
    unmount();
    installFakeServer({ routes: { 'GET /nudges': offline() } });
    render(<NudgeList onClose={vi.fn()} onCleared={vi.fn()} onAnswered={vi.fn()} onQuiet={vi.fn()} />);
    expect(await screen.findByText("Couldn't load what Flow said.")).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Quiet until tonight' })).toBeNull();
  });
});

describe('Why? and what is in the way (7a)', () => {
  const explained = (n, over = {}) => ({
    nudge: n, reasons: n.reason, because: '‘Report’ is due Friday 12 PM, and starting now leaves room to spare.', level: { level: 1, why: 'hard_date' },
    held: [{ why: 'session', from: NOW - 90 * MIN, until: NOW - 30 * MIN }, { why: 'not_workable', from: NOW - 30 * MIN, until: null }, { why: 'a_later_why', from: NOW - 20 * MIN, until: NOW - 10 * MIN }],
    sent: [{ channel: 'in_app', status: 'sent', at: NOW - MIN }, { channel: 'a_later_channel', status: 'sent', at: NOW - MIN }], ...over,
  });

  it('Why shows the server\'s sentence, where the nudge was held and where it was sent; asked again it closes', async () => {
    const n = nudge('n1');
    const { server } = line({ nudge: n, waiting: 1, quiet_until: null }, { 'GET /explain': explained(n) });
    await userEvent.click(screen.getByRole('button', { name: 'Why?' }));
    const why = await screen.findByRole('status');
    expect(server.calls.find((c) => c.path === '/explain').url).toMatch(/\/api\/explain\?type=nudge&id=n1$/);
    expect([...why.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
      '‘Report’ is due Friday 12 PM, and starting now leaves room to spare.',
      `Held while you were in a session, until ${fmtWhen(NOW - 30 * MIN, NOW)}.`,
      'Held until it could be worked on.',
      `Held, until ${fmtWhen(NOW - 10 * MIN, NOW)}.`,
      `Shown in Flow at ${fmtWhen(NOW - MIN, NOW)}.`,
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'Why?' }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('each way of being held is said in words', async () => {
    const n = nudge('n1');
    const held = ['night', 'time_off', 'quiet'].map((why) => ({ why, from: NOW - 60 * MIN, until: NOW - 30 * MIN }));
    line({ nudge: n, waiting: 1, quiet_until: null }, { 'GET /explain': explained(n, { held, sent: [] }) });
    await userEvent.click(screen.getByRole('button', { name: 'Why?' }));
    const at = fmtWhen(NOW - 30 * MIN, NOW);
    expect(await screen.findByText(`Held at night, until ${at}.`)).toBeInTheDocument();
    expect(screen.getByText(`Held during time off, until ${at}.`)).toBeInTheDocument();
    expect(screen.getByText(`Held while it was quiet, until ${at}.`)).toBeInTheDocument();
  });

  it('gone since: said, and the page reads again; a failure says so', async () => {
    let explain = fail(404, 'Nudge not found');
    const onGone = vi.fn();
    line({ nudge: nudge('n1'), waiting: 1, quiet_until: null }, { 'GET /explain': (req) => explain(req) }, { onGone });
    await userEvent.click(screen.getByRole('button', { name: 'Why?' }));
    expect(await screen.findByText('That no longer applies.')).toBeInTheDocument();
    expect(onGone).toHaveBeenCalledTimes(1);
    explain = offline();
    await userEvent.click(screen.getByRole('button', { name: 'Why?' }));
    await userEvent.click(screen.getByRole('button', { name: 'Why?' }));
    expect(await screen.findByText("Couldn't say why: Flow could not reach the server.")).toBeInTheDocument();
    expect(onGone).toHaveBeenCalledTimes(1);
  });

  const issue = {
    kind: 'hard_deadline_miss', task_id: 't1', shortfall_minutes: 90,
    because: [{ type: 'event', title: 'Offsite', minutes: 240 }, { type: 'a_later_reason' }],
    options: [{ action: 'extend_deadline', to: Date.UTC(2030, 0, 12, 12) }, { action: 'reduce_estimate', minutes: 60 }, { action: 'a_later_option' }],
  };

  it('a date that does not fit shows the plan\'s reasons and options in the calendar\'s words', async () => {
    const risk = nudge('r1', { kind: 'at_risk', level: 3, detail: '‘Report’ is 90 minutes short of Friday 12 PM. Open Flow for 2 ways to fix it.', actions: [{ verb: 'ack', title: 'OK' }, { verb: 'let_slip', title: 'Let it slip' }] });
    const onOpenTask = vi.fn();
    const { server } = line({ nudge: risk, waiting: 1, quiet_until: null }, { 'GET /explain': (req) => (new URL(req.url).searchParams.get('type') === 'issue' ? { issue, reasons: issue.because, options: issue.options } : explained(risk)) }, { onOpenTask });
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['OK', 'Let it slip', 'Why?', 'What is in the way']);
    await userEvent.click(screen.getByRole('button', { name: 'What is in the way' }));
    const box = await screen.findByRole('status');
    expect(server.calls.find((c) => c.path === '/explain').url).toMatch(/\/api\/explain\?type=issue&id=t1$/);
    expect(within(box).getByText('1h 30m won\'t fit before the deadline')).toBeInTheDocument();
    expect([...box.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Offsite (4h)', `Move the deadline to ${fmtDateTime(Date.UTC(2030, 0, 12, 12))}`, 'Cut it to 1h']);
    await userEvent.click(within(box).getByRole('button', { name: 'Open the task' }));
    expect(onOpenTask).toHaveBeenCalledWith('t1');
  });

  it('an issue of a kind this page does not know says so plainly, with nothing to open', async () => {
    const risk = nudge('r1', { kind: 'at_risk', level: 3, actions: [{ verb: 'ack', title: 'OK' }] });
    const unknown = { ...issue, kind: 'something_new' };
    line({ nudge: risk, waiting: 1, quiet_until: null }, { 'GET /explain': () => ({ issue: unknown, reasons: [], options: [] }) });
    await userEvent.click(screen.getByRole('button', { name: 'What is in the way' }));
    const box = await screen.findByRole('status');
    expect(within(box).getByText('Flow cannot say this one in words yet.')).toBeInTheDocument();
    expect(within(box).queryByRole('button', { name: 'Open the task' })).toBeNull();
  });
});
