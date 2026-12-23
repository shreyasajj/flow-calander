// Settings → "When Flow is closed" (a server from 7b on, docs/API.md §4f) against a fake server that
// keeps the channel as the real one does: the address, the phone, whether a token is set (never the
// token), the state, when Home Assistant last answered, and when the test's button came back.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ReachSection } from '../../src/components/Reach.jsx';
import Settings from '../../src/components/Settings.jsx';
import { installFakeServer, sampleData, fail, offline } from '../fakeServer.js';

const TOKEN = 'test-token';
const refusedNotReady = () => new Response(JSON.stringify({ error: 'Invalid setting: notify', code: 'invalid_request', fields: { 'notify.homeAssistant.enabled': 'not_ready' } }), { status: 400 });

/** A channel as GET /nudges/channel answers, kept between requests; `over` changes its start. */
function channelServer({ over = {}, devices = { services: ['mobile_app_pixel_9'] }, testReply = { ok: true }, routes = {} } = {}) {
  const ch = {
    home_assistant: { enabled: false, url: '', service: '', titles: true, token_set: false, state: 'off', since: null, last_ok_at: null, last_error: null, relay_ok_at: null, ...over.home_assistant },
    speaker: { enabled: false, entity: '', tts: '', ...over.speaker },
    phones: { reporting: 1, armed: 0, ...over.phones },
  };
  const server = installFakeServer({
    routes: {
      'GET /nudges/channel': () => structuredClone(ch),
      'PUT /settings': (req) => {
        const { homeAssistant = {}, speaker = {} } = req.body.notify ?? {};
        const ha = ch.home_assistant;
        const origin = (u) => (u ? new URL(u).origin : null);
        const moved = homeAssistant.url !== undefined && origin(ha.url) !== null && origin(homeAssistant.url) !== origin(ha.url);
        if (homeAssistant.enabled && !(ha.url && ha.service && ha.token_set && !moved)) return refusedNotReady();
        // As the server: a new origin forgets the token, the relay and the last success, and the switch goes off.
        if (moved) Object.assign(ha, { token_set: false, relay_ok_at: null, last_ok_at: null, enabled: false });
        // A new address or phone: a success elsewhere is not trusted.
        if ((homeAssistant.url !== undefined && homeAssistant.url !== ha.url) || (homeAssistant.service !== undefined && homeAssistant.service !== ha.service)) ha.last_ok_at = null;
        Object.assign(ha, homeAssistant);
        Object.assign(ch.speaker, speaker);
        ha.state = !ha.enabled ? 'off' : ha.last_ok_at ? 'ok' : 'untested';
        return { settings: {} };
      },
      'PUT /nudges/channel-token': (req) => {
        ch.home_assistant.token_set = req.body.token !== null;
        return { set: ch.home_assistant.token_set };
      },
      'POST /nudges/channel/devices': devices,
      'POST /nudges/test': () => {
        if (testReply.ok) Object.assign(ch.home_assistant, { last_ok_at: Date.now(), state: ch.home_assistant.enabled ? 'ok' : 'off' });
        return testReply;
      },
      'POST /tokens': (req) => ({ id: 'k1', name: req.body.name, scopes: req.body.scopes, token: 'flow_buttons_test_token' }),
      ...routes,
    },
  });
  return { server, ch };
}

const notify = vi.fn();
const view = (props = {}) => render(<ReachSection canNudges notify={notify} {...props} />);
const sent = (server, method, path) => server.calls.filter((c) => c.method === method && c.path === path);

afterEach(() => {
  notify.mockReset();
  delete navigator.clipboard;
});

describe('<ReachSection> a new address', () => {
  it('another origin: the token is asked for again, and nothing is asked of Home Assistant until it is pasted', async () => {
    const { server, ch } = channelServer({ over: { home_assistant: { url: 'http://ha.test:8123', service: 'mobile_app_pixel_9', token_set: true, enabled: true, state: 'ok', last_ok_at: 1, relay_ok_at: 1 } } });
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    const address = within(f).getByLabelText("Home Assistant's address");
    await userEvent.clear(address);
    await userEvent.type(address, 'http://other.test:8123');
    await userEvent.click(within(f).getByRole('button', { name: 'Find my phone' }));
    expect(await within(f).findByText('Paste the token again for the new address.')).toBeInTheDocument();
    expect(within(f).getByLabelText(/^Token/)).toHaveAccessibleName('Token (not set)');
    expect(sent(server, 'POST', '/nudges/channel/devices')).toHaveLength(0);
    expect(ch.home_assistant.enabled).toBe(false);
    expect(within(f).getByLabelText("Send Flow's reminders through Home Assistant")).not.toBeChecked();
    // Pasted: the phones are looked for at the new address.
    await userEvent.type(within(f).getByLabelText(/^Token/), TOKEN);
    await userEvent.click(within(f).getByRole('button', { name: 'Find my phone' }));
    await waitFor(() => expect(sent(server, 'POST', '/nudges/channel/devices')).toHaveLength(1));
    expect(within(f).queryByText('Paste the token again for the new address.')).not.toBeInTheDocument();
  });

  it('the same origin, or a token pasted with the new address: no sentence', async () => {
    const { server } = channelServer({ over: { home_assistant: { url: 'http://ha.test:8123', service: 'mobile_app_pixel_9', token_set: true } } });
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    const address = within(f).getByLabelText("Home Assistant's address");
    await userEvent.type(address, '/');
    await userEvent.click(within(f).getByRole('button', { name: 'Find my phone' }));
    await waitFor(() => expect(sent(server, 'POST', '/nudges/channel/devices')).toHaveLength(1));
    await userEvent.clear(address);
    await userEvent.type(address, 'http://other.test:8123');
    await userEvent.type(within(f).getByLabelText(/^Token/), TOKEN);
    await userEvent.click(within(f).getByRole('button', { name: 'Find my phone' }));
    await waitFor(() => expect(sent(server, 'POST', '/nudges/channel/devices')).toHaveLength(2));
    expect(within(f).queryByText('Paste the token again for the new address.')).not.toBeInTheDocument();
  });
});

describe('<ReachSection> set up from empty', () => {
  it('asks for the address and a token, finds the phone, sends a test, and only then the switch can be turned on', async () => {
    const { server, ch } = channelServer();
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    expect(within(f).getByRole('status')).toHaveTextContent('Home Assistant: Not set up.');
    const sw = within(f).getByLabelText("Send Flow's reminders through Home Assistant");
    expect(sw).toBeDisabled();
    expect(within(f).getByText('Send a test first.')).toBeInTheDocument();
    expect(within(f).getByRole('button', { name: 'Send a test' })).toBeDisabled();
    expect(within(f).getByRole('button', { name: 'Find my phone' })).toBeDisabled();
    await userEvent.type(within(f).getByLabelText("Home Assistant's address"), 'http://ha.test:8123');
    await userEvent.type(within(f).getByLabelText(/^Token/), TOKEN);
    await userEvent.click(within(f).getByRole('button', { name: 'Find my phone' }));
    // The address and the token are saved, then the one phone found is the one.
    await waitFor(() => expect(ch.home_assistant.service).toBe('mobile_app_pixel_9'));
    expect(sent(server, 'PUT', '/settings')[0].body).toEqual({ notify: { homeAssistant: { url: 'http://ha.test:8123' } } });
    expect(sent(server, 'PUT', '/nudges/channel-token')[0].body).toEqual({ token: TOKEN });
    expect(within(f).getByLabelText(/^Token/)).toHaveValue('');
    expect(within(f).getByLabelText(/^Token/)).toHaveAccessibleName('Token (set)');
    expect(within(f).getByLabelText('Your phone')).toHaveValue('mobile_app_pixel_9');
    await userEvent.click(within(f).getByRole('button', { name: 'Send a test' }));
    expect(await within(f).findByText('Sent. Check your phone.')).toBeInTheDocument();
    await waitFor(() => expect(within(f).getByLabelText("Send Flow's reminders through Home Assistant")).toBeEnabled());
    await userEvent.click(within(f).getByLabelText("Send Flow's reminders through Home Assistant"));
    await waitFor(() => expect(within(f).getAllByRole('status')[0]).toHaveTextContent('Home Assistant: Home Assistant accepts Flow\'s messages.'));
    expect(sent(server, 'PUT', '/settings').at(-1).body).toEqual({ notify: { homeAssistant: { enabled: true } } });
  });

  it('with two phones, one is chosen from the list; an unchanged address is not saved again; no token typed, none sent', async () => {
    const { server, ch } = channelServer({ over: { home_assistant: { url: 'http://ha.test:8123', token_set: true } }, devices: { services: ['mobile_app_pixel_9', 'mobile_app_tablet'] } });
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    expect(within(f).getByLabelText("Home Assistant's address")).toHaveValue('http://ha.test:8123');
    expect(within(f).getByLabelText(/^Token/)).toHaveValue('');
    expect(within(f).getByLabelText(/^Token/)).toHaveAttribute('placeholder', 'Set. Paste a new one to replace it');
    await userEvent.click(within(f).getByRole('button', { name: 'Find my phone' }));
    const phone = await within(f).findByLabelText('Your phone');
    expect(within(phone).getAllByRole('option').map((o) => o.textContent)).toEqual(['Choose…', 'pixel_9', 'tablet']);
    await userEvent.selectOptions(phone, 'mobile_app_tablet');
    await waitFor(() => expect(ch.home_assistant.service).toBe('mobile_app_tablet'));
    expect(sent(server, 'PUT', '/settings').map((c) => c.body)).toEqual([{ notify: { homeAssistant: { service: 'mobile_app_tablet' } } }]);
    expect(sent(server, 'PUT', '/nudges/channel-token')).toEqual([]);
  });

  it('when the phones cannot be listed, it says why and only then offers a field for the service', async () => {
    const { ch } = channelServer({ over: { home_assistant: { url: 'http://ha.test:8123', token_set: true } }, devices: { error: 'no_service' } });
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    expect(within(f).queryByLabelText('Notify service')).toBeNull();
    await userEvent.click(within(f).getByRole('button', { name: 'Find my phone' }));
    expect(await within(f).findByText('Home Assistant does not know that phone.')).toBeInTheDocument();
    await userEvent.type(within(f).getByLabelText('Notify service'), 'mobile_app_watch');
    await userEvent.click(within(f).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(ch.home_assistant.service).toBe('mobile_app_watch'));
    expect(within(f).getByLabelText('Notify service')).toHaveAttribute('placeholder', 'mobile_app_watch');
  });

  it('a refused token or no address says so, with no field to type a service into', async () => {
    channelServer({ over: { home_assistant: { url: 'http://ha.test:8123', service: 'mobile_app_pixel_9', token_set: true } }, devices: { error: 'refused' } });
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    expect(within(f).getByText('Phone: pixel_9')).toBeInTheDocument();
    await userEvent.click(within(f).getByRole('button', { name: 'Find my phone' }));
    expect(await within(f).findByText('Home Assistant refused the token.')).toBeInTheDocument();
    expect(within(f).queryByLabelText('Notify service')).toBeNull();
  });
});

describe('<ReachSection> the test, the buttons and the state', () => {
  const ready = { url: 'http://ha.test:8123', service: 'mobile_app_pixel_9', token_set: true, state: 'untested' };

  it('the test says what happened in words', async () => {
    const replies = [{ ok: false, error: 'refused' }, { ok: false, error: 'unreachable' }, { ok: false, error: 'no_service' }];
    channelServer({ over: { home_assistant: ready }, routes: { 'POST /nudges/test': () => replies.shift() } });
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    for (const said of ['Home Assistant refused the token.', 'Flow could not reach that address.', 'Home Assistant does not know that phone.']) {
      await userEvent.click(within(f).getByRole('button', { name: 'Send a test' }));
      expect(await within(f).findByText(said)).toBeInTheDocument();
    }
    // Nothing was accepted: the switch stays off.
    expect(within(f).getByLabelText("Send Flow's reminders through Home Assistant")).toBeDisabled();
  });

  it('until the test\'s button came back, the YAML and a token for the buttons are offered; then "The buttons work."', async () => {
    const { server, ch } = channelServer({ over: { home_assistant: ready } });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue() }, configurable: true });
    view({ pollMs: 20 });
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    const yaml = within(f).getByLabelText('The YAML for Home Assistant');
    expect(yaml.textContent).toContain(`url: "${window.location.origin}/api/nudges/answer"`);
    await userEvent.click(within(f).getByRole('button', { name: 'Copy the YAML' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(yaml.textContent);
    expect(notify).toHaveBeenCalledWith('Copied');
    await userEvent.click(within(f).getByRole('button', { name: 'Make a token for the buttons' }));
    expect(sent(server, 'POST', '/tokens')[0].body).toEqual({ name: 'Home Assistant buttons', scopes: ['notify'] });
    expect(await within(f).findByText('flow_notify_token: "Bearer flow_buttons_test_token"')).toBeInTheDocument();
    await userEvent.click(within(f).getByRole('button', { name: 'Copy the line' }));
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith('flow_notify_token: "Bearer flow_buttons_test_token"');
    await userEvent.click(within(f).getByRole('button', { name: 'Done' }));
    expect(within(f).queryByText(/flow_buttons_test_token/)).toBeNull();
    await userEvent.click(within(f).getByRole('button', { name: 'Send a test' }));
    // The button is pressed on the phone: the fold sees it at its next look.
    ch.home_assistant.relay_ok_at = Date.now();
    expect(await within(f).findByText('The buttons work.')).toBeInTheDocument();
    expect(within(f).queryByLabelText('The YAML for Home Assistant')).toBeNull();
    // Still within reach, for a new server address or a new token.
    await userEvent.click(within(f).getByRole('button', { name: 'The set-up for the buttons' }));
    expect(within(f).getByLabelText('The YAML for Home Assistant').textContent).toContain('/api/nudges/answer');
    await userEvent.click(within(f).getByRole('button', { name: 'The set-up for the buttons' }));
    expect(within(f).queryByLabelText('The YAML for Home Assistant')).toBeNull();
  });

  it('it stops looking for the button two minutes after the test', async () => {
    const { server } = channelServer({ over: { home_assistant: ready } });
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    view({ pollMs: 20 });
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    await userEvent.click(within(f).getByRole('button', { name: 'Send a test' }));
    await waitFor(() => expect(sent(server, 'GET', '/nudges/channel').length).toBeGreaterThan(3));
    clock.mockReturnValue(start + 3 * 60 * 1000);
    await new Promise((r) => setTimeout(r, 60));
    const seen = sent(server, 'GET', '/nudges/channel').length;
    await new Promise((r) => setTimeout(r, 100));
    expect(sent(server, 'GET', '/nudges/channel').length).toBe(seen);
  });

  it('a token that cannot be made, a clipboard that refuses and a server that cannot be reached are said', async () => {
    channelServer({ over: { home_assistant: ready }, routes: { 'POST /tokens': fail(403, 'Tokens need sign-in'), 'POST /nudges/test': offline() } });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('no')) }, configurable: true });
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    await userEvent.click(within(f).getByRole('button', { name: 'Make a token for the buttons' }));
    expect(await within(f).findByText("Couldn't make the token: Tokens need sign-in")).toBeInTheDocument();
    await userEvent.click(within(f).getByRole('button', { name: 'Copy the YAML' }));
    expect(notify).toHaveBeenCalledWith('Couldn\'t copy — select it and copy it yourself');
    await userEvent.click(within(f).getByRole('button', { name: 'Send a test' }));
    expect(await within(f).findByText('Flow could not reach the server. Nothing was changed.')).toBeInTheDocument();
  });

  it('a token for the buttons with no connection says so', async () => {
    channelServer({ over: { home_assistant: ready }, routes: { 'POST /tokens': offline() } });
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    await userEvent.click(within(f).getByRole('button', { name: 'Make a token for the buttons' }));
    expect(await within(f).findAllByText('Flow could not reach the server. Nothing was changed.')).toHaveLength(1);
  });

  it('the state line says each state plainly, and one it does not know as not known', async () => {
    const at = Date.now() - 40 * 60 * 1000;
    const set = { url: 'http://ha.test:8123', token_set: true };
    for (const [over, said] of [
      [{ ...set, state: 'failing', last_ok_at: at }, /^Home Assistant: Home Assistant has not answered since /],
      [{ ...set, state: 'refused' }, /^Home Assistant: Home Assistant refused the token\.$/],
      [{ ...set, state: 'untested' }, /^Home Assistant: Not tested yet\.$/],
      [{ ...set, state: 'ok' }, /^Home Assistant: Home Assistant accepts Flow's messages\.$/],
      [{ ...set, state: 'sleeping' }, /^Home Assistant: Not known\.$/],
      // What stops anything being sent comes first (review L4).
      [{ ...set, state: 'ok', token_set: false }, /^Home Assistant: No token\. Paste one to use Home Assistant\.$/],
      [{ state: 'off' }, /^Home Assistant: Not set up\.$/],
      [{ ...set, state: 'ok', nudges_on: false }, /^Home Assistant: Nothing is sent: Flow is set to stay silent until asked\.$/],
    ]) {
      channelServer({ over: { home_assistant: over } });
      const { unmount } = view();
      expect(await screen.findByText(said)).toBeInTheDocument();
      unmount();
    }
  });
});

describe('<ReachSection> removing, reloading and another phone (review L4)', () => {
  it('the address and the token can be removed: the switch goes off and nothing is left to send with', async () => {
    const { server, ch } = channelServer({ over: { home_assistant: { url: 'http://ha.test:8123', service: 'mobile_app_pixel_9', token_set: true, enabled: true, state: 'ok', last_ok_at: 1, relay_ok_at: 1 } } });
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    await userEvent.click(within(f).getByRole('button', { name: 'Remove the address and the token' }));
    await waitFor(() => expect(within(f).getAllByRole('status')[0]).toHaveTextContent('Home Assistant: Not set up.'));
    expect(sent(server, 'PUT', '/nudges/channel-token').at(-1).body).toEqual({ token: null });
    expect(sent(server, 'PUT', '/settings').at(-1).body).toEqual({ notify: { homeAssistant: { url: '', service: '', enabled: false } } });
    expect([ch.home_assistant.token_set, ch.home_assistant.enabled, ch.home_assistant.url]).toEqual([false, false, '']);
    expect(within(f).getByLabelText("Home Assistant's address")).toHaveValue('');
    expect(within(f).queryByRole('button', { name: 'Remove the address and the token' })).toBeNull();
    expect(within(f).getByLabelText("Send Flow's reminders through Home Assistant")).toBeDisabled();
  });

  it('a reload that fails keeps the fold as it was read and says so; the next one clears it', async () => {
    let down = false;
    let kept = null;
    const { ch } = channelServer({
      over: { home_assistant: { url: 'http://ha.test:8123', service: 'mobile_app_pixel_9', token_set: true, enabled: true, state: 'ok', last_ok_at: 1 } },
      routes: { 'GET /nudges/channel': () => { if (down) throw new TypeError('Failed to fetch'); return structuredClone(kept); } },
    });
    kept = ch;
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    down = true;
    await userEvent.click(within(f).getByLabelText('Show titles in notifications'));
    expect(await within(f).findByText("Couldn't load how Flow reaches you just now. What is shown may be out of date.")).toBeInTheDocument();
    expect(within(f).getByLabelText("Home Assistant's address")).toHaveValue('http://ha.test:8123');
    expect(within(f).getAllByRole('status')[0]).toHaveTextContent("Home Assistant: Home Assistant accepts Flow's messages.");
    down = false;
    await userEvent.click(within(f).getByLabelText('Show titles in notifications'));
    await waitFor(() => expect(within(f).queryByText(/What is shown may be out of date/)).toBeNull());
  });

  it('another phone: a success with the one before does not allow the switch', async () => {
    const { ch } = channelServer({
      over: { home_assistant: { url: 'http://ha.test:8123', service: 'mobile_app_pixel_9', token_set: true, enabled: false, state: 'off', last_ok_at: 1 } },
      devices: { services: ['mobile_app_pixel_9', 'mobile_app_tablet'] },
    });
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    expect(within(f).getByLabelText("Send Flow's reminders through Home Assistant")).toBeEnabled();
    await userEvent.click(within(f).getByRole('button', { name: 'Find my phone' }));
    await userEvent.selectOptions(await within(f).findByLabelText('Your phone'), 'mobile_app_tablet');
    await waitFor(() => expect(ch.home_assistant.service).toBe('mobile_app_tablet'));
    await waitFor(() => expect(within(f).getByLabelText("Send Flow's reminders through Home Assistant")).toBeDisabled());
    expect(within(f).getByText('Send a test first.')).toBeInTheDocument();
  });
});

describe('<ReachSection> the phone, titles and the speaker', () => {
  it('the sentence about the phone follows what the server reports', async () => {
    for (const [phones, said] of [
      [{ reporting: 0, armed: 0 }, /an older one keeps the alarms it set for up to two days/],
      [{ reporting: 1, armed: 4 }, /^4 are already set on your phone and ring there\. Open Flow on the phone to hand them over\.$/],
      [{ reporting: 1, armed: 1 }, /^1 is already set on your phone/],
    ]) {
      channelServer({ over: { phones } });
      const { unmount } = view();
      expect(await screen.findByText(said)).toBeInTheDocument();
      unmount();
    }
    channelServer({ over: { phones: { reporting: 1, armed: 0 } } });
    view();
    await screen.findByRole('heading', { name: 'When Flow is closed' });
    expect(screen.queryByText(/on your phone/)).toBeNull();
  });

  it('one switch for titles, saved at once', async () => {
    const { ch } = channelServer();
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    expect(within(f).getByText('Off: the phone shows ‘Time to leave’ without the name.')).toBeInTheDocument();
    await userEvent.click(within(f).getByLabelText('Show titles in notifications'));
    await waitFor(() => expect(ch.home_assistant.titles).toBe(false));
    expect(within(f).getByLabelText('Show titles in notifications')).not.toBeChecked();
  });

  it('a speaker is off; on, it asks for its entity (and a voice unless it is a satellite) and saves both; off again it is turned off', async () => {
    const { server, ch } = channelServer();
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    expect(within(f).getByText('Says only that it is time to leave, never a name, never at night or while quiet. Not yet tried on a real speaker: it may say nothing.')).toBeInTheDocument();
    const box = within(f).getByLabelText('Say it on a speaker (not tried yet)');
    expect(box).not.toBeChecked();
    expect(within(f).queryByLabelText('Speaker')).toBeNull();
    await userEvent.click(box);
    await userEvent.type(within(f).getByLabelText('Speaker'), 'media_player.kitchen');
    await userEvent.type(within(f).getByLabelText('Voice'), 'tts.piper');
    await userEvent.click(within(f).getByRole('button', { name: 'Save the speaker' }));
    await waitFor(() => expect(ch.speaker).toEqual({ enabled: true, entity: 'media_player.kitchen', tts: 'tts.piper' }));
    // A satellite announces by itself: no voice asked for, none sent.
    await userEvent.clear(within(f).getByLabelText('Speaker'));
    await userEvent.type(within(f).getByLabelText('Speaker'), 'assist_satellite.hall');
    expect(within(f).queryByLabelText('Voice')).toBeNull();
    await userEvent.click(within(f).getByRole('button', { name: 'Save the speaker' }));
    await waitFor(() => expect(ch.speaker).toEqual({ enabled: true, entity: 'assist_satellite.hall', tts: '' }));
    await userEvent.click(within(f).getByLabelText('Say it on a speaker (not tried yet)'));
    await waitFor(() => expect(ch.speaker.enabled).toBe(false));
    expect(sent(server, 'PUT', '/settings').at(-1).body).toEqual({ notify: { speaker: { enabled: false } } });
    // Opened and closed without saving: nothing is sent.
    const before = sent(server, 'PUT', '/settings').length;
    await userEvent.click(within(f).getByLabelText('Say it on a speaker (not tried yet)'));
    await userEvent.click(within(f).getByLabelText('Say it on a speaker (not tried yet)'));
    expect(sent(server, 'PUT', '/settings')).toHaveLength(before);
  });

  it('a refused save names what is missing in words', async () => {
    channelServer({
      over: { home_assistant: { url: 'http://ha.test:8123', service: 'mobile_app_pixel_9', token_set: true, last_ok_at: Date.now() } },
      routes: { 'PUT /settings': refusedNotReady },
    });
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    await userEvent.click(within(f).getByLabelText("Send Flow's reminders through Home Assistant"));
    expect(await within(f).findByText('Flow needs the address, the phone and the token first.')).toBeInTheDocument();
  });

  it('a refusal that names no field of its own is said as the server said it', async () => {
    channelServer({ routes: { 'PUT /settings': fail(500, 'Database is busy') } });
    view();
    const f = await screen.findByRole('heading', { name: 'When Flow is closed' }).then((h) => h.closest('section'));
    await userEvent.click(within(f).getByLabelText('Show titles in notifications'));
    expect(await within(f).findByText('Database is busy')).toBeInTheDocument();
  });
});

describe('<ReachSection> older and newer servers', () => {
  it('an older server (no channel route) shows no fold; a server without nudges is not even asked', async () => {
    const server = installFakeServer();
    const { unmount } = view();
    await waitFor(() => expect(sent(server, 'GET', '/nudges/channel')).toHaveLength(1));
    expect(screen.queryByRole('heading', { name: 'When Flow is closed' })).toBeNull();
    unmount();
    render(<ReachSection notify={notify} />);
    expect(sent(server, 'GET', '/nudges/channel')).toHaveLength(1);
    expect(screen.queryByRole('heading', { name: 'When Flow is closed' })).toBeNull();
  });

  it('a channel that cannot be read says so and shows nothing else', async () => {
    installFakeServer({ routes: { 'GET /nudges/channel': fail(500, 'boom') } });
    view();
    expect(await screen.findByText("Couldn't load how Flow reaches you.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Home Assistant's address")).toBeNull();
  });

  it('a reply without the parts this page reads is shown as not known, not as working', async () => {
    installFakeServer({ routes: { 'GET /nudges/channel': {} } });
    view();
    expect(await screen.findByText('Home Assistant: Not known.')).toBeInTheDocument();
    expect(screen.getByLabelText("Send Flow's reminders through Home Assistant")).toBeDisabled();
  });

  it('Settings shows the fold only when the server has nudges', async () => {
    const data = sampleData();
    channelServer();
    const props = { settings: data.settings, buddies: [], auth: { required: true }, refresh: vi.fn(), notify };
    const { unmount } = render(<Settings {...props} canNudges />);
    expect(await screen.findByRole('heading', { name: 'When Flow is closed' })).toBeInTheDocument();
    unmount();
    render(<Settings {...props} />);
    await screen.findByRole('heading', { name: 'Settings' });
    expect(screen.queryByRole('heading', { name: 'When Flow is closed' })).toBeNull();
  });
});
