import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, within, waitFor, fireEvent } from '@testing-library/react';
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

  it('the voice model and voice are saved with the Whisper settings', async () => {
    const { server } = setup({ routes: { 'PUT /settings': { settings: {}, schedule: {} } } });
    const ai = section('AI task capture (Ollama)');
    expect(within(ai).getByLabelText('Voice model')).toHaveValue('');
    await userEvent.type(within(ai).getByLabelText('Voice model'), 'tts-1');
    await userEvent.type(within(ai).getByLabelText('Voice'), 'nova');
    await userEvent.click(screen.getByRole('button', { name: 'Save & replan' }));
    expect(lastCall(server, 'PUT', '/settings').body.whisper).toMatchObject({ ttsModel: 'tts-1', ttsVoice: 'nova' });
  });

  it('"Test voice" reads a sentence with the server\'s voice, or says why it can\'t', async () => {
    const play = vi.fn().mockResolvedValue();
    vi.stubGlobal('Audio', class { constructor() { this.play = () => { play(); setTimeout(() => this.onended(), 0); return Promise.resolve(); }; } pause() {} });
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    const replies = [
      new Response('MP3', { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }),
      new Response(JSON.stringify({ error: 'Text-to-speech responded 404: model not installed' }), { status: 502 }),
    ];
    const { server } = setup({ routes: { 'POST /ai/speech': () => replies.shift() } });
    const ai = section('AI task capture (Ollama)');
    await userEvent.click(within(ai).getByRole('button', { name: 'Test voice' }));
    expect(await within(ai).findByText('✔ Done')).toBeInTheDocument();
    expect(play).toHaveBeenCalledOnce();
    expect(lastCall(server, 'POST', '/ai/speech').body.text).toMatch(/how Flow will read your plan/);
    await userEvent.click(within(ai).getByRole('button', { name: 'Test voice' }));
    expect(await within(ai).findByText('✖ Text-to-speech responded 404: model not installed')).toBeInTheDocument();
    vi.unstubAllGlobals();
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

describe('<Settings> copying the feed URL', () => {
  const withClipboard = (clipboard) => Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
  afterEach(() => { delete navigator.clipboard; });

  const copy = async () => {
    const publish = section('Publish your Flow schedule');
    await within(publish).findByDisplayValue(/feedtoken\.ics$/);
    await userEvent.click(within(publish).getByRole('button', { name: 'Copy URL' }));
  };

  it('Copy URL puts the feed URL on the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue();
    withClipboard({ writeText });
    const { props } = setup();
    await copy();
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/api/feed/feedtoken.ics`);
    expect(props.notify).toHaveBeenCalledWith('Feed URL copied');
  });

  it('without clipboard access (plain http), Copy URL says to copy it by hand', async () => {
    withClipboard(undefined);
    const { props } = setup();
    await copy();
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith("Couldn't copy — select the URL and copy it yourself"));
    expect(props.notify).not.toHaveBeenCalledWith('Feed URL copied');
  });

  it('a refused clipboard write says to copy it by hand', async () => {
    withClipboard({ writeText: vi.fn().mockRejectedValue(new Error('NotAllowedError')) });
    const { props } = setup();
    await copy();
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith("Couldn't copy — select the URL and copy it yourself"));
    expect(props.notify).not.toHaveBeenCalledWith('Feed URL copied');
  });
});

describe('<Settings> more settings', () => {
  it('changed hours, Ollama and Whisper settings are all saved', async () => {
    const { server } = setup({ routes: { 'PUT /settings': { settings: {}, schedule: {} } } });
    const mondayTimes = (title) => within(within(section(title)).getByLabelText('Monday').closest('.workday-row')).getAllByDisplayValue(/:/);
    const [start, end] = mondayTimes('💼 Work hours');
    fireEvent.change(start, { target: { value: '08:30' } });
    fireEvent.change(end, { target: { value: '16:30' } });
    fireEvent.change(mondayTimes('🏠 Personal hours')[0], { target: { value: '18:00' } });
    await userEvent.click(within(section('🏠 Personal hours')).getByLabelText('Sunday'));
    const ai = section('AI task capture (Ollama)');
    await userEvent.type(within(ai).getByPlaceholderText('http://localhost:11434'), 'http://gpu:11434');
    await userEvent.type(within(ai).getByPlaceholderText('llama3.2'), 'qwen2.5');
    await userEvent.type(within(ai).getByPlaceholderText('http://localhost:8000'), 'http://gpu:8000');
    await userEvent.type(within(ai).getByPlaceholderText(/whisper-1/), 'whisper-1');
    await userEvent.click(screen.getByRole('button', { name: 'Save & replan' }));
    const body = lastCall(server, 'PUT', '/settings').body;
    expect(body.workHours.mon).toEqual({ enabled: true, start: '08:30', end: '16:30' });
    expect(body.personalHours.mon.start).toBe('18:00');
    expect(body.personalHours.sun.enabled).toBe(false);
    expect(body.ollama).toEqual({ url: 'http://gpu:11434', model: 'qwen2.5' });
    expect(body.whisper).toEqual({ url: 'http://gpu:8000', model: 'whisper-1' });
  });

  it('settings saved before AI capture existed start with empty AI fields', () => {
    const data = sampleData();
    installFakeServer({ data });
    const { ollama: _o, whisper: _w, ...old } = data.settings;
    render(<Settings settings={old} buddies={[]} refresh={vi.fn()} notify={vi.fn()} />);
    const ai = section('AI task capture (Ollama)');
    expect(within(ai).getByPlaceholderText('http://localhost:11434')).toHaveValue('');
    expect(within(ai).getByPlaceholderText('http://localhost:8000')).toHaveValue('');
  });

  it('the Ollama test says when no models are pulled yet', async () => {
    setup({ routes: { 'POST /ai/test': { ok: true, models: [] } } });
    const ai = section('AI task capture (Ollama)');
    await userEvent.click(within(ai).getAllByRole('button', { name: 'Test connection' })[0]);
    expect(await within(ai).findByText('✔ Connected. Models: (none pulled yet)')).toBeInTheDocument();
  });

  it('the Whisper test lists models when the server reports them, otherwise just says reachable', async () => {
    const answers = [{ ok: true, models: ['whisper-1', 'small', 'medium', 'large'] }, { ok: true }];
    setup({ routes: { 'POST /ai/whisper-test': () => answers.shift() } });
    const ai = section('AI task capture (Ollama)');
    const testWhisper = () => userEvent.click(within(ai).getAllByRole('button', { name: 'Test connection' })[1]);
    await testWhisper();
    expect(await within(ai).findByText('✔ Reachable. Models: whisper-1, small, medium')).toBeInTheDocument();
    await testWhisper();
    expect(await within(ai).findByText('✔ Reachable')).toBeInTheDocument();
  });

  it('focusing the feed URL selects it for copying', async () => {
    setup();
    const input = await within(section('Publish your Flow schedule')).findByDisplayValue(/feedtoken\.ics$/);
    fireEvent.focus(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
  });

  it('a two-way feed is tagged, a manual sync reports its result, and removing it replans', async () => {
    const source = { id: 's1', name: 'Nextcloud', type: 'caldav', url: 'https://dav.example/cal/', push_enabled: 1, last_sync_ts: Date.now(), last_error: null };
    let sources = [source];
    const syncs = [{ sync: { ok: true, imported: 4 } }, { sync: { ok: false, error: 'Feed responded 404' } }];
    const { server, props } = setup({
      routes: {
        'GET /sources': () => sources,
        'POST /sources/s1/sync': () => syncs.shift(),
        'DELETE /sources/s1': () => { sources = []; return {}; },
      },
    });
    const feeds = section('Calendar feeds');
    expect(await within(feeds).findByText('TWO-WAY')).toBeInTheDocument();
    await userEvent.click(within(feeds).getByRole('button', { name: 'Sync' }));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('Synced 4 events'));
    await userEvent.click(within(feeds).getByRole('button', { name: 'Sync' }));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith('Sync failed: Feed responded 404'));
    const refreshes = props.refresh.mock.calls.length;
    await userEvent.click(within(feeds).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(within(feeds).queryByText('Nextcloud')).toBeNull());
    expect(props.refresh).toHaveBeenCalledTimes(refreshes + 1);
    expect(lastCall(server, 'DELETE', '/sources/s1')).toBeDefined();
  });

  it('feeds and the feed URL that fail to load leave their sections empty', async () => {
    setup({ routes: { 'GET /sources': offline(), 'GET /feed-info': fail(500, 'Internal error') } });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(within(section('Calendar feeds')).queryByRole('button', { name: 'Sync' })).toBeNull();
    expect(within(section('Publish your Flow schedule')).queryByRole('button', { name: 'Copy URL' })).toBeNull();
  });

  it('a buddy can be given a chosen secret, and removing a buddy replans', async () => {
    const sam = { id: 'b1', name: 'Sam', url: 'https://flow.sam.example', secret: 's' };
    const { server, props } = setup({ buddies: [sam], routes: { 'POST /buddies': (req) => ({ id: 'b2', ...req.body }), 'DELETE /buddies/b1': {} } });
    const buddies = section('Buddies');
    await userEvent.type(within(buddies).getByLabelText('Name'), 'Kim');
    await userEvent.type(within(buddies).getByLabelText('Their Flow URL'), 'https://flow.kim.example');
    await userEvent.type(within(buddies).getByLabelText(/Shared secret/), 'garden-gnome');
    await userEvent.click(within(buddies).getByRole('button', { name: 'Add buddy' }));
    expect(lastCall(server, 'POST', '/buddies').body.secret).toBe('garden-gnome');
    const refreshes = props.refresh.mock.calls.length;
    await userEvent.click(within(buddies).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(props.refresh).toHaveBeenCalledTimes(refreshes + 1));
    expect(lastCall(server, 'DELETE', '/buddies/b1')).toBeDefined();
  });
});

describe('<Settings> time zone', () => {
  const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const save = () => userEvent.click(screen.getByRole('button', { name: 'Save & replan' }));

  it('follows the device by default; turning that off lets you pick a zone', async () => {
    const { server } = setup({ routes: { 'PUT /settings': { settings: {} } } });
    const tz = section('🌍 Time zone');
    const follow = within(tz).getByRole('checkbox', { name: /Follow this device's time zone/ });
    const zone = within(tz).getByRole('combobox', { name: 'Time zone' });
    expect(follow).toBeChecked();
    expect(zone).toBeDisabled();
    expect(zone).toHaveValue(device);
    expect(tz.querySelectorAll('datalist option').length).toBeGreaterThan(100);
    await userEvent.click(follow);
    expect(zone).toBeEnabled();
    fireEvent.change(zone, { target: { value: 'Asia/Tokyo' } });
    await save();
    expect(lastCall(server, 'PUT', '/settings').body).toMatchObject({ timeZone: 'Asia/Tokyo', autoTimeZone: false });
  });

  it('turning following back on goes back to the device zone', async () => {
    const data = sampleData();
    Object.assign(data.settings, { timeZone: 'Asia/Tokyo', autoTimeZone: false });
    const server = installFakeServer({ data, routes: { 'PUT /settings': { settings: {} } } });
    render(<Settings settings={data.settings} buddies={[]} refresh={vi.fn().mockResolvedValue()} notify={vi.fn()} />);
    const tz = section('🌍 Time zone');
    expect(within(tz).getByRole('combobox', { name: 'Time zone' })).toHaveValue('Asia/Tokyo');
    await userEvent.click(within(tz).getByRole('checkbox'));
    await save();
    expect(lastCall(server, 'PUT', '/settings').body).toMatchObject({ timeZone: device, autoTimeZone: true });
  });

  it('settings without a zone start from the device zone', () => {
    const data = sampleData();
    delete data.settings.timeZone;
    installFakeServer({ data });
    render(<Settings settings={data.settings} buddies={[]} refresh={vi.fn()} notify={vi.fn()} />);
    expect(within(section('🌍 Time zone')).getByRole('combobox', { name: 'Time zone' })).toHaveValue(device);
  });
});
