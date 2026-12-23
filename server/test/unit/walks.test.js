// Unit: how CI splits the walks over machines (test/support/walks.mjs). A walk that fell between two
// shards would pass by never running, so: every file is in one shard, whatever the times say, and the
// workflow runs every shard there is and the report waits for them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { endOf, isWalk, shardNamed, shardsOf, walkFiles, walkTimes } from '../support/walks.mjs';

const server = path.resolve(import.meta.dirname, '../..');
const workflow = readFileSync(path.join(server, '../.github/workflows/ci.yml'), 'utf8');

test('every walk is in exactly one shard, for any number of shards', () => {
  const files = walkFiles();
  assert.ok(files.length >= 31, `${files.length} walks`);
  for (let n = 1; n <= 8; n++) assert.deepEqual(shardsOf(files, n, walkTimes()).flat().sort(), files, `${n} shards`);
});

test('a walk with no time written down still runs, as an average one', () => {
  const shards = shardsOf(['a', 'b', 'c', 'new'], 2, { a: 10, b: 2, c: 3 });
  assert.deepEqual(shards, [['a'], ['b', 'c', 'new']]);
  assert.deepEqual(shardsOf(['x', 'y'], 2), [['x'], ['y']], 'no times at all');
});

test('the end of a shard: three at once, in name order, each in the first free lane', () => {
  const times = { a: 5, b: 1, c: 1, d: 4, e: 9 };
  assert.equal(endOf(Object.keys(times), (f) => times[f]), 10, 'd follows b and e follows c');
  assert.equal(endOf([], () => 1), 0);
});

test('the times written down are of walks that exist', () => {
  assert.deepEqual(Object.keys(walkTimes()).filter((f) => !isWalk(f)), []);
});

test('a shard is asked for as i/n; anything else, or one with nothing to run, is refused', () => {
  for (const bad of ['', '0/4', '5/4', '1', '1/0', 'a/b']) assert.throws(() => shardNamed(bad), /not a shard/, bad);
  assert.throws(() => shardNamed('2/2', ['only.test.js'], {}), /shard 2\/2 has no files/);
  const printed = execFileSync(process.execPath, ['test/support/walks.mjs', '2/4'], { cwd: server, encoding: 'utf8' });
  assert.deepEqual(printed.trim().split('\n'), shardNamed('2/4').map((f) => `test/walks/${f}`));
});

test('CI runs every shard, and the required check waits for them', () => {
  const [, list] = /\n {8}shard: \[([\d, ]+)\]\n/.exec(workflow) ?? [];
  const shards = list.split(',').map(Number);
  const [, count] = /walks\.mjs "\$SHARD\/(\d+)"/.exec(workflow) ?? [];
  assert.deepEqual(shards, Array.from({ length: Number(count) }, (_, i) => i + 1));
  const [, needs] = /\n {2}report:\n {4}needs: \[([^\]]+)\]/.exec(workflow) ?? [];
  assert.ok(needs.split(', ').includes('server-walks'), needs);
});
