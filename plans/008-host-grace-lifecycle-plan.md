# Plan 008 — Host Grace and Party Lifecycle

**Status:** Approved
**Implements:** `specs/technical/002-realtime-service.md` §3.4, §7.3, §8
(`grace`, `content`, `idle`), §9; product FR-7, FR-8
**Branch:** `feat/008-host-grace-lifecycle`
**Depends on:** 007

## In scope
- [ ] Host absence: `host_absent_since`, `position_at_host_disconnect`,
      `grace:deadlines`, `HOST_ABSENT` broadcast
- [ ] Host return: ZREM, `HOST_RETURNED`, retained jump-back position
- [ ] Flap cap (3 episodes / 10 min → 60s grace)
- [ ] `grace` sweeper with Lua re-check
- [ ] Content end: `content:ends` scheduling on PLAY, rescheduling on
      PAUSE/SEEK, `content` sweeper → `CONTENT_ENDED`
- [ ] `idle` sweeper (15 min in CONTENT_ENDED, 10 min empty)
- [ ] Full `end_party.lua` + end sequence §9, including finalize call
- [ ] Client: grace countdown rendered locally from `graceDeadline`,
      host "jump back to mm:ss" button, `CONTENT_ENDED` state (chat live,
      host can select next title), `PARTY_ENDED` → home

## Tests
Spec §12: grace expiry, grace race, double sweeper, content end.
Plus: playback keeps advancing during grace (AC-8); flap cap.

## Done when
Close host tab → countdown everywhere, video keeps playing → reopen →
controls back with jump-back offered. Let a title finish → party stays open.
