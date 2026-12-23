// A scan of the page's source for what keeps it usable from the keyboard (Phase 14, A2): nothing
// clickable that Tab cannot reach, no tab order of its own, no picture without words.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

// Read from the web folder, where the suite runs.
const SRC = 'src';
const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(dir, e.name);
  return e.isDirectory() ? files(full) : e.name.endsWith('.jsx') ? [full] : [];
});

const CONTROLS = new Set(['button', 'a', 'input', 'select', 'textarea', 'summary']);
const CLICKS = /\bon(Click|MouseDown|MouseUp|PointerDown|PointerUp|DoubleClick|TouchStart)\b/;
// An opening tag: its name and its attributes, braces (and braces in braces) held together.
const TAG = /<([a-zA-Z][\w.]*)\b((?:[^<>{}]|\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\})*?)\/?>/g;

/** Every lower-case element of `text` with a click handler and no control's tag. → [{ line, tag, className }] */
export function clickableNonControls(text) {
  const found = [];
  for (const m of text.matchAll(TAG)) {
    const [, tag, attrs] = m;
    if (tag[0] !== tag[0].toLowerCase() || CONTROLS.has(tag) || !CLICKS.test(attrs)) continue;
    const className = attrs.match(/className="([^"]*)"/)?.[1] ?? '';
    found.push({ line: text.slice(0, m.index).split('\n').length, tag, className });
  }
  return found;
}

/**
 * The only elements that may hear a click and not be a control, each with what a keyboard has instead.
 * file: [tag.firstClass, why]
 */
const ALLOWED = [
  ['components/Dialog.jsx', 'div.modal-backdrop', 'a tap outside a dialog closes it; Escape and the close button do the same from the keyboard'],
  ['components/Calendar.jsx', 'div.cal-col', 'a tap on an empty hour makes an event there; + New event and + New task do it from the keyboard'],
];

const sources = files(SRC).map((f) => [path.relative(SRC, f).split(path.sep).join('/'), readFileSync(f, 'utf8')]);

describe('the page from the keyboard: a scan of web/src', () => {
  it('the scan finds a click on a div and not one on a button, a link or a field', () => {
    const text = '<div className="row x" onClick={() => open(a)}>\n<button onClick={go}>Go</button><a href="#" onClick={go}>A</a>\n<span\n  onMouseDown={(e) => { e.preventDefault(); }}>s</span>';
    expect(clickableNonControls(text)).toEqual([{ line: 1, tag: 'div', className: 'row x' }, { line: 3, tag: 'span', className: '' }]);
  });

  it('no click handler sits on an element that is not a button, a link or a field', () => {
    const found = sources.flatMap(([file, text]) => clickableNonControls(text).map((c) => ({ file, at: `${c.tag}.${c.className.split(' ')[0]}`, line: c.line })));
    const stray = found.filter((c) => !ALLOWED.some(([file, at]) => file === c.file && at === c.at));
    expect(stray.map((c) => `${c.file}:${c.line} ${c.at}`)).toEqual([]);
    // Each allowed element is still there: an entry nothing needs is taken off the list.
    expect(ALLOWED.filter(([file, at]) => !found.some((c) => c.file === file && c.at === at))).toEqual([]);
  });

  it('no tabIndex above 0', () => {
    const high = sources.flatMap(([file, text]) => [...text.matchAll(/tabIndex=\{?["']?(-?\d+)/g)].filter((m) => Number(m[1]) > 0).map(() => file));
    expect(high).toEqual([]);
  });

  it('every img has an alt, and every element drawn as a picture has a name', () => {
    const missing = sources.flatMap(([file, text]) => [...text.matchAll(TAG)]
      .filter(([, tag, attrs]) => (tag === 'img' && !/\balt=/.test(attrs)) || (/role="img"/.test(attrs) && !/aria-label(ledby)?=/.test(attrs)))
      .map(([, tag]) => `${file} ${tag}`));
    expect(missing).toEqual([]);
  });
});

describe('the live regions of the page are kept (A4)', () => {
  // Each file's statuses (polite: what appears by itself) and alerts (a refusal or an error after a tap),
  // at least as many as when A4 was built: Today's seven, the undo line, the toast, the offline banner,
  // a session's own line, the why of a nudge, and the rest. A region taken away fails here.
  const KEPT = {
    'App.jsx': { status: 2, alert: 2 },
    'components/Today.jsx': { status: 7, alert: 0 },
    'components/UndoBar.jsx': { status: 1, alert: 0 },
    'components/Session.jsx': { status: 1, alert: 1 },
    'components/Nudges.jsx': { status: 1, alert: 3 },
    'components/Reach.jsx': { status: 3, alert: 4 },
    'components/Settings.jsx': { status: 2, alert: 6 },
    'components/DayShape.jsx': { status: 1, alert: 1 },
    'components/Loops.jsx': { status: 1, alert: 0 },
    'components/Projects.jsx': { status: 1, alert: 0 },
    'components/Modals.jsx': { status: 0, alert: 11 },
    'components/Home.jsx': { status: 0, alert: 6 },
    'components/Remembered.jsx': { status: 0, alert: 3 },
    'components/Voice.jsx': { status: 0, alert: 1 },
  };
  it.each(Object.entries(KEPT))('%s keeps its statuses and alerts', (file, kept) => {
    const text = sources.find(([f]) => f === file)[1];
    expect({ status: (text.match(/role="status"/g) ?? []).length >= kept.status, alert: (text.match(/role="alert"/g) ?? []).length >= kept.alert }).toEqual({ status: true, alert: true });
  });

  it('an error drawn after a tap is an alert', () => {
    // Every element with the class "error" says so, but a feed's last failed sync, which is a line of
    // its row, read when Settings is opened.
    const silent = sources.flatMap(([file, text]) => text.split('\n').filter((l) => /className="error"/.test(l) && !/role="alert"/.test(l) && !/Last sync failed/.test(l)).map((l) => `${file}: ${l.trim()}`));
    expect(silent).toEqual([]);
  });
});

describe('focus and motion in styles.css (A5)', () => {
  const css = readFileSync('src/styles.css', 'utf8');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.replace(/\/\*[\s\S]*?\*\//g, '').trim(), body }));

  it('styles.css removes no outline without a :focus-visible rule that draws one', () => {
    const removes = rules.filter((r) => /outline:\s*(none|0)\b/.test(r.body));
    // A rule that removes the outline where focus is shown would hide the ring itself.
    expect(removes.filter((r) => /:focus/.test(r.selector)).map((r) => r.selector)).toEqual([]);
    if (removes.length) expect(rules.some((r) => r.selector === ':focus-visible' && /outline:\s*\d+px solid/.test(r.body))).toBe(true);
  });

  it('it holds a prefers-reduced-motion block if it holds an animation or a transition', () => {
    const moves = /(^|[;{\s])(animation|transition):/m.test(css);
    expect(moves).toBe(true);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*animation: none[\s\S]*transition: none/);
  });
});
