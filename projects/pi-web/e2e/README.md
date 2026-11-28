# CI and browser regression tests

## Local Delegation configuration

After the monorepo's production `build:web` (not in a serving dev directory), run `node e2e/delegation-settings.mjs` from Pi Web. It starts its own `next start` on a free port with an isolated agent directory and the local Delegation plugin. A mock provider counts requests and must receive **zero**: the browser saves defaults without starting a session, cancels native Git setup without a partial save, enables AUTO on a local test baseline, checks live tool activation and session/default isolation, reopens an unsent session, and checks desktop/390px layouts. Screenshots and the result go to `test-results/delegation-settings/`. `PLAYWRIGHT_CHANNEL=chrome` and `E2E_RELEASE_ROOT` are supported. No user service, credentials or sessions are changed.

## Upstream browser suite

Adapted from @Nuctori's CI/E2E proposal in #617 and #599. The performance
scanner, reverse reader, sidebar changes, and timing benchmarks are not included.

```sh
npm ci
npx playwright install chromium
npm run test:e2e
```

Set `PLAYWRIGHT_CHANNEL=chrome` to use an installed Chrome instead of downloading
Playwright Chromium; otherwise the default remains the bundled Chromium.

The script starts and stops its own Turbopack dev server on an available
loopback port. Run it in a checkout without an active dev server; Next.js
shares `.next/dev/lock` within a checkout. All fixtures are created before
startup in a temporary `PI_CODING_AGENT_DIR` and removed on completion.
No model credentials or existing Pi sessions are needed. Git is required for
the linked-worktree fixture.

CI runs lint, type checking, and unit tests in one job. A separate job builds
the application in a clean checkout and runs the same browser tests with
`E2E_SERVER_MODE=start` against `next start`. Do not build in a checkout used
for development.

Coverage:

- A 5,000-message session opens with exactly the last 50 entries, bounded
  detail/context responses, and no browser errors.
- Desktop and mobile scrolling load two consecutive older pages. Each response
  has the expected IDs, no gaps or duplicates, and the messages appear once in
  the chat. A small session checks pagination through the root.
- Branch context follows the selected leaf and excludes the other branch.
- Markdown, code blocks, and real tool-call/tool-result blocks render.
- Chat width and font size persist, existing drafts resize, and short settings
  panels keep every language option reachable on desktop and mobile.
- Interface/chat and monospace font lists and weights apply live, survive
  refresh, sync between tabs and reset independently without changing width or
  font size. Headings and Markdown emphasis retain their weights.
- On a desktop the sidebar shows the files below the sessions; Settings ›
  General › File browser brings back the Sessions | Files tabs and returns,
  without remounting the file tree (its file search keeps its query).
- Unknown sessions and paths outside the fixture project are rejected.
- Sidebar sessions open in browser tabs (`session-navigation.mjs`, desktop
  Chromium, one context so tabs share storage): a plain click and Enter
  select in place without a page load; Ctrl+click, middle-click and the row
  menu's Open in new tab (right-click, ⋯, T; just before Delete) open the clicked row's session in
  a new tab while the original keeps its own; both tabs keep their session
  through reloads; pinned and archived rows link the same way; nothing
  creates, copies or prompts a session; a missing session's link selects none
  in a fresh profile; a keyboard Fork puts focus on the copy row's link.
- Project groups offer Open in new tab (`project-navigation.mjs`, desktop
  and mobile Chromium): the current linked worktree, another project's root,
  and a pinned project without sessions open as fresh composers. Reload keeps
  that destination, not a remembered session. The original tab keeps its
  session, directory, draft, files and group expansion; + still opens in the
  same tab, and no session is created, copied, prompted or stopped. An
  unavailable directory shows the validation error instead of another session.
- The model picker, with a synthetic catalog: on a phone, a simulated keyboard
  (visual viewport shrink, pan, a late height with no event) keeps the same
  filter focused and the list in the visible viewport. Native phone keyboards
  still need real-device verification.
- Settings › Models drags a custom provider's models within it (never into
  another provider) and moves them with Alt+↑/↓, keeps the moved row focused,
  keeps the selected model open and its row mounted while it is edited, sorts
  shown names once with A–Z, appends later additions, and saves only the changed array order
  while preserving rename tracking (`model-order.mjs`, desktop and phone widths,
  mocked config routes).
- `/compact` leaves the composer focused and accepts the next draft while its
  POST is pending, on desktop and phone widths. The compaction response is mocked;
  no model is called (`composer-focus.mjs`).
- A local extension checks dialog keyboard navigation, Esc cancellation,
  collapse/expand draft preservation, countdown display, server-side expiry,
  and that `setEditorText` replaces the composer's draft while `pasteToEditor`
  inserts at the caret.
- A session whose folder is gone shows the "Project folder not found" banner
  with Fork into another folder…; the directory picker's choice forks it there
  (pi 1.5.2's Fork), the copy opens with the refused prompt still in its
  composer, and the source stays (`missing-cwd-fork.mjs`, 1280 and 390px).
- The production assistant header keeps its height and numeric columns when streaming metrics appear, update and disappear. Static component renders cover digit boundaries with proportional and monospace fonts, without a live model. Run this check alone with `node e2e/streaming-metrics.mjs` (1280, 390 and 320px).

## Local refresh (downstream monorepo)

After an isolated production build, `node e2e/local-refresh.mjs` starts its own
managed fixture on a temporary port, clicks Settings › Application, and verifies
isolated checks, the restarted instance, automatic navigation and helper PID exit.
It never uses the real installation's configuration or prompts a model.
`PLAYWRIGHT_CHANNEL=chrome` selects installed Chrome; otherwise Playwright Chromium
is used. This test needs the monorepo's `scripts/pi-web-runtime.cjs` and is not part
of upstream's standalone checkout. See the root `docs/local-refresh.md`.

## Streaming-rendering regression and CPU measurement

Against an already running local production build (not a dev server), run:

```powershell
$env:E2E_BASE_URL = 'http://127.0.0.1:30142'
$env:PLAYWRIGHT_CHANNEL = 'chrome' # optional: installed Chrome instead of Playwright Chromium
node e2e/streaming-rendering.mjs
```

This opens an isolated browser context, intercepts every API request, and substitutes
synthetic SSE. It does not read real sessions, create an agent, or call a model.
The workload streams 240 table rows, checks that every row appears exactly once,
checks a bounded number of DOM updates, tests tail following after a lone delayed
chunk, preserves an upward-scrolled reading position, and completes while a delta
is pending to catch ghost replies. `test-results/streaming-rendering/metrics.json`
records DOM update counts and Chrome main-thread/script/layout durations. Pass
`--measure-only` to record an older build without enforcing the coalescing budget;
correctness assertions still apply. `E2E_PROFILE=1` also saves a CPU profile.
Timing results describe this synthetic burst, not overall machine CPU or livestream
smoothness. Run before/after measurements with the same browser and machine load.

Model prompts, live model streaming, and agent execution are outside this suite.
Failures save a screenshot, Playwright trace, and server log under
`test-results/e2e/`; CI uploads that directory. Open a trace with
`npx playwright show-trace test-results/e2e/trace.zip`.
