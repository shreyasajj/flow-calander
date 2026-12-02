# 100% Line and Branch Coverage Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every line, statement, function and branch of Flow's own code (server, web UI, app JS, Android Java) runs under some test, and CI fails if that ever stops being true.

**Architecture:** Each suite already writes Istanbul coverage that the PR report merges by source location. We close the gaps with behaviour-checking tests in the layer that fits, add two new coverage sources (Playwright e2e for the app, JaCoCo for Android Java), and turn the report job into a required gate with 100% thresholds.

**Tech Stack:** node:test + c8 (server), Vitest + @vitest/coverage-v8 + React Testing Library (web UI, app), Playwright + v8-to-istanbul 9.3.0 (app e2e), Robolectric 4.18.1 + JaCoCo 0.8.16 (Android).

**Spec:** `docs/superpowers/specs/2026-12-02-full-coverage-design.md`

## Global Constraints

- Thresholds: **100** for lines, statements, functions and branches, judged on coverage merged from all suites of a repo.
- No `c8 ignore` / `istanbul ignore` / `v8 ignore` comments. Unreachable code is deleted, with the reason in the commit message.
- Every new test asserts behaviour a user or caller would notice (a response, rendered text, a call to a dependency with specific arguments). No assertion-free tests.
- Unhappy paths go in component/unit tests; integration and e2e stay happy-path only (existing policy in both READMEs).
- No new `npm audit` findings (moderate or worse). Pin GitHub Actions to SHAs, as elsewhere.
- No Claude attribution in commits or PRs.
- Work starts after server PR #11 and app PR #1 are merged. Branch `test/full-coverage` off `master` in each repo.

## Review Focus

1. **The gate must fail on a missing suite, not pass on partial data.** If a suite's coverage artifact is absent (job crashed), the merged numbers can still look complete for the files that were covered. → Task 1 test `gate fails when a suite in a threshold area has no data`.
2. **Coverage from a skipped integration test.** In CI the Ollama tests are skipped; AI code must still be 100% from component tests, so a local run with Ollama must not be what gets you to 100%. → Task 4 runs the gate check with `OLLAMA_URL` unset.
3. **Time zones.** Branches in `ics.js` depend on the server TZ; tests run with `TZ=UTC` (scripts set it). Tests that need a non-UTC zone pass a `TZID` in the ICS data instead of changing `TZ`. → Task 3.
4. **Robolectric SDK branches.** `VoiceTileService` has an `SDK_INT >= 34` branch; both sides must run (`@Config(sdk = {33, 34})`), and the JaCoCo report must come from the same run. → Task 10.
5. **E2E source maps.** Coverage from the minified PWA must land on `src/*.js(x)` paths identical to Vitest's (absolute paths under the app checkout), or merging double-counts files. → Task 9 test `e2e coverage keys match vitest keys`.

---

## Server repo (`flow-calander`)

### Task 1: Report script — thresholds, multi-file suites, JaCoCo

**Files:**
- Modify: `.github/scripts/ci-report.mjs`
- Create: `.github/scripts/ci-report.test.mjs`
- Modify: `.github/workflows/ci.yml` (lint job runs `node --test .github/scripts/`; report job exits non-zero on gate failure)

**Interfaces:**
- Produces (used by Tasks 6, 9, 10, 11):
  - Config: each `coverage` area may have `"thresholds": { "lines": 100, "statements": 100, "functions": 100, "branches": 100 }`.
  - Suite coverage directory `coverage/<suite>/` may hold `coverage-final.json`, any other Istanbul `*.json` (all merged; `coverage-summary.json` ignored), and/or `jacoco.xml`.
  - `export function jacocoToMerged(xml: string, sourceRoot: string): Record<string, {statements:{line,count}[], functions:number[], branches:number[]}>` — same shape `mergeCoverage` returns; file keys are `${sourceRoot}/${package}/${sourcefile}`.
  - `export function checkThresholds(summaryTotal, thresholds) → string[]` (one message per miss, e.g. `"branches 97.5% < 100%"`).
  - `buildReport(...)` returns `{ markdown, failures: string[] }`; CLI prints markdown and exits 1 when `failures.length > 0`.

- [ ] **Step 1: Write failing tests** in `ci-report.test.mjs` (node:test): `parseJunit counts passed/failed/skipped`, `mergeCoverage sums counts by location across suites`, `jacocoToMerged maps LINE/BRANCH/METHOD counters per source line`, `checkThresholds lists each measure below its threshold`, `gate fails when a suite in a threshold area has no data` (area `from` names a suite with no files → failure message `"no coverage data from <suite>"`), `cell escapes backslash, pipe and HTML`.
- [ ] **Step 2:** `node --test .github/scripts/` → FAIL (functions missing).
- [ ] **Step 3:** Implement. Report shows a `Coverage gate: ✅ 100% everywhere` / `❌ <messages>` line under the coverage table. Copy the finished script byte-for-byte to the app repo later (Task 9 step 1).
- [ ] **Step 4:** `node --test .github/scripts/` → PASS; render the report against `/private/tmp/…/scratchpad/rep` and see the gate line.
- [ ] **Step 5:** Commit `CI report: coverage thresholds, JaCoCo, multi-file suites`.

### Task 2: Extract server config helpers (env branches become unit-testable)

**Files:**
- Create: `server/src/config.js`, `server/test/unit/config.test.js`
- Modify: `server/src/index.js:18-21,452-455`

**Interfaces:**
- Produces: `export function trustProxySetting(value: string|undefined): number|boolean|string|undefined` (`'2'→2`, `'true'→true`, `'loopback'→'loopback'`, `undefined/''→undefined`) and `export function listenOptions(env): { port: number, host: string|undefined }` (`{}` → `{port:3000, host:undefined}`; `{PORT:'0', HOST:'127.0.0.1'}` → `{port:0, host:'127.0.0.1'}`).

- [ ] Step 1: tests for each mapping above → FAIL. Step 2: implement; `index.js` uses them (`if (setting !== undefined) app.set('trust proxy', setting)`). Step 3: unit + component tests pass. Step 4: commit.

### Task 3: `ics.js` to 100% (unit tests)

**Files:** Modify `server/test/unit/ics.test.js` (or the existing iCal unit test file).

Gaps: lines 46-49, 92-94, 112-124, 135-152; branches at lines 22, 28, 32, 33, 38, 40, 45, 49, 54, 65, 89, 91, 98, 111, 127, 135, 136, 179, 185, 188, 189.

- [ ] Step 1: add tests (each asserts the expanded occurrence timestamps): `unknown TZID falls back to server-local time`, `UNTIL as a date-time stops the series`, `all-day UNTIL includes that whole day`, `WEEKLY with BYDAY walks each listed weekday, skipping days before DTSTART`, `WEEKLY BYDAY stops at COUNT`, `WEEKLY BYDAY stops at UNTIL`, `MONTHLY with INTERVAL=2`, `YEARLY stops at COUNT`, `MONTHLY stops at the window end`, `unsupported FREQ keeps only the first occurrence`, plus one test per remaining listed branch line, named for the input that reaches it.
- [ ] Step 2: `cd server && sh scripts/test-report.sh unit 'test/unit/**/*.test.js'` → `ics.js` 100% lines and branches in the text summary (check with `--reporter=text`).
- [ ] Step 3: commit.

### Task 4: Server API, sync, AI, DB, plan branches to 100% (component tests)

**Files:**
- Modify: `server/test/support/server.js` — `startServer(env = {}, { dataDir } = {})`: when `dataDir` is given, use it and do **not** delete it on `stop()`.
- Modify/create tests under `server/test/component/` (existing files by area; new `startup.test.js` for restart behaviour).

Gaps (merged, from the PR report): `index.js` lines 276-285, 342, branches at 72, 98, 108, 145, 160, 181, 194, 196, 216, 264, 275, 331, 332, 345, 366, 376, 377, 415, 421, 422, 434; `sync.js` lines 169-170, branches 13, 52, 83, 85, 123, 124, 165, 167, 168; `ai.js` branches 28, 43, 44, 63, 66, 119, 124, 127, 141, 150, 152, 154; `db.js` branches 6, 137-140, 171; `plan.js` branches 68, 110.

- [ ] Step 1: tests, including `the published feed lists manual events` (276-285), `GET /api/buddies lists buddies in creation order` (342), `on restart, sources with two-way sync push the plan` (`startup.test.js`: add a push-enabled CalDAV source on a fake, stop, start again on the same `dataDir`, assert the fake got `PUT /dav/...` calls — covers `sync.js:169-170`), `behind a trusted proxy each client has its own login limit` (`TRUST_PROXY=1`, two `X-Forwarded-For` values). One named test per remaining branch line; `db.js` / `plan.js` branches go to unit tests if they are pure.
- [ ] Step 2: run unit + component + integration with `OLLAMA_URL` unset, merge (`node .github/scripts/ci-report.mjs` with a local config whose area has thresholds), → server area 100/100/100/100.
- [ ] Step 3: commit per test file.

### Task 5: Web UI to 100% (component/unit tests)

**Files:** `web/test/components/*.test.jsx` (extend), create `web/test/components/main.test.jsx`, `web/test/unit/utils.test.js` (extend or create).

Gaps: `App.jsx` lines 51, 68-70, 74-75, 83, 137-138, 206-207, 219-229, 238, 247, 264-266, 271, 286, 296-298, 309-311, 320-326, 335-336, 343-344, 350-351, 358-359, 365 and branches 61, 66, 69, 75, 81, 88, 89, 136, 140, 143, 144, 179, 197, 200, 220, 239, 243, 336, 340, 348, 363, 369 (notifications panel, nav, modal open/close handlers, keyboard shortcuts); `Settings.jsx` lines 27, 29, 56, 72, 76, 93, 97, 113-114, 137, 183, 198-199, 298, 333, branches 47, 56, 183, 215, 348, 349; `Voice.jsx` lines 12, 91-96, 101, 110-111, 184, branches 46, 52, 62, 63, 76, 87, 93, 94, 101, 104, 117, 123, 137, 150; `Modals.jsx` lines 101, 120, 126, 132, 138, 248, 264, 304, branches 10, 183; `Calendar.jsx` lines 67-70, branches 8, 9, 20, 62, 69, 116; `Tasks.jsx` branches 65, 99 and function at 57; `utils.js` `fmtDate`; `main.jsx` (renders `<App>` into `#root`, registers the service worker outside dev).

- [ ] Step 1: tests per file, each named for the user action (e.g. `the notifications panel marks all read and clears`, `pressing n opens a new task`, `the now-line moves every minute`). `main.test.jsx`: create `div#root`, stub `navigator.serviceWorker.register`, import `src/main.jsx`, assert the app shell renders and `register('/sw.js')` was called after `load`.
- [ ] Step 2: `cd web && npx vitest run --coverage` → 100% all four.
- [ ] Step 3: commit per component.

### Task 6: Turn on the server gate

**Files:** `.github/ci-report.json` (thresholds 100 on the `Overall` area), `README.md` (Tests section: "CI requires 100% line, statement, function and branch coverage; see the PR report"), branch protection (add required check `report`).

- [ ] Step 1: set thresholds; push branch; PR report shows `Coverage gate: ✅`.
- [ ] Step 2: temporarily delete one test locally, render the report → `❌` and exit 1 (then restore).
- [ ] Step 3: after merge, `gh api -X POST repos/shreyasajj/flow-calander/branches/master/protection/required_status_checks/contexts -f 'contexts[]=report'`.

## App repo (`flow-calendar-app`)

### Task 7: `native.js` to 100% (unit tests with faked Capacitor)

**Files:** Create `test/unit/native-bridge.test.js`.

Mock `@capacitor/core` (`Capacitor.isNativePlatform` → true/false per test via `vi.resetModules` + re-import; `registerPlugin(name)` returns fakes `FlowIntent`, `FlowWidget`), `@capacitor/app`, `@capacitor-community/speech-recognition`, `./reminders.js`, and spy on `@flow/platform.js` `setPlatform`.

- [ ] Step 1: tests: `does nothing in the browser`; `pushes the next 48h to the widget on each refresh (max 20, only title/start/end/kind)`; `widget errors are swallowed`; `a share launch opens voice with the text` (`/?share=…`); `a shortcut launch opens a new task`; `an unknown launch request changes nothing`; `a missing FlowIntent plugin doesn't break startup`; `an open request while running dispatches flow:open`; `back closes the top modal, else minimises the app`; speech: `available() is false when the plugin throws`, `asks for permission and rejects when denied`, `returns the last partial result when listening stops`, `"no match" resolves with what was heard`, `other errors are explained`, `stop() swallows errors`.
- [ ] Step 2: `npx vitest run test/unit --coverage` → `src/native.js` 100% all four.
- [ ] Step 3: commit.

### Task 8: Rest of the app JS to 100%

**Files:** create `test/components/main.test.jsx`; extend `ConnectScreen.test.jsx`, `AppSettings*.test.jsx`, `reminders*.test.js`.

Gaps: `main.jsx` (connect screen vs app by saved server URL; service worker only when not native); `AppSettings.jsx` line 46; `ConnectScreen.jsx` branches 40, 47 and handlers at 13, 17, 23; `reminders.js` branches 121, 132 and handlers at 47, 56, 92, 136.

- [ ] Step 1: tests named for behaviour (e.g. `shows the connect screen when no server is saved`, `shows Flow when a server is saved`, `registers the service worker in the browser only`).
- [ ] Step 2: `npx vitest run --coverage` → 100% all four for `src/**`.
- [ ] Step 3: commit.

### Task 9: E2E coverage of the app's JS

**Files:**
- Copy `.github/scripts/ci-report.mjs` and its test from the server repo (Task 1).
- Create `test/e2e/coverage.js` (Playwright fixture) and use it from `test/e2e/*.spec.js` instead of `@playwright/test`'s `test`.
- Modify `playwright.config.js` (build with `--sourcemap` when `REPORTS` is set), `package.json` (devDependency `v8-to-istanbul@9.3.0`).

**Interfaces:**
- Produces: `export const test` (extends Playwright `test`; when `process.env.REPORTS` is set, starts `page.coverage.startJSCoverage({ resetOnNavigation: false })`, and after each test converts entries whose URL is under the app origin with their `.map` via `v8-to-istanbul`, keeps only files under `<app>/src/`, writes `${REPORTS}/coverage/e2e/<testId>.json`).

- [ ] Step 1: test `e2e coverage keys match vitest keys`: after a local e2e run, every key in `coverage/e2e/*.json` exists in `coverage/app-unit/coverage-final.json` or `app-component` (a node:test in `test/e2e/coverage.check.test.mjs`, run by CI after e2e).
- [ ] Step 2: implement; CI e2e job uploads `coverage/e2e`; config adds suite `"coverage": "e2e"` and includes it in the Overall area.
- [ ] Step 3: commit.

### Task 10: Android Java to 100% (Robolectric + JaCoCo)

**Files:**
- Modify `android/app/build.gradle`: `testImplementation "org.robolectric:robolectric:4.18.1"`, `testOptions.unitTests.includeAndroidResources = true`, `jacoco { toolVersion = "0.8.16" }`, a `jacocoTestReport` task (XML on, sources `src/main/java`, classes from `debug` javac output excluding `R*`, `BuildConfig*`, `Manifest*`, exec from `testDebugUnitTest`).
- Create `android/app/src/test/java/com/flowcalendar/app/{FlowIntentPluginTest,WidgetPluginTest,NextUpWidgetRenderTest,VoiceTileServiceTest,MainActivityTest}.java`.
- Modify `.github/workflows/ci.yml` android job: `./gradlew … testDebugUnitTest jacocoTestReport`, copy `app/build/reports/jacoco/jacocoTestReport/jacocoTestReport.xml` → `reports/coverage/android/jacoco.xml`; `.github/ci-report.json` adds an `Android (Java)` area and includes `android` in Overall.

- [ ] Step 1: tests: `extract` — text share with subject+text, text only, blank text → null, non-text share → null, `flow-action://voice` and `://task`, other host → null, other scheme → null, null intent → null, consumes the intent (action becomes MAIN, data null); `getPending` returns once then empty; `handleOnNewIntent` notifies `open` only for recognised intents; `WidgetPlugin.update` stores items and refreshes; widget render with 0, 1 (in progress → "Now") and 4 items, and `onUpdate`/`refreshAll` update every widget id; `launch` builds the right Intent per action; tile `onStartListening` with and without a tile, `onClick` on SDK 33 and 34 (`@Config(sdk = …)`); `MainActivity` registers both plugins.
- [ ] Step 2: `cd android && ./gradlew testDebugUnitTest jacocoTestReport` → XML shows LINE and BRANCH `missed="0"` for all five classes.
- [ ] Step 3: commit.

### Task 11: Turn on the app gate

**Files:** `.github/ci-report.json` (thresholds 100 on Overall: app JS + e2e + Android Java), `README.md` (Tests section), branch protection (`report` required).

- [ ] Same steps as Task 6, for `shreyasajj/flow-calendar-app`.
