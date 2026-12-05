# 001 — Sync Engine (client)

**Status:** Approved
**Implements:** product spec FR-4, FR-5; AC-1, AC-2, AC-3
**Location:** `apps/web/src/sync/`

The sync engine keeps a local video player aligned with the party's
authoritative playback state. It is the core of the feature.

---

## 1. Design rules

1. **Framework-agnostic TypeScript.** No React, no DOM imports in engine
   logic. React subscribes to engine state; it never calls `seek()` itself.
2. **Time is injected.** Every function that reads time takes a `Clock`.
   Tests use a fake clock and are fully deterministic — no `sleep`, no
   timing tolerance.
3. **The player is injected.** The engine drives a `PlayerPort`, not an
   `HTMLVideoElement` directly. Tests use a fake player.
4. **The engine never becomes an authority.** It applies server state. It
   never sends its own position as truth.

## 2. Modules

| File | Responsibility |
|---|---|
| `clock.ts` | `Clock` interface; `SystemClock`; `FakeClock` for tests |
| `ClockSync.ts` | NTP-style offset estimation → `serverNow()` |
| `position.ts` | Pure: `derivePosition(state, serverNow)` |
| `SyncEngine.ts` | Applies state, runs correction loop, handles buffering and join |
| `PlayerPort.ts` | Interface over the video element |
| `HlsPlayerAdapter.ts` | `PlayerPort` implementation using hls.js |

## 3. Interfaces

```ts
interface Clock {
  now(): number;                       // local epoch ms
}

interface PlayerPort {
  currentTimeMs(): number;
  seek(ms: number): void;
  play(): Promise<void>;
  pause(): void;
  setPlaybackRate(rate: number): void;
  bufferedAheadMs(atMs: number): number;   // contiguous buffer from atMs
  onStall(cb: () => void): Unsubscribe;
  onCanPlay(cb: () => void): Unsubscribe;
  durationMs(): number;
}

interface PartyState {
  status: 'LOBBY' | 'READY' | 'PLAYING' | 'PAUSED' | 'CONTENT_ENDED' | 'ENDED';
  contentId: string | null;
  positionMs: number;
  anchorAt: number;     // server epoch ms
  seq: number;
}
```

## 4. Clock synchronization

The client never uses its own wall clock for position. A device 2 hours off
must still sync correctly.

### Protocol
1. Client sends `PING { t1: localNow }`
2. Server replies `PONG { t1, serverTime }`
3. Client receives at `t3 = localNow`
4. `rtt = t3 − t1`; `offset = serverTime − (t1 + rtt / 2)`

### Sample selection
- Take **5 samples** at join, ~100ms apart
- Use the sample with the **lowest RTT**. Do not average — high-RTT samples
  carry queueing delay that biases the offset
- Re-sync every **30s** and on every reconnect (single sample; replace the
  current offset only if the new sample's RTT ≤ 1.5 × best known RTT)

```ts
serverNow() = clock.now() + offset
```

## 5. Position derivation (pure)

```ts
function derivePosition(s: PartyState, serverNow: number): number {
  if (s.status !== 'PLAYING') return s.positionMs;
  return s.positionMs + (serverNow - s.anchorAt);
}
```

Clamp to `[0, durationMs]` at the call site.

## 6. Applying server state

Every inbound `STATE` or `SNAPSHOT` message carries a full `PartyState`.

```
if msg.seq <= local.seq: discard          // stale or duplicate
else:
  local = msg.state
  apply immediately:
    PAUSED  → player.pause(); seek(derivePosition) if |drift| > 150ms
    PLAYING → seek if |drift| > 2000ms, then player.play()
    content_id changed → load new source, run join acquisition (§8)
```

Full-state messages make the protocol loss-tolerant: a dropped message is
corrected by the next one, and replays are no-ops.

## 7. Correction loop

Runs every **1000ms** while `status == PLAYING` and the player is not stalled.

```
expected = derivePosition(state, serverNow())
drift    = player.currentTimeMs() − expected      // + ahead, − behind

|drift| < 150ms           → setPlaybackRate(1.0)            dead zone
150ms ≤ |drift| < 2000ms  → setPlaybackRate(drift > 0 ? 0.95 : 1.05)
|drift| ≥ 2000ms          → seek(expected); setPlaybackRate(1.0)
```

| Threshold | Value | Why |
|---|---|---|
| Dead zone | 150ms | Prevents oscillation; correcting constantly causes hunting |
| Rate nudge | ±5% | Imperceptible with pitch correction; closes 500ms in ~10s |
| Hard seek | ≥2000ms | Below this, a seek's stutter and rebuffer is worse than the drift |
| Target | ≤500ms | Threshold of conversational detection |

All thresholds are constants in one module, so tests and tuning reference a
single source.

## 8. Join acquisition (two-phase)

The naive "compute position, seek, play" lands the joiner behind by however
long buffering and licence fetch took.

On loading new content (join or `SELECT_CONTENT`), send `STATUS LOADING`.

**Phase 1 — optimistic:**
```
target = derivePosition(state, serverNow()) + STARTUP_ESTIMATE_MS (1500)
player.seek(target)
wait until player.bufferedAheadMs(target) ≥ SAFE_BUFFER_MS (3000)
send STATUS READY
```

**Phase 2 — re-anchor:**
```
target = derivePosition(state, serverNow())       // recompute, same anchor
player.seek(target)
if state.status == PLAYING: player.play()
```

The anchor is a formula, so phase 2 costs no server round trip.

If `status == PAUSED`: seek to `positionMs`, stay paused. No clock math.

## 9. Buffering recovery

On `onStall`:
1. Mark `buffering = true`; suspend the correction loop
2. Send `STATUS { state: 'BUFFERING' }` (informational only)
3. Do **not** pause the party; do not send any command

On recovery (`onCanPlay`):
1. `target = derivePosition(state, serverNow())`
2. **Wait until `bufferedAheadMs(target) ≥ SAFE_BUFFER_MS`** — not merely
   `canplay`. See §10
3. `seek(target)`; resume correction loop
4. Send `STATUS { state: 'PLAYING' }`

The participant forfeits whatever played while they were stalled (FR-4).

## 10. Death-spiral protection

Seeking forward lands in a region that may not be buffered, causing another
stall, causing another forward seek. Without protection a user can loop
indefinitely and never watch a frame.

| Guard | Rule |
|---|---|
| Safe buffer | Never seek-to-resume until ≥3000ms is buffered at the target |
| Quality floor | After **3 stalls in 60s**, emit `QUALITY_FLOOR_REQUEST` so the adapter pins a lower rendition for 120s |
| Give up | After **30s** of continuous failed recovery, stop retrying, show "connection struggling", keep chat active. Retry on user action or after 30s |

## 11. Host optimistic UI

When the local user is host and taps play/pause/seek:
1. Apply locally immediately (UI responsiveness)
2. Send the command
3. The broadcast `STATE` with the new `seq` reconciles. If the server
   rejected the command, the next state reverts the local player

The host's player has no privileged clock.

Seek-bar drags are debounced: send on release, not during the drag.

## 12. Visibility and sleep

On `visibilitychange` to visible, or after any gap where the loop did not
run for >5s: re-sync clock (single sample), then run one correction pass.
A device that slept 20 minutes runs the same code as a 2-second stall.

## 13. Exposed state (for UI)

```ts
interface SyncView {
  status: PartyState['status'];
  buffering: boolean;
  driftMs: number;          // for debug overlay
  offsetMs: number;
  struggling: boolean;      // §10 give-up state
}
```

## 14. Test plan

All unit tests run against `FakeClock` + `FakePlayer`.

| Test | Asserts |
|---|---|
| derive while playing | position advances exactly with clock |
| derive while paused | position constant as clock advances |
| stale seq | lower or equal seq is discarded |
| duplicate state | applying twice is a no-op |
| out-of-order | seq 5 then seq 4 → state reflects 5 |
| drift table | 100ms → none; 400ms → rate 0.95; −400ms → 1.05; 3s → seek |
| clock offset | lowest-RTT sample chosen; 2h-skewed device yields correct `serverNow` |
| two-phase join | final position equals derived position at play time, not at snapshot time |
| paused join | lands on `positionMs`, does not play |
| buffering recovery | resumes at current party position, not stall position |
| safe buffer | does not seek until buffer threshold met |
| death spiral | 3 stalls in 60s triggers quality-floor request |
| give up | 30s failed recovery sets `struggling` |
| host optimistic | local applies before broadcast; rejection reverts |

Maps to product AC-1, AC-2, AC-3. E2E verification of AC-1 is in
`002-realtime-service.md` §12.
