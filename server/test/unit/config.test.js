import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trustProxySetting, listenOptions, isValidTimeZone, captureOptions, tickOptions, assistOptions } from '../../src/config.js';

test('TRUST_PROXY: a hop count, true, or a named range; unset means no proxy', () => {
  assert.equal(trustProxySetting('2'), 2);
  assert.equal(trustProxySetting('true'), true);
  assert.equal(trustProxySetting('loopback'), 'loopback');
  assert.equal(trustProxySetting(undefined), undefined);
  assert.equal(trustProxySetting(''), undefined);
});

test('listens on port 3000 on all interfaces by default', () => {
  assert.deepEqual(listenOptions({}), { port: 3000, host: undefined });
});

test('PORT and HOST override the defaults; PORT=0 picks a free port', () => {
  assert.deepEqual(listenOptions({ PORT: '0', HOST: '127.0.0.1' }), { port: 0, host: '127.0.0.1' });
  assert.deepEqual(listenOptions({ PORT: '8080', HOST: '' }), { port: 8080, host: undefined });
});

test('data lives in DATA_DIR, or ./data next to where the server was started', async () => {
  const { dataDir } = await import('../../src/config.js');
  assert.equal(dataDir({ DATA_DIR: '/srv/flow' }, '/app'), '/srv/flow');
  assert.equal(dataDir({}, '/app'), '/app/data');
});

test('time zones: real IANA names only', () => {
  for (const tz of ['UTC', 'Europe/London', 'America/New_York', 'Asia/Kolkata']) assert.equal(isValidTimeZone(tz), true, tz);
  for (const tz of ['Mars/Olympus', 'EST5EDT/Nowhere', '', null, 42]) assert.equal(isValidTimeZone(tz), false, String(tz));
});

test('capture timings default when unset, and also when not a positive number', () => {
  const defaults = { tickMs: 30000, retryBaseMs: 60000, timeoutMs: 120000 };
  assert.deepEqual(captureOptions({}), defaults);
  assert.deepEqual(captureOptions({ CAPTURE_TICK_MS: '150', CAPTURE_RETRY_BASE_MS: '100', CAPTURE_LLM_TIMEOUT_MS: '2000' }),
    { tickMs: 150, retryBaseMs: 100, timeoutMs: 2000 });
  for (const bad of ['2 minutes', 'NaN', '0', '-5', 'Infinity', '']) {
    assert.deepEqual(captureOptions({ CAPTURE_TICK_MS: bad, CAPTURE_RETRY_BASE_MS: bad, CAPTURE_LLM_TIMEOUT_MS: bad }), defaults, bad);
  }
});

test('the tick interval defaults to 30 seconds and can be set; calendars sync every 15 minutes', () => {
  assert.deepEqual(tickOptions({}), { tickMs: 30000, syncEveryMs: 15 * 60 * 1000 });
  assert.deepEqual(tickOptions({ TICK_MS: '200' }), { tickMs: 200, syncEveryMs: 15 * 60 * 1000 });
});

test('a tick interval that is not a positive number falls back', () => {
  for (const bad of ['soon', 'NaN', '0', '-1', 'Infinity', '']) assert.equal(tickOptions({ TICK_MS: bad }).tickMs, 30000, bad);
});

test('the dialog\'s model call gives up after ASSIST_LLM_TIMEOUT_MS, 60 seconds unless set; an unusable value falls back', () => {
  assert.deepEqual(assistOptions({}), { timeoutMs: 60000 });
  assert.deepEqual(assistOptions({ ASSIST_LLM_TIMEOUT_MS: '250' }), { timeoutMs: 250 });
  for (const bad of ['', 'soon', '0', '-5', 'NaN']) assert.deepEqual(assistOptions({ ASSIST_LLM_TIMEOUT_MS: bad }), { timeoutMs: 60000 }, bad);
});
