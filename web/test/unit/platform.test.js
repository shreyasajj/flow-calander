// The extension points the standalone app plugs into.
import { it, expect } from 'vitest';
import { platform, setPlatform } from '../../src/platform.js';

it('every hook is off by default, and setPlatform sets only the ones given', () => {
  expect(Object.values(platform).every((v) => v === null)).toBe(true);
  const onData = () => {};
  setPlatform({ onData });
  expect(platform.onData).toBe(onData);
  expect(platform.speech).toBeNull();
});
