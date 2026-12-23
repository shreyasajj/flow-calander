/** Whether a browser of this user agent hands a `geo:` link to a maps app: Android's do. */
export function phoneNavigates(userAgent) {
  return /Android/i.test(userAgent ?? '');
}

// Extension points for hosts that embed this UI (the standalone Flow app in
// ../../flow_calendar_app: PWA + Android). The server-hosted web UI leaves
// everything at its defaults.
export const platform = {
  // Native speech recognition: { available(): Promise<bool>, listen({ onPartial }): Promise<string>, stop() }
  speech: null,
  // Called after every successful data refresh with { tasks, events, schedule, settings, day, … }.
  // `day` is GET /day for this week and the next (day shape on or off, started or not, until when),
  // or null from a server before P4; the app's widget reads it. `today` is GET /today (what to do
  // now, free or not and until when), or null from a server before P5; it is handed on again, with
  // the rest of the last load, whenever it alone is read again. From 6b (`today.can.focus`) `today`
  // also carries the focus session (`today.session`, or null) and `today.session_ended`. From 7a
  // (`today.can.nudges`) the load also carries `nudges`: GET /nudges/pending (what Flow will say in the
  // next 48 hours, for the phone's alarms), or null when it could not be read; it is read only for a
  // host and is absent from an older server.
  onData: null,
  // Optional React component rendered at the top of Settings (e.g. "Switch server", reminders).
  SettingsExtra: null,
  // Called when the user signs out of the server, e.g. to show a connect screen.
  onSignOut: null,
  // Optional () => Promise: signs in with Authelia outside the page (the Android app opens the
  // system browser and gets a token back). Without it, "Sign in with Authelia" is a plain link.
  oidcLogin: null,
  // What the host was launched to do, taken once: 'start-day' (the app's widget, a launcher or PWA
  // shortcut), or 'reset-day' (plan the rest of today again, a server from 6a on). The page's own
  // address never acts: a link to /?action=start-day or /?action=reset-day from anywhere else does
  // nothing and is removed.
  launch: null,
  // Whether a `geo:` link hands a place to a maps app here (12a, Navigate on Today): true in the Flow
  // app's shell (it sets it) and in a phone's browser on Android; false on a desktop.
  navigate: phoneNavigates(globalThis.navigator?.userAgent),
  // True inside the Flow app's Android shell (it sets it): Settings does not offer to download
  // everything there (Phase 14, D21: a file download from the WebView was never seen to work, and a
  // file of everything does not belong in a phone's downloads by accident).
  shell: null,
};

export function setPlatform(patch) {
  Object.assign(platform, patch);
}
