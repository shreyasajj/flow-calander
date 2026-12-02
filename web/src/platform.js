// Extension points for hosts that embed this UI (the standalone Flow app in
// ../../flow_calendar_app: PWA + Android). The server-hosted web UI leaves
// everything at its defaults.
export const platform = {
  // Native speech recognition: { available(): Promise<bool>, listen({ onPartial }): Promise<string>, stop() }
  speech: null,
  // Called after every successful data refresh with { tasks, events, schedule, settings }.
  onData: null,
  // Optional React component rendered at the top of Settings (e.g. "Switch server", reminders).
  SettingsExtra: null,
  // Called when the user signs out of the server, e.g. to show a connect screen.
  onSignOut: null,
};

export function setPlatform(patch) {
  Object.assign(platform, patch);
}
