# Plan 004 — Realtime Core

**Status:** Done
**Implements:** `specs/technical/002-realtime-service.md` §1–§4, §11 (health only)
**Branch:** `feat/004-realtime-core`
**Depends on:** 001, 003

## Goal
WebSocket connections, snapshot, host commands applied atomically in Redis,
and cross-node fan-out. After this slice, playback state flows end to end.

## In scope
- [x] WebSocket server (`nhooyr.io/websocket` or `gorilla/websocket`) on `/ws`
      — used `github.com/coder/websocket`, nhooyr.io/websocket's new home
- [x] Ticket redemption with `GETDEL`, close codes 4401/4403/4409 (§2)
- [x] Connection registry: party → local sockets; subscribe/unsubscribe on
      first/last local member
- [x] `SNAPSHOT` on connect (state, participants, chat placeholder `[]`,
      serverTime, `you`)
- [x] `PING`/`PONG`
- [x] `apply_cmd.lua` (§3.3) using Redis `TIME`; host authorization on every
      message; 5/s command rate limit
- [x] `SELECT_CONTENT` calling party service `/internal/content/validate`
- [x] `END_PARTY` (minimal: set ENDED, publish; full end flow in plan 008)
- [x] Pub/sub fan-out with bounded per-socket send queue, overflow → 4408
- [x] 10s state rebroadcast with `SET NX PX` election
- [x] `/readyz`, `/metrics` (connections, messages by type)

## Spec changes made before implementation
Approved by the user (during PR #3 review and at the start of this plan) and
committed to the specs before the code that depends on them:
- **Lua and timer sets:** no Lua script touches both a party key and a global
  timer set. `ZADD` runs before the state change, `ZREM` after, as separate
  commands; sweepers re-check state (000 §6; 002 §2, §3.4, §7, §8, §9; 003 §9b)
- **Mock identity in Postgres:** `identity_mock` schema, the only place email
  lives (000 §7, §9; 003 §1, §8a)
- **Ticket payload** is JSON `{pid, userId, deviceId, displayName}`; realtime
  never calls identity (000 §6; 002 §2; 003 §5)
- **Profiles:** `party:{pid}:profiles` holds `{displayName, muted, ready}`;
  leave resets only `ready` (000 §6; 002 §1.3; 003 §9b)
- **Content metadata in state, no playback URL:** state hash `content` holds
  `{id, title, durationMs, posterUrl}`; `playbackUrl` removed from `Content`
  and from validate; new `GET /v1/content/{id}/playback` behind a
  `PlaybackPort` (000 §5.1, §9; 001 §3; 002 §1.3, §3.5; 003 §3, §6, §9d)
- **Peak participants:** `peak_participants` in state, raised by
  `claim_seat.lua` when a seat is added (000 §5.1; 003 §5.2)
- **END_PARTY calls finalize** with `participants: []` for now; finalize
  still closes every open participant row (002 §9; 003 §6a)

Party-service and protocol work these changes require:
- [x] `release_seat.lua`: party keys only, resets profile `ready`; `ZREM` after
- [x] `claim_seat.lua`: raise `peak_participants`
- [x] Seed/rehydrate write `content` metadata and `peak_participants = 0`
- [x] Ticket JSON with `displayName`
- [x] Mock identity persisted in `identity_mock` (Flyway migration)
- [x] Validate response without `playbackUrl`; `PlaybackPort` + `GET /v1/content/{id}/playback`
- [x] Protocol: drop `Content.playbackUrl` (schema, generated TS, Go, fixtures)

Clarifications made during implementation, where the spec is silent
(flagged in the PR, approved by the user):
- A member still `JOINING` (seat claimed, never connected) is left out of
  `participants`; `HANDOFF_PENDING` counts as `CONNECTED`
- The 5/s host-command limit is a per-socket token bucket: only the host can
  send these, and the host has one socket
- A validate rejection is `ERROR INVALID_COMMAND`. Approved with a tightening:
  `ERROR.message` is always a short user-facing string, never a raw internal
  error or code. The validate `reason` maps to a fixed sentence (002 §1.4, §3.5)
- `serverTime` (PONG, SNAPSHOT) is the node clock plus a periodically sampled
  offset to Redis `TIME`, so it matches anchors without a Redis call per PING
- Connect with a missing party state closes `4403`; Redis unreachable during
  connect closes `1013` (try again later)
- `SELECT_CONTENT` sends the §3.5 step 5 `PRESENCE UPDATED` per member, ahead
  of the rest of presence in plan 007

## Tests (integration, Testcontainers Redis)
From spec §12: ticket single-use, non-host CMD, cross-node fan-out (run two
node instances in-process), seq monotonic under 50 concurrent commands,
node restart, slow consumer.

## Out of scope
Chat, reactions, presence, heartbeats, sweepers, hand-off effects.

## Done when
- Two node instances + one Redis: a command on node A reaches a client on node B
- Non-host command rejected with `NOT_HOST`
