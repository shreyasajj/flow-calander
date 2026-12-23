// The instant every test of the page starts at (Phase 14, G3): a Monday at 9:00 on the machine's own
// clock (7 January 2030), inside the default working hours, with the whole week ahead. setup.js pins
// Date to it before each test, so a test answers the same on a Saturday night as on a Monday morning;
// a test that needs another moment sets its own, as before.
export const NOW = new Date(2030, 0, 7, 9, 0).getTime();
