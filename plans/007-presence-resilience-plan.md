# Plan 007 — Presence, Reconnect, Hand-off

**Status:** In progress
**Implements:** `specs/technical/002-realtime-service.md` §2 (second tab),
§7.1, §7.2, §8 (`seats`), §10, §11 (drain); product FR-3, FR-10
**Branch:** `feat/007-presence-resilience`
**Depends on:** 004, 005

## In scope
- [x] Heartbeats (5s) and 15s liveness detection
- [x] `STATUS` handling and `PRESENCE` events carrying full `Participant`
      (spec 002 §1.3), incl. BUFFERING indicator and `ready` flag
- [x] `watched_ms` accumulation per spec `004-analytics.md` §4
- [x] WebSocket `LEAVE` → `release_seat.lua` (shared with REST leave); host `LEAVE` rejected
- [x] Participant disconnect → `RECONNECTING`, `seat:reconnect` ZADD
- [x] Sweeper framework (lock, interval, lag metric) + `seats` sweeper
- [x] Hand-off: `FORCE_DISCONNECT { HANDOFF }` closes old socket without
      triggering seat hold; client shows "watching on another device"
- [x] Second tab, same device → silent replacement
- [x] Graceful drain on SIGTERM (§11): readyz fail, jittered `RECONNECT_HINT`,
      drain-marked disconnects skip seat hold and host grace
- [x] Client: presence dots, buffering indicator, join/leave toasts (silent, bottom)

Also closes the later-joiner gap carried from plans 005 and 006 (005 §8b):
every connect publishes `PRESENCE JOINED` (002 §2 step 9), so a host sees,
and can moderate, someone who joined after them without a new snapshot.

## Clarifications made during implementation
Where the spec is silent or doesn't fit. All approved in PR #7 review; the
`watched_ms` storage is now in 000 §6, 002 §7.1 and 004 §4.

- **`watched_ms` storage.** 004 §4 says "in the members hash", but members
  values are `device|status|label` (parsed by the party service) and `HLEN`
  is the seat count. Watch time is kept in a new party key,
  `party:{pid}:watched` (hash, `user_id → ms`, 6h, shortened with the rest
  at end), and read for finalize
- **Watch-time baseline.** The first heartbeat on a socket credits time
  since connect, under the same 10s cap
- **Second tab, same device.** `connect.lua` returns the member's previous
  status. If it was `CONNECTED` or `BUFFERING`, the new socket publishes a
  targeted `FORCE_DISCONNECT { HANDOFF }` for `(user, device)` and skips its
  own copy; every other socket of that device closes. The envelope
  (002 §4) is unchanged
- **No seat hold for server-ended sockets.** A socket that receives
  `FORCE_DISCONNECT` (any reason) or is closed by a drain never starts a
  hold. A genuine drop re-checks in `disconnect.lua` that the seat is still
  this device's, still `CONNECTED`/`BUFFERING`, and that no unexpired
  hand-off deadline exists
- **Heartbeat self-heal.** A heartbeat from a live socket whose member is
  `RECONNECTING` (e.g. an old tab dropped on its own just as a new tab on
  the same device connected) restores `CONNECTED`, removes the
  `seat:reconnect` entry and publishes `PRESENCE UPDATED`
- **Host disconnect before plan 008.** Presence becomes `RECONNECTING`; no
  `seat:reconnect` entry is written, and the seats sweeper never releases
  the host's seat. Host grace (§7.3) is plan 008
- **`STATUS` semantics.** `LOADING` → `ready = false`; `READY` →
  `ready = true`; `BUFFERING` → presence `BUFFERING` (from `CONNECTED`);
  any other status clears `BUFFERING`. Ignored if the socket's device no
  longer holds the seat. `PRESENCE UPDATED` only when something changed
- **Liveness** counts `HEARTBEAT` only, and closes without a close
  handshake. Seat deadlines use the node's Redis-synced clock, as
  `serverTime` does
- **`release_seat.lua`** is copied into realtime; a test fails if it ever
  differs from `apps/party`'s copy
- **Drain.** New sockets during a drain close `1012`; sweepers pause;
  `Node.Close` waits up to 10s for socket handlers so disconnect writes
  aren't cut off half done

## Added in review (PR #7)
- [x] Cross-node liveness: every connect and heartbeat records its time in
      `party:{pid}:heartbeats` and the global `heartbeats` sorted set. A
      `liveness` sweeper on any node holds the seat of a member still
      `CONNECTED`/`BUFFERING` with no beat for 15s, exactly as a drop would
      (host: `RECONNECTING`, no seat timer). This catches members of a node
      killed outright. A drain records its members' beats at the end of the
      drain window, so one who follows the hint is never held and one who
      never returns is. Specs: 000 §6, 002 §2, §7.1, §8, §11

## Decided in review, not changed here
- WebSocket `LEAVE` and seat-hold expiry leave `participants.left_at` and
  `participant_left` to finalize, whose catch-all makes them eventually
  correct
- Party-wide spread, drift metrics and `drift_sample`/`buffering` events
  from heartbeats belong to plan 009
- 005 §8.5 attributes host absence to 007; it is plan 008's, and the spec is
  being corrected separately
