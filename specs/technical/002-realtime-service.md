# 002 — Realtime Service

**Status:** Approved
**Implements:** product spec FR-3 (connection), FR-4, FR-6, FR-7, FR-8, FR-10;
AC-1, AC-4–AC-8, AC-13–AC-15
**Location:** `apps/realtime/` (Go)

Holds WebSocket connections, validates and applies commands, fans out state,
chat, and presence, and runs the timer sweepers. **Holds no party state in
memory** beyond the set of local connections.

---

## 1. Protocol

Source of truth: `packages/protocol/`. JSON over WebSocket. Every message has
a `type`. Go and TypeScript types are generated from or checked against the
same schema.

### 1.1 Client → server

| type | Fields | Who |
|---|---|---|
| `PING` | `t1` | any |
| `HEARTBEAT` | `positionMs`, `state: PLAYING\|PAUSED\|BUFFERING`, `bufferAheadMs` | any |
| `STATUS` | `state: LOADING\|READY\|BUFFERING\|PLAYING` | any |
| `CMD` | `action: PLAY\|PAUSE\|SEEK`, `positionMs?`, `clientSeq` | **host** |
| `SELECT_CONTENT` | `contentId` | **host** |
| `END_PARTY` | — | **host** |
| `MUTE` | `userId`, `muted: boolean` | **host** |
| `KICK` | `userId` | **host** |
| `CHAT` | `clientMsgId`, `text` | any (not muted) |
| `REACTION` | `reaction: ReactionId` | any |
| `LEAVE` | — | any |

### 1.2 Server → client

| type | Fields | When |
|---|---|---|
| `SNAPSHOT` | `state`, `participants: Participant[]`, `chat[≤50]`, `serverTime`, `you: {userId, isHost}`, `content: Content \| null` | On connect |
| `PONG` | `t1`, `serverTime` | Reply to PING |
| `STATE` | full `PartyState` incl. `seq`, `content: Content \| null` | Any state change; every 10s per party |
| `CHAT` | `msgId`, `clientMsgId`, `userId`, `displayName`, `text`, `serverTs` | New message |
| `REACTIONS` | `counts: {ReactionId: n}`, `windowMs` | Batched, every ≤400ms |
| `PRESENCE` | `event: JOINED\|UPDATED\|LEFT`, `participant: Participant` | Any participant change |
| `HOST_ABSENT` | `graceDeadline`, `positionAtHostDisconnect` | Grace starts |
| `HOST_RETURNED` | — | Grace cancelled |
| `PARTY_ENDED` | `reason` | Terminal |
| `FORCE_DISCONNECT` | `reason: HANDOFF\|KICKED\|LEFT` | Targeted |
| `RECONNECT_HINT` | `afterMs` | Before graceful drain |
| `ERROR` | `code`, `message`, `ref?` | Rejections |

`PartyState` as defined in `000-architecture.md` §5.1, plus `durationMs`.

### 1.3 Shared types

```ts
Participant {
  userId:      string
  displayName: string
  isHost:      boolean
  muted:       boolean
  presence:    'CONNECTED' | 'RECONNECTING' | 'BUFFERING'
  ready:       boolean     // player has loaded the current content
}

Content {
  id:          string
  title:       string
  durationMs:  number
  posterUrl:   string
}

ReactionId = 'heart' | 'laugh' | 'wow' | 'sad' | 'angry' | 'fire' | 'clap' | 'party'
```

**Participant**
- Contains no email, no subscription status, no device information. Other
  participants must not learn who pays or what device anyone uses
- `PRESENCE` always carries the **whole** `Participant`, not a delta — same
  principle as `STATE`: any single message is enough to be correct. For
  `LEFT`, receivers use only `userId` (the party service publishes `LEFT` on
  REST leave without knowing `muted` or `ready`)
- `ready` is reset to `false` for everyone on `SELECT_CONTENT`. A client sets
  it by sending `STATUS READY` once it has buffered enough of the new content
  to start (`001-sync-engine.md` §8). The host's lobby shows
  "N of M ready" from this field
- `presence` is `CONNECTED` in normal playback; `BUFFERING` while the
  participant's player is stalled; `RECONNECTING` during the 60s seat hold
- Storage: `presence` comes from the member status in `party:{pid}:members`;
  `displayName`, `muted`, and `ready` from `party:{pid}:profiles`
  (`000-architecture.md` §6). `displayName` arrives in the WebSocket ticket
  (§2); realtime never calls the identity service. A profile survives leave:
  `release_seat.lua` resets only `ready`, so `muted` holds across rejoin and a
  muted user can't unmute themselves by rejoining

**Content**
- `null` while the party is in `LOBBY`
- Carried by `SNAPSHOT` **and every `STATE`**, so a participant already in
  the room learns a newly selected title from the same message that
  changes `contentId`. Full state, never a delta: any single `STATE` is
  enough to render
- Metadata only. Stored in the state hash as `content` (`000-architecture.md`
  §5.1) and written on create, rehydration, and `SELECT_CONTENT`
- **No playback URL.** In production that URL is signed per user and
  short-lived, so it never goes into shared state or a broadcast. Each viewer
  fetches its own from the party service, `GET /v1/content/{id}/playback`
  (`003-party-service.md` §9d), and refetches on reconnect

**ReactionId**
- Reactions travel as these string IDs, never as emoji characters. The same
  emoji can be encoded with or without an invisible variation selector, so
  raw characters from different devices may not compare equal and batch
  counts would split. The client maps each ID to its glyph:

| ID | Glyph |
|---|---|
| `heart` | ❤️ |
| `laugh` | 😂 |
| `wow` | 😮 |
| `sad` | 😢 |
| `angry` | 😡 |
| `fire` | 🔥 |
| `clap` | 👏 |
| `party` | 🎉 |

### 1.4 Error codes
`NOT_HOST`, `RATE_LIMITED`, `MUTED`, `INVALID_STATE`, `INVALID_COMMAND`,
`MESSAGE_TOO_LONG`, `PARTY_ENDED`, `UNAVAILABLE` (Redis unreachable; retry).

`ERROR.message` is always a short, user-facing sentence that the client can
display as is. It is never a raw internal error message, an internal code, or a
stack trace. Clients switch on `code`; `message` is only for display.

## 2. Connection lifecycle

1. Client connects: `wss://…/ws?ticket={ticket}`
2. Node `GETDEL wsticket:{ticket}` — single-use. Missing → close `4401`
3. Decode the JSON `{pid, userId, deviceId, displayName}`
4. Check the party and `party:{pid}:members[user_id]`:
   - party status `ENDED` → close `4403`, as for a missing party state.
     Nothing is written
   - absent → close `4403` (didn't go through join)
   - present with different `device_id` → close `4409` (hand-off not confirmed)
5. In one Lua script on party keys: set member status `CONNECTED`; write the
   profile's `displayName` (creating `{muted: false, ready: false}` if absent);
   delete `expected_reconnect:{user_id}` from state (hand-off complete);
   record the connect as a heartbeat in `party:{pid}:heartbeats` (§7.1).
   Then, outside the script, remove from `seat:reconnect` if present and
   `ZADD heartbeats` (`000-architecture.md` §6, "Lua and timer sets")
6. If `user_id == host_user_id` and `host_absent_since` set → run host-return (§7.3)
7. Subscribe node to channel `party:{pid}` if this is the node's first local
   member of that party
8. Send `SNAPSHOT`
9. Publish `PRESENCE JOINED`

Same `user_id` + same `device_id` already connected on this or another node
(second tab) → new connection replaces old silently; old receives
`FORCE_DISCONNECT { reason: HANDOFF }`.

## 3. Commands

### 3.1 Authorization
Every host-only message is checked against `host_user_id` **on every
message**. Never cached client-side, never inferred from UI. Rejection →
`ERROR NOT_HOST`, logged with user and party.

### 3.2 Rate limit
Host commands: 5/s per party. Excess → `ERROR RATE_LIMITED`.

### 3.3 Apply (Lua, atomic)

`apply_cmd.lua` on `party:{pid}:state`:

```
now = redis TIME (ms)
if status not in (PLAYING, PAUSED, READY, CONTENT_ENDED-for-SEEK): INVALID_STATE
current = derive(position_ms, anchor_at, status, now)
PAUSE: position_ms = current; status = PAUSED
PLAY:  position_ms = current; status = PLAYING
SEEK:  position_ms = clamp(arg, 0, duration_ms); status unchanged
       (SEEK from CONTENT_ENDED → status PAUSED)
anchor_at = now
seq = seq + 1
return full state
```

**`TIME` from Redis, not the node clock.** All nodes share one clock source
for anchors and deadlines.

Then: `PUBLISH party:{pid} STATE`, emit `playback_command { action, fromMs, toMs }`
to Kafka: `fromMs` is `current` above, `toMs` the new `position_ms`.

### 3.4 Content end detection
On every transition into `PLAYING`:
```
end_at = anchor_at + (duration_ms − position_ms)
ZADD content:ends end_at pid
```
On PAUSE/SEEK/END: `ZREM` or re-score. These run outside `apply_cmd.lua`:
`ZADD` before the script, `ZREM` after it (`000-architecture.md` §6). Sweeper (§8) transitions to
`CONTENT_ENDED` when `end_at` passes and status is still `PLAYING`.

The new anchor is only known inside the script, so before a `PLAY` the node
writes a projected end from the state it reads (`now + duration − derived
position`); after any command it writes the exact `end_at` if the result is
`PLAYING`, else removes the entry. `SELECT_CONTENT` (status `READY`) removes
it too. Entering `CONTENT_ENDED` sets `position_ms = duration_ms`,
`anchor_at = now`, `seq++`, publishes `STATE`, and first `ZADD`s
`idle:deadlines` at `now + 15 min`. Kafka `content_ended { contentId }`.

### 3.5 SELECT_CONTENT
1. Host check; status in `LOBBY | READY | CONTENT_ENDED`
2. Party service validates entitlement + `party_enabled` (internal call).
   Rejected → `ERROR INVALID_COMMAND`, with `message` mapped from the validate
   `reason` to a fixed user-facing string:

   | `reason` | `message` |
   |---|---|
   | `SUBSCRIPTION_REQUIRED` | A subscription is needed to choose a title. |
   | `CONTENT_NOT_FOUND` | That title isn't available. |
   | `CONTENT_NOT_VOD` | Live titles can't be watched in a party. |
   | `CONTENT_NOT_PARTY_ENABLED` | That title can't be watched in a party. |
   | `REGION_RESTRICTED` | That title isn't available in your region. |
   | `AGE_RESTRICTED` | That title is age-restricted. |
   | anything else | That title can't be played right now. |
3. Set `content_id`, `duration_ms`, `content` (metadata from the validate
   response), `position_ms = 0`, `status = READY`, `seq++`
4. Set `ready = false` on every member's profile (same script as step 3)
5. Publish `STATE` (carrying the new `content`), then one `PRESENCE UPDATED` per member
6. Kafka `content_selected { contentId }`

### 3.6 END_PARTY
Host check → end party with `reason = HOST_ENDED` (§9).

## 4. Fan-out

- Each node subscribes to `party:{pid}` for parties with ≥1 local member,
  unsubscribes when the last local member leaves
- On message: deliver to every local socket in that party
- Per-socket send queue, bounded (256). Overflow → close the slow socket
  with `4408`; the client reconnects and receives a snapshot. One slow
  client must never block the node's fan-out loop
- Every 10s, each party's state is republished (safety net for dropped
  messages). Elected by `SET party:{pid}:rebroadcast NX PX 10000`

### Channel envelope
Every payload published on `party:{pid}`, by any service, is:

```json
{ "target": { "userId": "u_ravi", "deviceId": "d-123" }, "message": { "type": "FORCE_DISCONNECT", "reason": "HANDOFF" } }
```

- `message` is a server → client message (§1.2), delivered unchanged
- `target` absent → deliver to every local socket in the party
- `target.userId` only → every local socket of that user
- `target.userId` + `target.deviceId` → only that device's socket

The party service publishes on this channel for hand-off and leave
(`003-party-service.md` §5.2, §9b).

## 5. Chat

Every chat `ERROR` carries `ref = clientMsgId`, so the client can mark that
pending message failed.

0. Party status `ENDED` → `ERROR PARTY_ENDED`, including during the 10s
   close window (§9)
1. Muted → `ERROR MUTED`
2. Rate limit: token bucket, 5 per 10s per user (`ratelimit:chat:{uid}`, a
   separate command: it is not a party key)
3. Length ≤ 200 **code points** after trimming; strip control characters
4. `SET chat:dedup:{pid}:{clientMsgId} 1 NX EX 300` — exists → drop silently
5. Stamp `msgId` (Snowflake), `serverTs`, `displayName` (from `profiles`)
6. `RPUSH party:{pid}:chat`, `LTRIM -1000 -1`
7. `PUBLISH`
8. Kafka: `chat_sent { pid, userId, ts }` — **metadata only, never text**

Steps 0 and 1 (re-checked), 4, 6 and 7 run in one Lua script. `{pid}` in the dedup
key is the literal party hash tag, so the script touches one slot, and the
list order is exactly the publish order. `clientMsgId` is 1–64 characters;
empty text after trimming → `ERROR INVALID_COMMAND`.

`msgId` must be unique across nodes, because clients merge chat on it. Each
node leases a Snowflake worker id at startup:
`SET snowflake:worker:{n} {nodeId} NX EX 60` for the first free `n` in
0–1023, renewed every 20s.

Ordering: all keys of one party share a slot, so one Redis node assigns order
and its pub/sub delivers FIFO to every subscriber. All clients see identical
order (AC-5).

### Load more
`GET /v1/parties/{id}/chat?before={msgId}&limit=50` — served by the realtime
service over HTTP, `LRANGE` backwards. Members only.

- Auth: the same JWT as the party service (HS256, shared secret), verified
  by realtime. Not a member (`party:{pid}:members`) → `403 NOT_PARTICIPANT`;
  no or bad token → `401 UNAUTHORIZED`. Errors use 003 §11's shape
- `200 { "messages": ChatMessage[] }`, oldest first: up to `limit` (1–50,
  default 50) messages immediately before `before` in list order. No
  `before` → the latest. A `before` no longer in the list (trimmed) → `[]`
- The web app reaches it same-origin: its proxy sends exactly this path to
  realtime, everything else under `/v1` to the party service

### Moderation (host)
`MUTE` and `KICK` are host-only (§3.1) and count toward the host command
limit (§3.2). The target must be a current member and not the host → else
`ERROR INVALID_COMMAND`.

**`MUTE { userId, muted }`** sets `muted` on the target's profile (absolute,
never a toggle, so a retry lands on the same state) and publishes
`PRESENCE UPDATED`. A muted user can still react (§1.1). `muted` survives
leave and rejoin (§1.3).

**`KICK { userId }`**, in one Lua script on party keys:
`SADD party:{pid}:kicked userId`, then `release_seat.lua`'s steps. Then, as
separate steps: `ZREM seat:reconnect`; publish `PRESENCE LEFT` and a
targeted `FORCE_DISCONNECT { KICKED }` (envelope §4); call the party
service's `POST /internal/parties/{id}/participants/{userId}/removed`
(`003-party-service.md` §6b). The kicked set makes removal stick: join and
reconnect refuse that user for the party's lifetime.

## 6. Reactions

- Not persisted
- Each node accumulates per party in a 400ms window: `{ReactionId → count}`
- At window close, publish one `REACTIONS` frame
- Allowed values: the 8 `ReactionId`s in §1.3. Anything else →
  `ERROR INVALID_COMMAND`
- Per-user limit: 10/s
- Each published window also goes to Kafka as `reactions { counts }`, with
  no user (`004-analytics.md` §3)
- Once the party is `ENDED`, `REACTION` → `ERROR PARTY_ENDED`

## 7. Presence and host absence

### 7.1 Liveness
- Client heartbeat every 5s
- **3 missed heartbeats (15s)** or socket close → disconnected
- Heartbeats update `watched_ms` accumulation in `party:{pid}:watched`
  (see `004-analytics.md` §4)
- Every 10th heartbeat per socket that reports `PLAYING` while the party is
  `PLAYING` emits `drift_sample { driftMs }`, `positionMs` minus the derived
  position at the node's server time
- A socket whose `STATUS` leaves `BUFFERING` emits `buffering { durationMs }`
  for that stall, measured on the node
- Once the party is `ENDED`, a heartbeat writes nothing

**Across nodes.** The two rules above run on the node holding the socket, so
they never fire if that node dies outright: its members would stay
`CONNECTED` with no socket anywhere. Every heartbeat (and every connect)
therefore also records its server time in Redis:

```
HSET party:{pid}:heartbeats user_id now          -- in the heartbeat / connect script
ZADD heartbeats now "{pid}:{user_id}"            -- after, outside Lua
```

The `liveness` sweeper (§8), on any node, treats a member as disconnected
when they are still `CONNECTED` or `BUFFERING` and their last beat is more
than 15s old. It then applies §7.2 as if the socket had dropped: the seat
hold for a participant, `RECONNECTING` with no seat timer for the host
(host absence is §7.3). The party hash is written before the global set, so
a sweeper that read an old score still sees the new beat in its re-check;
the sweeper removes a `heartbeats` entry only if its score is unchanged.

### 7.2 Participant disconnect
```
ZADD seat:reconnect (now + 60000) "{pid}:{user_id}"     -- before, outside Lua
members[user_id].status = RECONNECTING
PUBLISH PRESENCE UPDATED   -- participant.presence = RECONNECTING
```
Reconnect within 60s → removed from the set, seat kept. Expiry → seat
released, `PRESENCE LEFT`.

Explicit `LEAVE` → release immediately via `release_seat.lua`, the same
script the REST leave endpoint uses (`003-party-service.md` §9b). Host
sending `LEAVE` → `ERROR INVALID_COMMAND`.

### 7.3 Host disconnect
Unless the disconnect is a confirmed hand-off (`expected_reconnect:{user_id}`
in state holds a deadline that has not passed; set by the join path):

```
ZADD grace:deadlines (now + 60000) pid                  -- before, outside Lua: earliest possible
host_absent_since = now
position_at_host_disconnect = derive(state, now)
grace_deadline = now + (flap cap ? 60000 : 300000)
seq++ ; PUBLISH STATE ; PUBLISH HOST_ABSENT { graceDeadline, positionAtHostDisconnect }
ZADD grace:deadlines grace_deadline pid                 -- after: the exact deadline
```

The script runs after the host's member status is `RECONNECTING` and skips
if the host is already back, an absence is already running, or the party
has ended. The same applies when the liveness sweeper (§7.1) finds the host
stale: a host whose node died gets grace like a drop. `STATE` goes first
because the state changed (`seq`, the absence fields); `HOST_ABSENT` is the
explicit event.

**Playback continues.** Commands are impossible (no host connected).
Clients render the countdown locally from `graceDeadline`.

**Host return** (connect with `user_id == host_user_id`):
```
clear host_absent_since, grace_deadline
seq++ ; PUBLISH STATE ; PUBLISH HOST_RETURNED
ZREM grace:deadlines pid                                -- after, outside Lua
```
`position_at_host_disconnect` is retained and included in the host's
snapshot so the UI can offer "jump back to where you left off". A heartbeat
that restores a host wrongly left `RECONNECTING` (§7.1) also runs host
return. If a new absence began between the script and the `ZREM`, the node
re-adds that absence's deadline.

**Flap cap:** more than 3 host-absent episodes within 10 minutes → that
absence's grace is 60s instead of 300s. The 4th absence starting within
10 minutes is the first to get 60s. Episode start times are kept in the
state hash as `host_absences` (`000-architecture.md` §5.1), trimmed to the
window each time an absence starts. It is shared Redis state, so a
reconnect through another node can't reset the penalty.

**Clocks.** `host_absent_since`, `grace_deadline`,
`position_at_host_disconnect` and the content and idle re-checks (§8) use
the node's Redis-synced clock passed into the script, as seat and heartbeat
deadlines do. Anchors written by `apply_cmd.lua` still use Redis `TIME`.

## 8. Sweepers

One goroutine per sweeper, every 5s, on all nodes, each run guarded by
`SET sweeper:{name}:lock NX PX 4000`.

| Sweeper | Reads | Action per overdue item |
|---|---|---|
| `grace` | `grace:deadlines` | Lua: **re-check `host_absent_since` still set** and `grace_deadline` passed, then end party `HOST_TIMEOUT`. Absent but not yet due (a later episode, or the early pre-write) → re-score to `grace_deadline` |
| `seats` | `seat:reconnect` | Lua: re-check status still `RECONNECTING`, then release seat |
| `content` | `content:ends` | Lua: re-check status `PLAYING` and derived position ≥ duration, then `CONTENT_ENDED` (§3.4). Still playing, not at the end → re-score to the projected end |
| `idle` | `idle:deadlines` | Lua: nobody in the room (every member `JOINING` or none) → end `ABANDONED` if nobody ever entered (`party:{pid}:heartbeats` empty), else `IDLE`. Otherwise, in `CONTENT_ENDED` with no activity for 15 min → `IDLE`; activity is the later of the title ending (`anchor_at`) and the latest chat message's `serverTs`, else re-score to that + 15 min. Anything else → remove |
| `liveness` | `heartbeats` (score ≤ now − 15000) | Lua: **re-check status still `CONNECTED`/`BUFFERING` and `party:{pid}:heartbeats` still stale**, then `RECONNECTING`; `ZADD seat:reconnect` before it unless host (§7.1). Removes the entry only if its score is unchanged |

Re-checks inside the Lua script resolve the host-returns-at-4:59 race: both
operations serialize on the same slot. The sweeper's Lua touches only party
keys. Afterwards, as a separate command, it re-scores the timer entry if the
script reports a later deadline, else removes it only if its score is
unchanged since the sweeper read it (`000-architecture.md` §6).

The empty-party entry on `idle:deadlines` is written by the party service
at create (`003-party-service.md` §3 step 9). The host's seat is never
released, so once the host has entered, the room is never empty and host
grace ends an abandoned party instead.

Sweeper lag (`now − oldest overdue score`) is exported as a metric; alert at
10s.

## 9. Ending a party

Lua `end_party.lua`: status → `ENDED`, `end_reason` set, `seq++` (party keys
only). One script for every end; its mode is `HOST_ENDED` (host check),
`HOST_TIMEOUT` or `IDLE`, and the sweeper modes do their §8 re-checks
inside it. The `IDLE` mode, run by the idle sweeper (§8), sets `end_reason`
to `ABANDONED` if nobody ever entered the party, else `IDLE`. Then `ZREM` the party from all timer sets, as separate commands,
and:
1. `PUBLISH STATE`, then `PARTY_ENDED { reason }`
2. Keep sockets open 10s (feedback may be submitted), then close `1000`.
   Each node closes its own sockets 10s after delivering `PARTY_ENDED`;
   these closes start no seat hold or host grace
3. Call party service `POST /internal/parties/{id}/finalize` with per-user
   `watched_ms` and `peakParticipants` from the state's `peak_participants`
4. No `party_ended` from realtime: finalize emits it, exactly once, with
   `durationMs` from the party's Postgres `created_at`, which realtime
   doesn't have (`003-party-service.md` §6a). Realtime passes the end reason
   through to finalize
5. Leave Redis keys to TTL (shortened to 1h: state, members, profiles,
   watched, heartbeats, chat, kicked). Nothing extends these TTLs: once
   `ENDED`, connect, chat and reactions are refused and heartbeats write
   nothing (§2, §5, §6, §7.1)

Reasons: `HOST_ENDED` (host), `HOST_TIMEOUT` (grace sweeper), `IDLE` and
`ABANDONED` (idle sweeper).

## 10. Hand-off

Join path (party service) sets `members[user_id] = new_device|HANDOFF_PENDING|label`
and `expected_reconnect:{user_id} = now + 60000` (a deadline), then publishes
a targeted `FORCE_DISCONNECT { HANDOFF }` for the old device. The old socket
closes without triggering host-absence or seat-hold. The new device connects
with its ticket, and the node deletes `expected_reconnect:{user_id}`. An
expired deadline counts as absent, so a later genuine disconnect still gets
the seat hold or host grace.

## 11. Operations

### Graceful drain (SIGTERM)
1. Fail `/readyz` → ALB stops routing new connections
2. Send each local socket `RECONNECT_HINT { afterMs: rand(0, 30000) }`
3. Wait up to 35s, then close remaining with `1012`
4. Release sweeper locks; exit

Disconnects caused by drain must **not** start host grace or seat hold:
the node marks them `drain` before closing. At step 2 the node also records
each drained member's heartbeat at `now + 35000` (both `heartbeats` keys,
§7.1), so the liveness sweeper leaves them alone through the drain window
but still catches a member who never reconnects anywhere.

### Redis unavailable
Commands and chat → `ERROR UNAVAILABLE`. Existing sockets stay open.
Clients keep playing on their last anchor.

### Endpoints
`/healthz` (process alive), `/readyz` (Redis reachable, not draining),
`/metrics` (Prometheus).

### Metrics
Connections, messages in/out by type, fan-out latency, send-queue
overflows, sweeper lag, reported drift p50/p99 (from heartbeats).

## 12. Test plan

### Integration (Testcontainers Redis)
| Test | Asserts |
|---|---|
| ticket single-use | second connect with same ticket → 4401 |
| non-host CMD | rejected with `NOT_HOST`, state unchanged (AC-6) |
| command fan-out across nodes | two node instances; command on A reaches client on B |
| seq monotonic | 50 concurrent commands → strictly increasing seq, no gaps lost |
| chat order | 3 clients across 2 nodes see identical order (AC-5) |
| chat dedup | same `clientMsgId` twice → one message |
| grace expiry | host disconnect → `HOST_ABSENT` → 300s (fake time) → `PARTY_ENDED HOST_TIMEOUT` |
| grace race | host reconnect at deadline − 1ms with sweeper running → party survives |
| flap cap | 4th host absence within 10 min → 60s grace; back to 300s once the window passes |
| playback during grace | `HOST_ABSENT` leaves status and anchor unchanged (AC-8) |
| idle | 15 min in `CONTENT_ENDED` after the last chat → `IDLE`; never-entered party → `ABANDONED`; emptied party → `IDLE` |
| double sweeper | two sweepers, one party → ended exactly once |
| seat hold | participant drop, reconnect at 59s → same seat; at 61s → seat released |
| content end | play to duration → `CONTENT_ENDED`, chat still accepted (AC-14) |
| hand-off | second device confirmed → old gets `FORCE_DISCONNECT`, member count unchanged (AC-13) |
| node restart | kill node; clients reconnect elsewhere; state intact (AC-15) |
| slow consumer | blocked socket → closed 4408, others unaffected |

### E2E (Playwright, `tests/e2e/`)
| Test | Asserts |
|---|---|
| AC-1 sync | 5 contexts, 10 min with 3 pauses + 2 seeks, sampled spread ≤500ms (measurement below) |
| AC-2 late join | 5th context joins at 15:00; within 500ms |
| AC-3 buffering | throttle one context to stall 20s; resumes at party position |
| AC-4 chat latency | send → visible in all contexts, p95 ≤500ms |
| AC-7/AC-8 host absence | close host; countdown shown; video keeps advancing; reopen → controls back |

**How AC-1 is measured.** Every 250ms the test reads each context's player
position, with the time it read it, and carries every reading to one
instant. At that instant it computes:
- **Spread:** the largest position minus the smallest.
- **Each engine's drift:** its position minus the party's derived position
  at the same instant (`001-sync-engine.md` §5: `positionMs`, plus time
  since `anchorAt` while playing). The party state is the latest `STATE`
  (highest `seq`) received by any context, captured from the contexts'
  WebSockets.

The test's clock stands in for the server clock. That is exact in CI, where
the services and Chrome share one machine's clock. On Docker Desktop for Mac
the services run in a VM whose clock is synced to the host. The engines' own
clock-sync offsets measure 0–3ms there, which is the error this carries.
Each engine's own `driftMs` (`001` §13) is recorded as a cross-check only,
so any larger skew shows; nothing is asserted on it. Each engine's
clock-sync offset (`001` §4) is recorded on every sample. If any exceeds
50ms, the test's clock no longer stands in for the server's, and the run
stops as "measurement invalid" instead of passing or failing.

Outside command windows, the spread is at most 500ms, and every engine in
steady state follows `001` §9 rule 3. A steady-state **excursion** runs from
the moment an engine's |drift| crosses above 150ms to the moment it crosses
back below. Each crossing time is interpolated linearly between the two
samples either side of it, and is not rounded to a sample boundary. For
readings `d₁` at `t₁` and `d₂` at `t₂` on either side of 150ms, the crossing
is at `t₁ + (t₂ − t₁)·(d₁ − 150)/(d₁ − d₂)`. `d₁` and `d₂` are |drift|
values, not signed drift, for both the start and the end of an excursion.
The excursion's duration is checked against `1000 + 20·e` ms, with no
widening in the test, where `e` is the largest excess over 150ms sampled
during the excursion. If the next command starts while an excursion is
still open, the excursion is judged at that moment: it fails if its bound
has already passed, and otherwise rule 2 takes over.

Command windows:
- **Pause and play:** until every context has applied it, at most 5s.
- **Seek:** until it has settled (`001` §9 rule 1), at most 10s.

Throughout every window, every engine's |drift| stays within 2000ms
(rule 2). This holds for pause windows too: the test derives each engine's
drift itself, and a paused party's derived position is `positionMs`. A
window that doesn't close in time fails the test.
