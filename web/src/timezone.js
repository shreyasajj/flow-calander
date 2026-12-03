// Flow plans in one time zone (work hours, repeat times, "today"). The app
// follows the zone of the device you're using: when a device's own zone
// changes (you travelled), it moves Flow's plan to that zone.

const SEEN_KEY = 'flow_device_tz';

/** This device's IANA time zone, e.g. "Europe/London". */
export const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Every zone the browser knows, for picking one by hand. */
export const allTimeZones = () => Intl.supportedValuesOf?.('timeZone') ?? [];

/**
 * The zone Flow should switch to, or null. Only when this device's zone has
 * changed since it last looked, so a desktop left at home doesn't undo the
 * switch a travelling phone made.
 */
export function zoneToFollow(settings, device = deviceTimeZone()) {
  const seen = localStorage.getItem(SEEN_KEY);
  localStorage.setItem(SEEN_KEY, device);
  if (settings?.autoTimeZone === false || device === seen || device === settings?.timeZone) return null;
  return device;
}
