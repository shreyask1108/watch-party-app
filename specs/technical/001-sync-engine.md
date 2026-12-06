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

interface Scheduler {                  // timers are injected like time
  setTimeout(cb: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

interface PlayerPort {
  load(playbackUrl: string): Promise<void>;  // replace the current source
  currentTimeMs(): number;
  seek(ms: number): void;
  play(): Promise<void>;
  pause(): void;
  setPlaybackRate(rate: number): void;
  setMaxHeight(px: number | null): void;     // rendition cap; null = none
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

`FakeClock` implements both `Clock` and `Scheduler`; advancing it fires due
timers in order.

The engine is constructed with its collaborators injected:

| Dependency | Purpose |
|---|---|
| `clock`, `scheduler` | Time and timers |
| `player` | `PlayerPort` |
| `clockSync` | `serverNow()`, single-sample re-sync (§4) |
| `send(msg)` | Outbound `STATUS` and `CMD` messages |
| `resolveSource(contentId)` | `Promise<playbackUrl>`. Integration resolves it with `GET /v1/content/{id}/playback` (`003-party-service.md` §9d), once per viewer, again on reconnect; the engine never builds URLs |
| `baseMaxHeight` | Rendition cap: `720` for participants, `null` for the host (product spec §7) |

The engine receives server messages through method calls; it owns no
socket.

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
    content_id changed → resolveSource, player.load, run join acquisition (§8)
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

On loading new content (join or `SELECT_CONTENT`), send `STATUS LOADING`,
then `player.load(await resolveSource(contentId))`.

**Phase 1 — prefetch (player paused):**
```
P = derivePosition(state, serverNow()) + STARTUP_ESTIMATE_MS (1500)
player.seek(P)
wait until player.bufferedAheadMs(P) ≥ SAFE_BUFFER_MS (3000)
send STATUS READY
```

**Phase 2 — re-anchor:**
```
wait until derivePosition(state, serverNow()) ≥ P   // stay paused
target = derivePosition(state, serverNow())       // recompute, same anchor
if bufferedAheadMs(target) < SAFE_BUFFER_MS: repeat phase 1   // §10
player.seek(target)
if state.status == PLAYING: player.play()
```

The anchor is a formula, so phase 2 costs no server round trip.

Phase 2 must not seek before the party reaches `P`. If buffering finished
quickly, the recomputed position is still before `P`, in a region that is
not buffered; seeking there would stall again. Waiting costs at most
`STARTUP_ESTIMATE_MS`. Conversely, if buffering outlasted the estimate the
party may already be past the buffered region; the §10 safe-buffer rule
then sends positioning back to phase 1 with a fresh `P`.

If `status == PAUSED`: seek to `positionMs`, stay paused. No clock math.

If a newer `STATE` for the same content arrives during acquisition (e.g.
the host seeks), positioning restarts from phase 1 without reloading.

## 9. Buffering recovery

On `onStall`:
1. Mark `buffering = true`; suspend the correction loop
2. Send `STATUS { state: 'BUFFERING' }` (informational only)
3. Do **not** pause the party; do not send any command

On recovery (`onCanPlay`):
1. `target = derivePosition(state, serverNow())`
2. If `bufferedAheadMs(target) ≥ SAFE_BUFFER_MS` already (short stall):
   `seek(target)`, play, go to 4
3. Otherwise run the §8 two-phase positioning: pause, prefetch-seek to
   `P = target + STARTUP_ESTIMATE_MS`, wait for `SAFE_BUFFER_MS` at `P`,
   wait until the derived position reaches `P`, then `seek` and play.
   A stalled player buffers ahead of where it stalled, not at the party's
   position, so waiting for buffer at `target` without seeking would never
   complete after a long stall. The prefetch seek is not a
   seek-to-resume (§10)
4. Resume correction loop; send `STATUS { state: 'PLAYING' }`

The participant forfeits whatever played while they were stalled (FR-4).

### Settling after a command

A command moves every participant at once, and each lands slightly off the
new position. A seek's start-up takes longer on a slow device, so
participants usually land behind the party, by up to several hundred ms
(843ms observed at 4× CPU slowdown). §7 closes that at ±5%. Three rules
define "in sync" around a command. The AC-1 E2E test (`002` §12) asserts
them.

1. **Settled.** A seek has settled once every participant is playing from
   the new position and the spread between participants is at most 500ms,
   held for 1s. It settles within 10s of the seek. A pause or play has
   settled once every participant has applied it, within 5s.
2. **Backstop.** Until a command settles, every engine's |drift| (§7:
   player position minus the derived position, on the server clock) stays
   within 2000ms. So a room cannot settle together but far from the party.
   Beyond 2000ms, §7 hard-seeks anyway.
3. **Steady state, per engine.** Once an engine's |drift| is inside the
   150ms dead zone after a command, the correction loop keeps it there. If
   |drift| leaves the dead zone, let `e` be the excess over 150ms
   (`e = |drift| − 150`). The loop's next pass (within 1000ms) starts the
   ±5% nudge, which closes `e` in `e / 0.05`. So the engine is back inside
   within `1000 + 20·e` ms. While an engine is still closing its landing
   error (150ms ≤ |drift| < 2000ms), rule 2's bound applies to it instead.
   Each engine enters steady state on its own; none waits for the slowest
   participant.

Product AC-1's 500ms limit is unchanged; these rules define when and how it
is measured.

## 10. Death-spiral protection

Seeking forward lands in a region that may not be buffered, causing another
stall, causing another forward seek. Without protection a user can loop
indefinitely and never watch a frame.

| Guard | Rule |
|---|---|
| Safe buffer | Never seek-to-resume or play until ≥3000ms is buffered at the target |
| Quality floor | After **3 stalls in 60s**, apply a floor cap of **480p** for **120s** (see below) |
| Give up | After **30s** of continuous failed recovery, stop retrying, show "connection struggling", keep chat active. Retry on user action or after 30s |

### Rendition cap

The engine owns two limits and always calls `player.setMaxHeight` with the
lower of the two (`null` counts as unlimited):

- `baseCap`: `baseMaxHeight` from construction — 720 for participants,
  `null` for the host (product spec §7)
- `floorCap`: 480 while the death-spiral floor is active, else `null`

The 120s floor timer lives in the engine on the injected `Scheduler`. When
it expires the engine restores `baseCap` — never `null` for a participant.

## 11. Host optimistic UI

When the local user is host and taps play/pause/seek:
1. Apply to the **player** immediately (UI responsiveness). The engine's
   held authoritative state is not changed
2. Send `CMD` with a fresh `clientSeq`; the command is now *pending*
3. While a command is pending the correction loop is suspended, so it does
   not undo the optimistic apply
4. A `STATE` with a newer `seq` reconciles and clears the pending command
5. Rejection: a rejected command does not bump `seq`, and the 10s
   republish (`002` §4) carries the same `seq`, so the §6 guard would
   discard it. Instead, `ERROR` with `ref = clientSeq` calls
   `commandRejected(clientSeq)`, which clears the pending command and
   re-applies the held state to the player. If neither a newer `STATE` nor
   a rejection arrives within **3000ms**, the engine does the same
6. An optimistic seek into unbuffered media stalls the host's player. While
   the command is pending, recovery (§9) is deferred — recovering against
   the held, pre-command state would yank the host back. It runs once the
   command is reconciled or reverted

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
| safe buffer | does not resume (re-anchor seek or play) until buffer threshold met |
| re-anchor waits for P | buffering completes in 500ms → no seek lands before `P` (join and recovery) |
| death spiral | 3 stalls in 60s caps rendition at 480p |
| floor expiry | after 120s a participant's cap returns to 720, not unlimited; host's returns to none |
| give up | 30s failed recovery sets `struggling` |
| host optimistic | local applies before broadcast; newer `STATE` reconciles; rejection and 3s timeout revert |
| host seek stall | a stall from the host's own seek does not yank the player back while the command is pending |
| re-prefetch | buffering slower than the estimate never resumes into unbuffered media |

Maps to product AC-1, AC-2, AC-3. E2E verification of AC-1 is in
`002-realtime-service.md` §12.
