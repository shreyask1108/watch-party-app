# Plan 002 — Sync Engine

**Status:** Approved
**Implements:** `specs/technical/001-sync-engine.md` (all)
**Branch:** `feat/002-sync-engine`
**Depends on:** 001

## Goal
The complete client sync engine as pure TypeScript, fully unit-tested with a
fake clock and fake player. **No server, no network, no React.** This is the
core of the assignment; it must be correct in isolation before anything can
mask a bug.

## In scope
- [ ] `clock.ts`: `Clock`, `SystemClock`, `FakeClock` (advance by ms)
- [ ] `constants.ts`: every threshold from spec §7, §8, §10 in one place
- [ ] `position.ts`: `derivePosition` (pure) with clamping helper
- [ ] `ClockSync.ts`: 5-sample lowest-RTT offset, 30s re-sync rule (spec §4),
      transport injected as a function so it's testable
- [ ] `PlayerPort.ts` + `FakePlayer` test double (simulates buffering, stalls,
      `bufferedAheadMs`)
- [ ] `SyncEngine.ts`: apply state with seq guard (§6), correction loop (§7),
      two-phase join (§8), buffering recovery (§9), death-spiral guards (§10),
      host optimistic apply (§11), visibility re-sync (§12), `SyncView` (§13)
- [ ] `HlsPlayerAdapter.ts`: thin hls.js implementation of `PlayerPort`
      (not unit-tested beyond construction; exercised in E2E)

## Tests — `apps/web/src/sync/__tests__/`
Every row of spec §14. Table-driven where possible. **No real timers.**

## Out of scope
WebSocket client, UI, server. The engine receives states via a method call.

## Done when
- All spec §14 tests pass, deterministic across 50 repeated runs
- Engine has zero imports from React or the DOM (lint rule enforces it)
- Coverage ≥90% on `src/sync/` excluding the hls adapter
