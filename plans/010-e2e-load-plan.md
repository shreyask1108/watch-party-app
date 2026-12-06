# Plan 010 — E2E and Load Tests

**Status:** Done, with one known issue: the guest seek stall (#11, "Known
issues" below). AC-1 runs nightly and does not block merges until #11 is
closed.
**Implements:** `specs/technical/002-realtime-service.md` §12 (E2E),
`000-architecture.md` §12; product §8 (all ACs)
**Branch:** `feat/010-e2e-load`
**Depends on:** 005–009

## In scope
- [x] Playwright with multiple browser contexts against docker-compose stack
- [x] Drift sampler helper: reads `video.currentTime` from every context at
      the same instant, asserts spread
- [x] One E2E test per product AC not already covered by integration tests;
      an AC → test traceability table in `tests/README.md`
- [x] Network throttling via CDP for AC-3
- [x] k6 WebSocket script: 10K connections across ~1K parties, steady commands
      and chat; report fan-out p99 and memory/connection
- [x] CI: E2E on main; **drift assertion failure blocks merge**. *Changed
      at close (approved):* AC-1 runs nightly and doesn't block merges
      while the known issue below is open; the other E2E tests run on every
      pull request into `main`

## Done when
Every product acceptance criterion has a green automated test and the
traceability table has no gaps.

## Decisions made while implementing
- **Browser:** Google Chrome, not Playwright's bundled Chromium, which can't
  decode the catalog's H.264/AAC streams. It ships on GitHub's Ubuntu
  runners, so CI installs nothing
- **Accounts:** every test registers its own and subscribes them through
  the mock `POST /v1/me/subscription` (003 §9e): no shared state, no host
  limits, no invite holdout. The AC-11 guest is a fresh non-subscriber; one
  the holdout assigns is set aside and another made
- **Drift measurement (AC-1): 002 §12, against 001 §9 "Settling after a
  command".** A sample every 250ms. Each engine's drift is computed by the
  test from captured `STATE`, and the engines' own `driftMs` is a
  cross-check only. Outside windows, the spread is ≤500ms and every engine
  in steady state returns to the dead zone within `1000 + 20·e` ms
  (interpolated crossings). Every window and every converging engine stays
  within 2000ms. A pause or play settles when applied (≤5s), and a seek
  when every context plays from the target with the spread ≤500ms held for
  1s (≤10s). Spelled out in `tests/README.md`
- **AC-2 "15 minutes into a party":** the party plays for 15 real minutes
  before the late join, so the joiner derives its position from an anchor
  15 minutes old
- **AC-3 stall:** CDP network emulation at 2 KB/s on one participant, then
  a host seek to a position nobody has buffered; held 20s, then restored
- **AC-7 expiry** stays with the realtime test's fake time
  (`TestGraceExpiry`); E2E covers the countdown and the return
- **Extra E2E rows:** AC-11 with AC-14 (one-minute title, watched to the
  end) and AC-16 (sign in again, copy the link, rejoin): their UI halves had
  no test
- **CI:** E2E runs on pull requests into `main` and pushes to `main`, as
  three jobs (AC-1; AC-2; the rest), each on its own runner and stack so
  video decoding never shares CPUs. A failed drift assertion fails its job.
  Blocking the merge needs those checks marked required on `main`, a
  repository setting
- **Load seeding** goes through the party API, not Redis: fresh subscribed
  hosts, one party each, seats claimed with the invite; every socket takes
  its ticket from `/reconnect`. Run against a throwaway stack

- **"Playing" means the position moves at playback speed.** The first CI
  run failed AC-3: the stall check trusted the media element's flags
  (`readyState`, `paused`), which can say "playing" while the position
  stands still, and a seek moved the position without playing anything.
  `progressing()` now requires movement between half and double the clock
  rate, and AC-2, AC-3 and every "is it playing" wait use it. Recovery was
  traced every 100ms to confirm the engine itself was right throughout

- **AC-1 after a seek (approved: spec change to 001 §9 and 002 §12).** CI
  ran AC-1 three times: 279ms, 629ms (fail), 325ms. At 4× CPU slowdown it
  failed locally at 607ms. Clock offsets were 0–3ms, and every engine saw
  its own error. The cause is 001 §7's design on a slow client:
  - Start-up after a seek lands participants a few hundred ms behind
    (843ms observed).
  - The ±150ms dead zone lets two of them sit 300ms apart.
  - Errors under 2s close at ±5%.

  So the spread passed 500ms for a few seconds after "seek 20:00". A first
  settle rule waited for every engine's drift to fall inside 150ms. At 4×
  that took 12–20s, beyond the 10s limit. 001 §9 now defines three rules:
  a seek settles on spread, a 2000ms backstop applies until then, and the
  150ms rule applies per engine in steady state. 002 §12 says how the test
  measures them. AC-1's 500ms threshold is unchanged

- **AC-1 first play and clock check (approved).** A run failed at the first
  play from READY: 6.8s against the 5s limit. A per-context trace every
  100ms found the app itself is fast:
  - At READY every context is at `readyState 4`, with 9.5–10s buffered from
    0 and a frame decoded.
  - The host's `play()` runs when the tap lands, and the guests' 5–35ms
    later.
  - Frames follow within 20–800ms.

  The delay was Playwright's tracing, which slowed both the tap (1.3–2.0s)
  and the samples that close the window (first-play windows of up to 9.3s
  traced, under 1s untraced). The failed run's numbers also fit a server
  clock about 1.7s behind the test's, after the Mac had slept; that was not
  verified. Changes:
  - windows start at the tap as the page records it;
  - AC-1 runs untraced;
  - every sample checks each engine's clock-sync offset, and a run beyond
    ±50ms stops as "measurement invalid" (002 §12).

  Runs before this change were on battery or traced, and are discarded as
  evidence

## Results (local, Apple Silicon, Docker Desktop 8 CPUs / 8 GB)
| Test | Result |
|---|---|
| AC-1 | Three back-to-back runs on AC power, untraced, at `5924376`: **2 pass, 1 fail** (see Known issues). Max spread outside windows 348 / 451 / 426ms; first play settled in 278–311ms; clock offsets ≤6ms |
| AC-2 | After 15 min, the late joiner began within 69ms and stayed within it for 30s |
| AC-3 | Stalled 20s at 10:00.7; resumed past 10:20, within 60ms of the party |
| AC-4 | 160 deliveries: p50 7ms, p95 16ms, max 25ms |
| AC-7/AC-8 | Countdown from 5:00; guests advanced with the clock, in sync; the returning host's pause reached everyone in 72ms |
| AC-11/AC-14, AC-16 | Pass |

### Load (`tests/load/run.sh`, fresh stack, one realtime node)
1,000 parties × 10 = 10,000 sockets, ramped over 2 min and held 3 min; every
member chats every 20s, every host plays or pauses every 10s, heartbeats
every 5s.

| Metric | Result |
|---|---|
| Sockets opened / failed / closed early | 10,000 / 0 / 0; server `ERROR`s: 0 |
| Messages delivered | 1,041,692 chat, 376,150 state |
| Chat fan-out (send → every other member) | p50 1ms, p95 3ms, **p99 14ms**, max 301ms |
| Realtime resident memory | 22 MB idle → 778 MB at 10K: **≈ 75 KB per connection** (Go heap in use 492 MB, ≈ 49 KB) |

No target is set for either number (000 §12 asks for them to be reported).
For scale: 000 §4 sizes a node at 50K+ sockets "in a few GB"; at this rate
50K sockets is ≈ 3.75 GB, consistent with that.

A second 10K run straight after, on the same stack while it was still
sweeping the first run's parties, was also clean (0 failed, 0 closed early,
chat p99 44ms). Its memory figure is meaningless (Go had kept the first
run's memory), hence "fresh stack" in `tests/README.md`.

One earlier 10K run, on a stack that had been up for hours, never closed its
sockets: realtime still held all 10,000 connections minutes after k6's end
time, with no server errors, and k6 was stopped by hand. It did not happen
again in the two runs above or at 2,000 sockets. Not reproduced, so not
filed as a defect; worth watching for in plan 011's load run.

## Known issues
- **Guest seek stall (issue #11; AC-1 parked as a nightly job).** In run 3
  of the three-run AC-1 check, during the seek to 20:00, engine 1 (the
  first guest) sat at the seek target, 1,200,004ms, for 2.0s after the
  host's tap. It wasn't paused, and it had applied the seek's STATE (seq 4).
  Its drift reached −2012ms, 12ms past 001 §9 rule 2's 2000ms limit, and
  the window took 4.26s to settle. The clock check passed (largest offsets
  1, 1, 0, 3, 2ms), so per 002 §12 this is a real failure.

  | Run | Clock check | Result | Max spread outside windows | Seeks settled after | Rule 2 hits |
  |---|---|---|---|---|---|
  | 1 | passed (≤6ms) | Pass | 348ms | 2.26s, 2.02s | 0 |
  | 2 | passed (≤1ms) | Pass | 451ms | 2.26s, 2.77s | 0 |
  | 3 | passed (≤3ms) | **Fail** | 426ms | **4.26s**, 2.05s | 1 |

  The likely cause is unconfirmed: a guest's player taking about 2s to
  start at a position nobody had buffered (001 §6 has no prefetch for a
  remote seek; titles come from a public CDN). **Open diagnostic:** add
  `readyState`, buffered ranges and the target segment's fetch time to each
  rule 2 record, and rerun until the stall recurs. A fix, such as §8
  two-phase positioning for remote seeks, needs a 001 change and its own
  plan. Until then, AC-1 runs nightly (`.github/workflows/e2e-nightly.yml`),
  reports drift in the job summary, and doesn't block merges. AC-2 to AC-16
  run on every pull request into `main`

## Follow-ups
- **Faster post-seek catch-up (001 §7/§9).** Participants could land closer
  after a seek, for example with a stronger catch-up rate for the first
  seconds after a re-anchor, which would shorten the settle window. That
  needs a 001 spec change and its own plan

