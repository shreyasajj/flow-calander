import { describe, it, expect, vi, afterEach } from 'vitest';
import { deviceTimeZone, allTimeZones, zoneToFollow } from '../../src/timezone.js';

afterEach(() => vi.unstubAllGlobals());

describe('timezone', () => {
  it('reads the device zone and the list of zones', () => {
    expect(deviceTimeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(allTimeZones()).toContain('Asia/Tokyo');
  });

  it('a browser without the zone list offers none', () => {
    vi.stubGlobal('Intl', { ...Intl, supportedValuesOf: undefined });
    expect(allTimeZones()).toEqual([]);
  });

  it('follows the device once, when it lands in a new zone', () => {
    const settings = { timeZone: 'Europe/London', autoTimeZone: true };
    expect(zoneToFollow(settings, 'Asia/Tokyo')).toBe('Asia/Tokyo');
    // Same device zone again (e.g. the user picked London by hand): leave it.
    expect(zoneToFollow(settings, 'Asia/Tokyo')).toBeNull();
    expect(zoneToFollow(settings, 'America/New_York')).toBe('America/New_York');
  });

  it('does nothing when already in that zone, when following is off, or without settings', () => {
    expect(zoneToFollow({ timeZone: 'Asia/Tokyo' }, 'Asia/Tokyo')).toBeNull();
    expect(zoneToFollow({ timeZone: 'UTC', autoTimeZone: false }, 'Europe/Paris')).toBeNull();
    expect(zoneToFollow(undefined, 'Asia/Dubai')).toBe('Asia/Dubai');
  });
});
