# 100% line and branch coverage — design

Date: 2026-12-02 · Covers: `flow-calander` (server + web UI) and `flow-calendar-app` (PWA + Android)

## Intent

Every line and every branch of Flow's own code is exercised by some test, and CI keeps it
that way. The coverage number in the PR report should be a promise ("everything runs under
test"), not a trend line.

## Goals

- **100% lines, statements, functions and branches** over all source files:
  - server repo: `server/src/**` and `web/src/**`
  - app repo: `src/**` (JavaScript) and `android/app/src/main/java/**` (Java)
- Any kind of test may contribute: unit, component, integration, end-to-end, Android JVM.
  Coverage from all suites is merged before it is judged.
- CI fails when merged coverage is below 100% on any of the four measures.

## Non-goals

- Coverage of third-party code, generated code (`R`, `BuildConfig`), build config files
  or test helpers.
- Coverage of the shared web UI from the app repo's tests: it is judged in the server repo.
- Android instrumented (emulator) tests feeding the gate: they stay in their own,
  non-required workflow because emulators are slow and flaky.

## Anti-goals

- Tests written only to touch a line, with no assertion about behaviour. Each new test
  checks an outcome a user or caller would notice.
- `c8 ignore` / `istanbul ignore` / `v8 ignore` comments to dodge the gate. Code that no
  test can reach is dead: delete it. (If a genuinely untestable line ever appears, it needs
  a comment saying why and a mention in the PR. None is expected.)
- Weakening behaviour to make a branch easier to hit.

## Approaches considered

1. **Lines/functions at 100%, branches reported with a no-regression ratchet.** Less work,
   but leaves untested fallbacks. Not chosen: the user asked for branches too.
2. **100% on all four measures, all suites merged, gate in CI** — chosen.
3. Per-suite 100% (each suite must cover everything alone). Rejected: forces unit tests to
   do integration work and vice versa.

## Design

- **Where each gap is closed** (current gaps from the PR report):
  - server `ics.js` timezone/recurrence paths → unit tests; `index.js` startup/env paths
    and `sync.js` leftovers → component tests (real server process, different env).
  - web UI `App.jsx`, `Settings.jsx`, `Voice.jsx`, `Modals.jsx`, `Calendar.jsx`,
    `utils.js`, `main.jsx` → component/unit tests (React Testing Library, fake API).
  - app `native.js` → unit tests with the Capacitor plugins faked; `main.jsx` → component test.
  - app end-to-end → Playwright collects Chromium's V8 coverage of the built PWA (built
    with source maps) and maps it back to `src/**`, so e2e counts too.
  - Android Java (`FlowIntentPlugin`, `WidgetPlugin`, `NextUpWidget`, `VoiceTileService`,
    `MainActivity`) → JVM tests with Robolectric, measured with JaCoCo.
- **Gate:** the PR report job already merges every suite's coverage. It gains thresholds
  (100 for lines, statements, functions, branches) from `.github/ci-report.json`, shows a
  pass/fail line, and fails the job when a threshold is missed. `report` becomes a
  required check on `master` in both repos.
- **Report script** learns JaCoCo XML so Java appears in the app's coverage table.
- Branch semantics: whatever the tool counts (V8 via c8/Vitest for JS, JaCoCo for Java).

## Left to the builder

- Exact test cases per gap, the Robolectric/JaCoCo Gradle wiring, how Playwright coverage
  is converted (e.g. `v8-to-istanbul` with the Vite source maps).
- Deleting code that turns out to be unreachable, explained in the commit.
