# 000 — Architecture

**Status:** Approved
**Implements:** `specs/product/001-watch-party.md`
**Created:** 2026-12-05

This is the high-level design. Component-level detail lives in:

| Spec | Covers |
|---|---|
| `001-sync-engine.md` | Anchor model, clock sync, drift correction (client) |
| `002-realtime-service.md` | WebSocket protocol, fan-out, chat, reactions, grace sweeper |
| `003-party-service.md` | REST API, Postgres schema, capacity, invites |
| `004-analytics.md` | Event schema, pipeline, attribution |

---

## 1. Constraints

| Constraint | Value |
|---|---|
| Peak concurrent participants | 100,000 |
| Max participants per party | 100 |
| Expected avg party size | ~10 → ~10,000 concurrent parties |
| Sync tolerance | ≤500ms between any two participants |
| Chat delivery | ≤500ms p95 |
| Region | Single region (India), multi-AZ |
| Content | VOD only; live designed-for, not built |

## 2. Core principle

**Video never passes through our services.** Players fetch media directly from
the CDN. Watch Party moves only small control, chat, and presence messages.
Our entire relationship with video is a `content_id` and an integer position.

## 3. Components

```
 Clients (web)  ──HTTPS──►  CDN (HLS media, owned upstream)
      │
      │ HTTPS (REST)          WSS
      ▼                        ▼
 ┌─────────────┐        ┌──────────────────┐
 │ Party svc   │        │ Realtime svc     │  × N nodes
 │ (Java)      │        │ (Go)             │
 └──┬───────┬──┘        └──┬─────────┬─────┘
    │       │              │         │
    ▼       ▼              ▼         ▼
 Postgres  Redis ◄─────────┘       Kafka ──► Analytics svc (Go) ◄── admin API
           (state + pub/sub)
```

| Component | Responsibility | State |
|---|---|---|
| **Party service** | Create, join, invite, feedback, entitlement checks | Stateless |
| **Realtime service** | WebSocket connections, commands, chat, fan-out, grace sweeper | Connections only — **no party state held in memory** |
| **Redis** | Authoritative live party state, members, chat window, pub/sub, timers | Ephemeral, TTL-bound |
| **Postgres** | Party metadata, participants, feedback | Durable |
| **Kafka** | Analytics events | Durable, replayable |
| **Analytics service** | Consumes events, builds aggregates, serves the **admin-only** metrics API | Own `analytics` schema |
| **Web client** | UI, player, sync engine | — |

### Why two services, not one
Party service is stateless CRUD; realtime service is stateful and
connection-bound. They scale on different signals (requests/s vs
connections/node) and fail differently. Coupling them means a chatty
WebSocket workload and a CRUD workload share one scaling policy that fits
neither.

### Why no party state on realtime nodes
Any node can crash at any time. If a party's state lived on a node, that
node's death would end the party. Because all state is in Redis, a node
restart costs its clients one reconnect and one snapshot — no party ends, no
state is lost, no recovery code runs.

A party's members are deliberately **spread across nodes**, not pinned to one.
Pinning would make a node failure kill entire parties and make a 100-person
party a hotspot. Redis pub/sub delivers each party's messages to whichever
nodes hold its members.

## 4. Tech choices

| Layer | Choice | Rationale |
|---|---|---|
| Realtime service | **Go** | 100K mostly-idle sockets is a concurrency problem, not a compute one. Goroutines cost KBs each; GC pauses stay sub-ms; one node holds 50K+ sockets in a few GB |
| Party service | **Java 21 + Spring Boot** | Plain CRUD with entitlement checks. Mature ecosystem; no per-connection pressure |
| Load balancer | **ALB** | Native WebSocket upgrade at flat cost. API Gateway WebSockets bill per message and per connection-minute — with 5s heartbeats × 100K clients, prohibitive |
| Transport | **WebSocket over TLS** | Full duplex is required: commands, chat, heartbeats up; fan-out down. SSE is one-way; WebRTC solves media relay we don't do |
| Live state | **Redis 7, cluster mode** | Sub-ms reads on the authoritative state; atomic Lua; pub/sub for cross-node fan-out |
| Durable store | **Postgres 16** | Relational, low write volume, needs transactions |
| Events | **Kafka** | Decouples analytics from the hot path; replayable |
| Web client | **React 18 + TypeScript + Vite** | Sync engine as framework-agnostic TS (see `001`) |
| Player | **hls.js** (demo), Shaka (prod) | hls.js for clear HLS; Shaka adds DRM + DASH |
| Orchestration (prod) | **EKS**, HPA on connections/node | CPU-based scaling is wrong for socket workloads |

**Deliberately excluded:** Kafka from the sync path (adds latency and a
durability guarantee a 500ms-stale pause event doesn't need); Socket.IO (its
own protocol and reconnect semantics obscure the snapshot handshake we need to
control); a chat database (chat is discarded at party end).

## 4a. Roles and authorization

| Role | Kind | Source of truth | Enforced by |
|---|---|---|---|
| `ADMIN` | Account role | JWT `role` claim, issued by `IdentityPort` | Analytics service, on every `/v1/admin/*` request |
| `USER` | Account role | JWT `role` claim (default) | All services |
| Host | Party role | `host_user_id` in party state | Realtime service, every host-only message; party service, host-only endpoints |
| Participant | Party role | Membership in `party:{pid}:members` | Realtime and party services |

Rules:
- Account role and party role are independent checks. Never infer one from
  the other
- `ADMIN` tokens are rejected by party create and join (`403 ADMIN_ACCOUNT`):
  staff accounts don't take part in parties
- `/v1/admin/*` returns `403 FORBIDDEN` for any non-`ADMIN` token, and the
  check runs server-side before any query

## 5. The state model

### 5.1 Authoritative playback state

One Redis hash per party is the entire source of truth for playback:

```
party:{id}:state
  status        LOBBY | READY | PLAYING | PAUSED | CONTENT_ENDED | ENDED
  content_id    string | ""
  duration_ms   integer — content length, set on SELECT_CONTENT
  position_ms   integer — content position at the anchor moment
  anchor_at     integer — server epoch ms at which position_ms was true
  seq           integer — monotonic, incremented on every mutation
  host_user_id  string
  capacity      integer
  host_absent_since          integer | ""
  grace_deadline             integer | ""
  position_at_host_disconnect integer | "" — kept after the host returns,
                               for the "jump back" offer
  host_absences string | "" — comma-separated start times (server epoch ms)
                of the host's absences in the last 10 minutes; the flap cap
                counts them (`002` §7.3)
  end_reason    "" | HOST_ENDED | HOST_TIMEOUT | IDLE | ABANDONED — set
                with status ENDED
  content       JSON | "" — `{id, title, durationMs, posterUrl}` of the current
                title; never a playback URL (each viewer fetches its own,
                `003-party-service.md` §9d)
  peak_participants integer — max `HLEN members` seen; raised by
                `claim_seat.lua` when a seat is added
  expected_reconnect:{user_id} integer — hand-off deadline, server epoch ms;
                               absent once passed (`003-party-service.md` §5.2)
```

### 5.2 Position is an anchor, never a counter

```
current_position =
  status == PLAYING
    ? position_ms + (server_now − anchor_at)
    : position_ms
```

Nothing in the system increments position. No timer owns it. Any component,
at any moment, derives the same answer from `(state, clock)`. This is the
property that makes node death, Redis failover, reconnect, and late join all
non-events: there is no running clock to resume.

### 5.3 Party state machine

```
LOBBY ──SELECT_CONTENT──► READY ──PLAY──► PLAYING ⇄ PAUSED
                            ▲                │
                            │          content reaches end
                            │                ▼
                            └─SELECT_CONTENT─ CONTENT_ENDED
                                             │
               END / grace expiry / idle ────┴──► ENDED
```

`CONTENT_ENDED` keeps chat live and lets the host pick another title.
`ENDED` is terminal.

## 6. Redis key layout

All keys for one party share the hash tag `{pid}` so they land on one cluster
slot — required for multi-key Lua scripts and for a single ordering point.

| Key | Type | Purpose | TTL |
|---|---|---|---|
| `party:{pid}:state` | hash | Authoritative state (§5.1) | 6h, refreshed |
| `party:{pid}:members` | hash | `user_id → device_id\|status\|device_label` (label may be empty; shown only to that user) | 6h |
| `party:{pid}:profiles` | hash | `user_id → {displayName, muted, ready}` (JSON). Written by realtime; survives leave so `muted` holds across rejoin | 6h |
| `party:{pid}:chat` | list | Last 1000 messages (JSON) | 6h |
| `party:{pid}:kicked` | set | Users the host removed; join and reconnect refuse them (`002` §5) | 6h |
| `party:{pid}:watched` | hash | `user_id → watched_ms`, accumulated from heartbeats while `PLAYING`; read for finalize (`004-analytics.md` §4). Not in `members`: those values are `device_id\|status\|label` and `HLEN members` is the seat count | 6h |
| `party:{pid}:heartbeats` | hash | `user_id → ms`: server time of that member's last heartbeat or connect, on any node; the liveness sweeper's re-check reads it (`002` §7.1) | 6h |
| `party:{pid}` | pub/sub channel | Fan-out of state, chat, presence | — |
| `grace:deadlines` | sorted set | `party_id` scored by deadline | — |
| `seat:reconnect` | sorted set | `pid:user_id` scored by seat-release deadline | — |
| `heartbeats` | sorted set | `pid:user_id` scored by last heartbeat or connect; the liveness sweeper finds stale members from it (`002` §8) | — |
| `content:ends` | sorted set | `party_id` scored by projected content end | — |
| `idle:deadlines` | sorted set | `party_id` scored by idle-close deadline. Written by the party service when it seeds state (empty-party check, `003` §3 step 9) and by realtime on entering `CONTENT_ENDED` | — |
| `invite:{token}` | string | → `party_id` | party lifetime |
| `wsticket:{ticket}` | string | → JSON `{pid, userId, deviceId, displayName}`; issued by join (first) and reconnect (members) | 60s, deleted on use |
| `idem:{key}` | string | `user_id\|PENDING` in-flight marker, then `user_id\|{stored create response}` | 30s marker, 24h response |
| `ratelimit:invite:{ip}` | counter | Invite preview limit, 30 per 60s window | 60s |
| `rehydrate:{pid}` | string | Rehydration guard (`003-party-service.md` §5.1) | 5s |
| `ratelimit:chat:{uid}` | token bucket | Chat rate limit | 10s |
| `chat:dedup:{pid}:{client_msg_id}` | string | Duplicate send guard; `{pid}` is the literal party hash tag | 5m |
| `snowflake:worker:{n}` | string | Realtime node's Snowflake worker-id lease, `n` in 0–1023 | 60s, renewed |

Hash-tag note: in party-scoped keys and the channel, `{pid}` is a literal
hash tag — the party with id 1234 uses `party:{1234}:state` and channel
`party:{1234}`. In every other key, `{…}` is a placeholder:
`invite:5v6wgJRKqZFA1IXIQMMTER`, `wsticket:…`, `idem:…`. The five global
sorted sets (four timer keys and `heartbeats`) live on their own slot;
sweepers read them, then act on per-party keys individually.

**Host-absence history is shared state.** The flap cap's episode history
(`host_absences`, §5.1) lives in the state hash, not in any node's memory:
a host who drops on one node and reconnects through another keeps the
repeated-drop penalty, and the script that starts an absence reads and
trims it on the party's slot.

**Lua and timer sets.** No Lua script touches both a party key and a global
sorted set (`seat:reconnect`, `grace:deadlines`, `content:ends`,
`idle:deadlines`, `heartbeats`): in cluster mode they live on different slots, and a
script may only touch keys on one slot. Timer-set writes run as separate
commands around the script: `ZADD` **before** the state change, `ZREM`
**after** it. A crash between the two leaves at worst a stale timer entry,
which is harmless because every sweeper re-checks party state in its own
Lua script before acting (`002-realtime-service.md` §8). When the deadline
is decided inside the script, the `ZADD` before uses the earliest score it
could be and the entry is re-scored after; a sweeper that finds an entry
not yet due re-scores it rather than removing it. A sweeper removes an
entry only if its score is unchanged since it read it, so a newer deadline
written meanwhile survives.

## 7. Postgres schema (summary)

Full DDL in `003-party-service.md`.

| Table | Holds |
|---|---|
| `parties` | id, host_user_id, title, content_id, capacity, status, invite_token, created_at, ended_at, end_reason, peak_participants |
| `participants` | party_id, user_id, joined_at, left_at, watched_ms, was_subscriber |
| `feedback` | party_id, user_id, rating, comment — unique `(party_id, user_id)` |

**No PII.** No email, phone, or name in any table. `user_id` only.

The mock identity adapter persists its accounts in a separate
`identity_mock` schema in the same database (`003-party-service.md` §1).
It stands in for the external identity service: party tables never join to
it, and it is the only place email lives.

## 8. Message flows

Detailed in component specs. In brief:

| Flow | Path |
|---|---|
| Create | Client → Party svc → Postgres → Redis seed → 201 + invite link |
| Join | Client → Party svc (seat claim, ticket) → Client → Realtime (ticket) → SNAPSHOT |
| Playback command | Host → node → Redis Lua (new anchor, seq+1) → PUBLISH → all nodes → all clients |
| Chat | Client → node → rate limit, dedup → RPUSH + PUBLISH → all clients |
| Buffering | Client-local: stall → recover → recompute from anchor → seek. No server involvement |
| Host disconnect | Node detects → ZADD `grace:deadlines` → broadcast deadline → sweeper ends or reconnect cancels |

## 8a. Realtime connection and command rules

Decided during plan 004 (PR #4). Detail lives in `002-realtime-service.md`.

| Rule | Decision |
|---|---|
| Who is a participant | A member still `JOINING` (seat claimed through join, never connected) holds a seat and counts toward capacity, but is left out of `participants` in `SNAPSHOT` and `PRESENCE`. `HANDOFF_PENDING` counts as `CONNECTED` |
| Host command rate limit | The 5/s limit is a per-socket token bucket. Only the host can send these commands, and the host has one socket, so per socket is per party |
| `INVALID_COMMAND` text | `ERROR.message` is always a short user-facing sentence the client can display as is (e.g. "That title isn't available in your region."). Never a raw internal error message, internal code, or stack trace. Clients switch on `code` |
| `serverTime` | `PONG` and `SNAPSHOT` `serverTime` = node clock + an offset to Redis `TIME`, resampled every 30s. It matches anchors (written in Redis time) without a Redis call per `PING` |
| Connect failures | Party state gone → close `4403`. Redis unreachable during connect → close `1013` (try again later) |
| Presence ahead of plan 007 | `SELECT_CONTENT` emits one `PRESENCE UPDATED` per member (ready reset), ahead of the rest of presence (heartbeats, `STATUS`, `JOINED`/`LEFT` from realtime) in plan 007 |

## 9. External dependencies (mocked for this submission)

Catalog, identity, entitlement, and DRM are owned by other teams in
production. This submission **mocks them behind ports**; the real code paths
still execute and call the mock.

| Port | Mock behaviour | Production |
|---|---|---|
| `CatalogPort` | Seeded JSON, ~8 CC-licensed titles with HLS URLs | Catalog service |
| `IdentityPort` | Email-only registration, issues HS256 JWT with `sub` and `role` claims; admin accounts come from seed data only; accounts persisted in the `identity_mock` schema | Identity service; we only verify tokens |
| `PlaybackPort` | Returns the catalog's `playbackUrl` with a 1h expiry | Playback service: signed, per-user, short-lived URLs |
| `EntitlementPort` | Subscription flag from a seeded user list | Subscription/rights service |
| `DrmPort` | Disabled — clear HLS | Party-scoped, time-boxed licences |

Mocks live in `adapters/mock/`, selected by `ADAPTERS=mock`. **Stubbing is at
the boundary, never inside logic** — no `if (DEMO) skip` anywhere.

Demo media: Blender open movies (Big Buck Bunny, Sintel, Tears of Steel) and
public test HLS streams. Never real Hotstar content.

## 10. Failure handling summary

| Failure | Behaviour |
|---|---|
| Realtime node crash | Clients reconnect to another node, receive snapshot, continue |
| Redis failover (10–30s) | Commands and chat rejected with retry. **Clients keep playing on last anchor.** Party degrades to uncontrollable, never frozen |
| Postgres down | No new parties or joins. Live parties unaffected |
| Kafka down | Events buffered/dropped. No user impact |
| Host disconnect | 5-minute grace, playback continues |
| Participant disconnect | 60s seat hold |
| CDN brownout | Player-level; multi-CDN in prod. Sync state unaffected |
| Rolling deploy | Graceful drain + jittered `RECONNECT_HINT` (see `002`) |

## 11. Capacity

| Quantity | Estimate |
|---|---|
| WebSocket connections | 100K → 2 nodes at 50K/node; run 4–6 for headroom |
| Heartbeats inbound | ~20K msg/s |
| Chat inbound / outbound | ~1.7K / ~17K msg/s |
| Reactions (batched) | ~100× reduction vs naive fan-out |
| Redis memory, chat | 1000 msg × 200B × 10K parties ≈ 2GB |
| Redis memory, state | negligible |

Sizing constraint is socket count, not throughput.

## 12. Testing strategy

| Tier | Scope | Tooling |
|---|---|---|
| Unit | Sync engine with injected fake clock; Lua script logic | Vitest, Go test |
| Integration | Real Redis/Postgres; cross-node fan-out; capacity races; sweeper | Testcontainers |
| E2E | Multi-participant in multiple browser contexts; assert drift ≤500ms | Playwright |
| Load | 10K sockets; fan-out p99; memory per connection | k6 |
| Contract | Mock adapters vs port contracts | — |

Every acceptance criterion in product spec §8 maps to at least one test.

## 13. Deployment

| Environment | Topology |
|---|---|
| Local | docker-compose: Postgres, Redis, Redpanda, party svc, realtime svc, analytics consumer, web |
| Demo | Fly.io (or Render): managed Redis + Postgres, WebSocket-native |
| Production (documented) | EKS + ALB + ElastiCache + RDS, Terraform in `infra/` |

CI: GitHub Actions. PR → lint, typecheck, unit, integration, build.
Main → e2e (AC-2 to AC-16 gate the merge; AC-1's drift assertion runs
nightly and does not block merges while issue #11, the guest seek stall, is
open. Re-admitting AC-1 as a gate is a condition of closing #11.) → deploy.

## 14. Repository layout

```
apps/
  web/                React client
  realtime/           Go realtime service
  party/              Java party service
  analytics/          Event consumer, aggregates, admin metrics API
packages/
  protocol/           Shared message schema (source of truth for all three)
adapters/mock/        Catalog, identity, entitlement stubs + seed data
infra/                docker-compose, Terraform
specs/  plans/  tests/
```
