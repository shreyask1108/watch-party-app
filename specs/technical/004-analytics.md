# 004 — Analytics and Metrics

**Status:** Approved
**Implements:** product spec §9 (success metrics), FR-9, FR-11; AC-18, AC-19
**Location:** event production in `apps/party/`, `apps/realtime/`;
consumer in `apps/analytics/`

---

## 1. Principles

1. **Never on the hot path.** Event production is fire-and-forget. A Kafka
   outage must never delay a command, a chat message, or a join
2. **Server-stamped.** `ts` is set by the producing service. Client
   timestamps, where present, are diagnostic only
3. **Pseudonymous.** `user_id` only. No email, no names, **no chat text**.
   Feedback comments are the one free-text field: they are addressed to
   Hotstar, and are never shown alongside who wrote them
4. **Idempotent.** Every event carries a UUID `event_id`; consumers dedupe

## 2. Envelope

```json
{ "event_id": "uuid", "type": "participant_joined", "ts": 1733380000123,
  "party_id": "…", "user_id": "…", "props": { } }
```

## 3. Events

| Topic | Event | Key props |
|---|---|---|
| `party.lifecycle` | `party_created` | `contentId`, `capacity` |
| | `create_party_blocked` | `reason` |
| | `content_selected` | `contentId` |
| | `content_ended` | `contentId` |
| | `party_ended` | `reason`, `durationMs`, `peakParticipants` |
| `party.participant` | `invite_opened` | `inviteToken` (unauthenticated: `user_id` null) |
| | `participant_joined` | `isSubscriber`, `rejoin`, `inviteToken` |
| | `participant_left` | `watchedMs`, `reason` |
| | `handoff` | — |
| `party.playback` | `playback_command` | `action`, `fromMs`, `toMs` |
| | `buffering` | `durationMs` |
| | `drift_sample` | `driftMs` (sampled 1 in 10 heartbeats) |
| `party.interaction` | `chat_sent` | — |
| | `reactions` | `counts` (per batch window) |
| | `feedback_submitted` | `rating`, `comment` (free text written to Hotstar; not chat) |
| | `cta_shown` / `cta_clicked` | `surface: CONTENT_END\|CREATE_BLOCKED` |

## 4. Watch duration

Accumulated server-side from heartbeats, not reported by the client at exit:

- Realtime service keeps `watched_ms` per member in `party:{pid}:watched`
  (`000-architecture.md` §6)
- Each heartbeat received while party status is `PLAYING` adds
  `min(sinceLastHeartbeat, 10000)` — the cap prevents a long gap being
  credited as watching
- Flushed to Postgres via `/internal/parties/{id}/finalize` at party end,
  and on `participant_left`

Worst-case loss on abrupt exit: one heartbeat interval (5s). Users who crash
or rage-quit are measured as accurately as those who leave cleanly — the
naive approach would bias the dataset toward satisfied users.

## 5. Conversion attribution

### Touchpoints
Every `participant_joined` with `isSubscriber = false` is a touchpoint.
**All touchpoints are retained**, not only the most recent, so attribution
models can be changed retroactively.

### Join
Consume `subscription_started` from the subscription service's topic. For
each, find the user's touchpoints within the window:

| Window | Reported |
|---|---|
| 24h | Separately |
| 7d | Separately — headline |
| 30d | Separately |

Default model: **last touch.** Multi-touch available from retained data.

### Causation
Self-selection inflates raw conversion. Required for any causal claim:
- **Preferred:** holdout — a random fraction of eligible non-subscribers
  receive a plain content link instead of a party invite
- **Minimum:** matched cohort of non-subscribers with comparable activity and
  no party exposure

Report conversion as **lift over control**, never as a raw rate.

Holdout assignment: a user is in the holdout if
`hash(user_id) mod 100 < HOLDOUT_PCT` (default 10). Deterministic, so a
user stays in one arm. In this submission, `users.json` flags holdout users
explicitly so the demo is reproducible.

### Two funnels, reported separately
| Funnel | Path |
|---|---|
| Participant | `invite_opened → participant_joined → subscription_started` |
| Blocked creator | `create_party_blocked → cta_clicked → subscription_started` |

## 6. Pipeline

### Production
```
services → Kafka ─┬→ Flink → Druid/ClickHouse    live dashboards
                  └→ S3 (Parquet) → Athena/Redshift   cohorts, attribution
```

### This submission
Flink, Druid, and a data lake are not appropriate to run for a demo.

```
services → Redpanda (Kafka API) → apps/analytics consumer → Postgres analytics schema
```

- **Redpanda**: Kafka-protocol compatible, single container, no ZooKeeper.
  Producers use a standard Kafka client, so production is a config change
- **Consumer**: dedupes on `event_id`, writes raw events to
  `analytics.events` and maintains aggregate tables
- **Dashboard**: a read-only page in the web app querying aggregates

The producer code is identical in both; only the consumer side differs.

## 7. Storage

Three kinds of metric, three stores, because they are queried differently:

| Kind | Store | Retention | Read by |
|---|---|---|---|
| System health (connections, latency, drift histograms, sweeper lag) | **Prometheus** | ~15 days | Grafana dashboards and alerts — engineers |
| Per-party facts (`watched_ms`, `end_reason`, feedback) | **Party service Postgres** | Indefinite | Party service |
| Product analytics | **`analytics` schema** — Postgres here, S3 + ClickHouse in prod | 13 months raw | Analytics service → admin API |

The analytics service **owns** the `analytics` schema. No other service reads
or writes it. In this submission it shares a Postgres instance with the party
service but is a separate schema with a separate database user.

### 7.1 Schema

```sql
CREATE SCHEMA analytics;

-- Immutable raw log. Never updated. Duplicates impossible by key.
CREATE TABLE analytics.events (
  event_id   UUID        NOT NULL,
  type       TEXT        NOT NULL,
  ts         TIMESTAMPTZ NOT NULL,
  party_id   BIGINT,
  user_id    TEXT,                 -- pseudonymous; null for invite_opened
  props      JSONB       NOT NULL,
  PRIMARY KEY (event_id, ts)
) PARTITION BY RANGE (ts);         -- one partition per month
CREATE INDEX ON analytics.events (type, ts);
CREATE INDEX ON analytics.events (party_id);

-- One row per party, updated as its events arrive.
CREATE TABLE analytics.party_summary (
  party_id              BIGINT PRIMARY KEY,
  created_at            TIMESTAMPTZ NOT NULL,
  content_id            TEXT,
  ended_at              TIMESTAMPTZ,
  end_reason            TEXT,
  content_completed     BOOLEAN NOT NULL DEFAULT false,
  peak_participants     INT     NOT NULL DEFAULT 0,
  participants          INT     NOT NULL DEFAULT 0,
  non_subscribers       INT     NOT NULL DEFAULT 0,
  chat_count            INT     NOT NULL DEFAULT 0,
  reaction_count        INT     NOT NULL DEFAULT 0,
  participant_minutes   NUMERIC NOT NULL DEFAULT 0
);

-- One row per person per party.
CREATE TABLE analytics.participation (
  party_id        BIGINT  NOT NULL,
  user_id         TEXT    NOT NULL,
  joined_at       TIMESTAMPTZ NOT NULL,
  is_subscriber   BOOLEAN NOT NULL,
  watched_ms      BIGINT  NOT NULL DEFAULT 0,
  watched_pct     REAL,
  in_holdout      BOOLEAN NOT NULL,
  PRIMARY KEY (party_id, user_id)
);

-- Attribution output, recomputed by the attribution job (§7.2).
CREATE TABLE analytics.conversions (
  user_id         TEXT        NOT NULL,
  attribution_window TEXT     NOT NULL CHECK (attribution_window IN ('24h','7d','30d')),
  subscribed_at   TIMESTAMPTZ NOT NULL,
  party_id        BIGINT,                -- last-touch party; null = control conversion
  in_holdout      BOOLEAN     NOT NULL,
  PRIMARY KEY (user_id, attribution_window)   -- `window` is reserved in Postgres
);

CREATE TABLE analytics.funnel_daily (
  day     DATE NOT NULL,
  funnel  TEXT NOT NULL CHECK (funnel IN ('participant','blocked_creator')),
  stage   TEXT NOT NULL,
  users   INT  NOT NULL,
  PRIMARY KEY (day, funnel, stage)
);

CREATE TABLE analytics.feedback (
  party_id    BIGINT   NOT NULL,
  rating      SMALLINT NOT NULL,
  comment     TEXT,
  created_at  TIMESTAMPTZ NOT NULL,
  event_id    UUID PRIMARY KEY            -- no user_id, by design
);

CREATE TABLE analytics.admin_audit (
  id          BIGSERIAL PRIMARY KEY,
  admin_id    TEXT        NOT NULL,
  endpoint    TEXT        NOT NULL,
  params      JSONB       NOT NULL,
  ts          TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

Design notes:
- **Raw is the truth, everything else is derived.** Every table except
  `events` and `admin_audit` can be dropped and rebuilt by replaying `events`.
  A wrong metric definition is a recompute, not data loss
- **Monthly partitions** make 13-month retention a `DROP TABLE` on the oldest
  partition rather than a slow `DELETE`
- **`analytics.feedback` has no `user_id`.** Comments are stored detached
  from their authors, so the admin API cannot leak who wrote what

### 7.2 Writing

| Job | When | Does |
|---|---|---|
| Consumer | Continuous | `INSERT … ON CONFLICT DO NOTHING` into `events`; in the same transaction, update `party_summary`, `participation`, `feedback`, `funnel_daily` |
| Attribution | Every 5 min | For `subscription_started` events since last run, find touchpoints in `participation` (non-subscribers) within each window; upsert `conversions`. Users with no touchpoint are written with `party_id = null` so the control arm has a denominator |
| Partition manager | Daily | Create next month's partition; drop partitions older than 13 months |

Consumer commits its Kafka offset only after the database transaction
commits. A crash replays events, and the `event_id` key makes replay safe.

## 8. Admin metrics API

Served by the analytics service. Base path `/v1/admin/metrics`.

### 8.1 Access
- JWT required, `role == ADMIN`, checked before any query → otherwise
  `403 FORBIDDEN` (AC-18). Same check on every endpoint, no exceptions
- Every request writes a row to `admin_audit`
- Responses contain **aggregates only**. Never `user_id`, email, display
  name, or chat text (AC-19). Enforced by response DTOs that have no such
  fields, plus a test that scans every response
- Rate limit 60 req/min per admin

### 8.2 Common parameters
| Param | Default | Rule |
|---|---|---|
| `from`, `to` | last 7 days | ISO date; range ≤ 90 days else `422` |
| `granularity` | `day` | `day \| week` (time series only) |

Responses cached 60s per parameter set. Aggregates are minutes-fresh anyway.

### 8.3 Endpoints

**`GET /overview`**
```json
{ "parties": 1240, "participants": 9870, "uniqueJoiners": 7210,
  "participantsPerParty": { "p50": 6, "p90": 18 },
  "watchPct": { "all": 0.71, "nonSubscribers": 0.64 },
  "completionRate": 0.58,
  "endReasons": { "HOST_ENDED": 610, "HOST_TIMEOUT": 92, "IDLE": 488, "ABANDONED": 50 },
  "rating": { "mean": 4.2, "distribution": { "1": 31, "2": 40, "3": 120, "4": 410, "5": 620 } },
  "interactionsPerParticipantMinute": 0.42 }
```

**`GET /timeseries?metric=&granularity=`**
`metric` ∈ `parties | participants | completion_rate | rating_mean | non_subscriber_watch_pct`
```json
{ "metric": "parties", "points": [ { "bucket": "2026-12-01", "value": 180 } ] }
```

**`GET /funnel?funnel=participant|blocked_creator`**
```json
{ "funnel": "participant",
  "stages": [
    { "stage": "invite_opened",        "users": 12000 },
    { "stage": "participant_joined",   "users": 7210, "fromPrevious": 0.60 },
    { "stage": "subscription_started", "users": 540,  "fromPrevious": 0.075 } ] }
```

**`GET /conversion?window=24h|7d|30d`**
```json
{ "window": "7d",
  "exposed": { "users": 6480, "converted": 486, "rate": 0.075 },
  "holdout": { "users": 720,  "converted": 36,  "rate": 0.050 },
  "liftPct": 50.0,
  "insufficientSample": false }
```
`insufficientSample = true` when either arm has fewer than 100 users. The
dashboard shows it as a warning instead of a headline lift number.

**`GET /feedback?rating=&cursor=&limit=50`**
```json
{ "items": [ { "partyId": "…", "rating": 2, "comment": "lagged a lot", "createdAt": "…" } ],
  "nextCursor": "…" }
```
No author field exists to return.

**Engineering SLIs** are not served here. They live in Prometheus and are
viewed in Grafana; the dashboard links out to it.

### 8.4 Dashboard
`/admin` route in the web app, visible only when `/v1/me` returns
`role: ADMIN`. Pages: Overview, Trends, Funnels, Conversion, Feedback. Hiding
the route is convenience; the API check is the control.

## 9. Metrics

### Product
| Metric | Computation |
|---|---|
| Participants per party | p50, p90 of `peakParticipants` |
| Watch duration | `watched_ms` per participant; watch % = watched / content duration |
| Completion rate | `content_ended` parties ÷ all parties with content selected |
| End reason mix | `party_ended` by `reason` |
| Invite funnel | stage counts and drop-off |
| Non-subscriber watch % | watch % where `was_subscriber = false` |
| Interaction rate | (`chat_sent` + reaction counts) ÷ participant-minutes |
| Rating | distribution and mean |
| Attributed conversion | per §5, as lift over control |

### Engineering (SLIs)
| SLI | Target | Source |
|---|---|---|
| Drift p99 | < 500ms | `drift_sample` |
| Command → applied, p99 | < 500ms | client-reported apply latency |
| Join → first frame, p95 | < 3s | client timing event |
| Chat delivery, p95 | < 500ms | server → client ack sampling |
| Reconnects per session | < 2% | connection logs |
| Buffering ratio | < 1% of watch time | `buffering` ÷ `watched_ms` |
| Sweeper lag | < 10s | realtime `/metrics` |

**Drift p99 is the primary health signal** — it directly measures the
feature's core promise.

## 10. Privacy and retention

- Raw events retained **13 months**, then deleted
- Erasure requests propagate to `analytics.events` and every aggregate keyed
  on `user_id`
- `invite_opened` for unauthenticated users carries no user identifier

## 11. Test plan

| Test | Asserts |
|---|---|
| hot-path isolation | broker down → commands, chat, joins succeed unaffected |
| dedupe | same `event_id` twice → one row |
| no chat text | `chat_sent` schema contains no text field |
| watched_ms | 60s playing + 30s paused → ~60s credited |
| abrupt exit | kill client mid-play → `watched_ms` within 5s of truth |
| heartbeat gap cap | 2-minute heartbeat gap credits ≤10s |
| attribution windows | subscription at T+3d attributed in 7d and 30d, not 24h |
| replay safety | consumer crash after DB commit, before offset commit → replay produces no duplicates or double counts |
| rebuild | truncate derived tables, replay `events` → identical aggregates |
| retention | partition older than 13 months is dropped |
| admin only | `USER` token on every `/v1/admin/*` endpoint → 403; `ADMIN` → 200 (AC-18) |
| no identities | every admin response scanned for `user_id`, email, display names, chat text → none (AC-19) |
| feedback detached | `analytics.feedback` has no `user_id` column |
| audit | each admin request writes one `admin_audit` row |
| range limit | 91-day range → 422 |
| small sample | holdout of 40 users → `insufficientSample: true` |
