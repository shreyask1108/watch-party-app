# Watch Party — Low-level design

A summary of the approved technical specs: [flows](#1-flows),
[sync model](#2-sync-model), [data model](#3-data-model),
[API surface](#4-api-surface) and [analytics](#5-analytics), each linking to
the spec section with the detail. The specs are the source of truth; if
this document disagrees with one, the spec wins. Components and key
decisions: [hld.md](hld.md).

---

## 1. Flows

`Realtime` is the node holding that client's socket; Redis pub/sub carries
each publish to every node with members. Arrows to Kafka are fire-and-forget.

### 1.1 Create party

Spec: [003 §3](../specs/technical/003-party-service.md#3-create-party).

```mermaid
sequenceDiagram
  participant W as Web (host)
  participant P as Party service
  participant M as Mock adapters
  participant PG as Postgres
  participant R as Redis
  participant K as Kafka
  W->>P: POST /v1/parties, Idempotency-Key, contentId?, capacity, title
  P->>R: verify JWT, refuse ADMIN, claim idem:{key} (in-flight, 30s)
  P->>M: isSubscriber(user)
  alt not a subscriber
    P--)K: create_party_blocked
    P-->>W: 403 SUBSCRIPTION_REQUIRED, client shows the upsell
  else subscriber
    P->>P: host limits (3 open, 10 a day), capacity 2..100
    P->>M: catalog: VOD, party-enabled, region, age (if contentId)
    P->>PG: INSERT parties (transaction)
    P->>R: ZADD idle:deadlines NX, now + 10 min
    P->>R: seed state (LOBBY, or READY with a title), invite, idem response
    P--)K: party_created
    P-->>W: 201 partyId, inviteUrl, status
  end
```

Postgres is written before Redis: if seeding fails, the first join rebuilds
the state ([003 §5.1](../specs/technical/003-party-service.md#51-rehydration)).
A party nobody enters within 10 minutes ends `ABANDONED`.

### 1.2 Join party

Spec: [003 §4–§5](../specs/technical/003-party-service.md#5-join),
[002 §2](../specs/technical/002-realtime-service.md#2-connection-lifecycle).

```mermaid
sequenceDiagram
  participant W as Web (invitee)
  participant P as Party service
  participant R as Redis
  participant RT as Realtime
  participant K as Kafka
  W->>P: GET /v1/invites/{token}, no login
  P--)K: invite_opened, no user
  P-->>W: preview, then the user logs in or registers
  W->>P: POST /v1/parties/{id}/join with inviteToken, deviceId
  P->>P: refuse ADMIN, resolve invite, refuse ENDED (410), region and age
  opt first join by a non-subscriber while the holdout runs
    P--)K: experiment_exposure (arm)
    P-->>W: HOLDOUT arm only: 403 HOLDOUT with a plain content link
  end
  P->>R: claim_seat.lua (PARTY_FULL, DEVICE_CONFLICT, KICKED stop here)
  P->>P: insert or reopen the participants row (Postgres)
  P->>R: SET wsticket (60s)
  P--)K: participant_joined
  P-->>W: 200 wsUrl, ticket, title, inviteUrl
  W->>RT: WSS /ws?ticket=…
  RT->>R: GETDEL ticket, check seat and device, mark CONNECTED
  RT-->>W: SNAPSHOT: state, participants, last 50 chat, serverTime
  RT->>R: PUBLISH PRESENCE JOINED
  W->>RT: 5 × PING, keep the lowest-RTT clock offset
  W->>P: GET /v1/content/{id}/playback
  W->>RT: STATUS READY, after two-phase acquisition (section 2)
```

The seat claim is one Lua script keyed on `user_id`, so the last seat goes
to exactly one caller ([003 §5.2](../specs/technical/003-party-service.md#52-claim_seatlua)).
Until the socket connects the member is `JOINING`: counted, not shown.

### 1.3 Sync on play, pause and seek

Spec: [002 §3](../specs/technical/002-realtime-service.md#3-commands),
[001 §6](../specs/technical/001-sync-engine.md#6-applying-server-state),
[001 §11](../specs/technical/001-sync-engine.md#11-host-optimistic-ui).

```mermaid
sequenceDiagram
  participant H as Web (host)
  participant RT as Realtime (host's node)
  participant R as Redis
  participant RT2 as Realtime (other node)
  participant V as Web (viewer)
  participant K as Kafka
  H->>H: apply to own player now, command pending
  H->>RT: CMD PLAY, PAUSE or SEEK, with clientSeq
  RT->>RT: host check on every message, 5 per second limit
  RT->>R: apply_cmd.lua: derive position, new anchor at Redis TIME, seq + 1
  RT->>R: content:ends set to the exact end if PLAYING, else removed
  RT->>R: PUBLISH STATE
  R-->>RT2: STATE (and back to RT)
  RT-->>H: STATE, newer seq clears the pending command
  RT2-->>V: STATE, dropped unless seq is newer, else applied
  RT--)K: playback_command (fromMs, toMs)
```

A refusal (`ERROR`, `ref = clientSeq`) or 3s of silence reverts the host.
`STATE` is always full and republished every 10s, so a lost one is
corrected by the next ([002 §4](../specs/technical/002-realtime-service.md#4-fan-out)).

### 1.4 Host drop and grace

Spec: [002 §7.3](../specs/technical/002-realtime-service.md#73-host-disconnect),
[002 §8](../specs/technical/002-realtime-service.md#8-sweepers),
[product FR-7](../specs/product/001-watch-party.md#fr-7-host-disconnection).

```mermaid
sequenceDiagram
  participant H as Web (host)
  participant RT as Realtime
  participant R as Redis
  participant S as Grace sweeper (any node)
  participant V as Web (viewers)
  participant P as Party service
  H--xRT: socket drops, or no heartbeat for 15s
  RT->>R: host RECONNECTING, ZADD grace:deadlines (earliest possible)
  RT->>R: absence script: absent since, position at drop, grace deadline, seq + 1
  RT->>R: ZADD grace:deadlines exact, PUBLISH STATE then HOST_ABSENT
  R-->>V: HOST_ABSENT with graceDeadline
  Note over V: playback continues, countdown shown, no one can command
  alt host returns before the deadline
    H->>RT: WSS connect with a reconnect ticket (section 1.5)
    RT->>R: clear absence fields, seq + 1, PUBLISH STATE then HOST_RETURNED
    RT->>R: ZREM grace:deadlines
    RT-->>H: SNAPSHOT with positionAtHostDisconnect (jump-back offer)
  else deadline passes
    S->>R: end_party.lua re-checks absence and deadline, ends HOST_TIMEOUT
    S->>R: ZREM timers, PUBLISH STATE then PARTY_ENDED
    S->>P: POST /internal/parties/{id}/finalize
  end
```

Grace is 5 minutes, or 60s from the 4th absence within 10 minutes (the flap
cap, kept in the state hash so no node can reset it). The sweeper re-checks
inside Lua on the party's slot, so a host returning at 4:59 and the sweeper
serialize and only one wins.

### 1.5 Reconnect without the invite

Spec: [003 §5.3](../specs/technical/003-party-service.md#53-reconnect),
[005 §8a](../specs/technical/005-ui.md#8a-reconnect-without-the-invite),
[002 §7.2](../specs/technical/002-realtime-service.md#72-participant-disconnect).

```mermaid
sequenceDiagram
  participant W as Web (member)
  participant P as Party service
  participant R as Redis
  participant RT as Realtime
  Note over W,R: refresh, drop, close 4403 or drain. A dropped seat is held 60s
  W->>P: POST /v1/parties/{id}/reconnect with deviceId, forceHandoff
  P->>R: refuse ENDED (410), claim_seat.lua in reconnect mode
  alt no seat: left, removed, or hold expired
    P-->>W: 403 NOT_PARTICIPANT or KICKED, use the invite link again
  else seat on another device, no forceHandoff
    P-->>W: 409 DEVICE_CONFLICT with deviceLabel, user confirms and retries
  else same device, or seat RECONNECTING
    P->>R: SET wsticket (60s)
    P-->>W: 200 ticket, title, current inviteUrl
    W->>RT: WSS connect
    RT->>R: CONNECTED, ZREM seat:reconnect
    RT-->>W: SNAPSHOT, then the client re-syncs its clock and playback URL
  end
```

Reconnect never adds a seat and emits no event. With `forceHandoff` the
seat moves and the old device gets `FORCE_DISCONNECT HANDOFF`, count
unchanged ([002 §10](../specs/technical/002-realtime-service.md#10-hand-off)).

### 1.6 End party

Spec: [002 §9](../specs/technical/002-realtime-service.md#9-ending-a-party),
[003 §6a](../specs/technical/003-party-service.md#6a-finalize-internal).

```mermaid
sequenceDiagram
  participant H as Web (host)
  participant RT as Realtime
  participant R as Redis
  participant V as Web (everyone)
  participant P as Party service
  participant PG as Postgres
  participant K as Kafka
  H->>RT: END_PARTY
  RT->>R: end_party.lua: host check, ENDED, end_reason HOST_ENDED, seq + 1
  RT->>R: ZREM every timer set, PUBLISH STATE then PARTY_ENDED
  R-->>V: PARTY_ENDED with reason
  Note over V: back home with an end-reason toast, sockets closed after 10s
  RT->>P: POST /internal/parties/{id}/finalize: reason, peak, watchedMs per user
  P->>PG: one transaction: ENDED, ended_at, end_reason, watched_ms, left_at
  P--)K: after commit: party_ended, one watch_time per participant
  Note over R: keys left to expire, TTL cut to 1h
```

Every end runs this path; only the trigger differs: host (`HOST_ENDED`),
grace sweeper (`HOST_TIMEOUT`), idle sweeper (`IDLE`, `ABANDONED`).
Finalize is idempotent and emits only on the call that ends the party.
Content finishing is not an end: `CONTENT_ENDED` keeps chat live until the
host acts or 15 idle minutes pass
([002 §3.4](../specs/technical/002-realtime-service.md#34-content-end-detection)).

## 2. Sync model

Spec: [001](../specs/technical/001-sync-engine.md).

**Position is derived, never counted.** The state holds an anchor:
`position_ms` was true at server time `anchor_at`, stamped with Redis
`TIME` so every node shares one clock
([000 §5.2](../specs/technical/000-architecture.md#52-position-is-an-anchor-never-a-counter)):

```
position = status == PLAYING ? position_ms + (serverNow − anchor_at) : position_ms
```

**Clock sync** ([001 §4](../specs/technical/001-sync-engine.md#4-clock-synchronization)).
`PING t1` → `PONG {t1, serverTime}`, `offset = serverTime − (t1 + rtt/2)`.
Five samples at join, keeping the lowest RTT (never an average); one more
every 30s and on reconnect, kept only if its RTT is within 1.5× the best.

**Applying state** ([001 §6](../specs/technical/001-sync-engine.md#6-applying-server-state)).
A `seq` not newer than the local one is dropped, so duplicates and reorders
are harmless. Paused → pause, seek if over 150ms off. Playing → seek only if
2000ms or more off, then play. New content → load and acquire.

**Correction loop**, every 1000ms while playing and not stalled, with
`drift = player − derived`; the target is ≤500ms between any two players
([001 §7](../specs/technical/001-sync-engine.md#7-correction-loop)):

| \|drift\| | Action | Why |
|---|---|---|
| under 150ms | rate 1.0 | Dead zone: constant correcting causes hunting |
| 150ms to under 2000ms | rate 0.95 if ahead, 1.05 if behind | Imperceptible; closes 500ms in about 10s |
| 2000ms or more | seek to the derived position, rate 1.0 | Below this a seek's stutter is worse than the drift |

| Situation | Behaviour | Spec |
|---|---|---|
| Join or new title | Seek paused to derived + 1500ms, buffer 3000ms, send `STATUS READY`; wait for the party to reach that point, recompute, seek, play. A paused party lands paused on `position_ms` | [001 §8](../specs/technical/001-sync-engine.md#8-join-acquisition-two-phase) |
| Participant stalls | `STATUS BUFFERING` is informational; the party never pauses. On recovery the player jumps to the derived position, forfeiting what it missed | [001 §9](../specs/technical/001-sync-engine.md#9-buffering-recovery) |
| Repeated stalls | Never resume with under 3000ms buffered; 3 stalls in 60s cap quality at 480p for 120s; after 30s of failed recovery show "connection struggling", chat stays live | [001 §10](../specs/technical/001-sync-engine.md#10-death-spiral-protection) |
| Host command | Applied to the host's player at once, correction paused while pending, reverted on rejection or after 3s | [001 §11](../specs/technical/001-sync-engine.md#11-host-optimistic-ui) |
| After a command | A seek settles within 10s, a pause or play within 5s; until then every player stays within 2000ms | [001 §9](../specs/technical/001-sync-engine.md#settling-after-a-command) |

Participants are capped at 720p; the host is not
([001 §10](../specs/technical/001-sync-engine.md#rendition-cap)).

## 3. Data model

### Redis

Spec: [000 §5–§6](../specs/technical/000-architecture.md#6-redis-key-layout).
Per-party keys use `{pid}` as a literal hash tag, so a party's keys share
one slot and multi-key Lua works. TTL 6h, cut to 1h when the party ends.

| Key | Holds |
|---|---|
| `party:{pid}:state` | Status, content, the anchor (`position_ms`, `anchor_at`), `seq`, host, capacity, host-absence fields, end reason, peak participants, hand-off deadlines ([000 §5.1](../specs/technical/000-architecture.md#51-authoritative-playback-state)) |
| `party:{pid}:members` | `user_id` → device, member status, device label. Its length is the seat count |
| `party:{pid}:profiles` | `user_id` → display name, muted, ready. Survives leave, so a mute survives rejoin |
| `party:{pid}:chat` | The last 1000 messages |
| `party:{pid}:kicked` | Users the host removed; join and reconnect refuse them |
| `party:{pid}:watched`, `:heartbeats` | Per-user watched ms; per-user last heartbeat on any node |
| `party:{pid}` (channel) | Pub/sub fan-out; a payload may target one user or device ([002 §4](../specs/technical/002-realtime-service.md#channel-envelope)) |

Timer sets are global sorted sets, each read by a sweeper that runs every
5s on every node under a lock
([002 §8](../specs/technical/002-realtime-service.md#8-sweepers)):

| Set | Scored by | Sweeper action |
|---|---|---|
| `grace:deadlines` | Host grace deadline | End the party `HOST_TIMEOUT` |
| `seat:reconnect` | Seat-hold deadline (60s) | Release the seat |
| `heartbeats` | Last heartbeat | Mark a member silent for 15s `RECONNECTING` |
| `content:ends` | Projected content end | Move the party to `CONTENT_ENDED` |
| `idle:deadlines` | Idle-close deadline | End the party `IDLE` or `ABANDONED` |

Timer sets sit on their own slot, so no script touches them with party keys:
`ZADD` before the script, `ZREM` after, and each sweeper re-checks party
state in its own script, so a stale timer is harmless. Other keys:
`invite:{token}` (party lifetime), `wsticket:{ticket}` (60s, single use),
`idem:{key}`, rate limits, chat dedup, the rehydration guard, Snowflake
worker leases, the rebroadcast election and sweeper locks.

Party states ([000 §5.3](../specs/technical/000-architecture.md#53-party-state-machine)):
`LOBBY → READY → PLAYING ⇄ PAUSED`; `PLAYING → CONTENT_ENDED` at the end,
then `SELECT_CONTENT` → `READY` or `SEEK` → `PAUSED`. Any state →
`ENDED` (terminal) on `END_PARTY`, grace expiry or idle.

### Postgres

Spec: [003 §8–§8a](../specs/technical/003-party-service.md#8-postgres-schema),
[004 §7.1](../specs/technical/004-analytics.md#71-schema).

| Schema | Table | One row per | Holds |
|---|---|---|---|
| party (`public`) | `parties` | Party | Host, title, content, capacity 2–100, status, invite token, end time and reason, peak participants |
| | `participants` | Party, user | Joined and left times, `watched_ms` from finalize, `was_subscriber` |
| | `feedback` | Party, user | Rating 1–5, optional comment; upserted |
| `identity_mock` | `users`, `subscriptions` | Account | Mock identity only; the one place email lives |
| `analytics` | `events` | Event | Immutable raw log, monthly partitions, 13 months |
| | `party_summary`, `participation` | Party; party, user | Derived per-party and per-person facts |
| | `exposures`, `subscriptions`, `conversions` | User; user, window | Holdout arm, first subscription, attribution output |
| | `funnel_daily`, `funnel_members` | Day, funnel, stage | Funnel counts; members table never served |
| | `feedback` | Party, author key | No `user_id`: the author is a keyed hash, never served |
| | `admin_audit` | Admin request | Every metrics request |

Party tables hold no email, phone or name. Party and analytics connect as
separate least-privilege roles; the party role has no grants on `analytics`.

## 4. API surface

Full tables: [003 §2](../specs/technical/003-party-service.md#2-endpoints),
errors in [003 §11](../specs/technical/003-party-service.md#11-errors),
admin in [004 §8](../specs/technical/004-analytics.md#8-admin-metrics-api).
All authenticated calls carry the same HS256 JWT. `ADMIN` tokens are
refused on create, join, reconnect, the mock subscription and CTA events.

| Role | Method and path | Purpose |
|---|---|---|
| Anyone | `POST /v1/auth/register`, `POST /v1/auth/login` | Mock sign-up and login; returns the JWT |
| Anyone | `GET /v1/invites/{token}` | Party preview before the login wall; 30/min per IP |
| Host | `POST /v1/parties` | Create; subscribers only, `Idempotency-Key` required |
| Host | `GET /v1/catalog` | Titles the caller may pick, for the lobby |
| Host | `POST /v1/parties/{id}/invite/rotate` | Revoke and regenerate the invite link |
| Host | `GET /v1/me/parties` | Own open and recently ended parties; also ratings due for any member |
| Participant | `GET /v1/me` | User id, display name, subscriber flag, role |
| Participant | `POST /v1/parties/{id}/join` | First join with the invite: seat and WebSocket ticket |
| Participant | `POST /v1/parties/{id}/reconnect` | Members only: a fresh ticket, no invite |
| Participant | `DELETE /v1/parties/{id}/participants/me` | Leave and free the seat; not the host |
| Participant | `GET /v1/content/{id}/playback` | The caller's own playback URL |
| Participant | `GET /v1/parties/{id}/chat` | Older chat, served by realtime |
| Participant | `POST /v1/parties/{id}/feedback` | Rating and comment |
| Participant | `POST /v1/events/cta`, `POST /v1/me/subscription` | Report a subscribe prompt shown or clicked; mock only: subscribe |
| Admin | `GET /v1/admin/metrics/` + `overview`, `timeseries`, `funnel`, `conversion`, `feedback` | Headline aggregates, trends, both funnels, lift against the holdout, comments without authors |
| Internal | `POST /internal/content/validate`, `…/finalize`, `…/participants/{userId}/removed` | Realtime → party: title check, party end, kick |

"Participant" means any signed-in `USER`; the host is a member of their own
party too. WebSocket messages
([002 §1](../specs/technical/002-realtime-service.md#1-protocol)): host
only, checked on every message: `CMD`, `SELECT_CONTENT`, `END_PARTY`,
`MUTE`, `KICK`. Any member: `PING`, `HEARTBEAT`, `STATUS`, `CHAT`,
`REACTION`, `LEAVE`. `packages/protocol/` is the source of truth for both.

## 5. Analytics

Spec: [004](../specs/technical/004-analytics.md).

```mermaid
flowchart LR
  party["Party service"] & rt["Realtime"] & sub["Subscription service<br/>(mock here)"] --> kafka[["Kafka topics"]]
  kafka --> consumer["Consumer<br/>dedupe on event_id"]
  consumer --> raw[("analytics.events")]
  consumer --> agg[("Aggregates")]
  agg --> attr["Attribution job<br/>every 5 min"] --> conv[("conversions")]
  agg & conv --> api["Admin API<br/>ADMIN only, audited"]
  api --> dash["Admin dashboard"]
```

**Producing** ([004 §1–§3](../specs/technical/004-analytics.md#3-events)).
Party service: creation, invite opens, exposures, joins, leaves, finalize,
feedback, CTA. Realtime: content, commands, chat metadata, reactions,
buffering, drift. Fire-and-forget; each event has a UUID `event_id`, a
server `ts` and a pseudonymous `user_id`, never chat text. CTA events are
client reports, never conversions. Watch time accumulates from heartbeats
and finalize emits it per participant, so abrupt exits count
([§4](../specs/technical/004-analytics.md#4-watch-duration)).

**Consuming** ([004 §7.2](../specs/technical/004-analytics.md#72-writing)).
The raw insert and the aggregate updates share one transaction, and only a
new `event_id` updates aggregates. The Kafka offset is committed after the
database, so replay is safe. Rules compare `ts`, never arrival order, and
every derived table can be rebuilt by replaying `events`.

**Attribution** ([004 §5](../specs/technical/004-analytics.md#5-conversion-attribution)).
Every non-subscriber join is a touchpoint, all kept. Every 5 minutes the
job re-scans 31 days and finds each first subscription's last touch within
24h, 7d (headline) and 30d. For causation, 10% of eligible non-subscribers
get a plain content link instead of the party until 2027-03-05, with
exposure recorded for both arms. Conversion is lift over the holdout, never
a raw rate, flagged when an arm has under 100 users.

**Serving** ([004 §8](../specs/technical/004-analytics.md#8-admin-metrics-api)).
`ADMIN` is checked before any query; every passing request is audited or
refused. Responses are aggregates only, with no field for a user id, email,
display name or chat text; 60 requests a minute per admin per node, ranges
up to 90 days. Engineering SLIs (drift p99 and others) live in Prometheus
([004 §9](../specs/technical/004-analytics.md#9-metrics)). In production
only the consumer side changes, to Flink and a data lake
([004 §6](../specs/technical/004-analytics.md#6-pipeline)).
