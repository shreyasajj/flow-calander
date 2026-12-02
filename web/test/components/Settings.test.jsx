import { describe, it, expect, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Settings from '../../src/components/Settings.jsx';
import { installFakeServer, sampleData, fail, offline } from '../fakeServer.js';

function setup({ routes = {}, buddies = [] } = {}) {
  const data = sampleData();
  const server = installFakeServer({ data, routes });
  const props = { settings: data.settings, buddies, refresh: vi.fn().mockResolvedValue(), notify: vi.fn() };
  render(<Settings {...props} />);
  return { server, props };
}

const section = (heading) => screen.getByRole('heading', { name: heading }).closest('section');
const lastCall = (server, method, path) => server.calls.filter((c) => c.method === method && c.path === path).at(-1);

describe('<Settings> happy paths', () => {
  it('saves hours and horizon, then replans', async () => {
    const { server, props } = setup({ routes: { 'PUT /settings': { settings: {}, schedule: {} } } });
    const work = section('💼 Work hours');
    await userEvent.click(within(work).getByLabelText('Saturday'));
    await userEvent.click(within(work).getByLabelText('Monday'));
    const horizon = screen.getByRole('spinbutton');
    await userEvent.clear(horizon);
    await userEvent.type(horizon, '21');
    await userEvent.click(screen.getByRole('button', { name: 'Save & replan' }));
    const put = lastCall(server, 'PUT', '/settings');
    expect(put.body.horizonDays).toBe(21);
    expect(put.body.workHours.mon.enabled).toBe(false);
    expect(put.body.workHours.sat.enabled).toBe(false); // sample data had every day on
    expect(put.body.personalHours.mon.enabled).toBe(true); // personal hours untouched
    expect(props.refresh).toHaveBeenCalled();
    expect(props.notify).toHaveBeenCalledWith('Settings saved — schedule replanned');
  });

  it('a day that is switched off hides its times', async () => {
    setup();
    const work = section('💼 Work hours');
    const monday = within(work).getByLabelText('Monday').closest('.workday-row');
    expect(within(monday).getAllByDisplayValue(/:/)).toHaveLength(2);
    await userEvent.click(within(work).getByLabelText('Monday'));
    expect(within(monday).getByText('Off')).toBeInTheDocument();
  });

  it('the Ollama connection test lists models', async () => {
    setup({ routes: { 'POST /ai/test': { ok: true, models: ['qwen2.5:0.5b', 'llama3.2'] } } });
    const ai = section('AI task capture (Ollama)');
    await userEvent.click(within(ai).getAllByRole('button', { name: 'Test connection' })[0]);
    expect(await within(ai).findByText('✔ Connected. Models: qwen2.5:0.5b, llama3.2')).toBeInTheDocument();
  });

  it('adds a calendar feed, reports the import and lists it', async () => {
    const source = { id: 's1', name: 'Work', type: 'ics', url: 'https://cal.example/work.ics', last_sync_ts: Date.now(), last_error: null };
    let sources = [];
    const { server, props } = setup({
      routes: {
        'GET /sources': () => sources,
        'POST /sources': () => { sources = [source]; return { source, sync: { ok: true, imported: 3 }, push: { ok: true, pushed: 0 } }; },
      },
    });
    const feeds = section('Calendar feeds');
    await userEvent.type(within(feeds).getByLabelText('Name'), 'Work');
    await userEvent.type(within(feeds).getByLabelText('URL'), source.url);
    await userEvent.click(within(feeds).getByRole('button', { name: 'Add & import' }));
    expect(lastCall(server, 'POST', '/sources').body).toMatchObject({ name: 'Work', type: 'ics', url: source.url, username: null, password: null });
    expect(props.notify).toHaveBeenCalledWith('Imported 3 events');
    expect(await within(feeds).findByText('Work')).toBeInTheDocument();
    expect(within(feeds).getByLabelText('Name')).toHaveValue('');
  });

  it('CalDAV shows credential fields and the two-way option', async () => {
    const { server } = setup({ routes: { 'POST /sources': { source: {}, sync: { ok: true, imported: 0 }, push: { ok: true, pushed: 4 } } } });
    const feeds = section('Calendar feeds');
    expect(within(feeds).queryByLabelText('Username')).toBeNull();
    await userEvent.selectOptions(within(feeds).getByLabelText('Type'), 'caldav');
    await userEvent.type(within(feeds).getByLabelText('Name'), 'Nextcloud');
    await userEvent.type(within(feeds).getByLabelText('URL'), 'https://dav.example/cal/');
    await userEvent.type(within(feeds).getByLabelText('Username'), 'me');
    await userEvent.type(within(feeds).getByLabelText('Password / app token'), 'token');
    await userEvent.click(within(feeds).getByLabelText(/Two-way/));
    await userEvent.click(within(feeds).getByRole('button', { name: 'Add & import' }));
    expect(lastCall(server, 'POST', '/sources').body).toMatchObject({ type: 'caldav', username: 'me', password: 'token', push_enabled: true });
  });

  it('regenerating the feed secret shows the new URL', async () => {
    const { props } = setup({ routes: { 'POST /feed-info/rotate': { token: 'fresh' } } });
    const publish = section('Publish your Flow schedule');
    expect(await within(publish).findByDisplayValue(/\/api\/feed\/feedtoken\.ics$/)).toBeInTheDocument();
    await userEvent.click(within(publish).getByRole('button', { name: 'Regenerate secret' }));
    expect(await within(publish).findByDisplayValue(/\/api\/feed\/fresh\.ics$/)).toBeInTheDocument();
    expect(props.notify).toHaveBeenCalledWith(expect.stringMatching(/New feed URL generated/));
  });

  it('adds a buddy and shows their shared secret', async () => {
    const { server, props } = setup({ routes: { 'POST /buddies': (req) => ({ id: 'b1', secret: 'generated', ...req.body }) } });
    const buddies = section('Buddies');
    await userEvent.type(within(buddies).getByLabelText('Name'), 'Sam');
    await userEvent.type(within(buddies).getByLabelText('Their Flow URL'), 'https://flow.sam.example');
    await userEvent.click(within(buddies).getByRole('button', { name: 'Add buddy' }));
    expect(lastCall(server, 'POST', '/buddies').body).toEqual({ name: 'Sam', url: 'https://flow.sam.example', secret: '' });
    expect(props.notify).toHaveBeenCalledWith('Buddy added — share the secret with Sam');
    expect(props.refresh).toHaveBeenCalled();
  });
});

describe('<Settings> unhappy paths', () => {
  it('a failed save is reported and the button comes back', async () => {
    const { props } = setup({ routes: { 'PUT /settings': fail(500, 'Database is locked') } });
    await userEvent.click(screen.getByRole('button', { name: 'Save & replan' }));
    expect(props.notify).toHaveBeenCalledWith("Couldn't save settings: Database is locked");
    expect(props.refresh).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save & replan' })).toBeEnabled();
  });

  it('the Ollama and Whisper tests show why they failed', async () => {
    setup({ routes: { 'POST /ai/test': fail(502, 'Ollama responded 404'), 'POST /ai/whisper-test': fail(502, 'No Whisper URL set') } });
    const ai = section('AI task capture (Ollama)');
    const [ollamaBtn, whisperBtn] = within(ai).getAllByRole('button', { name: 'Test connection' });
    await userEvent.click(ollamaBtn);
    expect(await within(ai).findByText('✖ Ollama responded 404')).toBeInTheDocument();
    await userEvent.click(whisperBtn);
    expect(await within(ai).findByText('✖ No Whisper URL set')).toBeInTheDocument();
  });

  it('a feed whose first sync fails is added with a warning', async () => {
    const { props } = setup({ routes: { 'POST /sources': { source: {}, sync: { ok: false, error: 'Feed responded 404' }, push: { ok: true } } } });
    const feeds = section('Calendar feeds');
    await userEvent.type(within(feeds).getByLabelText('Name'), 'Typo');
    await userEvent.type(within(feeds).getByLabelText('URL'), 'https://cal.example/nope.ics');
    await userEvent.click(within(feeds).getByRole('button', { name: 'Add & import' }));
    expect(await within(feeds).findByText('Added, but first sync failed: Feed responded 404')).toBeInTheDocument();
    expect(props.notify).not.toHaveBeenCalled();
  });

  it('a rejected feed keeps the form filled in and shows the reason', async () => {
    setup({ routes: { 'POST /sources': fail(400, 'Type must be ics or caldav') } });
    const feeds = section('Calendar feeds');
    await userEvent.type(within(feeds).getByLabelText('Name'), 'Work');
    await userEvent.type(within(feeds).getByLabelText('URL'), 'https://cal.example/work.ics');
    await userEvent.click(within(feeds).getByRole('button', { name: 'Add & import' }));
    expect(await within(feeds).findByText('Type must be ics or caldav')).toBeInTheDocument();
    expect(within(feeds).getByLabelText('Name')).toHaveValue('Work');
    expect(within(feeds).getByRole('button', { name: 'Add & import' })).toBeEnabled();
  });

  it('a feed with a sync error says so, and a failed manual sync is reported', async () => {
    const broken = { id: 's1', name: 'Work', type: 'ics', url: 'https://cal.example/work.ics', last_sync_ts: null, last_error: 'Feed responded 500' };
    const { props } = setup({ routes: { 'GET /sources': [broken], 'POST /sources/s1/sync': offline() } });
    const feeds = section('Calendar feeds');
    expect(await within(feeds).findByText('Last sync failed: Feed responded 500')).toBeInTheDocument();
    await userEvent.click(within(feeds).getByRole('button', { name: 'Sync' }));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('Sync failed: Failed to fetch'));
  });

  it('a feed that fails to be removed stays listed', async () => {
    const source = { id: 's1', name: 'Work', type: 'ics', url: 'https://cal.example/work.ics', last_sync_ts: Date.now(), last_error: null };
    const { props } = setup({ routes: { 'GET /sources': [source], 'DELETE /sources/s1': fail(500, 'Internal error') } });
    const feeds = section('Calendar feeds');
    await userEvent.click(await within(feeds).findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith("Couldn't remove the feed: Internal error"));
    expect(within(feeds).getByText('Work')).toBeInTheDocument();
    expect(props.refresh).not.toHaveBeenCalled();
  });

  it('a failed secret rotation keeps the old URL', async () => {
    const { props } = setup({ routes: { 'POST /feed-info/rotate': fail(500, 'Internal error') } });
    const publish = section('Publish your Flow schedule');
    await within(publish).findByDisplayValue(/feedtoken\.ics$/);
    await userEvent.click(within(publish).getByRole('button', { name: 'Regenerate secret' }));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith("Couldn't regenerate the feed URL: Internal error"));
    expect(within(publish).getByDisplayValue(/feedtoken\.ics$/)).toBeInTheDocument();
  });

  it('a rejected buddy shows the reason; a failed removal is reported', async () => {
    const sam = { id: 'b1', name: 'Sam', url: 'https://flow.sam.example', secret: 's' };
    const { props } = setup({
      buddies: [sam],
      routes: { 'POST /buddies': fail(400, 'Name and URL are required'), 'DELETE /buddies/b1': offline() },
    });
    const buddies = section('Buddies');
    await userEvent.type(within(buddies).getByLabelText('Name'), 'Kim');
    await userEvent.type(within(buddies).getByLabelText('Their Flow URL'), 'x');
    await userEvent.click(within(buddies).getByRole('button', { name: 'Add buddy' }));
    expect(await within(buddies).findByText('Name and URL are required')).toBeInTheDocument();
    await userEvent.click(within(buddies).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith("Couldn't remove the buddy: Failed to fetch"));
    expect(props.refresh).not.toHaveBeenCalled();
  });
});
