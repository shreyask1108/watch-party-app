# Plan 008 — Host Grace and Party Lifecycle

**Status:** Done
**Implements:** `specs/technical/002-realtime-service.md` §3.4, §7.3, §8
(`grace`, `content`, `idle`), §9; product FR-7, FR-8
**Branch:** `feat/008-host-grace-lifecycle`
**Depends on:** 007

## In scope
- [x] Host absence: `host_absent_since`, `position_at_host_disconnect`,
      `grace:deadlines`, `HOST_ABSENT` broadcast
- [x] Host return: ZREM, `HOST_RETURNED`, retained jump-back position
- [x] Flap cap (3 episodes / 10 min → 60s grace)
- [x] `grace` sweeper with Lua re-check
- [x] Content end: `content:ends` scheduling on PLAY, rescheduling on
      PAUSE/SEEK, `content` sweeper → `CONTENT_ENDED`
- [x] `idle` sweeper (15 min in CONTENT_ENDED, 10 min empty)
- [x] Full `end_party.lua` + end sequence §9, including finalize call
- [x] Client: grace countdown rendered locally from `graceDeadline`,
      host "jump back to mm:ss" button, `CONTENT_ENDED` state (chat live,
      host can select next title), `PARTY_ENDED` → home

## Tests
Spec §12: grace expiry, grace race, double sweeper, content end.
Plus: playback keeps advancing during grace (AC-8); flap cap.

## Done when
Close host tab → countdown everywhere, video keeps playing → reopen →
controls back with jump-back offered. Let a title finish → party stays open.

## Clarifications made during implementation
Where the spec was silent or didn't fit. All approved in PR #8 review and
now in 000 §5.1/§6, 002 §3.4/§7.3/§8/§9/§12 and 003 §3/§5.1.

- **Flap cap counting.** "More than 3 episodes within 10 minutes" counts
  absences that *started* within the last 10 minutes, this one included:
  the 4th absence in 10 minutes gets 60s. Start times live in a new state
  field `host_absences` (comma-separated, trimmed to the window on each
  absence), so the script stays on the party's slot
- **Grace and content timer writes.** The `ZADD` before the script uses the
  earliest possible score (`now + 60s` for grace; the projected end from a
  pre-read for PLAY), and is re-scored to the exact value after. Sweepers
  that find an entry not yet due **re-score** it to the deadline the
  script reports instead of removing it, and remove an entry only if its
  score is unchanged since they read it (`zrem_if.lua`, now shared), so a
  later episode's entry is never lost to a stale sweep
- **Host-absence derivations use node time.** `host_absent_since`,
  `grace_deadline`, `position_at_host_disconnect` and the content/idle
  re-checks use the node's Redis-synced clock passed into the script (as
  seat and heartbeat deadlines already do), not Redis `TIME` inside it.
  Anchors from `apply_cmd.lua` still use Redis `TIME`
- **STATE accompanies HOST_ABSENT / HOST_RETURNED.** Both bump `seq` and
  change state fields, so per §1.2 a `STATE` is published first, then the
  dedicated message
- **Host absence from the liveness sweeper.** A host whose node died is
  caught by the liveness sweeper (§7.1) and gets grace like a drop. A
  heartbeat that restores a host wrongly marked stale cancels grace
- **Idle "activity".** In `CONTENT_ENDED`, activity = the moment the title
  ended (its anchor) or the latest chat message's `serverTs`, whichever is
  later; read in the re-check, so chat costs no extra writes
- **Empty party: `ABANDONED` only if nobody ever entered.** A party nobody
  ever connected to (`party:{pid}:heartbeats` empty) ends `ABANDONED`; a
  room that emptied after people came ends `IDLE`. "In the room" = any
  member not `JOINING`
- **Empty-party scheduling in the party service.** Nothing else would put
  a never-entered party on `idle:deadlines`, so `seedState` (create and
  rehydration) `ZADD NX`s `pid` at Redis `TIME + 10 min`, before the state
  write. Without it such a party holds one of the host's 3 active slots
  until TTL. Approximation: a party that empties and refills is judged
  only when its deadline fires
- **End sequence.** `end_party.lua` takes a mode (`HOST_ENDED`,
  `HOST_TIMEOUT`, `IDLE`) and does the sweepers' re-checks itself; it
  records `end_reason` in the state hash and shortens the TTL of chat and
  kicked too. Every node closes its own sockets `EndedLinger` (10s) after
  delivering `PARTY_ENDED`; those closes start no hold or grace
- **Kafka `party_ended`** carries `reason` and `peakParticipants`.
  `durationMs` (004 §3) needs `created_at`, which realtime doesn't have;
  left to plan 009 with the rest of the event catalogue
- **Chat `serverTs`** now uses the node's time source (`Config.Now` in
  tests), the same clock as the idle re-check
- **Client jump-back offer.** Shown to the host when its `SNAPSHOT` has a
  retained `positionAtHostDisconnect` and no absence running; cleared by
  jumping, dismissing, or any host command. Every host reconnect follows a
  drop, so this matches a return (a confirmed hand-off also shows it; minor)
- **Countdown** renders from `graceDeadline` against the clock-synced
  server time (`offsetMs`), ticking once a second, rounded up

## Gaps found
- Plan 007 (PR #7) was not merged when this started; the branch was
  stacked on it, then rebased onto `main` once #7 merged

## Done
All in-scope items shipped and CI green on PR #8 (spec commit `157595a`).
Follow-up for 005 §8.8: its `ABANDONED` copy ("Everyone left") predates
the rule that `ABANDONED` now means nobody ever entered.

