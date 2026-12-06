# tests/

Every product acceptance criterion (`specs/product/001-watch-party.md` §8)
maps to at least one automated test (`specs/technical/000-architecture.md`
§12).

## Policy

Tests are added **per spec**, not upfront. Each plan calls out which
acceptance criteria and which contracts and edge cases need coverage, and in
which tier. The tiers and their tools are decided in
`specs/technical/000-architecture.md` §12.

## Layout

Unit and integration tests live with the code they test, in each app's own
toolchain (Vitest, `go test` with Testcontainers, JUnit with
Testcontainers); `unit/` and `integration/` here stay empty. This folder
holds what spans the whole stack:

| Folder | What | Runs |
|---|---|---|
| `e2e/` | Playwright, several browser contexts against the docker-compose stack (002 §12) | CI, on pull requests into `main` and pushes to it; AC-1 nightly and non-blocking (`e2e-nightly.yml`, plan 010 "Known issues") |
| `load/` | k6, 10K WebSockets across ~1K parties (000 §12) | By hand, against a throwaway local stack |

## AC → test traceability

Every row names a test that asserts the criterion. "E2E" rows run against the
real stack in Chrome; the others are the integration (Testcontainers) and
component tests that already covered the AC before plan 010. Plan 010 adds
an E2E test for each AC those could not cover end to end — real video,
real clocks, real networks — as listed in 002 §12, plus AC-11 and AC-16,
whose UI halves had no test.

| AC | Criterion (short) | Tests |
|---|---|---|
| AC-1 | 5 participants, spread ≤500ms over 10 min with 3 pauses and 2 seeks | **E2E** `e2e/specs/ac01-sync.spec.ts:25` |
| AC-2 | Joining 15 min in begins within 500ms | **E2E** `e2e/specs/ac02-late-join.spec.ts:14`; unit `apps/web/src/sync/__tests__/SyncEngine.join.test.ts:29` |
| AC-3 | A 20s stall rejoins at the party position | **E2E** `e2e/specs/ac03-buffering.spec.ts:16`; unit `apps/web/src/sync/__tests__/SyncEngine.recovery.test.ts:33` |
| AC-4 | Chat visible to all within 500ms at p95 | **E2E** `e2e/specs/ac04-chat-latency.spec.ts:17` |
| AC-5 | Identical chat order | `apps/realtime/internal/server/chat_test.go:52` `TestChatOrderIsIdenticalAcrossNodes` |
| AC-6 | A non-host command over the socket is rejected | `apps/realtime/internal/server/commands_test.go:26` `TestNonHostCommandIsRejected` |
| AC-7 | Host-away countdown; return restores control; expiry ends the party | **E2E** `e2e/specs/ac07-ac08-host-absence.spec.ts:15` (countdown, return); `apps/realtime/internal/server/lifecycle_test.go:97` `TestHostAbsenceAndReturn`; expiry: `lifecycle_test.go:156` `TestGraceExpiry` (fake time, 300s); component `apps/web/src/screens/__tests__/RoomView.test.tsx:170` |
| AC-8 | Playback continues through grace | **E2E** `e2e/specs/ac07-ac08-host-absence.spec.ts:15`; `apps/realtime/internal/server/lifecycle_test.go:97` (status and anchor unchanged) |
| AC-9 | Capacity 100 admits exactly 100; the 101st gets a clear error | `apps/party/src/test/java/com/watchparty/party/it/JoinIT.java:49` `capacity100AdmitsExactly100` |
| AC-10 | Concurrent joins at the last seat admit exactly one | `apps/party/src/test/java/com/watchparty/party/it/JoinIT.java:63` `twentyConcurrentJoinsForTheLastSeatAdmitExactlyOne` |
| AC-11 | A non-subscriber watches the full title without gating | **E2E** `e2e/specs/ac11-ac14-non-subscriber.spec.ts:12`; `apps/party/src/test/java/com/watchparty/party/it/PlaybackIT.java:25` `memberOfAPartyShowingTheTitleGetsAUrl` |
| AC-12 | A non-subscriber creating a party is blocked and shown an upsell | `apps/party/src/test/java/com/watchparty/party/it/CreatePartyIT.java:75` `nonSubscriberIsBlockedAndTheBlockIsInstrumented`; component `apps/web/src/screens/__tests__/screens.test.tsx:109` |
| AC-13 | Second device prompts for hand-off; seat count unchanged | `apps/party/src/test/java/com/watchparty/party/it/JoinIT.java:250` `secondDevicePromptsThenHandsOffWithoutChangingTheCount`; `apps/realtime/internal/server/presence_test.go:299` `TestHandoffDoesNotHoldTheSeat`; component `apps/web/src/screens/__tests__/screens.test.tsx:182` |
| AC-14 | Content finishing leaves the party open with chat | **E2E** `e2e/specs/ac11-ac14-non-subscriber.spec.ts:12`; `apps/realtime/internal/server/lifecycle_test.go:339` `TestContentEnd` |
| AC-15 | A node restart ends no party; clients reconnect and resync | `apps/realtime/internal/server/commands_test.go:393` `TestNodeRestartLosesNoState`; `apps/realtime/internal/server/presence_test.go:493` `TestNodeRestartKeepsTheSeat`; client `apps/web/src/realtime/__tests__/WsClient.test.ts:83` |
| AC-16 | A returning host sees open parties, can rejoin or copy the link | **E2E** `e2e/specs/ac16-returning-host.spec.ts:10`; `apps/party/src/test/java/com/watchparty/party/it/MyPartiesIT.java:15` `hostSeesOwnOpenAndRecentlyEndedPartiesOnly`; component `apps/web/src/screens/__tests__/screens.test.tsx:84` |
| AC-17 | Leaving frees the seat immediately | `apps/party/src/test/java/com/watchparty/party/it/LeaveIT.java:24` `leavingAFullPartyFreesTheSeatForSomeoneNew` |
| AC-18 | Non-admins refused by the metrics API; admins get data | `apps/analytics/internal/admin/admin_test.go:91` `TestAdminOnly`; component `apps/web/src/screens/__tests__/admin.test.tsx:175` |
| AC-19 | No identities in any metrics response | `apps/analytics/internal/admin/admin_test.go:245` `TestNoIdentitiesInAnyResponse` |

## E2E (`e2e/`)

```sh
npm ci
docker compose -f infra/docker-compose.yml up --build --wait
npm run e2e                          # every spec, 2 at a time
npm run e2e -w @watch-party/e2e -- --grep "AC-4:"   # one AC
```

- **Browser.** Google Chrome (`channel: 'chrome'`): the catalog's HLS
  streams are H.264/AAC, which Playwright's bundled Chromium can't decode.
  Override with `E2E_CHANNEL`. Each participant is its own browser context,
  so its own storage, device id and socket.
- **Accounts.** Every test registers fresh accounts through the API and
  subscribes them with the mock `POST /v1/me/subscription` (003 §9e), so
  tests share no state, never hit the host limits, and never land in the
  invite holdout (only non-subscribers are assigned an arm, 003 §5 step 4a).
  The AC-11 guest is a fresh non-subscriber; an account the holdout takes is
  set aside and another made.
- **External media.** Titles stream from the public test CDNs in
  `adapters/mock/catalog.json`, so the run needs the internet.
- **Durations.** AC-1 plays for 10 minutes and AC-2 for 15 minutes before
  the late join, in real time; the rest take a minute or two each.

### Measuring drift

`e2e/lib/drift.ts` reads `video.currentTime` from every context at once,
each with the wall-clock time it read it (every context runs on one machine,
one clock), and carries each reading forward to the latest read time at its
playback rate — only if that video is actually advancing. The spread is the
largest position minus the smallest at that instant. "Playing" always means
the position moving at playback speed: media flags can claim a video plays
while it stands still, and a seek moves the position without playing.

AC-1 (`e2e/lib/sync.ts`) measures what 002 §12 specifies, against the rules
in 001 §9 "Settling after a command". Every 250ms it carries each context's
position to one instant, as above, and computes there:

- **Spread:** the largest position minus the smallest.
- **Each engine's drift:** its position minus the party's derived position
  (001 §5), from the latest `STATE` (highest `seq`) any context received,
  captured from the contexts' WebSockets. The test's clock stands in for the
  server's. Each engine's own `driftMs`, read from the room's Debug
  overlay, is recorded as a cross-check only.

Outside command windows, the spread must stay ≤500ms. An engine is
*converging* after each command until its first sample inside the 150ms dead
zone, and from then on it is in *steady state*. Two rules apply to the
engines:

- **Rule 2:** a converging engine, and every engine inside a window, stays
  within 2000ms.
- **Rule 3:** a steady-state engine that leaves the dead zone is back inside
  within `1000 + 20·e` ms, where `e` is its largest sampled excess over
  150ms. Both crossings are interpolated linearly between samples, using
  |drift| values.

The windows:

- **Pause and play:** from the host's tap until every context has applied
  it. At most 5s.
- **Seek:** from the host's tap until it has settled: every context playing
  from the new position, with the spread ≤500ms, held for 1s. At most 10s.

Each window starts when the host's tap lands on the page: a capture-phase
`pointerup` or `click` listener timestamps it there, not when the test began
the tap. Every reading is timestamped inside the page as it is read.

Each engine's clock-sync offset is read from the Debug overlay on every
sample. If any offset is beyond ±50ms, or the overlay doesn't show it, the
run stops as **measurement invalid**: the test's clock no longer stands in
for the server's. A run that passes this check and still fails is a real
failure.

AC-1 runs without a Playwright trace. Tracing slows every call to the
browser while five videos start, which delays the samples that close a
window: first-play windows of up to 9.3s, against under 1s untraced. The
other tests keep a trace on failure.

A window that doesn't close in time fails the test. The report attachment
`drift.json` is attached to every run, invalid ones included, and records:

- every window, with its length and largest spread;
- every rule 2 hit, with the seqs involved;
- the steady-state excursions closest to their bound;
- every sample over 300ms, with the command before it;
- the cross-check;
- each engine's largest clock offset.

`E2E_CPU_THROTTLE=4` slows each participant's CPU fourfold, which reproduces
a loaded CI runner on a fast machine.

AC-2, AC-3 and AC-7/AC-8 use the plain spread sampler in `e2e/lib/drift.ts`.

### What the E2E tests take as given

- **AC-2, "15 minutes into a party":** the party really plays for 15 minutes
  before the late join, so the joiner derives its position from an anchor
  set 15 minutes earlier.
- **AC-3, "throttled to a stall":** Chrome's network emulation over CDP
  (2 KB/s) on the one participant, then a host seek to a position nobody has
  buffered: the others play on, the throttled one stalls for 20s.
- **AC-7, expiry:** five minutes of real waiting for something the realtime
  service already proves with fake time (`TestGraceExpiry`), so the E2E test
  covers countdown and return only.

## Load (`load/`)

```sh
docker compose -f infra/docker-compose.yml up --build --wait   # a throwaway stack
tests/load/run.sh                                  # 1000 parties × 10 = 10K sockets
PARTIES=50 HOLD_S=60 tests/load/run.sh             # a quick smoke run
docker compose -f infra/docker-compose.yml down -v # seeding leaves ~10K accounts
```

`seed.mjs` creates the parties through the party API: fresh subscribed hosts,
one party each, every other seat claimed with the invite. `ws-fanout.js`
then runs k6 on the compose network. Every socket asks the party service for
a ticket (`/reconnect`, 003 §5.3), connects, heartbeats every 5s, chats every
20s, and each host plays or pauses every 10s. It reports:

- **Chat fan-out latency**: from a member's send to its arrival at every
  other member of the party, p50/p95/p99. Senders stamp the text with their
  send time; receivers run on the same clock.
- **Memory per connection**: the realtime process's resident memory at peak
  minus its baseline, over connections at peak (from `/metrics`). Read it
  only from a fresh stack: Go keeps memory it has used, so a second run
  starts from the first run's peak and the difference means nothing.

Results go to `load/results/summary.json` (git-ignored). The latest run is
recorded in `plans/010-e2e-load-plan.md`.
