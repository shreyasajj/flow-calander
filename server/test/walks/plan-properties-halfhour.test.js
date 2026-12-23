process.env.TZ = 'Asia/Kolkata';
// Unit: the property suite again, in a zone half an hour off the hour (UTC+05:30): every window
// edge is on the local quarter hour, so the grid and the windows are checked where they do not meet
// on the hour in UTC. Set before any Date is made; node --test runs each file in its own process.
await import('./plan-properties.test.js');
