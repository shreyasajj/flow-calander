// Day models (the shape readDayModel returns) for the pure tests of day-windows.js.

const usualWindows = () => {
  const out = [];
  for (let weekday = 1; weekday <= 5; weekday++) out.push({ id: `w${weekday}`, weekday, start_minute: 540, end_minute: 1020, area: 'work', discretionary: false });
  for (let weekday = 0; weekday <= 6; weekday++) {
    const weekend = weekday === 0 || weekday === 6;
    out.push({ id: `p${weekday}`, weekday, start_minute: weekend ? 540 : 1050, end_minute: weekend ? 1140 : 1290, area: 'personal', discretionary: false });
  }
  return out;
};
const profile = (id, fields = {}) => ({
  id, name: id, kind: 'custom', inherit_id: null, inherit_areas: '', commute_before_minutes: 0, commute_after_minutes: 0, utilisation_percent: null, windows: [], ...fields,
});

/** The seeded day types with the default hours in the usual week, every weekday usual. Change it freely: a new copy each call. */
export function seededModel() {
  return {
    profiles: [
      profile('usual', { kind: 'usual', windows: usualWindows() }),
      profile('office', { kind: 'office_workday', inherit_id: 'usual', inherit_areas: 'work,personal' }),
      profile('day_off', { kind: 'day_off', inherit_id: 'usual', inherit_areas: 'personal', windows: [{ id: 'off', weekday: null, start_minute: 540, end_minute: 1020, area: 'personal', discretionary: false }] }),
      profile('travel', { kind: 'travel_day' }),
      profile('recovery', { kind: 'recovery_day', inherit_id: 'usual', inherit_areas: 'personal', utilisation_percent: 30 }),
    ],
    weekdays: { 0: 'usual', 1: 'usual', 2: 'usual', 3: 'usual', 4: 'usual', 5: 'usual', 6: 'usual' },
    overrides: {},
  };
}

/** A model whose usual week is `windows` (every weekday usual), for one-off shapes. */
export function modelWith(windows, extra = {}) {
  const model = seededModel();
  model.profiles[0].windows = windows.map((w, i) => ({ id: `x${i}`, weekday: null, discretionary: false, area: 'work', ...w }));
  return { ...model, ...extra };
}

export { profile };
