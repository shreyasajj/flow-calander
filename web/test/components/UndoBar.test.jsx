// The undo line (a server from 6a on): after a change this page made that can be taken back, one
// line at the bottom for ten seconds — "‘Report’ deleted · Undo".
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import UndoBar from '../../src/components/UndoBar.jsx';
import { del, patch, put } from '../../src/api.js';
import { installFakeServer, offline } from '../fakeServer.js';

afterEach(() => vi.useRealTimers());

const line = (id, summary, undoable = true) => ({ id, summary, undoable });
const conflict = (body) => () => new Response(JSON.stringify(body), { status: 409, headers: { 'Content-Type': 'application/json' } });
/** Let the fake server answer and React render (fake timers do not run promises). */
const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });

describe('<UndoBar>', () => {
  it('a delete shows what was deleted and Undo, and it goes after ten seconds', async () => {
    vi.useFakeTimers();
    installFakeServer({ routes: { 'DELETE /tasks/t1': { ok: true, journal: line('j1', '‘Report’ deleted') } } });
    render(<UndoBar onUndone={vi.fn()} />);
    expect(screen.queryByRole('status')).toBeNull();
    await act(() => del('/tasks/t1'));
    expect(screen.getByRole('status')).toHaveTextContent('‘Report’ deleted · Undo');
    act(() => { vi.advanceTimersByTime(9_900); });
    expect(screen.getByRole('status')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('it stays while the pointer or the keyboard is on it, and goes ten seconds after they leave', async () => {
    vi.useFakeTimers();
    installFakeServer({ routes: { 'DELETE /tasks/t1': { ok: true, journal: line('j1', '‘Report’ deleted') } } });
    render(<UndoBar onUndone={vi.fn()} />);
    await act(() => del('/tasks/t1'));
    fireEvent.mouseEnter(screen.getByRole('status'));
    act(() => { vi.advanceTimersByTime(60_000); });
    fireEvent.mouseLeave(screen.getByRole('status'));
    fireEvent.focus(screen.getByRole('button', { name: 'Undo' }));
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByRole('status')).toBeInTheDocument();
    fireEvent.blur(screen.getByRole('button', { name: 'Undo' }));
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('Undo takes it back and the plan is the reply\'s; "Taken back" stays three seconds', async () => {
    vi.useFakeTimers();
    const reply = { ok: true, journal: line('j2', 'Took back: ‘Report’ deleted', false), undone: { id: 'j1', summary: '‘Report’ deleted' }, notes: [], schedule: { blocks: [] } };
    const server = installFakeServer({ routes: { 'DELETE /tasks/t1': { ok: true, journal: line('j1', '‘Report’ deleted') }, 'POST /journal/j1/undo': reply } });
    const onUndone = vi.fn();
    render(<UndoBar onUndone={onUndone} />);
    await act(() => del('/tasks/t1'));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled(); // one tap, one request
    await settle();
    expect(server.calls.filter((c) => c.path === '/journal/j1/undo')).toHaveLength(1);
    expect(onUndone).toHaveBeenCalledWith(reply);
    expect(screen.getByRole('status')).toHaveTextContent(/^Taken back$/);
    act(() => { vi.advanceTimersByTime(3_000); });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('a refusal says the server\'s words and offers nothing more', async () => {
    vi.useFakeTimers();
    const error = 'Not taken back: ‘Report’ was changed after it. Nothing was changed.';
    installFakeServer({ routes: {
      'DELETE /tasks/t1': { ok: true, journal: line('j1', '‘Report’ deleted') },
      'POST /journal/j1/undo': conflict({ error, code: 'moved_on', blocked: [{ table: 'tasks', row_id: 't1', title: 'Report', why: 'changed', fields: ['title'] }], newer: true }),
    } });
    const onUndone = vi.fn();
    render(<UndoBar onUndone={onUndone} />);
    await act(() => del('/tasks/t1'));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await settle();
    expect(screen.getByRole('status')).toHaveTextContent(error);
    expect(screen.queryByRole('button')).toBeNull();
    expect(onUndone).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('offline it says so, and that nothing was changed', async () => {
    installFakeServer({ routes: { 'DELETE /tasks/t1': { ok: true, journal: line('j1', '‘Report’ deleted') }, 'POST /journal/j1/undo': offline() } });
    render(<UndoBar onUndone={vi.fn()} />);
    await act(() => del('/tasks/t1'));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
  });

  it('a change that cannot be undone shows no line, and leaves the last one as it is', async () => {
    installFakeServer({ routes: {
      'PUT /settings': { settings: {}, journal: line('j3', 'Settings changed', false) },
      'DELETE /tasks/t1': { ok: true, journal: line('j1', '‘Report’ deleted') },
    } });
    render(<UndoBar onUndone={vi.fn()} />);
    await act(() => put('/settings', {}));
    expect(screen.queryByRole('status')).toBeNull();
    await act(() => del('/tasks/t1'));
    await act(() => put('/settings', {}));
    expect(screen.getByRole('status')).toHaveTextContent('‘Report’ deleted · Undo');
  });

  it('a second change replaces the first, and its Undo takes back the second', async () => {
    const server = installFakeServer({ routes: {
      'DELETE /tasks/t1': { ok: true, journal: line('j1', '‘Report’ deleted') },
      'PATCH /tasks/t2': { task: {}, journal: line('j2', '‘Expenses’ marked done') },
      'POST /journal/j2/undo': { ok: true, journal: null, undone: { id: 'j2' }, notes: [], schedule: { blocks: [] } },
    } });
    render(<UndoBar onUndone={vi.fn()} />);
    await act(() => del('/tasks/t1'));
    await act(() => patch('/tasks/t2', { status: 'done' }));
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent('‘Expenses’ marked done · Undo');
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Taken back')).toBeInTheDocument();
    expect(server.calls.map((c) => c.path)).not.toContain('/journal/j1/undo');
  });

  it('an older server (no journal in its replies) shows no line, ever', async () => {
    installFakeServer({ routes: { 'DELETE /tasks/t1': { ok: true }, 'PATCH /tasks/t2': { task: {} } } });
    render(<UndoBar onUndone={vi.fn()} />);
    await act(() => del('/tasks/t1'));
    await act(() => patch('/tasks/t2', {}));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('gone from the page, it hears nothing more', async () => {
    installFakeServer({ routes: { 'DELETE /tasks/t1': { ok: true, journal: line('j1', '‘Report’ deleted') } } });
    const { unmount } = render(<UndoBar onUndone={vi.fn()} />);
    unmount();
    await expect(del('/tasks/t1')).resolves.toMatchObject({ ok: true });
  });
});
