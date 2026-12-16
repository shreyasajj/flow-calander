// The words of "When Flow is closed" and which brief Today offers (a server from 7b on). Every time
// is given in a zone named here, so these pass in any zone at any hour.
import { describe, it, expect } from 'vitest';
import {
  describeChannelState, describeChannelError, describeChannelTest, describeNotifyRefusal, relayYaml, briefKind, setWhenZone, fmtWhen,
} from '../../src/utils.js';

describe('the channel in words', () => {
  it('each state the server names is one plain line; one it does not know is not known, never working', () => {
    const at = Date.UTC(2030, 0, 7, 15, 10);
    setWhenZone('UTC');
    expect(describeChannelState({ state: 'ok' })).toBe('Home Assistant accepts Flow\'s messages.');
    expect(describeChannelState({ state: 'untested' })).toBe('Not tested yet.');
    expect(describeChannelState({ state: 'off' })).toBe('Off.');
    expect(describeChannelState({ state: 'refused' })).toBe('Home Assistant refused the token.');
    expect(describeChannelState({ state: 'no_service' })).toBe('Home Assistant does not know that phone.');
    expect(describeChannelState({ state: 'failing', last_ok_at: at }, at + 30 * 60000)).toBe(`Home Assistant has not answered since ${fmtWhen(at, at + 30 * 60000)}.`);
    expect(describeChannelState({ state: 'failing', last_ok_at: null })).toBe('Home Assistant has not answered.');
    expect(describeChannelState({ state: 'paused' })).toBe('Not known.');
    expect(describeChannelState(undefined)).toBe('Not known.');
    setWhenZone(null);
  });

  it('a test and a list of phones say what happened in words', () => {
    expect(describeChannelTest({ ok: true })).toBe('Sent. Check your phone.');
    expect(describeChannelTest({ ok: false, error: 'refused' })).toBe('Home Assistant refused the token.');
    expect(describeChannelTest({ ok: false, error: 'unreachable' })).toBe('Flow could not reach that address.');
    expect(describeChannelTest({ ok: false, error: 'no_service' })).toBe('Home Assistant does not know that phone.');
    expect(describeChannelTest({ ok: false, error: 'not_set' })).toBe('Enter the address and the token first.');
    expect(describeChannelTest({ ok: false, error: 'teapot' })).toBe('Home Assistant answered in a way Flow does not know.');
    expect(describeChannelTest(null)).toBe('Home Assistant answered in a way Flow does not know.');
    expect(describeChannelError('unreachable')).toBe('Flow could not reach that address.');
  });

  it('a refused save names what is wrong in words, and is silent about fields that are not its own', () => {
    expect(describeNotifyRefusal({ 'notify.homeAssistant.enabled': 'not_ready' })).toBe('Flow needs the address, the phone and the token first.');
    expect(describeNotifyRefusal({ 'notify.speaker.enabled': 'not_ready' })).toBe('The speaker needs its entity (and, for a media player, a voice).');
    expect(describeNotifyRefusal({ 'notify.homeAssistant.url': 'invalid' })).toMatch(/^Flow cannot use that address/);
    expect(describeNotifyRefusal({ 'notify.homeAssistant.service': 'invalid' })).toMatch(/^That is not the name of a notify service/);
    expect(describeNotifyRefusal({ 'notify.speaker.entity': 'invalid' })).toMatch(/^That is not an entity/);
    expect(describeNotifyRefusal({ 'notify.speaker.tts': 'invalid' })).toMatch(/^That is not an entity/);
    expect(describeNotifyRefusal({ 'notify.homeAssistant.titles': 'invalid' })).toBe('Flow cannot use that (notify.homeAssistant.titles).');
    expect(describeNotifyRefusal({ 'workHours.mon.end': 'invalid' })).toBeNull();
    expect(describeNotifyRefusal(undefined)).toBeNull();
    expect(describeNotifyRefusal(null)).toBeNull();
  });

  it('the YAML for the buttons holds this server\'s address and the token from secrets.yaml, never a token', () => {
    const yaml = relayYaml('http://flow.test:3000');
    expect(yaml).toContain('url: "http://flow.test:3000/api/nudges/answer"');
    expect(yaml).toContain('authorization: !secret flow_notify_token');
    expect(yaml).toContain('event_type: mobile_app_notification_action');
    expect(yaml).toContain("startswith('FLOW_')");
    expect(yaml).not.toMatch(/Bearer/);
  });

  it('the action reaches Flow as JSON whatever it holds, and the YAML names the Home Assistant it assumes (review L9)', () => {
    const yaml = relayYaml('http://flow.test:3000');
    expect(yaml).toContain(`payload: '{{ {"action": action} | tojson }}'`);
    expect(yaml).not.toContain('"{{ action }}"');
    expect(yaml).toMatch(/# Assumed, not tried: Home Assistant 2024\.10 or later/);
  });
});

describe('which brief Today offers', () => {
  it('the day in brief before 5 PM by the plan\'s clock, the day in review from 5 PM', () => {
    const utc = (h, m = 0) => Date.UTC(2030, 0, 7, h, m);
    expect(briefKind(utc(0), 'UTC')).toBe('morning');
    expect(briefKind(utc(16, 59), 'UTC')).toBe('morning');
    expect(briefKind(utc(17), 'UTC')).toBe('evening');
    expect(briefKind(utc(23, 59), 'UTC')).toBe('evening');
    // The plan's zone, not this device's: 12:30 UTC is 18:00 in Kolkata.
    expect(briefKind(utc(12, 30), 'Asia/Kolkata')).toBe('evening');
    setWhenZone('Asia/Kolkata');
    expect(briefKind(utc(12, 30))).toBe('evening');
    setWhenZone(null);
    // With no zone, this device's clock.
    expect(briefKind(new Date(2030, 0, 7, 9).getTime(), undefined)).toBe('morning');
  });

  it('before the day\'s rollover the day before is still the owner\'s day: its review, never "Today in brief" at 1 AM (review L7)', () => {
    const utc = (d, h) => Date.UTC(2030, 0, d, h);
    expect(briefKind(utc(8, 1), 'UTC', '2030-01-07')).toBe('evening');
    expect(briefKind(utc(8, 1), 'UTC')).toBe('morning', 'with no day given, the clock alone');
    expect(briefKind(utc(8, 5), 'UTC', '2030-01-08')).toBe('morning', 'past the rollover: the new day');
    expect(briefKind(utc(8, 18), 'UTC', '2030-01-08')).toBe('evening');
    // 20:00 UTC on the 7th is 01:30 on the 8th in Kolkata; the server's day there is still the 7th.
    expect(briefKind(Date.UTC(2030, 0, 7, 20), 'Asia/Kolkata', '2030-01-07')).toBe('evening');
  });
});
