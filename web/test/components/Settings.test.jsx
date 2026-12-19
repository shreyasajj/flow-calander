import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, within, waitFor, fireEvent, act, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Settings from '../../src/components/Settings.jsx';
import { installFakeServer, sampleData, fail, offline, placeRow, placesReply, DENTAL, readingRow, signalsReply } from '../fakeServer.js';
import UndoBar from '../../src/components/UndoBar.jsx';
import { setPlatform } from '../../src/platform.js';

function setup({ routes = {}, buddies = [], auth = { required: true, authenticated: true }, dayInfo, settings } = {}) {
  const data = sampleData();
  const server = installFakeServer({ data, routes });
  const props = { settings: settings ?? data.settings, buddies, auth, refresh: vi.fn().mockResolvedValue(), notify: vi.fn(), dayInfo };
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

  it('a calendar\'s own address: the one found is shown, and the owner can give one, "none", or clear it (review M9)', async () => {
    let sources = [{ id: 's1', name: 'Partner', type: 'ics', url: 'https://cal.example/p.ics', own_address: 'partner@example.com', own_address_given: null }];
    const { server, props } = setup({
      routes: {
        'GET /sources': () => sources,
        'PATCH /sources/s1': ({ body }) => {
          sources = [{ ...sources[0], own_address_given: body.own_address, own_address: body.own_address === 'none' ? null : body.own_address ?? 'partner@example.com' }];
          return { source: sources[0], sync: { ok: true } };
        },
      },
    });
    const feeds = section('Calendar feeds');
    expect(await within(feeds).findByText('Your address in this calendar: partner@example.com, found from the calendar. If it is not yours, give yours.')).toBeInTheDocument();
    const field = within(feeds).getByLabelText('Your address in Partner');
    await userEvent.type(field, ' me@example.com ');
    await userEvent.click(within(feeds).getByRole('button', { name: 'Save address' }));
    expect(lastCall(server, 'PATCH', '/sources/s1').body).toEqual({ own_address: 'me@example.com' });
    expect(props.notify).toHaveBeenCalledWith('Saved the address for Partner');
    expect(await within(feeds).findByText('Your address in this calendar: me@example.com.')).toBeInTheDocument();
    expect(props.refresh).toHaveBeenCalled();
    await userEvent.clear(field);
    await userEvent.type(field, 'none');
    await userEvent.click(within(feeds).getByRole('button', { name: 'Save address' }));
    expect(await within(feeds).findByText('Your address in this calendar: none. Nothing from it is treated as declined.')).toBeInTheDocument();
    await userEvent.clear(field);
    await userEvent.click(within(feeds).getByRole('button', { name: 'Save address' }));
    expect(lastCall(server, 'PATCH', '/sources/s1').body).toEqual({ own_address: null });
    expect(await within(feeds).findByText(/partner@example.com, found from the calendar/)).toBeInTheDocument();
  });

  it('a calendar with no address known says so; a refused address says why', async () => {
    setup({ routes: { 'GET /sources': [{ id: 's1', name: 'Other', type: 'ics', url: 'https://cal.example/o.ics', own_address: null, own_address_given: null }], 'PATCH /sources/s1': fail(400, 'The calendar\'s own address must be an email address, "none", or null') } });
    const feeds = section('Calendar feeds');
    expect(await within(feeds).findByText('Your address in this calendar: not known. Nothing from it is treated as declined.')).toBeInTheDocument();
    await userEvent.type(within(feeds).getByLabelText('Your address in Other'), 'me');
    await userEvent.click(within(feeds).getByRole('button', { name: 'Save address' }));
    expect(await within(feeds).findByText(/must be an email address/)).toBeInTheDocument();
  });

  it('the calendar section says how many events ahead Flow plans over; an older server says nothing (review: E2 visibility)', async () => {
    setup({ routes: { 'GET /status': { plan: { events_not_held: 2 } } } });
    expect(await screen.findByText('2 events ahead are marked free or declined: they are not announced, and Flow plans over them.')).toBeInTheDocument();
    cleanup();
    setup({ routes: { 'GET /status': { plan: { events_not_held: 1 } } } });
    expect(await screen.findByText('1 event ahead is marked free or declined: it is not announced, and Flow plans over it.')).toBeInTheDocument();
    cleanup();
    const server = setup({ routes: { 'GET /status': { plan: {} } } }).server;
    await waitFor(() => expect(server.calls.some((c) => c.path === '/status')).toBe(true));
    expect(screen.queryByText(/Flow plans over/)).toBeNull();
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
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(5)); // feeds, feed URL, tokens, what Flow does by itself (6a) and the events it plans over (8a)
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

const INTEGRATIONS = 'Home Assistant and other voice devices';
const SECRET = 'flow_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcdefg';

/** A server that keeps the tokens it creates, as the real one does: listed without their secret. */
function tokenRoutes(initial = []) {
  let tokens = initial;
  return {
    'GET /tokens': () => tokens,
    'POST /tokens': (req) => {
      const row = { id: `k${tokens.length + 1}`, name: req.body.name, scopes: req.body.scopes, created_at: Date.now(), last_used_at: null, revoked_at: null };
      tokens = [row, ...tokens];
      return { id: row.id, name: row.name, scopes: row.scopes, created_at: row.created_at, token: SECRET };
    },
    'DELETE /tokens/k1': () => { tokens = tokens.map((t) => (t.id === 'k1' ? { ...t, revoked_at: Date.now() } : t)); return { ok: true }; },
  };
}

describe('<Settings> integrations', () => {
  const withClipboard = (clipboard) => Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
  afterEach(() => { delete navigator.clipboard; vi.restoreAllMocks(); });

  it('a token for Home Assistant is created with one button and shown once', async () => {
    const { server } = setup({ routes: tokenRoutes() });
    const integrations = (await screen.findByRole('heading', { name: INTEGRATIONS })).closest('section');
    expect(within(integrations).getByLabelText('Name')).toHaveValue('Home Assistant');
    expect(within(integrations).queryByRole('checkbox')).toBeNull();
    await userEvent.click(within(integrations).getByRole('button', { name: 'Create token' }));
    expect(lastCall(server, 'POST', '/tokens').body).toEqual({ name: 'Home Assistant', scopes: ['say', 'read', 'signals', 'notify'] });
    expect(await within(integrations).findByDisplayValue(SECRET)).toBeInTheDocument();
    expect(within(integrations).getByText(`flow_token: "Bearer ${SECRET}"`)).toBeInTheDocument();
    expect(within(integrations).getByText('This is shown once. Flow keeps only a fingerprint of it.')).toBeInTheDocument();
    // The new token is listed by name, without its secret.
    expect(within(integrations).getByText('never used')).toBeInTheDocument();
    await userEvent.click(within(integrations).getByRole('button', { name: 'Done' }));
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(within(integrations).getByText('Home Assistant')).toBeInTheDocument();
    expect(JSON.stringify({ ...localStorage })).not.toContain(SECRET);
  });

  it('the token can be copied', async () => {
    const writeText = vi.fn().mockResolvedValue();
    withClipboard({ writeText });
    const { props } = setup({ routes: tokenRoutes() });
    await userEvent.click(await screen.findByRole('button', { name: 'Create token' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Copy token' }));
    expect(writeText).toHaveBeenCalledWith(SECRET);
    expect(props.notify).toHaveBeenCalledWith('Token copied');
  });

  it('copying that fails says so', async () => {
    withClipboard({ writeText: vi.fn().mockRejectedValue(new Error('NotAllowedError')) });
    const { props } = setup({ routes: tokenRoutes() });
    await userEvent.click(await screen.findByRole('button', { name: 'Create token' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Copy token' }));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith("Couldn't copy — select the token and copy it yourself"));
    // Focusing the field selects the whole token for copying by hand.
    const field = screen.getByDisplayValue(SECRET);
    fireEvent.focus(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, SECRET.length]);
  });

  it('existing tokens are listed with when they were last used, revoked ones are not', async () => {
    const now = Date.now();
    setup({ routes: tokenRoutes([
      { id: 'k3', name: 'Kitchen speaker', scopes: ['say'], created_at: now, last_used_at: null, revoked_at: null },
      { id: 'k2', name: 'Old tablet', scopes: ['say'], created_at: now - 10 * 86400000, last_used_at: now - 86400000, revoked_at: now - 3600000 },
      { id: 'k1', name: 'Home Assistant', scopes: ['say', 'read'], created_at: now - 86400000, last_used_at: now - 3 * 60000, revoked_at: null },
    ]) });
    const integrations = (await screen.findByRole('heading', { name: INTEGRATIONS })).closest('section');
    const ha = (await within(integrations).findByText('Home Assistant')).closest('.list-row');
    expect(within(ha).getByText('last used 3m ago')).toBeInTheDocument();
    const kitchen = within(integrations).getByText('Kitchen speaker').closest('.list-row');
    expect(within(kitchen).getByText('never used')).toBeInTheDocument();
    expect(within(integrations).queryByText('Old tablet')).toBeNull();
  });

  it('revoking asks first, then removes the token from the list', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { server } = setup({ routes: tokenRoutes([{ id: 'k1', name: 'Home Assistant', scopes: ['say'], created_at: Date.now(), last_used_at: null, revoked_at: null }]) });
    const integrations = (await screen.findByRole('heading', { name: INTEGRATIONS })).closest('section');
    await userEvent.click(await within(integrations).findByRole('button', { name: 'Revoke' }));
    expect(confirm).toHaveBeenCalledWith('Home Assistant will stop working with Flow until you give it a new token.');
    expect(lastCall(server, 'DELETE', '/tokens/k1')).toBeDefined();
    await waitFor(() => expect(within(integrations).queryByText('Home Assistant')).toBeNull());
  });

  it('declining the question revokes nothing', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { server } = setup({ routes: tokenRoutes([{ id: 'k1', name: 'Home Assistant', scopes: ['say'], created_at: Date.now(), last_used_at: null, revoked_at: null }]) });
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    expect(lastCall(server, 'DELETE', '/tokens/k1')).toBeUndefined();
    expect(screen.getByText('Home Assistant')).toBeInTheDocument();
  });

  it('a revocation that fails is reported and the token stays listed', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { props } = setup({ routes: { ...tokenRoutes([{ id: 'k1', name: 'Home Assistant', scopes: ['say'], created_at: Date.now(), last_used_at: null, revoked_at: null }]), 'DELETE /tokens/k1': offline() } });
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith("Couldn't revoke the token: Failed to fetch"));
    expect(screen.getByText('Home Assistant')).toBeInTheDocument();
  });

  it('a refusal from the server is shown', async () => {
    setup({ routes: { 'POST /tokens': fail(400, 'Name must be 1 to 60 characters') } });
    const integrations = (await screen.findByRole('heading', { name: INTEGRATIONS })).closest('section');
    await userEvent.clear(within(integrations).getByLabelText('Name'));
    await userEvent.type(within(integrations).getByLabelText('Name'), 'x');
    await userEvent.click(within(integrations).getByRole('button', { name: 'Create token' }));
    expect(await within(integrations).findByText('Name must be 1 to 60 characters')).toBeInTheDocument();
    expect(within(integrations).queryByRole('button', { name: 'Copy token' })).toBeNull();
    expect(within(integrations).getByRole('button', { name: 'Create token' })).toBeEnabled();
  });

  it('an older server shows no token section', async () => {
    const { server, props } = setup({ routes: { 'GET /tokens': fail(404, 'not found'), 'PUT /settings': { settings: {} } } });
    await waitFor(() => expect(lastCall(server, 'GET', '/tokens')).toBeDefined());
    await act(async () => {});
    expect(screen.queryByRole('heading', { name: INTEGRATIONS })).toBeNull();
    expect(screen.queryByText("Couldn't load tokens")).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save & replan' }));
    expect(props.notify).toHaveBeenCalledWith('Settings saved — schedule replanned');
  });

  it('a server without sign-in explains why tokens are unavailable', async () => {
    setup({ auth: { required: false, authenticated: true } });
    await screen.findByRole('heading', { name: INTEGRATIONS });
    const notices = screen.getAllByText(/This server has no sign-in, so anyone who can reach it can read and change everything/);
    expect(notices).toHaveLength(2);
    expect(notices[0].closest('section')).toBeNull(); // the first one is at the top of Settings
    expect(within(section(INTEGRATIONS)).getByText(/tokens for Home Assistant can be created after that/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create token' })).toBeNull();
  });

  it('a protected server shows no notice about sign-in', async () => {
    setup();
    await screen.findByRole('heading', { name: INTEGRATIONS });
    expect(screen.queryByText(/This server has no sign-in/)).toBeNull();
  });

  it('tokens that cannot be loaded do not break Settings', async () => {
    const { props } = setup({ routes: { 'GET /tokens': fail(500, 'Internal error'), 'PUT /settings': { settings: {} } } });
    const integrations = (await screen.findByText("Couldn't load tokens")).closest('section');
    expect(within(integrations).queryByRole('button', { name: 'Create token' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save & replan' }));
    expect(props.notify).toHaveBeenCalledWith('Settings saved — schedule replanned');
  });
});

describe('<Settings> buddy secrets', () => {
  const withClipboard = (clipboard) => Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
  afterEach(() => { delete navigator.clipboard; });

  it("a new buddy's secret is shown once and can be copied", async () => {
    const writeText = vi.fn().mockResolvedValue();
    withClipboard({ writeText });
    const { props } = setup({ routes: { 'POST /buddies': (req) => ({ id: 'b1', ...req.body, secret: 'generated-secret' }) } });
    const buddies = section('Buddies');
    await userEvent.type(within(buddies).getByLabelText('Name'), 'Sam');
    await userEvent.type(within(buddies).getByLabelText('Their Flow URL'), 'https://flow.sam.example');
    await userEvent.click(within(buddies).getByRole('button', { name: 'Add buddy' }));
    expect(await within(buddies).findByDisplayValue('generated-secret')).toBeInTheDocument();
    expect(within(buddies).getByText('Share this secret with Sam. It is shown once.')).toBeInTheDocument();
    await userEvent.click(within(buddies).getByRole('button', { name: 'Copy secret' }));
    expect(writeText).toHaveBeenCalledWith('generated-secret');
    expect(props.notify).toHaveBeenCalledWith('Secret copied');
    await userEvent.click(within(buddies).getByRole('button', { name: 'Done' }));
    expect(document.body.innerHTML).not.toContain('generated-secret');
  });

  it('copying a buddy secret that fails says so', async () => {
    withClipboard(undefined);
    const { props } = setup({ routes: { 'POST /buddies': (req) => ({ id: 'b1', ...req.body, secret: 'generated-secret' }) } });
    const buddies = section('Buddies');
    await userEvent.type(within(buddies).getByLabelText('Name'), 'Sam');
    await userEvent.type(within(buddies).getByLabelText('Their Flow URL'), 'https://flow.sam.example');
    await userEvent.click(within(buddies).getByRole('button', { name: 'Add buddy' }));
    await userEvent.click(await within(buddies).findByRole('button', { name: 'Copy secret' }));
    await waitFor(() => expect(props.notify).toHaveBeenCalledWith("Couldn't copy — select the secret and copy it yourself"));
  });

  it('buddies are listed without secrets', () => {
    // An older server still sends the secret in the list; it is not shown.
    setup({ buddies: [{ id: 'b1', name: 'Sam', url: 'https://flow.sam.example', secret: 'old-server-secret' }] });
    const buddies = section('Buddies');
    expect(within(buddies).getByText('Sam')).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain('old-server-secret');
    expect(within(buddies).getByText(/lost the secret\? Remove the buddy and add them again/i)).toBeInTheDocument();
  });
});

describe('<Settings> hours past midnight and refused rows (a server from P4 on)', () => {
  const p4 = () => sampleData().day;
  const times = (row) => within(row).getAllByDisplayValue(/:/);
  const rowOf = (area, day) => within(section(area)).getByLabelText(day).closest('.workday-row');

  it('an end before the start means the next day and is sent as overnight', async () => {
    const { server } = setup({ dayInfo: p4(), routes: { 'PUT /settings': { settings: {}, schedule: {} } } });
    const monday = rowOf('💼 Work hours', 'Monday');
    expect(within(monday).queryByText('ends the next day')).toBeNull();
    const [start, end] = times(monday);
    fireEvent.change(start, { target: { value: '20:00' } });
    fireEvent.change(end, { target: { value: '02:00' } });
    expect(within(monday).getByText('ends the next day')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save & replan' }));
    const put = lastCall(server, 'PUT', '/settings');
    expect(put.body.workHours.mon).toEqual({ enabled: true, start: '20:00', end: '02:00', overnight: true });
    expect(put.body.workHours.tue).toEqual({ enabled: true, start: '09:00', end: '17:00' });
  });

  it('on an older server it is sent as it always was', async () => {
    const { server } = setup({ routes: { 'PUT /settings': { settings: {}, schedule: {} } } });
    const monday = rowOf('💼 Work hours', 'Monday');
    fireEvent.change(times(monday)[0], { target: { value: '20:00' } });
    fireEvent.change(times(monday)[1], { target: { value: '02:00' } });
    expect(within(monday).queryByText('ends the next day')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save & replan' }));
    expect(lastCall(server, 'PUT', '/settings').body.workHours.mon).toEqual({ enabled: true, start: '20:00', end: '02:00' });
    expect(screen.queryByRole('heading', { name: 'Day shape' })).toBeNull();
  });

  it('a day the server calls overnight shows it, and stops being overnight when its end moves after its start', async () => {
    const settings = sampleData().settings;
    settings.personalHours = { ...settings.personalHours, fri: { enabled: true, start: '20:00', end: '02:00', overnight: true } };
    const { server } = setup({ dayInfo: p4(), settings, routes: { 'PUT /settings': { settings: {}, schedule: {} } } });
    const friday = rowOf('🏠 Personal hours', 'Friday');
    expect(within(friday).getByText('ends the next day')).toBeInTheDocument();
    fireEvent.change(times(friday)[1], { target: { value: '23:00' } });
    expect(within(friday).queryByText('ends the next day')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Save & replan' }));
    expect(lastCall(server, 'PUT', '/settings').body.personalHours.fri).toEqual({ enabled: true, start: '20:00', end: '23:00' });
  });

  it('a refused hours row is marked', async () => {
    const refusal = () => new Response(JSON.stringify({
      error: 'Invalid setting: workHours.mon.end', code: 'invalid_request', fields: { 'workHours.mon.end': 'invalid' },
    }), { status: 400 });
    const { props } = setup({ dayInfo: p4(), routes: { 'PUT /settings': refusal } });
    await userEvent.click(screen.getByRole('button', { name: 'Save & replan' }));
    const monday = rowOf('💼 Work hours', 'Monday');
    await waitFor(() => expect(monday).toHaveClass('invalid'));
    expect(within(monday).getByText("Flow can't use these times")).toBeInTheDocument();
    expect(rowOf('🏠 Personal hours', 'Monday')).not.toHaveClass('invalid');
    expect(props.notify).toHaveBeenCalledWith("Couldn't save settings: Invalid setting: workHours.mon.end");
  });

  it('the day shape section follows the hours on a server from P4 on', async () => {
    setup({ dayInfo: p4(), routes: { 'GET /profile': { version: 1, values: { day_shape: { value: false, source: 'migrated', default: true } }, transitions: [] } } });
    expect(await screen.findByRole('heading', { name: 'Day shape' })).toBeInTheDocument();
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(headings.indexOf('Day shape')).toBe(headings.indexOf('🏠 Personal hours') + 1);
  });
});

describe('<Settings> what the model is sent (a server from 9a on, can.assistant)', () => {
  const SENT = (local) => ({
    prompts: [
      { id: 'sort', said: 'When Flow sorts a thought, the model is sent the thought, today\'s date and the names of your projects.', holds: ['The thought being sorted'] },
      { id: 'draft', said: 'When the dialog drafts a task or an event, the model is sent what you said in it.', holds: ['The sentences of this dialog'], extra: 'a newer field' },
    ],
    never: ['What you told Flow to remember', 'Tokens and settings'],
    address_local: local,
  });
  const render9a = (routes, over = {}) => {
    const data = sampleData();
    const server = installFakeServer({ data, routes });
    render(<Settings settings={data.settings} buddies={[]} auth={{ required: false }} refresh={vi.fn()} notify={vi.fn()} canAssistant {...over} />);
    return server;
  };
  const OUTSIDE = 'This address is not on your network. What you say, your projects\' names and the titles of your events and planned work are sent there.';

  it('the list of what is sent is the server\'s, in its words, with what is never sent', async () => {
    render9a({ 'GET /ai/sent': SENT(true) });
    const ai = section('AI task capture (Ollama)');
    expect(await within(ai).findByText('When Flow sorts a thought, the model is sent the thought, today\'s date and the names of your projects.')).toBeInTheDocument();
    expect(within(ai).getByText('What the model is sent').tagName).toBe('SUMMARY');
    expect(within(ai).getByText('When the dialog drafts a task or an event, the model is sent what you said in it.')).toBeInTheDocument();
    expect(within(ai).getByText('What you told Flow to remember')).toBeInTheDocument();
    expect(within(ai).getByText('Tokens and settings')).toBeInTheDocument();
    expect(within(ai).getByText(/Nothing leaves your machines/)).toBeInTheDocument();
  });

  it('an address outside the network shows the line, and no longer says nothing leaves; a local one or none does not', async () => {
    render9a({ 'GET /ai/sent': SENT(false) });
    expect(await screen.findByText(OUTSIDE)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing leaves your machines/)).toBeNull();
    cleanup();
    render9a({ 'GET /ai/sent': SENT(null) });
    await screen.findByText(/When Flow sorts a thought/);
    expect(screen.queryByText(OUTSIDE)).toBeNull();
  });

  const SPEECH_OUTSIDE = 'This address is not on your network. What you say is sent there to be written down.';

  it('review M7: a speech address outside the network says so, and no line says nothing leaves; a server without speech_local is read as before', async () => {
    render9a({ 'GET /ai/sent': { ...SENT(true), speech_local: false } });
    expect(await screen.findByText(SPEECH_OUTSIDE)).toBeInTheDocument();
    expect(within(section('Local speech-to-text (Whisper)')).getByText(SPEECH_OUTSIDE)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing leaves your machines/)).toBeNull();
    cleanup();
    render9a({ 'GET /ai/sent': SENT(true) });
    await screen.findByText(/Nothing leaves your machines/);
    expect(screen.queryByText(SPEECH_OUTSIDE)).toBeNull();
  });

  it('review M7: saving reads again what is sent, so a new address is judged at once', async () => {
    let local = true;
    const server = render9a({ 'GET /ai/sent': () => ({ ...SENT(true), speech_local: local }), 'PUT /settings': () => { local = false; return { settings: {}, schedule: {} }; } });
    await screen.findByText(/Nothing leaves your machines/);
    await userEvent.click(screen.getByRole('button', { name: 'Save & replan' }));
    expect(await screen.findByText(SPEECH_OUTSIDE)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing leaves your machines/)).toBeNull();
    expect(server.calls.filter((c) => c.path === '/ai/sent')).toHaveLength(2);
  });

  it('what is sent is folded closed; the line about an address outside the network stays in view', async () => {
    render9a({ 'GET /ai/sent': SENT(false) });
    const outside = await screen.findByText(OUTSIDE);
    expect(outside.closest('details')).toBeNull();
    const fold = screen.getByText('What the model is sent').closest('details');
    expect(fold).not.toBeNull();
    expect(fold.open).toBe(false);
    expect(within(fold).getByText('Tokens and settings')).toBeInTheDocument();
  });

  it('a list that cannot be read, or an older server: no such part, nothing said', async () => {
    const server = render9a({ 'GET /ai/sent': fail(500, 'boom') });
    await waitFor(() => expect(server.calls.some((c) => c.path === '/ai/sent')).toBe(true));
    expect(screen.queryByText('What the model is sent')).toBeNull();
    cleanup();
    const older = render9a({ 'GET /ai/sent': SENT(false) }, { canAssistant: false });
    expect(screen.getByRole('heading', { name: 'AI task capture (Ollama)' })).toBeInTheDocument();
    expect(older.calls.some((c) => c.path === '/ai/sent')).toBe(false);
    expect(screen.queryByText(OUTSIDE)).toBeNull();
  });
});

describe('<Settings> Ways there (a server from 12a on, can.places)', () => {
  const HARBOUR = placeRow({ key: 'harbour offices, room 2', label: 'Harbour Offices, Room 2', before_minutes: 15, after_minutes: 15, events_ahead: 1 });
  const ways = () => section('Ways there');
  const sent = (server, method, path) => server.calls.filter((c) => c.method === method && c.path === path).map((c) => c.body);
  /** Settings on a server that remembers places: GET /places answers `reply()` each time it is read. */
  const withPlaces = (reply, routes = {}, more = {}) => {
    const data = sampleData();
    const server = installFakeServer({ data, routes: { 'GET /places': () => reply(), ...routes } });
    const props = { settings: data.settings, buddies: [], auth: { required: true, authenticated: true }, refresh: vi.fn().mockResolvedValue(), notify: vi.fn(), canPlaces: true, ...more };
    const view = render(<><Settings {...props} /><UndoBar onUndone={vi.fn()} /></>);
    return { server, props, view };
  };
  const reads = (server) => server.calls.filter((c) => c.method === 'GET' && c.path === '/places').length;

  it('none remembered: one sentence and the switch, on; no Clear all', async () => {
    withPlaces(() => placesReply());
    expect(await within(await waitFor(ways)).findByText('Flow remembers how long it takes to get to a place the first time you say. None so far.')).toBeInTheDocument();
    expect(within(ways()).getByLabelText('Keep where my events are')).toBeChecked();
    expect(within(ways()).queryByRole('button', { name: /Clear/ })).toBeNull();
    expect(within(ways()).queryByRole('button', { name: /Add/ })).toBeNull();
  });

  it('each way: its label and two numbers, changed on leaving the field through PUT /places, with Undo; the same numbers send nothing', async () => {
    const { server, props } = withPlaces(() => placesReply([placeRow()]), {
      'PUT /places': { place: placeRow({ before_minutes: 45 }), changed_events: 2, schedule: { blocks: [] }, journal: { id: 'j1', summary: 'A remembered way there changed', undoable: true } },
    });
    const there = await within(await waitFor(ways)).findByLabelText(`Minutes to get to ‘${DENTAL}’`);
    expect(within(ways()).getByText(DENTAL)).toBeInTheDocument();
    expect(there).toHaveValue(40);
    expect(within(ways()).getByLabelText(`Minutes to get back from ‘${DENTAL}’`)).toHaveValue(30);
    // Only one way: no Clear all.
    expect(within(ways()).getAllByRole('button', { name: /Clear/ }).map((b) => b.textContent)).toEqual(['Clear']);
    fireEvent.blur(there);
    expect(sent(server, 'PUT', '/places')).toEqual([]);
    await userEvent.clear(there);
    await userEvent.type(there, '45');
    fireEvent.blur(there);
    await waitFor(() => expect(sent(server, 'PUT', '/places')).toEqual([{ key: DENTAL.toLowerCase(), before_minutes: 45, after_minutes: 30 }]));
    expect(await screen.findByRole('status')).toHaveTextContent('A remembered way there changed · Undo');
    expect(props.refresh).toHaveBeenCalled();
  });

  it('a change refused says why, and the list is read again', async () => {
    const { server } = withPlaces(() => placesReply([placeRow()]), { 'PUT /places': fail(400, 'The way was not changed') });
    const there = await within(await waitFor(ways)).findByLabelText(`Minutes to get to ‘${DENTAL}’`);
    await userEvent.clear(there);
    await userEvent.type(there, '300');
    fireEvent.blur(there);
    expect(await within(ways()).findByText("Couldn't change it: The way was not changed")).toBeInTheDocument();
    await waitFor(() => expect(within(ways()).getByLabelText(`Minutes to get to ‘${DENTAL}’`)).toHaveValue(40));
    expect(reads(server)).toBe(2);
  });

  it('Clear removes one way; with two or more, Clear all removes every one', async () => {
    let list = [placeRow(), HARBOUR];
    const { server } = withPlaces(() => placesReply(list), {
      'POST /places/clear': (req) => {
        list = req.body.all ? [] : list.filter((p) => p.key !== req.body.key);
        return { ok: true, removed: 1, schedule: { blocks: [] }, journal: { id: 'j2', summary: 'Cleared a remembered way there', undoable: false } };
      },
    });
    await within(await waitFor(ways)).findByText(DENTAL);
    const rows = within(ways()).getAllByRole('listitem');
    await userEvent.click(within(rows[0]).getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(within(ways()).queryByText(DENTAL)).toBeNull());
    list = [placeRow(), HARBOUR];
    cleanup();
    const again = withPlaces(() => placesReply(list), { 'POST /places/clear': (req) => { list = []; return { ok: true, removed: 2, body: req.body }; } });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await userEvent.click(await within(await waitFor(ways)).findByRole('button', { name: 'Clear all' }));
    expect(await within(ways()).findByText(/None so far/)).toBeInTheDocument();
    expect(sent(server, 'POST', '/places/clear')).toEqual([{ key: DENTAL.toLowerCase() }]);
    expect(sent(again.server, 'POST', '/places/clear')).toEqual([{ all: true }]);
    confirm.mockRestore();
  });

  it('Clear all asks first, naming how many; declined, nothing is sent', async () => {
    const { server } = withPlaces(() => placesReply([placeRow(), HARBOUR]), { 'POST /places/clear': { ok: true, removed: 2 } });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await userEvent.click(await within(await waitFor(ways)).findByRole('button', { name: 'Clear all' }));
    expect(confirm).toHaveBeenCalledWith('This removes all 2 remembered ways. It cannot be undone.');
    expect(sent(server, 'POST', '/places/clear')).toEqual([]);
    expect(within(ways()).getByText(DENTAL)).toBeInTheDocument();
    confirm.mockRestore();
  });

  it('after one Clear a status line says how many events ahead no longer have a way there', async () => {
    let list = [placeRow(), HARBOUR];
    withPlaces(() => placesReply(list), {
      'POST /places/clear': (req) => {
        list = list.filter((p) => p.key !== req.body.key);
        return { ok: true, removed: 1, changed_events: req.body.key === HARBOUR.key ? 1 : 2 };
      },
    });
    await within(await waitFor(ways)).findByText(DENTAL);
    await userEvent.click(within(within(ways()).getAllByRole('listitem')[0]).getByRole('button', { name: 'Clear' }));
    expect(await within(ways()).findByRole('status')).toHaveTextContent('Cleared. 2 events ahead no longer have a way there.');
    await userEvent.click(within(within(ways()).getAllByRole('listitem')[0]).getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(within(ways()).getByRole('status')).toHaveTextContent('Cleared. 1 event ahead no longer has a way there.'));
  });

  it('a Clear on a server that does not say how many: Cleared, and nothing more', async () => {
    let list = [placeRow()];
    withPlaces(() => placesReply(list), { 'POST /places/clear': () => { list = []; return { ok: true, removed: 1 }; } });
    await userEvent.click(await within(await waitFor(ways)).findByRole('button', { name: 'Clear' }));
    expect(await within(ways()).findByRole('status')).toHaveTextContent(/^Cleared\.$/);
  });

  it('tabbing from there to back keeps focus and saves once', async () => {
    const { server } = withPlaces(() => placesReply([placeRow()]), { 'PUT /places': { place: placeRow({ before_minutes: 45, after_minutes: 20 }), changed_events: 2 } });
    const there = await within(await waitFor(ways)).findByLabelText(`Minutes to get to ‘${DENTAL}’`);
    await userEvent.clear(there);
    await userEvent.type(there, '45');
    await userEvent.tab();
    const back = within(ways()).getByLabelText(`Minutes to get back from ‘${DENTAL}’`);
    expect(back).toHaveFocus();
    await act(() => server.idle());
    expect(sent(server, 'PUT', '/places')).toEqual([]);
    expect(within(ways()).getByLabelText(`Minutes to get back from ‘${DENTAL}’`)).toHaveFocus();
    await userEvent.clear(back);
    await userEvent.type(back, '20');
    await userEvent.tab(); // Clear, still in the row
    expect(sent(server, 'PUT', '/places')).toEqual([]);
    await userEvent.tab(); // out of the row
    await waitFor(() => expect(sent(server, 'PUT', '/places')).toEqual([{ key: DENTAL.toLowerCase(), before_minutes: 45, after_minutes: 20 }]));
  });

  it('an emptied field changes nothing', async () => {
    const { server } = withPlaces(() => placesReply([placeRow()]), { 'PUT /places': { place: placeRow() } });
    const there = await within(await waitFor(ways)).findByLabelText(`Minutes to get to ‘${DENTAL}’`);
    await userEvent.clear(there);
    fireEvent.blur(there);
    await act(() => server.idle());
    expect(sent(server, 'PUT', '/places')).toEqual([]);
    expect(within(ways()).getByLabelText(`Minutes to get to ‘${DENTAL}’`)).toHaveValue(40);
  });

  it('the switch off asks once, then clears every location and way for real; declined, nothing is sent', async () => {
    let enabled = true;
    const { server, props } = withPlaces(() => placesReply(enabled ? [placeRow()] : [], { enabled }), {
      'POST /places/clear': () => { enabled = false; return { ok: true, removed: 1 }; },
    });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    const box = await within(await waitFor(ways)).findByLabelText('Keep where my events are');
    await within(ways()).findByText(DENTAL);
    await userEvent.click(box);
    expect(confirm).toHaveBeenCalledWith('This removes every stored location and remembered way. It cannot be undone.');
    expect(sent(server, 'POST', '/places/clear')).toEqual([]);
    expect(box).toBeChecked();
    await userEvent.click(box);
    await waitFor(() => expect(sent(server, 'POST', '/places/clear')).toEqual([{ all: true, locations: true }]));
    await waitFor(() => expect(within(ways()).getByLabelText('Keep where my events are')).not.toBeChecked());
    expect(within(ways()).queryByText(DENTAL)).toBeNull();
    expect(props.refresh).toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('switched on again, where events are is kept from the next sync on (PUT /profile)', async () => {
    let enabled = false;
    const { server } = withPlaces(() => placesReply([], { enabled }), { 'PUT /profile': () => { enabled = true; return { values: {} }; } });
    const box = await within(await waitFor(ways)).findByLabelText('Keep where my events are');
    await waitFor(() => expect(box).not.toBeChecked());
    await userEvent.click(box);
    await waitFor(() => expect(sent(server, 'PUT', '/profile')).toEqual([{ values: { 'places.enabled': true } }]));
    await waitFor(() => expect(within(ways()).getByLabelText('Keep where my events are')).toBeChecked());
  });

  it('a switch or a clear that cannot reach the server says so', async () => {
    withPlaces(() => placesReply([placeRow()]), { 'POST /places/clear': offline() });
    await userEvent.click(await within(await waitFor(ways)).findByRole('button', { name: 'Clear' }));
    expect(await within(ways()).findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
  });

  it('an undo made elsewhere reads the list again', async () => {
    const { server, props, view } = withPlaces(() => placesReply());
    await within(await waitFor(ways)).findByText(/None so far/);
    view.rerender(<><Settings {...props} changed={1} /><UndoBar onUndone={vi.fn()} /></>);
    await waitFor(() => expect(reads(server)).toBe(2));
  });

  it('a list that cannot be read: no section', async () => {
    const { server } = withPlaces(() => fail(500, 'down')());
    await waitFor(() => expect(reads(server)).toBe(1));
    await act(() => server.idle());
    expect(screen.queryByRole('heading', { name: 'Ways there' })).toBeNull();
  });

  it('an older server: no section and nothing read', async () => {
    const { server } = setup();
    await act(() => server.idle());
    expect(screen.queryByRole('heading', { name: 'Ways there' })).toBeNull();
    expect(server.calls.some((c) => c.path.startsWith('/places'))).toBe(false);
  });
});

describe('<Settings> what Flow knows right now (a server from 12b on, can.signals)', () => {
  const KNOWS = 'What Flow knows right now';
  const EXPLAIN = 'Two of bed, phone and computer within 20 minutes start your day. Away keeps the speaker quiet.';
  const CLEAR_ASK = 'This removes what your sensors told Flow. Flow follows each one from its next change.';
  const H = 60 * 60 * 1000;
  const block = () => screen.getByRole('group', { name: KNOWS });
  const sent = (server, method, path) => server.calls.filter((c) => c.method === method && c.path === path).map((c) => c.body);
  const reads = (server) => server.calls.filter((c) => c.method === 'GET' && c.path === '/signals').length;
  /** Settings on a server with signals: GET /signals answers `reply()` each time it is read. */
  const withSignals = (reply, routes = {}, more = {}) => {
    const data = sampleData();
    const server = installFakeServer({ data, routes: { ...tokenRoutes(), 'GET /signals': () => reply(), ...routes } });
    const props = { settings: data.settings, buddies: [], auth: { required: true, authenticated: true }, refresh: vi.fn().mockResolvedValue(), notify: vi.fn(), canSignals: true, ...more };
    render(<Settings {...props} />);
    return { server, props };
  };

  it('with a reading: the block inside Home Assistant, one line each with That\'s wrong, the sentence and one Clear; no field, switch or Add', async () => {
    const now = Date.now();
    withSignals(() => signalsReply([
      readingRow(now),
      readingRow(now, { key: 'computer.active', value: 'on', said: 'Computer in use since 7:46 AM', from: 'Desk computer' }),
    ]));
    const known = await waitFor(block);
    expect(section(INTEGRATIONS)).toContainElement(known);
    expect(within(known).getByRole('heading', { name: KNOWS })).toBeInTheDocument();
    const lines = within(known).getAllByRole('listitem');
    expect(lines.map((li) => li.firstChild.textContent)).toEqual([
      'Out of bed since 7:40 AM · from ‘Kitchen display’',
      'Computer in use since 7:46 AM · from ‘Desk computer’',
    ]);
    expect(within(lines[0]).getByRole('button', { name: "That's wrong: Out of bed since 7:40 AM" })).toHaveTextContent("That's wrong");
    expect(within(known).getByText(EXPLAIN)).toBeInTheDocument();
    expect(within(known).getAllByRole('button', { name: 'Clear' })).toHaveLength(1);
    expect(within(known).queryByRole('textbox')).toBeNull();
    expect(within(known).queryByRole('checkbox')).toBeNull();
    expect(within(known).queryByRole('button', { name: /Add/ })).toBeNull();
  });

  it('a stale and a doubted line say why Flow goes by nothing; a doubted line has no That\'s wrong', async () => {
    const now = Date.now();
    withSignals(() => signalsReply([
      readingRow(now, { key: 'presence.home', value: 'away', said: 'Away since 8:05 AM', observed_at: now - 13 * H, expires_at: now - H, fresh: false }),
      readingRow(now, { doubted: true, fresh: false }),
    ]));
    const lines = within(await waitFor(block)).getAllByRole('listitem');
    expect(lines[0]).toHaveTextContent('Away since 8:05 AM · from ‘Kitchen display’ · not heard for 13 hours, so Flow goes by nothing');
    expect(lines[1]).toHaveTextContent('Out of bed since 7:40 AM · from ‘Kitchen display’ · you said this is wrong; Flow goes by nothing until it changes');
    expect(within(lines[0]).getByRole('button', { name: /That's wrong/ })).toBeInTheDocument();
    expect(within(lines[1]).queryByRole('button', { name: /That's wrong/ })).toBeNull();
  });

  it('That\'s wrong sends the key, and the list is read again', async () => {
    let doubted = false;
    const { server } = withSignals(() => signalsReply([readingRow(Date.now(), { doubted, fresh: !doubted })]), {
      'POST /signals/doubt': () => { doubted = true; return { ok: true, reading: readingRow(Date.now(), { doubted: true, fresh: false }) }; },
    });
    await userEvent.click(await within(await waitFor(block)).findByRole('button', { name: /That's wrong/ }));
    await waitFor(() => expect(sent(server, 'POST', '/signals/doubt')).toEqual([{ key: 'bed.occupied' }]));
    expect(await within(block()).findByText(/you said this is wrong/)).toBeInTheDocument();
    expect(within(block()).queryByRole('button', { name: /That's wrong/ })).toBeNull();
    expect(reads(server)).toBe(2);
  });

  it('That\'s wrong refused, or with no connection, says so and keeps the list', async () => {
    withSignals(() => signalsReply([readingRow()]), { 'POST /signals/doubt': fail(404, 'Flow has no reading of that key') });
    await userEvent.click(await within(await waitFor(block)).findByRole('button', { name: /That's wrong/ }));
    expect(await within(block()).findByRole('status')).toHaveTextContent("Couldn't change it: Flow has no reading of that key");
    cleanup();
    withSignals(() => signalsReply([readingRow()]), { 'POST /signals/doubt': offline() });
    await userEvent.click(await within(await waitFor(block)).findByRole('button', { name: /That's wrong/ }));
    expect(await within(block()).findByRole('status')).toHaveTextContent('Flow could not reach the server. Nothing was changed.');
    expect(within(block()).getAllByRole('listitem')).toHaveLength(1);
  });

  it('Clear asks once; declined, nothing is sent; accepted, every reading goes and so does the block', async () => {
    let list = [readingRow(), readingRow(Date.now(), { key: 'computer.active', value: 'on', said: 'Computer in use since 7:46 AM' })];
    const { server } = withSignals(() => signalsReply(list), { 'POST /signals/clear': () => { const removed = list.length; list = []; return { ok: true, removed }; } });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    await userEvent.click(await within(await waitFor(block)).findByRole('button', { name: 'Clear' }));
    expect(confirm).toHaveBeenCalledWith(CLEAR_ASK);
    expect(sent(server, 'POST', '/signals/clear')).toEqual([]);
    await userEvent.click(within(block()).getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: KNOWS })).toBeNull());
    expect(sent(server, 'POST', '/signals/clear')).toEqual([{}]);
    expect(screen.getByRole('heading', { name: INTEGRATIONS })).toBeInTheDocument();
    confirm.mockRestore();
  });

  it('Clear refused says so', async () => {
    withSignals(() => signalsReply([readingRow()]), { 'POST /signals/clear': fail(500, 'Something went wrong') });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await userEvent.click(await within(await waitFor(block)).findByRole('button', { name: 'Clear' }));
    expect(await within(block()).findByRole('status')).toHaveTextContent("Couldn't change it: Something went wrong");
    confirm.mockRestore();
  });

  it('no reading: nothing is shown, and nothing but the one read is asked', async () => {
    const { server } = withSignals(() => signalsReply([]));
    await screen.findByRole('heading', { name: INTEGRATIONS });
    await waitFor(() => expect(reads(server)).toBe(1));
    await act(() => server.idle());
    expect(screen.queryByRole('group', { name: KNOWS })).toBeNull();
    expect(screen.queryByText(EXPLAIN)).toBeNull();
    expect(server.calls.filter((c) => c.path.startsWith('/signals')).map((c) => `${c.method} ${c.path}`)).toEqual(['GET /signals']);
  });

  it('a list that cannot be read, or a newer reading this page cannot say: no line for it', async () => {
    const { server } = withSignals(() => fail(500, 'down')());
    await waitFor(() => expect(reads(server)).toBe(1));
    await act(() => server.idle());
    expect(screen.queryByRole('group', { name: KNOWS })).toBeNull();
    cleanup();
    withSignals(() => ({ readings: [readingRow(), { key: 'kettle.on', value: 'on', fresh: true, extra: 1 }], more: true }));
    expect(within(await waitFor(block)).getAllByRole('listitem')).toHaveLength(1);
    cleanup();
    withSignals(() => ({}));
    await act(async () => {});
    expect(screen.queryByRole('group', { name: KNOWS })).toBeNull();
  });

  it('an older server: no list and no request to /api/signals', async () => {
    const { server } = setup({ routes: tokenRoutes() });
    await screen.findByRole('heading', { name: INTEGRATIONS });
    await act(() => server.idle());
    expect(screen.queryByRole('group', { name: KNOWS })).toBeNull();
    expect(server.calls.some((c) => c.path.startsWith('/signals'))).toBe(false);
  });
});

describe('Settings → Your data (a server from 14a on, can.export)', () => {
  const COPIES = 'Flow keeps a copy of its database every day for a week, in the backups folder beside it, and one from before each upgrade (the five newest).';
  const CLEARED = 'What you remove stays in those copies until they are replaced.';
  const FAILING = (day) => `Flow has not been able to write its daily copy since ${day}. Check the room on the disk.`;
  const status = (backup) => ({ plan: {}, database: { bytes: 1761280, backup } });
  const file = (body = '{"flow_export":1}', headers = { 'Content-Disposition': 'attachment; filename="flow-export-2030-01-07.json"' }) => () =>
    new Response(body, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
  /** Settings with `canExport`; a saved file is caught where the page hands it to the browser. */
  function withExport({ routes = {}, canExport = true } = {}) {
    const data = sampleData();
    const server = installFakeServer({ data, routes: { 'GET /status': status({ last_at: Date.now(), ok: true, kept: 7, failing_since: null }), ...routes } });
    const saved = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function save() { saved.push({ name: this.download, href: this.href }); });
    URL.createObjectURL = vi.fn(() => 'blob:flow-export');
    URL.revokeObjectURL = vi.fn();
    render(<Settings settings={data.settings} buddies={[]} auth={{ required: true, authenticated: true }} refresh={vi.fn()} notify={vi.fn()} canExport={canExport} />);
    return { server, saved };
  }
  const block = () => screen.queryByRole('region', { name: 'Your data' });
  const exports = (server) => server.calls.filter((c) => c.path === '/export');

  afterEach(() => { delete URL.createObjectURL; delete URL.revokeObjectURL; });

  it('with can.export the block shows its sentences and the button, at the foot of Settings', async () => {
    const { server } = withExport();
    await act(() => server.idle());
    const region = block();
    expect(within(region).getByText((_, el) => el?.textContent === `${COPIES} ${CLEARED}`)).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Download my data' })).toBeInTheDocument();
    expect(within(region).getByText('One file you can read. Passwords and tokens are not in it.')).toBeInTheDocument();
    expect([...document.querySelectorAll('.settings-body > section')].at(-1)).toBe(region);
    // All is well: nothing more is said.
    expect(within(region).queryByText(/has not been able/)).toBeNull();
  });

  it('the button asks for the export once, with the session, and saves a file of the server\'s name', async () => {
    localStorage.setItem('flow_token', 'tok-1');
    const { server, saved } = withExport({ routes: { 'GET /export': file() } });
    await userEvent.click(within(block()).getByRole('button', { name: 'Download my data' }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(exports(server)).toHaveLength(1);
    expect(exports(server)[0].headers['x-auth-token']).toBe('tok-1');
    expect(saved[0]).toEqual({ name: 'flow-export-2030-01-07.json', href: 'blob:flow-export' });
    expect(URL.createObjectURL.mock.calls[0][0]).toBeInstanceOf(Blob);
  });

  it('the file\'s address is let go a minute after the save, not at once (a browser may still be reading it)', async () => {
    const timers = [];
    const { saved } = withExport({ routes: { 'GET /export': file() } });
    const later = vi.spyOn(globalThis, 'setTimeout');
    await userEvent.click(within(block()).getByRole('button', { name: 'Download my data' }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    timers.push(...later.mock.calls.filter(([, ms]) => ms === 60 * 1000));
    later.mockRestore();
    expect(timers).toHaveLength(1);
    timers[0][0]();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:flow-export');
  });

  it('while the file is asked for, the button says so and cannot be pressed again', async () => {
    let answer;
    const { server } = withExport({ routes: { 'GET /export': () => new Promise((resolve) => { answer = resolve; }) } });
    await userEvent.click(within(block()).getByRole('button', { name: 'Download my data' }));
    const busy = await within(block()).findByRole('button', { name: 'Preparing…' });
    expect(busy).toBeDisabled();
    answer(file()());
    expect(await within(block()).findByRole('button', { name: 'Download my data' })).toBeEnabled();
    expect(exports(server)).toHaveLength(1);
  });

  it('a name the page cannot read (another origin) falls back to the day on this device', async () => {
    const { saved } = withExport({ routes: { 'GET /export': file('{}', {}) } });
    await userEvent.click(within(block()).getByRole('button', { name: 'Download my data' }));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0].name).toBe('flow-export-2030-01-07.json'); // the pinned Monday of test/clock.js
  });

  it('a refusal is said as an alert and nothing is saved', async () => {
    const { saved } = withExport({ routes: { 'GET /export': fail(403, 'Sign in with your password to download everything') } });
    await userEvent.click(within(block()).getByRole('button', { name: 'Download my data' }));
    expect(await within(block()).findByRole('alert')).toHaveTextContent("Couldn't download your data: Sign in with your password to download everything");
    expect(saved).toEqual([]);
  });

  it('a dropped connection is said as an alert and nothing is saved', async () => {
    const { saved } = withExport({ routes: { 'GET /export': offline() } });
    await userEvent.click(within(block()).getByRole('button', { name: 'Download my data' }));
    expect(await within(block()).findByRole('alert')).toHaveTextContent("Couldn't download your data: Flow could not reach the server.");
    expect(saved).toEqual([]);
  });

  it('a session that ended is handed to the sign-in, and nothing is saved', async () => {
    const ended = vi.fn();
    window.addEventListener('flow:unauthorized', ended);
    const { saved } = withExport({ routes: { 'GET /export': fail(401, 'Unauthorized') } });
    await userEvent.click(within(block()).getByRole('button', { name: 'Download my data' }));
    expect(await within(block()).findByRole('alert')).toHaveTextContent("Couldn't download your data: Unauthorized");
    expect(ended).toHaveBeenCalledTimes(1);
    expect(saved).toEqual([]);
    window.removeEventListener('flow:unauthorized', ended);
  });

  it('while the daily copy cannot be written, it says since when; once one is written, nothing', async () => {
    const { server } = withExport({ routes: { 'GET /status': status({ last_at: Date.now(), ok: false, kept: 6, failing_since: '2030-01-05' }) } });
    expect(await within(block()).findByText(FAILING('Saturday 5 January'))).toBeInTheDocument();
    await act(() => server.idle());
    cleanup();
    const later = withExport({ routes: { 'GET /status': status({ last_at: Date.now(), ok: true, kept: 7, failing_since: null }) } });
    await act(() => later.server.idle());
    expect(within(block()).queryByText(/has not been able/)).toBeNull();
  });

  it('a server before the failed day was kept, or before the database was read, says nothing of it', async () => {
    for (const reply of [status({ last_at: Date.now(), ok: false, kept: 6 }), { plan: {} }]) {
      const { server } = withExport({ routes: { 'GET /status': reply } });
      await act(() => server.idle());
      expect(within(block()).queryByText(/has not been able/)).toBeNull();
      expect(within(block()).getByRole('button', { name: 'Download my data' })).toBeInTheDocument();
      cleanup();
    }
  });

  it('against a server without can.export the block is not drawn and nothing is asked', async () => {
    const { server } = withExport({ canExport: false });
    await act(() => server.idle());
    expect(block()).toBeNull();
    expect(screen.queryByText(/Download my data/)).toBeNull();
    expect(exports(server)).toEqual([]);
    // The one reading of /status is the calendar feeds' own, as before.
    expect(server.calls.filter((c) => c.path === '/status')).toHaveLength(1);
  });

  it('in the app\'s shell the button is not drawn; the sentences stay', async () => {
    setPlatform({ shell: true });
    const { server } = withExport();
    await act(() => server.idle());
    expect(within(block()).getByText((_, el) => el?.textContent === `${COPIES} ${CLEARED}`)).toBeInTheDocument();
    expect(within(block()).queryByRole('button', { name: 'Download my data' })).toBeNull();
    expect(within(block()).queryByText(/Passwords and tokens/)).toBeNull();
  });
});
