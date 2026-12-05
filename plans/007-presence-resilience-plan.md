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
Where the spec is silent or doesn't fit, flagged in the PR for approval.
Specs are not edited until approved.

- **`watched_ms` storage.** 004 §4 says "in the members hash", but members
  values are `device|status|label` (parsed by the party service) and `HLEN`
  is the seat count. Watch time is kept in a new party key,
  `party:{pid}:watched` (hash, `user_id → ms`, 6h, shortened with the rest
  at end), and read for finalize. Needs 000 §6 and 004 §4 updated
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

## Gaps found (not fixed here)
- WebSocket `LEAVE` and seat-hold expiry release the seat and publish
  `PRESENCE LEFT`, but nothing sets `participants.left_at` or emits
  `participant_left` until finalize: 003 §9b step 4 is party-service-only and
  there's no internal "left" endpoint. The web client leaves over REST, so
  only expiry is affected in practice
- A member whose socket ended in a drain (or on a node killed outright) and
  who never comes back stays `CONNECTED` with no socket until the party
  ends: the spec skips the seat hold for drain, and liveness is per socket
- Not in this plan's list, so not built: party-wide spread (005 §8.5, §8b),
  drift metrics and `drift_sample`/`buffering` events from heartbeats
  (002 §11, 004 §3)

## Tests
Spec §12: seat hold (59s/61s with fake time), hand-off, node restart.
Plus: drain does not start seat holds; buffering presence appears and clears.

## Done when
Throttle one browser in DevTools → others see a buffering dot → it rejoins at
the party position. Close and reopen within 60s → same seat.
