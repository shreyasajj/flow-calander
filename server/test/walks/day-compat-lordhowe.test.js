process.env.TZ = 'Australia/Lord_Howe';
// Unit: the upgrade promise again, in a zone whose clocks change by half an hour. Set before any Date is made;
// node --test runs each file in its own process.
await import('./day-compat.test.js');
