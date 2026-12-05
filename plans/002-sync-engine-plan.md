# Plan 002 — Sync Engine

**Status:** In progress
**Implements:** `specs/technical/001-sync-engine.md` (all)
**Branch:** `feat/002-sync-engine`
**Depends on:** 001

## Goal
The complete client sync engine as pure TypeScript, fully unit-tested with a
fake clock and fake player. **No server, no network, no React.** This is the
core of the assignment; it must be correct in isolation before anything can
mask a bug.

## In scope
- [x] `clock.ts`: `Clock`, `SystemClock`, `FakeClock` (advance by ms)
- [x] `constants.ts`: every threshold from spec §7, §8, §10 in one place
- [x] `position.ts`: `derivePosition` (pure) with clamping helper
- [x] `ClockSync.ts`: 5-sample lowest-RTT offset, 30s re-sync rule (spec §4),
      transport injected as a function so it's testable
- [x] `PlayerPort.ts` + `FakePlayer` test double (simulates buffering, stalls,
      `bufferedAheadMs`)
- [x] `SyncEngine.ts`: apply state with seq guard (§6), correction loop (§7),
      two-phase join (§8), buffering recovery (§9), death-spiral guards (§10),
      host optimistic apply (§11), visibility re-sync (§12), `SyncView` (§13)
- [x] `HlsPlayerAdapter.ts`: thin hls.js implementation of `PlayerPort`
      (not unit-tested beyond construction; exercised in E2E)

## Spec changes made during implementation
Approved by the user and committed to `specs/technical/001-sync-engine.md`
before the code that depends on them:
- `PlayerPort.load` + injected `resolveSource` (STATE carries no URL)
- `PlayerPort.setMaxHeight`; quality floor = 480p cap for 120s, restoring
  the base cap (720 participant, none for host), replacing
  `QUALITY_FLOOR_REQUEST`
- Host commands stay *pending*; explicit rejection or a 3s timeout
  re-applies held state (a rejection never produces a newer seq)
- Recovery reuses §8 two-phase positioning; phase 2 waits until the derived
  position reaches `P`
- `Scheduler` injected alongside `Clock`

Two clarifications found by tests, derived from existing spec rules and
**flagged for review in the PR** (not separately approved):
- §8: if buffering outlasts the estimate and the party has moved past the
  buffered region, phase 2 re-runs phase 1 instead of seeking into
  unbuffered media — applying §10's safe-buffer rule to the re-anchor target
- §11: a stall caused by the host's own optimistic seek defers recovery
  until the command resolves; otherwise recovery repositions against the
  pre-command state and yanks the host back

## Tests — `apps/web/src/sync/__tests__/`
Every row of spec §14. Table-driven where possible. **No real timers.**

## Out of scope
WebSocket client, UI, server. The engine receives states via a method call.

## Done when
- All spec §14 tests pass, deterministic across 50 repeated runs
- Engine has zero imports from React or the DOM (lint rule enforces it)
- Coverage ≥90% on `src/sync/` excluding the hls adapter
