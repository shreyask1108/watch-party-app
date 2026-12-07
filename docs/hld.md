# Watch Party — High-level design

A summary of the approved specs, for reading in one sitting. The specs are
the source of truth: this document only points at them. If it ever disagrees
with a spec, the spec wins and this document has a bug.

| Spec | Covers |
|---|---|
| [Product 001](../specs/product/001-watch-party.md) | What and why: users, requirements, acceptance criteria |
| [000 Architecture](../specs/technical/000-architecture.md) | Components, state model, Redis keys, failure, capacity |
| [001 Sync engine](../specs/technical/001-sync-engine.md) | Client clock sync, position derivation, drift correction |
| [002 Realtime service](../specs/technical/002-realtime-service.md) | WebSocket protocol, commands, chat, presence, sweepers |
| [003 Party service](../specs/technical/003-party-service.md) | REST API, Postgres schema, seats, invites, finalize |
| [004 Analytics](../specs/technical/004-analytics.md) | Events, pipeline, attribution, admin metrics API |
| [005 UI](../specs/technical/005-ui.md) | Screens, roles in the UI, error copy |

Low-level flows, the sync model and the data model are in [lld.md](lld.md).

---

## 1. Goal and scope

A JioHotstar subscriber hosts a watch party. Invitees, subscribers or not,
log in through a reusable link and watch the same VOD title within 500ms of
each other, while they chat and react. Non-subscribers get the full product
inside a party, which turns the feature into a referral loop; its effect on
subscriptions is measured against a holdout. Hotstar admins see aggregate
metrics and nothing else.
([product §1–§2](../specs/product/001-watch-party.md#1-problem))

Sizing targets: 100,000 concurrent participants, at most 100 per party,
single region (India) across availability zones.
([000 §1](../specs/technical/000-architecture.md#1-constraints))

Out of scope: live content (designed for, not built), voice or video chat,
host transfer, scheduling, and moderation beyond mute and remove.
([product §3](../specs/product/001-watch-party.md#3-non-goals),
[§12](../specs/product/001-watch-party.md#12-decision-log))

**Video never passes through Watch Party.** Players fetch media straight
from the CDN; the services move only control, chat and presence messages.
Watch Party's whole relationship with video is a `content_id` and a
position. ([000 §2](../specs/technical/000-architecture.md#2-core-principle))

## 2. Components

```mermaid
flowchart LR
  web["Web client<br/>React + sync engine"]
  cdn["CDN<br/>HLS media, owned upstream"]

  subgraph wp["Watch Party services"]
    party["Party service<br/>Java, REST"]
    rt["Realtime service<br/>Go, WebSocket, N nodes"]
    an["Analytics service<br/>Go, consumer + admin API"]
  end

  mocks["Mock adapters<br/>Catalog, Identity, Entitlement,<br/>Playback, Holdout"]
  redis[("Redis<br/>live state, pub/sub, timers")]
  pg[("Postgres<br/>party, identity_mock,<br/>analytics schemas")]
  kafka[["Kafka<br/>analytics events"]]

  web -->|"HLS segments"| cdn
  web -->|"REST /v1"| party
  web -->|"WSS /ws, chat history"| rt
  web -->|"/v1/admin/metrics (admins)"| an

  party --> mocks
  party --> pg
  party --> redis
  party -->|"events"| kafka

  rt <--> redis
  rt -->|"validate, finalize, removed"| party
  rt -->|"events"| kafka

  kafka --> an
  an --> pg
  mocks -.->|"accounts"| pg
```

The web app reaches all three services same-origin: its proxy sends the chat
history path to realtime, `/v1/admin/*` to analytics, and the rest of `/v1`
to the party service.
([002 §5](../specs/technical/002-realtime-service.md#load-more),
[004 §8.4](../specs/technical/004-analytics.md#84-dashboard))

| Component | Responsibility |
|---|---|
| **Web client** | UI, hls.js player and the sync engine that keeps the player on the party's position ([001](../specs/technical/001-sync-engine.md), [005](../specs/technical/005-ui.md)) |
| **Party service** | Stateless REST: auth, create, invites, join and seat claims, content checks, feedback, and finalizing ended parties into Postgres ([003](../specs/technical/003-party-service.md)) |
| **Realtime service** | Holds WebSockets, applies host commands, fans out state, chat and presence, and runs the timer sweepers; keeps no party state in memory ([002](../specs/technical/002-realtime-service.md)) |
| **Analytics service** | Consumes events, builds aggregates and attribution, and serves the admin-only metrics API ([004](../specs/technical/004-analytics.md)) |
| **Redis** | The single source of truth for each live party: playback state, members, chat window, timers, and cross-node pub/sub ([000 §6](../specs/technical/000-architecture.md#6-redis-key-layout)) |
| **Postgres** | Durable party metadata, participants and feedback; the analytics service's own schema; the mock identity accounts ([000 §7](../specs/technical/000-architecture.md#7-postgres-schema-summary)) |
| **Kafka** | Durable, replayable analytics event log, off the sync path; Redpanda locally ([004 §6](../specs/technical/004-analytics.md#6-pipeline)) |
| **Mock adapters** | Stand-ins, behind ports, for catalog, identity, entitlement, playback URLs and the holdout arm; DRM is off ([000 §9](../specs/technical/000-architecture.md#9-external-dependencies-mocked-for-this-submission)) |

Why two services and not one: party is stateless CRUD that scales on
requests per second; realtime is connection-bound and scales on sockets per
node. One scaling policy fits neither.
([000 §3](../specs/technical/000-architecture.md#why-two-services-not-one))

## 3. Roles

| Role | Kind | Can | Enforced by |
|---|---|---|---|
| Host | Party role | Pick content, play, pause, seek, mute, remove, end | Realtime on every host-only message; party service on host-only endpoints |
| Participant | Party role | Watch, chat, react, leave | Realtime and party services, from membership in the party's members hash |
| `USER` | Account role | Host (if a subscriber) or join | JWT `role` claim |
| `ADMIN` | Account role | View aggregate metrics only; cannot host or join | Analytics service, server-side, before any query |

Account role and party role are separate checks; neither is inferred from
the other. ([000 §4a](../specs/technical/000-architecture.md#4a-roles-and-authorization))

## 4. Data stores

### Redis: live state

Everything about a party in progress, keyed so that all of one party's keys
share one cluster slot. Ephemeral: 6h TTL, cut to 1h once the party ends.
([000 §5–§6](../specs/technical/000-architecture.md#5-the-state-model))

- Playback state: status, content, the position anchor, `seq`, host absence
  fields
- Members and their seat status, per-member profile (display name, muted,
  ready), the removed-users set
- The last 1000 chat messages, discarded when the party ends
- Watch-time and heartbeat accumulators
- Global timer sets read by the sweepers: host grace, seat holds, liveness,
  content end, idle close
- Lookup and guard keys: invite tokens (party lifetime), single-use
  WebSocket tickets (60s), idempotency records, rate limits

### Postgres: durable metadata

- **Party schema** (owned by the party service): `parties`,
  `participants`, `feedback`. No email, phone or name column: `user_id`
  only. ([003 §8](../specs/technical/003-party-service.md#8-postgres-schema))
- **`analytics` schema** (owned by the analytics service, its own database
  role; the party service has no grants on it): raw events and the
  aggregates derived from them.
  ([004 §7](../specs/technical/004-analytics.md#7-storage))
- **`identity_mock` schema** (owned by the mock identity adapter): stands
  in for the identity service's own database. Party tables never join to it.
  ([003 §8a](../specs/technical/003-party-service.md#8a-mock-identity-schema))

### Kafka: analytics events

Five topics (`party.lifecycle`, `party.participant`, `party.playback`,
`party.interaction`, `subscription.events`). Production is fire-and-forget,
so a broker outage never delays a command, a chat message or a join. Events
carry `user_id`, never chat text.
([004 §3](../specs/technical/004-analytics.md#3-events))

### Identity: never stored by Watch Party

Email, region and age belong to the identity service, reached only through
`IdentityPort`. The party service reads region and age at check time and
never stores them; email exists only in the identity store (here, the
`identity_mock` schema). The one identity field that travels is the display
name: the party service puts it in the WebSocket ticket, and realtime keeps
it on the party's Redis profile for the party's life, so realtime never
calls identity. Other participants never learn anyone's email, subscription
status or device.
([003 §1](../specs/technical/003-party-service.md#1-authentication),
[002 §1.3](../specs/technical/002-realtime-service.md#13-shared-types))

System health metrics (connections, drift, sweeper lag) go to Prometheus,
not to any of the above.
([004 §7](../specs/technical/004-analytics.md#7-storage))

## 5. Key decisions

| Decision | Why |
|---|---|
| **Server-authoritative playback clock** ([product FR-4](../specs/product/001-watch-party.md#fr-4-synchronization), [000 §5.2](../specs/technical/000-architecture.md#52-position-is-an-anchor-never-a-counter)) | Position is an anchor in Redis, stamped with Redis time, that anyone can derive from; with no running clock to own, node death, failover, reconnect and late join need no recovery code |
| **Subscriber-only hosting** ([product §12](../specs/product/001-watch-party.md#12-decision-log)) | Free viewing needs a paying host, so every party is a referral from a subscriber |
| **Redis as live-state truth** ([000 §3](../specs/technical/000-architecture.md#why-no-party-state-on-realtime-nodes)) | Realtime nodes can die at any time; with all state in Redis a crash costs clients one reconnect and one snapshot, and a party's members can spread across nodes |
| **No PII in Watch Party's stores** ([product §10](../specs/product/001-watch-party.md#10-privacy), [000 §7](../specs/technical/000-architecture.md#7-postgres-schema-summary)) | Records and events carry a pseudonymous `user_id`; personal data stays with the identity service, chat is never persisted, feedback is stored detached from its author |
| **Admin-only metrics** ([product FR-11](../specs/product/001-watch-party.md#fr-11-admin-metrics-dashboard), [004 §8.1](../specs/technical/004-analytics.md#81-access)) | Metrics judge the feature, not individuals: `ADMIN` role checked server-side before any query, aggregates only, every request audited |
| **Kafka kept off the sync path** ([000 §4](../specs/technical/000-architecture.md#4-tech-choices)) | It would add latency, and a durability guarantee a 500ms-stale pause doesn't need |
| **Login required to join** ([product §12](../specs/product/001-watch-party.md#12-decision-log)) | A durable `user_id` is what makes conversion attribution possible |

## 6. Failure handling

Full table: [000 §10](../specs/technical/000-architecture.md#10-failure-handling-summary).

| Failure | Effect |
|---|---|
| Realtime node crash | Its clients reconnect to another node and get a snapshot. No party ends (AC-15) |
| Redis failover | Commands and chat are refused with a retry; clients keep playing on the last anchor |
| Postgres down | No new parties or joins; live parties carry on |
| Kafka down | Events are buffered or dropped; users see nothing |
| Host disconnect | 5-minute grace (60s after repeated drops); playback continues |
| Participant disconnect | Seat held 60s |
| Rolling deploy | Graceful drain with jittered reconnect hints; drain starts no grace or seat hold |

Every timer is a Redis sorted set swept by every node under a lock, and
every sweeper re-checks party state inside a Lua script before acting, so a
host returning at 4:59 and the grace sweeper can't both win.
([002 §8](../specs/technical/002-realtime-service.md#8-sweepers))

## 7. Capacity and scaling

Full table: [000 §11](../specs/technical/000-architecture.md#11-capacity).

- The sizing constraint is socket count, not throughput: 100K connections
  fit on 2 nodes at 50K each; run 4–6 for headroom
- Realtime scales horizontally on connections per node (EKS HPA in
  production), not CPU. The party service scales on requests
- Expected load: ~20K heartbeats/s in; chat ~1.7K/s in, ~17K/s out;
  reactions batched every 400ms for ~100× less fan-out
- Redis memory is dominated by chat windows: about 2GB for 10,000 parties
- Each party's keys share a hash tag, so one Redis shard orders all of a
  party's writes and its pub/sub delivers them in that order

Deployment targets (local compose, demo, documented AWS production) are in
[000 §13](../specs/technical/000-architecture.md#13-deployment).
