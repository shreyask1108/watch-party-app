# Plan 004 — Realtime Core

**Status:** Approved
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

## Tests (integration, Testcontainers Redis)
From spec §12: ticket single-use, non-host CMD, cross-node fan-out (run two
node instances in-process), seq monotonic under 50 concurrent commands,
node restart, slow consumer.

## Out of scope
Chat, reactions, presence, heartbeats, sweepers, hand-off effects.

## Done when
- Two node instances + one Redis: a command on node A reaches a client on node B
- Non-host command rejected with `NOT_HOST`
