# Plan 007 — Presence, Reconnect, Hand-off

**Status:** Approved
**Implements:** `specs/technical/002-realtime-service.md` §2 (second tab),
§7.1, §7.2, §8 (`seats`), §10, §11 (drain); product FR-3, FR-10
**Branch:** `feat/007-presence-resilience`
**Depends on:** 004, 005

## In scope
- [ ] Heartbeats (5s) and 15s liveness detection
- [ ] `STATUS` handling and `PRESENCE` events carrying full `Participant`
      (spec 002 §1.3), incl. BUFFERING indicator and `ready` flag
- [ ] `watched_ms` accumulation per spec `004-analytics.md` §4
- [ ] WebSocket `LEAVE` → `release_seat.lua` (shared with REST leave); host `LEAVE` rejected
- [ ] Participant disconnect → `RECONNECTING`, `seat:reconnect` ZADD
- [ ] Sweeper framework (lock, interval, lag metric) + `seats` sweeper
- [ ] Hand-off: `FORCE_DISCONNECT { HANDOFF }` closes old socket without
      triggering seat hold; client shows "watching on another device"
- [ ] Second tab, same device → silent replacement
- [ ] Graceful drain on SIGTERM (§11): readyz fail, jittered `RECONNECT_HINT`,
      drain-marked disconnects skip seat hold and host grace
- [ ] Client: presence dots, buffering indicator, join/leave toasts (silent, bottom)

## Tests
Spec §12: seat hold (59s/61s with fake time), hand-off, node restart.
Plus: drain does not start seat holds; buffering presence appears and clears.

## Done when
Throttle one browser in DevTools → others see a buffering dot → it rejoins at
the party position. Close and reopen within 60s → same seat.
