# ◆ Flow Calendar

A **self-hosted auto-scheduling calendar for your whole life — work and home in one place**.

**Get it:** [server releases (Docker)](https://github.com/shreyasajj/flow-calander/releases/latest) · [Android app & PWA](https://github.com/shreyasajj/flow-calendar-app) ([download the APK](https://github.com/shreyasajj/flow-calendar-app/releases/latest/download/flow-android.apk))

Give Flow your tasks (how long they take, when they're due, how important they are), your meetings, and your hours — and it automatically timeblocks your week for you. Job tasks go into your **work hours**; chores, errands, gym and family time go into your **personal hours** (evenings and weekends). Every time anything changes, the entire schedule is replanned in milliseconds.

![Flow Calendar](docs/screenshot.png)

## Features

- **Auto-scheduling** — tasks are packed into free slots between your meetings, earliest-deadline-first with priority tie-breaking (ASAP → High → Medium → Low).
- **💼🏠 Work & personal in one calendar** — every task has a life area: Work tasks are scheduled inside your work hours, Personal tasks inside your personal hours (weekday evenings + weekends by default, fully configurable). The windows can overlap; Flow never double-books a moment.
- **Dynamic replanning** — the whole schedule is rebuilt on every change, so the plan always starts from *now*. Miss a block? It just gets rescheduled.
- **Deadline risk detection** — tasks that can't finish before their deadline are flagged with ⚠ on the calendar and in the task list.
- **Task chunking** — long tasks are split across free slots, never smaller than the "min block size" you set per task.
- **📱 Mobile PWA** — fully responsive (1-day view on phones, 3-day on tablets, week on desktop) and installable: open it on your phone and choose *Add to Home Screen*. Bottom nav with a big mic button.
- **🎤 Voice / AI task capture (Ollama)** — tap the mic and say *"I need to finish the pricing deck by Friday afternoon, about two hours"* or *"remind me to mow the lawn this weekend"*. Your own [Ollama](https://ollama.com) server extracts the title, description, priority, duration, deadline, project/sprint (creating it if new) and whether it's work or personal — you confirm, and Flow finds a slot.
- **🔒 Fully local speech-to-text (optional)** — by default the mic uses your browser's speech recognition; point Flow at a self-hosted Whisper server (any OpenAI-compatible `/v1/audio/transcriptions` endpoint, e.g. [speaches](https://github.com/speaches-ai/speaches) or LocalAI) and audio is recorded in the browser and transcribed on **your** hardware instead. Combined with Ollama, the entire voice→task pipeline never leaves your machines.
- **⇅ Google Calendar / CalDAV import** — subscribe to ICS feed URLs or CalDAV calendars; events sync every 15 minutes and become busy time the scheduler works around (all-day events are shown but don't block your hours). Handles timezones and recurring events.
- **⇅ Two-way sync** — for CalDAV calendars (Nextcloud, Radicale, Baïkal, Fastmail…) Flow can also **push your scheduled blocks back**, so your plan shows up in every calendar app; blocks are updated/removed as the schedule reshuffles. Plus a **secret iCal feed URL** of your whole Flow schedule that you can subscribe to from Google Calendar (*Other calendars → From URL*), Apple Calendar or Outlook.
- **🤝 Buddy scheduling (federation)** — link a friend's Flow instance with a shared secret. When you create a task you can send it to *their* calendar: their instance automatically finds time for it. If it fits, it's booked and you're both notified; if it doesn't fit, **they get notified that you tried, and you get notified that it couldn't be added**.
- **🔔 Notifications** — in-app alerts for buddy activity and scheduling outcomes.
- **Projects** ("sprints") — color-coded, reflected on calendar blocks.
- **Authelia / OIDC login** — sign in with your identity provider, or enable optional password protection.
- **Single container, single SQLite file** — trivial to run, back up, and migrate. No accounts, no telemetry.

## Install the server (Docker)

Every change merged to `master` is published as a [GitHub Release](https://github.com/shreyasajj/flow-calander/releases/latest) and a Docker image for **amd64 and arm64** (so a Raspberry Pi 4/5 works too):

```
ghcr.io/shreyasajj/flow-calendar-server:latest    # newest
ghcr.io/shreyasajj/flow-calendar-server:1.0.N     # a specific release
```

### Option 1: Docker Compose (recommended)

```bash
mkdir flow && cd flow
curl -LO https://github.com/shreyasajj/flow-calander/releases/latest/download/docker-compose.yml
# edit docker-compose.yml: set TZ to your timezone, and APP_PASSWORD if it's reachable from the internet
docker compose up -d
```

Open http://localhost:3000. Done.

### Option 2: plain Docker

```bash
docker run -d --name flow-calendar --restart unless-stopped \
  -p 3000:3000 -v flow-data:/data -e TZ=America/New_York \
  ghcr.io/shreyasajj/flow-calendar-server:latest
```

### Option 3: build it yourself

```bash
git clone https://github.com/shreyasajj/flow-calander.git
cd flow-calander
docker compose up -d --build
```

### Updating

```bash
docker compose pull && docker compose up -d
```

Your tasks and settings live in the `flow-data` volume and survive updates. The release notes for each version are on the [releases page](https://github.com/shreyasajj/flow-calander/releases).

### Configuration

Set these in `docker-compose.yml` (or with `-e` on `docker run`):

| Env var | Default | Purpose |
|---|---|---|
| `TZ` | UTC | **Set this to your timezone** — work hours and scheduling use the server clock. |
| `APP_PASSWORD` | *(unset)* | Enables password/header login; can coexist with OIDC. |
| `OIDC_ISSUER` | *(unset)* | Authelia issuer URL; enables OIDC with the three settings below. |
| `OIDC_CLIENT_ID` | *(unset)* | Registered OIDC client ID. |
| `OIDC_CLIENT_SECRET` | *(unset)* | Plaintext OIDC client secret (keep private). |
| `OIDC_REDIRECT_URI` | *(unset)* | Public callback URL: `https://flow.example.com/api/auth/oidc/callback`. |
| `OLLAMA_URL` | `http://localhost:11434` | Ollama server for voice/AI task capture (`http://host.docker.internal:11434` if Ollama runs on the Docker host). Also editable in Settings. |
| `OLLAMA_MODEL` | `llama3.2` | Model to use (`ollama pull llama3.2` first). Also editable in Settings. |
| `WHISPER_URL` | *(unset)* | Optional self-hosted Whisper server for fully local speech-to-text. Also editable in Settings. |
| `WHISPER_MODEL` | `whisper-1` | Whisper model name (e.g. `Systran/faster-whisper-small` for speaches). |
| `CORS_ORIGINS` | *(unset)* | Extra origins allowed to call the API, comma-separated (or `*`). Only needed if you host the [Flow app](https://github.com/shreyasajj/flow-calendar-app) PWA on its own domain; the Android app's origins are always allowed. |
| `TRUST_PROXY` | *(unset)* | Set to `1` behind a reverse proxy (Caddy, Traefik, nginx, Cloudflare Tunnel) so rate limits apply per client. |
| `RATE_LIMIT_PER_MINUTE` | `600` | Per-IP API request limit. |
| `LOGIN_ATTEMPTS_PER_15_MIN` | `20` | Failed password attempts allowed per IP (successful sign-ins don't count). |
| `PORT` | `3000` | HTTP port (`0` = pick a free one). |
| `HOST` | *(all interfaces)* | Interface to listen on, e.g. `127.0.0.1`. |
| `DATA_DIR` | `/data` | Where `flow.db` (SQLite) lives. Mounted as a volume. |

**Backup** = copy one file: `docker cp flow-calendar:/data/flow.db ./backup.db`.

> **HTTPS matters for phones:** installing the PWA and using the microphone require a secure context. Put Flow behind HTTPS with Caddy, Traefik, nginx + Let's Encrypt, a Cloudflare Tunnel, or Tailscale (`tailscale serve` gives you HTTPS with zero config) — and set `APP_PASSWORD` if it's reachable from the internet.

## Phone & Android app

The built-in web UI is already a PWA you can add to your home screen. There is also a separate client app, **[Flow app](https://github.com/shreyasajj/flow-calendar-app)**: an **Android app** plus a standalone PWA that connect to this server. It adds native voice input, reminder notifications before each block, *Share → Flow*, a home-screen widget, and an offline view of your plan.

**Install it:** on your Android phone, download [`flow-android.apk`](https://github.com/shreyasajj/flow-calendar-app/releases/latest/download/flow-android.apk) from the [latest app release](https://github.com/shreyasajj/flow-calendar-app/releases/latest), open it, and allow your browser to install apps when asked. Then enter this server's address. The [app's README](https://github.com/shreyasajj/flow-calendar-app#install) has the details.

## Running without Docker

Requires Node.js 22 or newer.

```bash
npm run install:all   # installs server + web deps
npm run build         # builds the frontend into web/dist
npm start             # serves app + API on :3000
```

For development: `npm run dev:server` and `npm run dev:web` in two terminals.

## Setting up each feature

### Authelia / OpenID Connect login

Set these environment variables on Flow and restart it:

```yaml
environment:
  - OIDC_ISSUER=https://auth.example.com
  - OIDC_CLIENT_ID=flow-calendar
  - OIDC_CLIENT_SECRET=your-plaintext-client-secret
  - OIDC_REDIRECT_URI=https://flow.example.com/api/auth/oidc/callback
  - TRUST_PROXY=1
```

All four `OIDC_*` values are required together; incomplete configuration stops startup.
The issuer is your Authelia base URL (not `/api/oidc`). Use HTTPS; HTTP is accepted only
on loopback for local development. The redirect URI must exactly match the public
Flow callback URL shown above. Flow must be able to reach Authelia's discovery,
token and JWKS endpoints.

Add a client to your existing Authelia OIDC provider configuration:

```yaml
identity_providers:
  oidc:
    clients:
      - client_id: flow-calendar
        client_name: Flow Calendar
        client_secret: '$pbkdf2-sha512$...'
        public: false
        authorization_policy: two_factor
        redirect_uris:
          - https://flow.example.com/api/auth/oidc/callback
        scopes:
          - openid
          - profile
          - email
        response_types:
          - code
        grant_types:
          - authorization_code
        token_endpoint_auth_method: client_secret_basic
        require_pkce: true
        pkce_challenge_method: S256
```

Generate the secret hash with `authelia crypto hash generate pbkdf2 --variant sha512`.
Store the generated hash in Authelia and the matching **plaintext** secret in Flow's
`OIDC_CLIENT_SECRET`. See the [Authelia client configuration reference](https://www.authelia.com/configuration/identity-providers/openid-connect/clients/)
for provider setup and access policies. Restrict this client to the intended users
with Authelia authorization policies: Flow remains a **single shared calendar**;
every authorized user sees and edits the same tasks, settings and calendar data.

Open the Flow server's built-in web UI and choose **Sign in with Authelia**.
Sessions last 12 hours, use HTTP-only SameSite cookies, and end when Flow restarts.
**Sign out** ends the Flow session and clears its offline snapshot; it does not end
your Authelia SSO session. Deploy one Flow process per instance; sessions are held
in memory. Authorization codes, provider tokens and client secrets are never sent
to browser storage.

With OIDC enabled and `APP_PASSWORD` unset, the API requires an OIDC session and
password login is disabled. You can also set `APP_PASSWORD` to retain password/header
auth for scripts and the separate Android/PWA client. OIDC browser sessions currently
work in the server's built-in UI/PWA; the separate Android/PWA client should use
`APP_PASSWORD` or open the server UI in a browser. CORS does not enable cross-origin
cookie authentication.

### Voice / AI task capture
1. Install [Ollama](https://ollama.com) and `ollama pull llama3.2` (any capable model works — set it in Settings).
2. In Flow: **Settings → AI task capture**, set the URL/model, **Save**, then *Test connection*.
3. Tap the 🎤 button, speak, review the parsed task, hit *Add & schedule*.

**Fully local transcription (optional):** run a Whisper server with an OpenAI-compatible API, e.g.

```bash
docker run -d -p 8000:8000 ghcr.io/speaches-ai/speaches:latest-cpu
```

then set its URL (and a model like `Systran/faster-whisper-small`) under **Settings → Local speech-to-text**. The mic switches from browser speech recognition to recording + transcribing on your own server.

### Google Calendar / CalDAV import
- **Google:** Google Calendar → Settings → *your calendar* → Integrate calendar → copy the **Secret address in iCal format** → Flow Settings → Calendar feeds → add as ICS.
- **Any .ics / webcal:// URL** works the same way (Outlook published calendars, etc.).
- **CalDAV** (Nextcloud, Radicale, Baïkal, Fastmail…): use the calendar's CalDAV URL plus username/password (or app token).

Imported events are read-only busy time; they re-sync every 15 minutes and on demand.

### Getting your Flow schedule into other calendars
- **Any CalDAV server:** when adding a CalDAV feed, tick **Two-way** — Flow pushes its scheduled blocks into that calendar and keeps them updated as the plan reshuffles.
- **Google Calendar** (no CalDAV writes without OAuth): use **Settings → Publish your Flow schedule** — copy the secret feed URL and add it in Google via *Other calendars → + → From URL*. Google refreshes subscribed feeds on its own (slow-ish) schedule.

### Buddy scheduling
1. You: **Settings → Buddies** → add your friend with their Flow URL (leave secret empty to generate one).
2. Them: add you on their instance with **your URL** and the **same secret**.
3. Create a task → *Schedule on: [their] calendar* → their instance finds time or both of you get a "couldn't fit" notification. Both instances must be reachable from each other (public HTTPS or a shared tailnet/VPN).

## How the scheduler works

1. Compute free slots for the next *N* days (default 14): work hours and personal hours minus events minus time that's already passed, on a 15-minute grid.
2. Order open tasks: in-progress first, then ASAP priority, then earliest deadline, then priority, then creation time.
3. Greedily pack each task into the earliest free slots of its life area (work → work hours, personal → personal hours), splitting into chunks no smaller than its min block size. Placements are tracked globally so overlapping windows never double-book.
4. Flag anything that lands past its deadline or doesn't fit at all.

Deterministic and instant: no subscription and no cloud service involved.

## API

Everything the UI does goes through a small JSON API (`/api/tasks`, `/api/events`, `/api/projects`, `/api/settings`, `/api/schedule`, `/api/sources`, `/api/buddies`, `/api/notifications`, `/api/ai/task`), so it's easy to script:

```bash
curl -X POST localhost:3000/api/tasks \
  -H 'Content-Type: application/json' \
  -d '{"title":"Write report","duration_minutes":120,"priority":"high","deadline_ts":1760000000000}'

# Natural-language task creation via your Ollama:
curl -X POST localhost:3000/api/ai/task \
  -H 'Content-Type: application/json' \
  -d '{"text":"prep the demo for the sprint review on Thursday, one hour, high priority"}'
```

If `APP_PASSWORD` is set, add `-H 'x-auth-token: <password>'`.

## Tests

| Suite | Command | What it covers |
|---|---|---|
| Unit, server | `npm test --prefix server` | Pure logic: the planner, iCal parser/writer, URL helpers and config. **Must cover these files 100% on its own.** |
| Unit, UI | `npx vitest run test/unit` in `web/` | The API client, date/time helpers and the app's extension points. **Must cover these files 100% on its own.** |
| Component, server | `npm run test:component --prefix server` | The real server process with a throwaway database, but with every outside service (Ollama, Whisper, calendar feeds, CalDAV, a buddy's instance) replaced by a fake that each test controls. **Happy and unhappy paths.** |
| Component, UI | `npm test --prefix web` | React components with a fake API (React Testing Library). **Happy and unhappy paths.** |
| Integration | `npm run test:integration --prefix server` | The real server against **real** services. **Happy paths only.** |

**Where a test goes.** Component tests own the unhappy paths: they can make a dependency fail on demand (a 500, garbage JSON, an unreachable host, a wrong secret, a rate limit) and check that the server or UI handles it. Integration tests check that the pieces really work together, so they stick to the paths users take when everything is up. Every failure case has a component test, and integration doesn't repeat it.

The integration suite runs against real services:

- a real OIDC authorization server (`oidc-provider`), started automatically on loopback: password sign-in, consent/grants, discovery, PKCE, signed ID tokens, session cookies, calendar writes, logout, SSO re-login, and independent sessions for two users;
- a real ICS feed over HTTP;
- two separate Flow instances that schedule tasks for each other;
- **CalDAV two-way sync** against a real Radicale server: `pip install radicale`, or set `RADICALE_URL`;
- **AI capture** against a real Ollama model: set `OLLAMA_URL`, and optionally `OLLAMA_MODEL` (default `qwen2.5:0.5b`).

The OIDC integration tests run automatically with `npm run test:integration --prefix server`:
the identity provider and Flow run locally with isolated in-memory provider state and
throwaway Flow databases, with no Docker or external account required. They exercise
a real protocol implementation; they do not substitute a fake token endpoint. This
checks OIDC interoperability, while deployment-specific Authelia access policies and
live credentials still need verification on your instance.

OIDC component tests use a controllable fake provider for invalid claims/signatures,
provider failures, replay and browser binding, CSRF, session rotation/revocation,
restart behavior, secure cookies, redirect spoofing, and login rate limits. Unit tests
cover configuration validation, loopback restrictions, CSRF request rules, credential
expiry and store capacity. The web component tests cover login choices, session
bootstrap, logout, logout failures and mobile sign-out.

The Radicale and Ollama tests are skipped when those services aren't available.

**Coverage.** CI requires 100% line, statement, function and branch coverage across the server and the web UI; see the PR report. Code that no test can reach is deleted rather than excluded. There are two gates:

- **Unit tests own the pure-logic files** listed as `scope` in `.github/ci-report.json` and must cover them 100% by themselves, so logic never relies on a component test happening to run it. A new pure module goes on that list.
- **All suites together** must cover every source file 100%. The PR report's Tests table shows, for the other suites, how much code each reaches on its own; a partial number there is expected.

- **Server:** measured across the unit, component and integration suites together. `cd server && sh scripts/test-report.sh unit 'test/unit/**/*.test.js'` (and `component`, `integration`) records each suite, then `sh scripts/merge-coverage.sh` merges them and prints the total. Reports go to `reports/`.
- **Web UI:** `npx vitest run --coverage` in `web/` measures the unit and component tests in one run; `npx vitest run test/unit --coverage` measures the unit tests alone.

**Linting.** `npm run lint` runs ESLint on the server and the web UI (also `npm run lint --prefix server` or `--prefix web`). It uses ESLint's recommended rules plus React's rules of hooks, and CI fails on any error.

## CI/CD

Every pull request runs `.github/workflows/ci.yml`: ESLint, unit, component and integration tests, `npm audit`, dependency review, CodeQL (JavaScript + workflow files), and a Docker build with a smoke test and a Trivy scan. `master` is protected and only accepts changes when all of those pass, including the 100% coverage gate in the PR report.

- **PR report:** each PR gets one comment, updated on every push, with every check, lint results, test counts per suite and code coverage (the files each unit suite owns, and overall across all source files). The same report is on each CI run's summary page.
- **Releases:** every merge to `master` publishes a [GitHub Release](https://github.com/shreyasajj/flow-calander/releases) `v1.0.N` and the image `ghcr.io/shreyasajj/flow-calendar-server` for amd64 and arm64, tagged `latest`, `1.0.N`, `sha-…` and `build-N`. The release has the run instructions and a `docker-compose.yml` pinned to that version.
- **Dependabot:** weekly grouped updates plus security updates. A PR that passes CI is merged automatically (`automerge.yml`).
- **Auto-fix:** `autofix.yml` runs nightly. It opens a PR with `npm audit fix` when that changes anything. If there are open CodeQL alerts and an `ANTHROPIC_API_KEY` secret is set, it also has Claude fix them in a PR (`codeql-autofix.yml`). Both kinds of PR must pass the full CI before they're merged.
- **AI integration:** `ai-integration.yml` runs the Ollama tests with a real small model on every push to `master` (not a required check, since it downloads a model).

## Tech stack

- **Server**: Node.js + Express + better-sqlite3 (WAL mode); zero-dependency ICS/CalDAV parsing
- **Web**: React 18 + Vite PWA, no UI framework — hand-rolled dark UI
- **AI**: any Ollama model via structured JSON output
- **Deploy**: multi-stage Dockerfile, single image
