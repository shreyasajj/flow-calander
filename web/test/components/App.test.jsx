import { describe, it, expect } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '../../src/App.jsx';
import { setPlatform } from '../../src/platform.js';
import { installFakeServer, sampleData, fail, offline } from '../fakeServer.js';

describe('<App>', () => {
  it('loads data, shows the plan and hands data to the host', async () => {
    installFakeServer();
    const seen = [];
    setPlatform({ onData: (d) => seen.push(d) });
    render(<App />);
    expect(await screen.findByText(/Auto-scheduled 1 blocks/)).toBeInTheDocument();
    expect(seen).toHaveLength(1);
    expect(seen[0].tasks).toHaveLength(3);
    expect(JSON.parse(localStorage.getItem('flow_snapshot')).saved_at).toBeGreaterThan(0);
  });

  it('shows the login screen when the server is password protected', async () => {
    installFakeServer({ authRequired: true });
    render(<App />);
    expect(await screen.findByText('This instance is password protected.')).toBeInTheDocument();
  });

  it('falls back to the last snapshot when the server is unreachable', async () => {
    localStorage.setItem('flow_snapshot', JSON.stringify({ ...sampleData(), saved_at: Date.now() - 5 * 60 * 1000 }));
    installFakeServer({ routes: { 'GET /auth': () => { throw new TypeError('Failed to fetch'); } } });
    render(<App />);
    expect(await screen.findByText(/Offline — showing your plan from 5m ago/)).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: /tasks/i })[0]);
    expect(screen.getByText('Write report')).toBeInTheDocument();
  });

  it('without a snapshot, unreachable means an error with retry', async () => {
    installFakeServer({ routes: { 'GET /auth': () => { throw new TypeError('Failed to fetch'); } } });
    render(<App />);
    expect(await screen.findByText('Could not reach the Flow Calendar server.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('?share= opens AI capture prefilled (PWA share target)', async () => {
    window.history.replaceState(null, '', '/?text=call%20mom%20tonight');
    installFakeServer();
    render(<App />);
    expect(await screen.findByText('Add task by voice')).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/type it here/)).toHaveValue('call mom tonight');
    expect(window.location.search).toBe('');
  });

  it('host "open" requests open the new-task dialog', async () => {
    installFakeServer();
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    act(() => { window.dispatchEvent(new CustomEvent('flow:open', { detail: { modal: 'task' } })); });
    expect(await screen.findByText('New task', { selector: 'h2' })).toBeInTheDocument();
  });

  it('host "refresh" requests reload data', async () => {
    const server = installFakeServer();
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    const before = server.calls.filter((c) => c.path === '/tasks').length;
    act(() => { window.dispatchEvent(new Event('flow:refresh')); });
    await waitFor(() => expect(server.calls.filter((c) => c.path === '/tasks').length).toBe(before + 1));
  });

  it('renders host settings inside Settings', async () => {
    installFakeServer();
    setPlatform({ SettingsExtra: () => <section><h2>Host section</h2></section> });
    render(<App />);
    await screen.findByText(/Auto-scheduled/);
    await userEvent.click(screen.getAllByRole('button', { name: /settings|setup/i })[0]);
    expect(screen.getByText('Host section')).toBeInTheDocument();
  });
});

describe('<App> sign-in', () => {
  const signIn = async (password) => {
    await userEvent.type(await screen.findByPlaceholderText('Password'), password);
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  };

  it('the right password stores the token', async () => {
    const server = installFakeServer({ authRequired: true, routes: { 'POST /auth/login': { ok: true, token: 'tok' } } });
    render(<App />);
    await signIn('secret');
    expect(server.calls.find((c) => c.path === '/auth/login').body).toEqual({ password: 'secret' });
    await waitFor(() => expect(localStorage.getItem('flow_token')).toBe('tok'));
  });

  it('a wrong password says so', async () => {
    installFakeServer({ authRequired: true, routes: { 'POST /auth/login': () => new Response(JSON.stringify({ ok: false, error: 'Wrong password' }), { status: 401 }) } });
    render(<App />);
    await signIn('guess');
    expect(await screen.findByText('Wrong password')).toBeInTheDocument();
    expect(localStorage.getItem('flow_token')).toBeNull();
  });

  it('too many attempts shows the server\'s rate-limit message, not "wrong password"', async () => {
    installFakeServer({ authRequired: true, routes: { 'POST /auth/login': fail(429, 'Too many login attempts — try again later') } });
    render(<App />);
    await signIn('guess');
    expect(await screen.findByText('Too many login attempts — try again later')).toBeInTheDocument();
  });

  it('a dropped connection while signing in is explained', async () => {
    installFakeServer({ authRequired: true, routes: { 'POST /auth/login': offline() } });
    render(<App />);
    await signIn('secret');
    expect(await screen.findByText("Can't reach the server. Check your connection and try again.")).toBeInTheDocument();
  });
});
