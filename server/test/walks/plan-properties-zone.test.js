process.env.TZ = 'America/New_York';
// Unit: the property suite again, in a zone whose clocks change. Two of the corpus weeks hold the
// spring and autumn changes of this zone, so windows, the grid and the minimum block are checked
// on those days too. Set before any Date is made; node --test runs each file in its own process.
await import('./plan-properties.test.js');
