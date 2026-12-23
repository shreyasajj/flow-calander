#!/usr/bin/env node
// The walks (test/walks): the unit files that simulate weeks or judge thousands of generated plans.
// They are kept apart from test/unit because they take minutes, not milliseconds; `npm test` runs
// both. CI runs them split over several machines, and this file says which files each one takes:
//   node test/support/walks.mjs 2/4   the files of the second of four shards, one a line
//   node test/support/walks.mjs       every file
// The split is by time: test/walks/times.json, in seconds on a CI machine (first written from the last
// run before the split, less what the planner's speedup of that day took off; only the proportions
// matter). A file not listed there counts as the average, so a new walk always runs; write its time
// down when the shards drift apart.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(import.meta.dirname, '..', 'walks');
/** How many files `node --test` runs at once on one machine (--test-concurrency). */
const LANES = 3;

/** Whether the unit file named `file` is a walk. */
export const isWalk = (file) => existsSync(join(DIR, file));
/** The names of the walk files, in order. */
export const walkFiles = () => readdirSync(DIR).filter((f) => f.endsWith('.test.js')).sort();
export const walkTimes = () => JSON.parse(readFileSync(join(DIR, 'times.json'), 'utf8'));

/** When the last of `files` ends, as `node --test` runs them: in name order, each in the first free lane. */
export function endOf(files, time) {
  const lanes = Array(LANES).fill(0);
  for (const f of [...files].sort()) lanes[lanes.indexOf(Math.min(...lanes))] += time(f);
  return Math.max(...lanes);
}

/** `files` split in `count` shards: the longest first, each to the shard that then ends soonest (on a tie, the one with less to do). → [[name]] */
export function shardsOf(files, count, times = {}) {
  const known = files.filter((f) => times[f] !== undefined).map((f) => times[f]);
  const average = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
  const time = (f) => times[f] ?? average;
  const load = (shard) => shard.reduce((sum, f) => sum + time(f), 0);
  const shards = Array.from({ length: count }, () => []);
  for (const f of [...files].sort((a, b) => time(b) - time(a) || (a < b ? -1 : 1))) {
    const best = shards.map((shard) => ({ shard, end: endOf([...shard, f], time), load: load(shard) })).sort((a, b) => a.end - b.end || a.load - b.load)[0];
    best.shard.push(f);
  }
  return shards.map((shard) => shard.sort());
}

/** The files of a shard written `i/n`. Throws when it is not one, or when nothing would run. */
export function shardNamed(text, files = walkFiles(), times = walkTimes()) {
  const [, i, n] = /^(\d+)\/(\d+)$/.exec(text) ?? [];
  if (!(Number(i) >= 1 && Number(i) <= Number(n))) throw new Error(`not a shard: "${text}" (write 1/4 to 4/4)`);
  const shard = shardsOf(files, Number(n), times)[i - 1];
  if (!shard.length) throw new Error(`shard ${text} has no files`);
  return shard;
}

if (process.argv[1] === import.meta.filename) {
  const files = process.argv[2] === undefined ? walkFiles() : shardNamed(process.argv[2]);
  for (const f of files) console.log(`test/walks/${f}`);
}
