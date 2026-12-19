// Every view of the page, filled with one of everything, read as a screen reader reads it (Phase 14,
// A3): AX1 every control has a name; AX2 no two buttons of one region share a name unless their rows
// are named; AX3 one main, every nav named, one h1; AX4 headings do not skip a level.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { computeAccessibleName } from 'dom-accessibility-api';
import App from '../../src/App.jsx';
import { platform } from '../../src/platform.js';
import {
  installFakeServer, sampleData, todayInfo, projectRow, upkeepToday, upkeepList, upkeepItem, placesReply, placeRow,
  readingRow, signalsReply, learningReply, learnedValue, weekReply, H,
} from '../fakeServer.js';

const NAMED_ROLES = ['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'listbox', 'spinbutton', 'slider', 'switch', 'tab', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'searchbox'];
const REGION = 'main, nav, aside, [role="dialog"], section[aria-labelledby], section[aria-label], [role="region"], [role="tabpanel"]';
const NAMED_ROW = '[role="group"][aria-label], [role="group"][aria-labelledby], li[aria-label], [role="row"][aria-label], [role="listitem"][aria-label]';

/** AX1: every control has an accessible name, in words: a sign alone (‹, ✕, 🎤, +) is read as a sign, not as what it does. */
function unnamed(root = document.body) {
  return NAMED_ROLES.flatMap((role) => within(root).queryAllByRole(role))
    .filter((el) => !/\p{L}|\p{N}/u.test(computeAccessibleName(el)))
    .map((el) => el.outerHTML.slice(0, 120));
}

/** AX2: names shared by two buttons of one region, where either sits in no named row. */
function sharedNames(root = document.body) {
  const byRegion = new Map();
  for (const el of within(root).queryAllByRole('button')) {
    const region = el.parentElement.closest(REGION) ?? document.body;
    const key = computeAccessibleName(el);
    const names = byRegion.get(region) ?? new Map();
    names.set(key, [...(names.get(key) ?? []), el]);
    byRegion.set(region, names);
  }
  const shared = [];
  for (const names of byRegion.values()) {
    for (const [name, els] of names) {
      if (els.length < 2) continue;
      const rows = els.map((el) => {
        const row = el.closest(NAMED_ROW);
        return row && el.parentElement.closest(REGION) && row.closest(REGION) === el.parentElement.closest(REGION) ? computeAccessibleName(row) : null;
      });
      if (rows.some((r) => !r)) shared.push(`${name} ×${els.length}`);
    }
  }
  return shared;
}

/** AX3 and AX4 over the whole page. → sentences of what is wrong */
function landmarks() {
  const wrong = [];
  const mains = screen.queryAllByRole('main');
  if (mains.length !== 1) wrong.push(`${mains.length} main`);
  for (const nav of screen.queryAllByRole('navigation')) if (!computeAccessibleName(nav)) wrong.push('a nav without a name');
  const h1 = screen.queryAllByRole('heading', { level: 1 });
  if (h1.length !== 1) wrong.push(`${h1.length} h1: ${h1.map((h) => h.textContent).join(', ')}`);
  return wrong;
}

function skipped() {
  const levels = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')].map((h) => Number(h.tagName[1]));
  const wrong = [];
  levels.forEach((level, i) => {
    const before = i === 0 ? 0 : levels[i - 1];
    if (level > before + 1) wrong.push(`h${before} then h${level}`);
  });
  return wrong;
}

/** All four rules at once, so a failure names every rule it broke. */
function check(where) {
  expect({ where, unnamed: unnamed(), shared: sharedNames(), landmarks: landmarks(), skipped: skipped() })
    .toEqual({ where, unnamed: [], shared: [], landmarks: [], skipped: [] });
}

const CAN = {
  undo: true, reset: true, take: true, focus: true, nudges: true, brief: true, projects: true, projects_dated: true, loops: true,
  waiting: true, memory: true, upkeep: true, energy: true, week: true, places: true, signals: true, assistant: true, export: true,
};
const AUTONOMY = {
  levels: ['auto', 'notify', 'confirm'],
  classes: [
    { class: 'plan.replan', level: 'auto', does: 'Moves blocks that are not pinned', owner_can: 'Pin a block', changeable: false, floor: false },
    { class: 'capture.create_task', level: 'auto', does: 'Makes a task from a clear commitment', owner_can: 'Switch it', changeable: true, setting: { where: 'settings', key: 'capture.autoCreateTasks' }, floor: false },
  ],
};
const PROFILES = {
  profiles: [
    { id: 'usual', name: 'Usual', kind: 'usual', commute_before_minutes: 0, commute_after_minutes: 0 },
    { id: 'day_off', name: 'Day off', kind: 'day_off', commute_before_minutes: 0, commute_after_minutes: 0 },
    { id: 'office', name: 'Office day', kind: 'office_workday', commute_before_minutes: 30, commute_after_minutes: 45 },
  ],
  weekdays: { 0: 'usual', 1: 'usual', 2: 'office', 3: 'usual', 4: 'usual', 5: 'usual', 6: 'usual' },
  overrides: {},
};
const SHAPE = {
  day_shape: true, 'focus.preferred_minutes': 150, 'focus.min_minutes': 60, 'focus.max_minutes': 180, 'recovery.minutes': 45,
  'recovery.min_minutes': 15, 'small_task.minutes': 30, 'utilisation.percent': 65, 'sleep.bedtime_minute': 1410, 'sleep.minutes': 480,
  'day.rollover_minute': 240, 'transition.same_context_minutes': 10, 'transition.default_minutes': 15,
};
const PROFILE = {
  version: 1,
  values: Object.fromEntries(Object.entries(SHAPE).map(([k, d]) => [k, { value: d, source: 'default', default: d }])),
  transitions: [{ from: 'work_computer', to: 'personal_computer', minutes: 25, source: 'default' }],
};

/** A nudge of Flow's list, as GET /nudges answers it, with the three answers a task's start has. */
const nudge = (id, taskId, title, now) => ({
  id, kind: 'start', level: 1, status: 'sent', quiet: false, subject: { type: 'task', id: taskId, title },
  title: 'A good time to start', body: 'Something with a date is best started now.', detail: `‘${title}’ is due soon.`, reason: [],
  actions: [{ verb: 'start', title: 'Start' }, { verb: 'not_now', title: 'Not now' }, { verb: 'done', title: 'Done' }],
  due_at: now - 60e3, expires_at: now + H, sent_at: now - 60e3, answered_at: null, answer: null, answered_via: null, read: false, estimated: false,
});

/** A server from the newest phase with one of everything. */
function fullServer({ now = Date.now(), today = {}, routes = {} } = {}) {
  const data = sampleData(now);
  data.projects = [projectRow()];
  data.events = [{ id: 'e1', title: 'Dentist', start_ts: now + 3 * H, end_ts: now + 4 * H, color: '#0984e3' }];
  data.inbox = {
    captures: [{ id: 'c1', text: 'call the plumber', source: 'page', status: 'done', created_at: now - H, items: [{ id: 'i1', kind: 'idea', title: 'A garden shed', status: 'open', fields: {} }] }],
    counts: { pending: 0, open_items: 1 },
  };
  data.today = todayInfo(now, { can: CAN, session: null, session_ended: null, ...today });
  const server = installFakeServer({
    data,
    routes: {
      'GET /journal': { entries: [{ id: 'j1', ts: now - 60e3, actor: 'user', kind: 'action', verb: 'task.delete', summary: '‘Report’ deleted', entity: null, undoable: true, why_not: null, undone_at: null, undo_of: null, plan_id: null, policy: null, capture_id: null }], more: false },
      'GET /autonomy': AUTONOMY,
      'GET /profile': PROFILE,
      'GET /learning': learningReply([learnedValue()]),
      'GET /memories': { memories: [{ id: 'm1', text: 'The gate code is 1234', created_at: now - H, project_id: null }], count: 1 },
      'GET /upkeep': upkeepList([upkeepItem()]),
      'GET /upkeep/today': upkeepToday(),
      'GET /places': placesReply([placeRow()]),
      'GET /signals': signalsReply([readingRow(now)]),
      'GET /nudges': { nudges: [nudge('n1', 't1', 'Write report', now), nudge('n2', 't2', 'Mow the lawn', now)], more: false, unread: 2, quiet_until: null },
      'GET /day-profiles': PROFILES,
      'GET /nudges/channel': {
        home_assistant: { enabled: true, url: 'http://ha.local:8123', service: 'mobile_app_phone', titles: true, token_set: true, state: 'ok', since: now - H, last_ok_at: now - H, last_error: null, relay_ok_at: null },
        speaker: { enabled: false, entity: '', tts: '' }, phones: { reporting: 1, armed: 0 },
      },
      'GET /week': weekReply(now),
      'GET /sources': [{ id: 's1', name: 'Work', type: 'ics', url: 'https://cal.example/work.ics', last_sync_ts: now - H, last_error: null, own_address: null, own_address_given: null }],
      'GET /tokens': [{ id: 'k1', name: 'Kitchen speaker', scopes: ['say'], created_at: now - 24 * H, last_used_at: null }],
      ...routes,
    },
  });
  return server;
}

async function openApp(opts) {
  const server = fullServer(opts);
  render(<App />);
  await screen.findByRole('heading', { level: 1, name: 'Today' });
  await act(async () => { await server.idle(); });
  return server;
}

const sidebar = () => within(screen.getByRole('navigation', { name: 'Main' }));
const settle = (server) => act(async () => { await server.idle(); });

afterEach(() => vi.unstubAllGlobals());

describe('every view, read as a screen reader reads it', () => {
  it('Today, with a running session', async () => {
    const now = Date.now();
    const server = await openApp({ today: { session: { id: 's1', task_id: 't1', title: 'Write report', state: 'running', pause_kind: null, ended_how: null, started_at: now, planned_end: now + H, until: now + H, paused_at: null, ended_at: null, active_minutes: 0, extended_minutes: 0, continued_minutes: 0, planned: true, step_minutes: 30, held: true, rest_until: null } } });
    await settle(server);
    check('Today');
  });

  it('the calendar, with its day-type menu open', async () => {
    const server = await openApp();
    await userEvent.click(sidebar().getByRole('button', { name: /Calendar/ }));
    await settle(server);
    check('the calendar');
    await userEvent.click(screen.getAllByRole('button', { name: /^Day type for/ })[0]);
    await screen.findByRole('menuitemradio', { name: 'Day off' });
    check('the calendar with its menu');
  });

  it('Tasks, Projects and Home', async () => {
    const server = await openApp();
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    check('Tasks');
    await userEvent.click(screen.getByRole('tab', { name: 'Projects' }));
    await settle(server);
    check('Projects');
    await userEvent.click(screen.getByRole('tab', { name: 'Home' }));
    await settle(server);
    check('Home');
  });

  it('the Inbox and Remembered', async () => {
    const server = await openApp();
    await userEvent.click(sidebar().getByRole('button', { name: /Inbox/ }));
    await settle(server);
    check('the Inbox');
    await userEvent.click(screen.getByRole('tab', { name: 'Remembered' }));
    await settle(server);
    check('Remembered');
  });

  it('Settings, every block, with Changes', async () => {
    const server = await openApp();
    await userEvent.click(sidebar().getByRole('button', { name: /Settings/ }));
    await settle(server);
    for (const fold of document.querySelectorAll('details')) fold.open = true;
    check('Settings');
  });

  it('each dialog', async () => {
    const server = await openApp();
    const opens = [
      [() => screen.getByRole('button', { name: '+ New task' }), 'New task'],
      [() => screen.getByRole('button', { name: '+ New event' }), 'New event'],
      [() => screen.getAllByRole('button', { name: /Voice add/ })[0], 'Ask Flow AI'],
      [() => sidebar().getByRole('button', { name: /Alerts/ }), 'Notifications'],
    ];
    for (const [button, title] of opens) {
      await userEvent.click(button());
      await settle(server);
      expect(screen.getByRole('dialog', { name: title })).toBeInTheDocument();
      check(title);
      await userEvent.keyboard('{Escape}');
    }
    await userEvent.click(sidebar().getByRole('button', { name: /Tasks/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Write report' }));
    await settle(server);
    check('Edit task');
  });

  it('the sign-in screen and the offline banner', async () => {
    installFakeServer({ authRequired: true });
    const { unmount } = render(<App />);
    await screen.findByPlaceholderText('Password');
    expect(unnamed()).toEqual([]);
    expect(skipped()).toEqual([]);
    unmount();
    const server = await openApp();
    server.fetch.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
    await act(async () => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); });
    platform.onSignOut = null;
    check('offline');
  });
});

describe('Settings opens with jump links', () => {
  it('a link to each of its blocks, and a link moves focus to that block\'s heading', async () => {
    const server = await openApp();
    await userEvent.click(sidebar().getByRole('button', { name: /Settings/ }));
    await settle(server);
    const nav = screen.getByRole('navigation', { name: 'On this page' });
    const body = document.querySelector('.settings-body');
    // The links come first, and there is one for each block of the page, in its order.
    expect(body.firstElementChild).toBe(nav);
    const blocks = [...body.querySelectorAll('section[aria-labelledby]')].map((s) => s.getAttribute('aria-labelledby'));
    const links = within(nav).getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual(blocks.map((id) => `#${id}`));
    expect(links.map((a) => a.textContent)).toEqual(expect.arrayContaining(['Work hours', 'Day shape', 'Ways there', 'Time zone', 'Calendar feeds', 'When Flow is closed', 'Changes', 'Your data']));
    for (const link of links) {
      await userEvent.click(link);
      const heading = document.getElementById(link.getAttribute('href').slice(1));
      expect(heading).toHaveFocus();
      expect(screen.getByRole('region', { name: heading.textContent })).toContainElement(heading);
    }
  });
});
