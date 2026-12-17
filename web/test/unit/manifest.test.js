// The installed web app's manifest: its long-press shortcuts open Flow where they say.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Read from the web folder, where the suite runs.
const manifest = JSON.parse(readFileSync('public/manifest.webmanifest', 'utf8'));

describe('manifest.webmanifest', () => {
  it('has the shortcuts Voice add, Leave a note (8a: the note field, or the Projects tab), Am I forgetting anything? (8b: Today with the answer) and Remember… (9a: Remembered with its field)', () => {
    expect(manifest.shortcuts.map((s) => [s.name, s.url])).toEqual([['Voice add', '/?share='], ['Leave a note', '/?do=checkpoint'], ['Am I forgetting anything?', '/?do=loops'], ['Remember…', '/?do=remember']]);
  });
});
