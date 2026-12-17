// The installed web app's manifest: its long-press shortcuts open Flow where they say.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Read from the web folder, where the suite runs.
const manifest = JSON.parse(readFileSync('public/manifest.webmanifest', 'utf8'));

describe('manifest.webmanifest', () => {
  it('has the shortcuts Voice add and Leave a note (8a: the note field, or the Projects tab)', () => {
    expect(manifest.shortcuts.map((s) => [s.name, s.url])).toEqual([['Voice add', '/?share='], ['Leave a note', '/?do=checkpoint']]);
  });
});
