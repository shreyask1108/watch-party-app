# Plan 004 — Realtime Core

**Status:** In progress
**Implements:** `specs/technical/002-realtime-service.md` §1–§4, §11 (health only)
**Branch:** `feat/004-realtime-core`
**Depends on:** 001, 003

## Goal
WebSocket connections, snapshot, host commands applied atomically in Redis,
and cross-node fan-out. After this slice, playback state flows end to end.

## In scope
- [ ] WebSocket server (`nhooyr.io/websocket` or `gorilla/websocket`) on `/ws`
- [ ] Ticket redemption with `GETDEL`, close codes 4401/4403/4409 (§2)
- [ ] Connection registry: party → local sockets; subscribe/unsubscribe on
      first/last local member
- [ ] `SNAPSHOT` on connect (state, participants, chat placeholder `[]`,
      serverTime, `you`)
- [ ] `PING`/`PONG`
- [ ] `apply_cmd.lua` (§3.3) using Redis `TIME`; host authorization on every
      message; 5/s command rate limit
- [ ] `SELECT_CONTENT` calling party service `/internal/content/validate`
- [ ] `END_PARTY` (minimal: set ENDED, publish; full end flow in plan 008)
- [ ] Pub/sub fan-out with bounded per-socket send queue, overflow → 4408
- [ ] 10s state rebroadcast with `SET NX PX` election
- [ ] `/readyz`, `/metrics` (connections, messages by type)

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

## Tests (integration, Testcontainers Redis)
From spec §12: ticket single-use, non-host CMD, cross-node fan-out (run two
node instances in-process), seq monotonic under 50 concurrent commands,
node restart, slow consumer.

## Out of scope
Chat, reactions, presence, heartbeats, sweepers, hand-off effects.

## Done when
- Two node instances + one Redis: a command on node A reaches a client on node B
- Non-host command rejected with `NOT_HOST`
