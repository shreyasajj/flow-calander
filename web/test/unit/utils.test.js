// Date, time and duration helpers. Dates are built in local time, so these pass in any time zone.
import { describe, it, expect } from 'vitest';
import { MIN, DAY, startOfWeek, addDays, fmtTime, fmtDateTime, fmtDuration, toLocalInput, fromLocalInput } from '../../src/utils.js';

describe('utils', () => {
  it('startOfWeek is Monday at midnight, also from a Sunday', () => {
    const monday = new Date(2026, 11, 7).getTime(); // Mon 7 Dec 2026
    expect(startOfWeek(new Date(2026, 11, 9, 15, 30).getTime())).toBe(monday); // Wednesday afternoon
    expect(startOfWeek(new Date(2026, 11, 13, 23, 59).getTime())).toBe(monday); // Sunday night
    expect(startOfWeek(monday)).toBe(monday);
  });

  it('addDays keeps the wall-clock time, across months', () => {
    expect(addDays(new Date(2026, 11, 30, 9, 15).getTime(), 3)).toBe(new Date(2027, 0, 2, 9, 15).getTime());
    expect(addDays(new Date(2026, 11, 7).getTime(), -1)).toBe(new Date(2026, 11, 6).getTime());
    expect(DAY).toBe(24 * 60 * MIN);
  });

  it('fmtDuration shows hours and minutes, dropping a zero part', () => {
    expect(fmtDuration(90)).toBe('1h 30m');
    expect(fmtDuration(120)).toBe('2h');
    expect(fmtDuration(45)).toBe('45m');
    expect(fmtDuration(0)).toBe('0m');
  });

  it('fmtTime and fmtDateTime show the minutes of the given time', () => {
    const ts = new Date(2026, 11, 9, 14, 5).getTime();
    expect(fmtTime(ts)).toMatch(/05/);
    expect(fmtDateTime(ts)).toMatch(/05/);
    expect(fmtDateTime(ts)).toMatch(/9/);
  });

  it('datetime-local values round-trip; empty means no time', () => {
    const ts = new Date(2026, 0, 5, 8, 7).getTime();
    expect(toLocalInput(ts)).toBe('2026-01-05T08:07');
    expect(fromLocalInput('2026-01-05T08:07')).toBe(ts);
    expect(toLocalInput(null)).toBe('');
    expect(toLocalInput(undefined)).toBe('');
    expect(fromLocalInput('')).toBeNull();
  });
});
