import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, act } from '@testing-library/react';
import { installFakeServer } from '../fakeServer.js';

/**
 * Boot the real entry point into a fresh #root, as index.html does. Returns the
 * root and `load()`, which runs only this boot's page-load handler (earlier
 * boots in this file left theirs on window).
 */
async function boot() {
  document.getElementById('root')?.remove();
  const root = Object.assign(document.createElement('div'), { id: 'root' });
  document.body.append(root);
  vi.resetModules();
  const listen = vi.spyOn(window, 'addEventListener');
  await act(async () => { await import('../../src/main.jsx'); });
  const onLoad = listen.mock.calls.filter(([type]) => type === 'load').map(([, fn]) => fn);
  listen.mockRestore();
  return { root, load: () => onLoad.forEach((fn) => fn(new Event('load'))) };
}

const withServiceWorker = (register) =>
  Object.defineProperty(navigator, 'serviceWorker', { value: { register }, configurable: true });

beforeEach(() => installFakeServer());
afterEach(() => {
  delete navigator.serviceWorker;
  vi.unstubAllEnvs();
});

describe('main.jsx', () => {
  it('renders the app into #root and registers the service worker once the page has loaded', async () => {
    vi.stubEnv('DEV', false);
    const register = vi.fn().mockResolvedValue({});
    withServiceWorker(register);
    const { root, load } = await boot();
    expect(await screen.findByText(/Auto-scheduled/)).toBeInTheDocument();
    expect(root).toContainElement(screen.getByText(/Auto-scheduled/));
    expect(register).not.toHaveBeenCalled();
    load();
    expect(register).toHaveBeenCalledWith('/sw.js');
  });

  it('a service worker that fails to register does not break the app', async () => {
    vi.stubEnv('DEV', false);
    const register = vi.fn().mockRejectedValue(new Error('SecurityError: insecure origin'));
    withServiceWorker(register);
    const { load } = await boot();
    load();
    await Promise.resolve();
    expect(register).toHaveBeenCalledOnce();
    expect(await screen.findByText(/Auto-scheduled/)).toBeInTheDocument();
  });

  it('the dev server never registers a service worker', async () => {
    vi.stubEnv('DEV', true);
    const register = vi.fn().mockResolvedValue({});
    withServiceWorker(register);
    const { load } = await boot();
    load();
    expect(register).not.toHaveBeenCalled();
  });

  it('a browser without service workers still runs the app', async () => {
    vi.stubEnv('DEV', false);
    const { load } = await boot();
    load();
    expect(await screen.findByText(/Auto-scheduled/)).toBeInTheDocument();
  });
});
