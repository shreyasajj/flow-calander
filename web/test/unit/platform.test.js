// The extension points the standalone app plugs into.
import { it, expect } from 'vitest';
import { platform, setPlatform, phoneNavigates } from '../../src/platform.js';

it('every hook is off by default, and setPlatform sets only the ones given', () => {
  const { navigate, ...hooks } = platform;
  expect(Object.values(hooks).every((v) => v === null)).toBe(true);
  // 12a: a desktop browser (this one) cannot hand a place to a maps app.
  expect(navigate).toBe(false);
  const onData = () => {};
  setPlatform({ onData });
  expect(platform.onData).toBe(onData);
  expect(platform.speech).toBeNull();
});

it('a phone that can hand a place to its maps app is told by its browser (12a): Android only', () => {
  expect(phoneNavigates('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36')).toBe(true);
  expect(phoneNavigates('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36')).toBe(false);
  expect(phoneNavigates('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15')).toBe(false);
  expect(phoneNavigates(undefined)).toBe(false);
});
