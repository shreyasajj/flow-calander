process.env.TZ = 'Asia/Kolkata';
// Unit: the upgrade promise again, in a zone half an hour off the hour. Set before any Date is made;
// node --test runs each file in its own process.
await import('./day-compat.test.js');
