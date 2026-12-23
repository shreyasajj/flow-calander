import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import { platform } from '../src/platform.js';
import { NOW } from './clock.js';

// Every test reads a pinned Monday 9:00 (test/clock.js). Only Date is faked: timers run as they
// always did, so the library's waits are untouched; a test that needs time to pass, or another
// moment, sets its own as before.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  for (const k of Object.keys(platform)) platform[k] = null;
});
