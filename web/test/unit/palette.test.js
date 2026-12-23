// The palette is readable (Phase 14, A5): every colour of styles.css is measured by the WCAG contrast
// ratio against what it is drawn on. Text needs 4.5, the focus ring 3. A colour left below its target
// is listed with its measured ratio and its reason, so it cannot get worse or be joined by another.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { contrastRatio, textOn } from '../../src/utils.js';

// Read from the web folder, where the suite runs.
const css = readFileSync('src/styles.css', 'utf8');
const root = css.slice(0, css.indexOf('}') + 1);
const vars = Object.fromEntries([...root.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})/g)].map(([, name, value]) => [name, value]));
const BACKGROUNDS = ['bg', 'bg-2', 'bg-3'];
const colour = (c) => vars[c] ?? c;
const ratio = (a, b) => Math.round(contrastRatio(colour(a), colour(b)) * 100) / 100;
const white = '#ffffff';

describe('the contrast ratio', () => {
  it('reads the known pairs of the specification', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 5);
    // The specification's own examples: #767676 is the lightest grey that passes 4.5 on white; #777777 does not.
    expect(contrastRatio('#767676', '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#777777', '#ffffff')).toBeLessThan(4.5);
    expect(contrastRatio('#fff', '#000')).toBeCloseTo(21, 5);
  });
});

describe('the palette of styles.css', () => {
  it('text, dim text and danger on each background are at least 4.5', () => {
    for (const text of ['text', 'text-dim', 'danger']) {
      for (const bg of BACKGROUNDS) expect({ text, bg, ok: ratio(text, bg) >= 4.5 }).toEqual({ text, bg, ok: true });
    }
  });

  it('the count on a danger badge is drawn in the background colour: at least 4.5 (white read 3.19)', () => {
    expect(css).toMatch(/\n\.risk-badge\s*\{[^}]*\bcolor:\s*var\(--bg\)/);
    expect(ratio('bg', 'danger')).toBeGreaterThanOrEqual(4.5);
  });

  it('white on the accent is at least 4.5', () => {
    expect(ratio(white, 'accent')).toBeGreaterThanOrEqual(4.5);
  });

  it('the colour used for accent text on each background is at least 4.5, and the accent itself is never text', () => {
    for (const bg of BACKGROUNDS) expect({ bg, ok: ratio('accent-text', bg) >= 4.5 }).toEqual({ bg, ok: true });
    // The accent stays for fills, borders and the selected day; as text it read 3.26 to 3.88.
    expect(css.match(/(^|[;{\s])color:\s*var\(--accent\)/gm)).toBeNull();
  });

  it('the focus ring on each background is at least 3, and every focusable thing draws it', () => {
    for (const bg of BACKGROUNDS) expect({ bg, ok: ratio('focus', bg) >= 3 }).toEqual({ bg, ok: true });
    expect(css).toMatch(/(^|\n):focus-visible\s*\{[^}]*outline:\s*2px solid var\(--focus\)/);
  });

  it('no outline of its own hides the ring: a selector that sets one has its own :focus-visible rule', () => {
    // A rule with a class (or more) outranks the bare :focus-visible, so its outline would be drawn
    // instead of the ring; an element alone (input, select, textarea) does not outrank it.
    const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({ sels: sel.split(',').map((s) => s.trim()), body }));
    const ringed = new Set(rules.filter((r) => /outline:\s*2px solid var\(--focus\)/.test(r.body)).flatMap((r) => r.sels));
    const outlined = rules.filter((r) => /(^|[;\s])outline:/.test(r.body)).flatMap((r) => r.sels)
      .filter((s) => !s.includes(':focus-visible') && /[.#:[]/.test(s));
    expect(outlined.length).toBeGreaterThan(0);
    expect(outlined.filter((s) => !ringed.has(`${s}:focus-visible`))).toEqual([]);
  });

  // Every colour written out in styles.css outside :root, where it is drawn, on what, and what it needs.
  // kind: 'text' (4.5 on each `on`), 'mark' (a border or fill that is not the only sign of anything:
  // no ratio needed), 'shade' (a shadow or a tint under text that keeps its own colour).
  const LITERALS = [
    ['.btn.primary', '#fff', 'text', ['accent', 'accent-hover'], 'a primary button, and under the pointer'],
    ['.btn.danger', 'rgba(255, 82, 82, 0.4)', 'mark', [], 'the border of a button whose text is danger red'],
    ['.cal-day-header.today .dom', '#fff', 'text', ['accent'], "today's date"],
    ['.avail.work', 'rgba(108, 92, 231, 0.06)', 'shade', [], 'a tint of the working hours on the calendar'],
    ['.avail.discretionary', 'rgba(0, 184, 148, 0.06)', 'shade', [], 'a tint of the free hours'],
    ['.avail.sleep', 'rgba(0, 0, 0, 0.35)', 'shade', [], 'a shade over the night'],
    ['.shape-item.recovery', 'rgba(138, 144, 166, 0.12)', 'shade', [], 'the stripes of a break, under text-dim'],
    ['.shape-item.transition', 'rgba(138, 144, 166, 0.35)', 'mark', [], 'the line of a switch between contexts'],
    ['.shape-item.travel', 'rgba(253, 203, 110, 0.12)', 'shade', [], 'a tint of the way there'],
    ['.shape-item.travel', 'rgba(253, 203, 110, 0.6)', 'mark', [], 'the edge of the way there'],
    ['.check.checked', '#fff', 'text', ['accent'], 'the tick of a done task'],
    ['.scheduled', '#7bed9f', 'text', ['bg-2'], 'when a task is planned, on its row'],
    ['.modal-backdrop', 'rgba(0, 0, 0, 0.6)', 'shade', [], 'the shade behind a dialog'],
    ['.swatch.selected', '#fff', 'mark', [], 'the ring of the chosen colour; it is also pressed to a screen reader'],
    ['.day-btn.selected', '#fff', 'text', ['accent'], 'a chosen weekday of a repeat'],
    ['.speak-toggle.on', '#fff', 'text', ['accent'], 'Speaking replies, on'],
    ['.chat-msg.user', '#fff', 'text', ['accent'], 'what the owner said to the AI'],
    ['.mic-btn.listening', 'rgba(255, 82, 82, 0.15)', 'shade', [], 'a tint while listening, under the button text'],
    ['@keyframes pulse 0%, 100%', 'rgba(255, 82, 82, 0.35)', 'shade', [], 'the pulse while listening'],
    ['@keyframes pulse 50%', 'rgba(255, 82, 82, 0)', 'shade', [], 'the pulse while listening'],
    ['.notif-row.success', '#00b894', 'mark', [], 'the edge of a row that says something went well'],
    ['.bottom-nav .mic-fab', '#fff', 'text', ['accent'], 'the microphone on the phone'],
    ['.bottom-nav .mic-fab', 'rgba(108, 92, 231, 0.5)', 'shade', [], 'its shadow'],
    ['.toast', 'rgba(0, 0, 0, 0.4)', 'shade', [], 'the toast shadow'],
    ['.offline-banner', '#3a2f12', 'shade', [], 'the banner, under its own text colour'],
    ['.offline-banner', '#6b5418', 'mark', [], 'its border'],
    ['.offline-banner', '#f5d27a', 'text', ['#3a2f12'], 'Offline, showing your plan from …'],
    ['.inbox-waiting', '#f5d27a', 'text', ['bg-2'], 'waiting on this device, in the Inbox dialog'],
    ['.inbox-kind.event', '#0984e3', 'text', ['bg-2'], 'EVENT, in the Inbox dialog'],
    ['.inbox-unsent .inbox-error', '#f5d27a', 'text', ['bg-2'], 'why the server would not take it, in the Inbox dialog'],
    ['.fit-panel', 'rgba(255, 82, 82, 0.4)', 'mark', [], 'the border of what does not fit'],
    ['.hint.ok', '#55efc4', 'text', ['bg', 'bg-2'], 'a line that says it worked'],
    ['.conflict-notice', '#f5d27a', 'mark', [], 'the border of changed on another device'],
    ['.today-free.free', '#2e7d5b', 'mark', [], 'the border of a free time'],
    ['.today-free.free', 'rgba(46, 125, 91, .12)', 'shade', [], 'its tint, under text'],
    ['.today-caution', '#f0b429', 'text', ['bg'], 'a caution on Today'],
    ['.today-deadlines .obligation', '#f0b429', 'text', ['bg'], 'a date behind or at risk on Today'],
    ['.undo-bar', 'rgba(0, 0, 0, 0.4)', 'shade', [], 'the undo line shadow'],
    ['.change .change-note', '#f5d27a', 'text', ['bg'], 'a note under a change in Settings'],
    ['.nudge-row.level-3', '#f0b429', 'mark', [], 'the edge of a loud nudge'],
    ['.model-sent .warning', '#e17055', 'text', ['bg'], 'the warning that a model is not on the network'],
  ];
  // Left below the target, each with what it measures and why it stays: they are not this phase's to redraw.
  const BELOW = {
    '.btn.primary #fff on accent-hover': [3.92, 'only while the pointer is over the button; at rest it is 4.86'],
  };

  it('every colour literal outside the variables is in the table with what it is drawn on', () => {
    const body = css.slice(root.length);
    const written = [...body.matchAll(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g)].map(([c]) => c).sort();
    expect(written).toEqual(LITERALS.map(([, c]) => c).sort());
  });

  it('each one passes, or is below its target as measured, for the reason given', () => {
    const below = {};
    for (const [where, lit, kind, on] of LITERALS) {
      if (kind !== 'text') continue;
      for (const bg of on) {
        const r = ratio(lit === '#fff' ? white : lit, bg);
        if (r < 4.5) below[`${where} ${lit} on ${bg}`] = r;
      }
    }
    expect(below).toEqual(Object.fromEntries(Object.entries(BELOW).map(([k, [r]]) => [k, r])));
  });
});

describe('text on a project\'s colour', () => {
  it('is black or white, whichever reads better: over 500 seeded colours, always at least 4.5', () => {
    let seed = 7;
    const next = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed; };
    for (let i = 0; i < 500; i += 1) {
      const c = `#${(next() % 0x1000000).toString(16).padStart(6, '0')}`;
      const text = textOn(c);
      expect([c, ['#000', '#fff'].includes(text), contrastRatio(c, text) >= 4.5]).toEqual([c, true, true]);
    }
  });

  it('each colour a project or event can be given gets its better text', () => {
    expect(textOn('#fdcb6e')).toBe('#000'); // yellow: white read 1.6
    expect(textOn('#6c5ce7')).toBe('#fff');
  });

  it('a colour it cannot read keeps the white it had', () => {
    expect(textOn(undefined)).toBe('#fff');
    expect(textOn('rebeccapurple')).toBe('#fff');
  });
});
