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
5. **Client-reported is marked.** A few events describe what the browser
   showed or what was clicked (`cta_shown`, `cta_clicked`). The party service
   stamps and produces them, but their content comes from the client, so
   they carry `clientReported: true` and are never counted as a conversion.
   Only `subscription_started`, emitted server-side, is a conversion

## 2. Envelope

```json
{ "event_id": "uuid", "type": "participant_joined", "ts": 1733380000123,
  "party_id": "…", "user_id": "…", "props": { } }
```

## 3. Events

| Topic | Event | Key props | Producer |
|---|---|---|---|
| `party.lifecycle` | `party_created` | `contentId`, `capacity` | party (create) |
| | `create_party_blocked` | `reason` | party (create) |
| | `content_selected` | `contentId` | realtime (`SELECT_CONTENT`) |
| | `content_ended` | `contentId` | realtime (content sweeper) |
| | `party_ended` | `reason`, `durationMs`, `peakParticipants` | party (finalize, once) |
| `party.participant` | `invite_opened` | `inviteToken` (unauthenticated: `user_id` null) | party (preview) |
| | `experiment_exposure` | `experiment: party_invite_holdout`, `arm: PARTY\|HOLDOUT`, `inviteToken` | party (join, §5) |
| | `participant_joined` | `isSubscriber`, `rejoin`, `inviteToken` | party (join) |
| | `participant_left` | `watchedMs?`, `reason: LEFT\|KICKED` | party (leave, removed) |
| | `watch_time` | `watchedMs`, `contentDurationMs` (null without content) | party (finalize, one per participant) |
| | `handoff` | — | party (join or reconnect that takes the seat from another device) |
| `party.playback` | `playback_command` | `action`, `fromMs`, `toMs` | realtime |
| | `buffering` | `durationMs` | realtime |
| | `drift_sample` | `driftMs` (sampled 1 in 10 heartbeats) | realtime |
| `party.interaction` | `chat_sent` | — | realtime |
| | `reactions` | `counts` (per batch window; `user_id` null) | realtime |
| | `feedback_submitted` | `rating`, `comment` (free text written to Hotstar; not chat) | party |
| | `cta_shown` / `cta_clicked` | `surface: CONTENT_END\|CREATE_BLOCKED`, `clientReported: true` | party (`POST /v1/events/cta`, client-reported) |
| `subscription.events` | `subscription_started` | — (`party_id` null) | subscription service; in this submission the mock `POST /v1/me/subscription` (`003` §9e) |

Producer details:
- `playback_command`: `fromMs` is the derived position just before the
  command, `toMs` the position it sets (`002` §3.3)
- `buffering`: one event per stall, when a socket's `STATUS` leaves
  `BUFFERING`; `durationMs` is the stall's length measured on the node
- `drift_sample`: every 10th `HEARTBEAT` per socket that reports `PLAYING`
  while the party is `PLAYING`; `driftMs = positionMs − derived position`
  at the node's server time (positive = ahead)
- `party_ended` and `watch_time` are emitted only when finalize actually
  ends the party (its update moves `ended_at` from null), so finalize
  retries never double-count. `durationMs = ended_at − created_at`, both
  from Postgres

## 4. Watch duration

Accumulated server-side from heartbeats, not reported by the client at exit:

- Realtime service keeps `watched_ms` per member in `party:{pid}:watched`
  (`000-architecture.md` §6)
- Each heartbeat received while party status is `PLAYING` adds
  `min(sinceLastHeartbeat, 10000)` — the cap prevents a long gap being
  credited as watching
- Flushed to Postgres via `/internal/parties/{id}/finalize` at party end.
  Finalize then emits one `watch_time` per participant row with the final
  value, so analytics gets every participant's watch time, including
  people who left early

Worst-case loss on abrupt exit: one heartbeat interval (5s). Users who crash
or rage-quit are measured as accurately as those who leave cleanly — the
naive approach would bias the dataset toward satisfied users.

## 5. Conversion attribution

### Touchpoints
Every `participant_joined` with `isSubscriber = false` is a touchpoint.
**All touchpoints are retained**, not only the most recent, so attribution
models can be changed retroactively.

### Join
Consume `subscription_started` from the `subscription.events` topic (the
subscription service's; mocked in this submission, `003` §9e). For each
user's first subscription, find their last touch within each window:

| Window | Reported |
|---|---|
| 24h | Separately |
| 7d | Separately — headline |
| 30d | Separately |

Default model: **last touch.** Multi-touch available from retained data.

### Causation
Self-selection inflates raw conversion. A flag-only comparison between
people who all chose to open the invite is not causal, so the holdout arm
**never enters a party**:

- **Experiment `party_invite_holdout`.** Eligible: a `USER` who is not a
  subscriber, making a first join to a party (no `participants` row for it
  yet). Rejoins and reconnects are never re-assigned
- **Assignment** is deterministic at the first invite join attempt:
  `HOLDOUT` if `hash(HOLDOUT_SALT ‖ user_id) mod 100 < HOLDOUT_PCT`
  (default 10), else `PARTY`. The salt is fixed, so a user keeps one arm
  across visits and devices. In this submission the mock adapter takes the
  arm from `users.json`'s `inHoldout` flag for seeded users, so the demo is
  reproducible (`003` §10); everyone else gets the hash
- **Holdout users get a plain content link instead of the party**: join
  refuses them with `403 HOLDOUT` and a link to the title (`003` §5 step 4a)
- **Exposure is recorded for both arms.** Every eligible attempt emits
  `experiment_exposure { arm }`; analytics keeps each user's first. The
  arms' exposure counts are the conversion denominators: intention to
  treat, so a `PARTY` user who didn't finish joining still counts
- **End date.** The holdout runs until `HOLDOUT_ENDS_AT` (default
  2027-03-05, 90 days from launch), so the ~10% of eligible non-subscribers
  held out don't lose the feature indefinitely. From then on nobody is
  assigned, no exposure is emitted, and former holdout users join normally.
  Their earlier exposures stay in the analysis

Conversion in a window: a `PARTY`-arm user converts if they subscribed
within the window after their last touchpoint (a party join); a `HOLDOUT`
user converts if they subscribed within the window after their exposure.

Report conversion as **lift over control**, never as a raw rate.

### Two funnels, reported separately
| Funnel | Path |
|---|---|
| Participant | `invite_opened → participant_joined → subscription_started` |
| Blocked creator | `create_party_blocked → cta_clicked → subscription_started` |

- A stage counts distinct users per day; `invite_opened` is anonymous, so
  it counts opens
- `cta_clicked` counts only `surface: CREATE_BLOCKED` and is shown as
  client-reported. The conversion stage is always `subscription_started`
- `subscription_started` enters the participant funnel if the user has a
  touchpoint (non-subscriber participation), and the blocked-creator funnel
  if they had a `create_party_blocked`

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

-- Experiment arm per user: the first experiment_exposure (§5). The
-- conversion denominators.
CREATE TABLE analytics.exposures (
  user_id     TEXT        PRIMARY KEY,
  arm         TEXT        NOT NULL CHECK (arm IN ('PARTY','HOLDOUT')),
  exposed_at  TIMESTAMPTZ NOT NULL
);

-- First subscription per user, from subscription_started.
CREATE TABLE analytics.subscriptions (
  user_id        TEXT        PRIMARY KEY,
  subscribed_at  TIMESTAMPTZ NOT NULL
);

-- Attribution output, recomputed by the attribution job (§7.2). One row
-- per subscriber and window.
CREATE TABLE analytics.conversions (
  user_id         TEXT        NOT NULL,
  attribution_window TEXT     NOT NULL CHECK (attribution_window IN ('24h','7d','30d')),
  subscribed_at   TIMESTAMPTZ NOT NULL,
  party_id        BIGINT,                -- last-touch party; null = no party touch in the window
  touch_at        TIMESTAMPTZ,           -- that touch (holdout: the exposure); null = not attributed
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

-- Who has been counted in funnel_daily, so a user counts once per stage per
-- day. member is the user_id, or the event_id for anonymous invite_opened.
-- Internal: never served.
CREATE TABLE analytics.funnel_members (
  day     DATE NOT NULL,
  funnel  TEXT NOT NULL,
  stage   TEXT NOT NULL,
  member  TEXT NOT NULL,
  PRIMARY KEY (day, funnel, stage, member)
);

CREATE TABLE analytics.feedback (
  party_id    BIGINT   NOT NULL,
  author_key  TEXT     NOT NULL,          -- HMAC(secret, party_id:user_id); no user_id, by design
  rating      SMALLINT NOT NULL,
  comment     TEXT,
  created_at  TIMESTAMPTZ NOT NULL,
  event_id    UUID     NOT NULL,
  PRIMARY KEY (party_id, author_key)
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
  from their authors, so the admin API cannot leak who wrote what. The
  party service lets a user resubmit (upsert per party and user), so the
  consumer keeps the latest per `author_key`: a keyed hash of party and
  user under a secret only the analytics service holds. It can't be
  reversed or joined across parties, and it is never served
- **Separate database user.** The schema is created by, and owned by, the
  `analytics` role; the party service's role has no grants on it. Neither
  service connects as a superuser, which no grant could restrict: the party
  service has its own least-privilege role (`003` §8). Both roles are
  created by one idempotent setup script (`infra/postgres/init.sql`)

### 7.2 Writing

| Job | When | Does |
|---|---|---|
| Consumer | Continuous | Drop events older than the retention window (§10); `INSERT … ON CONFLICT DO NOTHING` into `events`; only if that inserted a row, in the same transaction, update `party_summary`, `participation`, `exposures`, `subscriptions`, `feedback`, `funnel_daily` |
| Attribution | Every 5 min, and at startup | Re-scan a **trailing window of 31 days** (the longest attribution window plus a day of lag): for every subscription in it, find the last touch within each window: a non-subscriber `participation` row for a `PARTY`-arm user, the exposure for a `HOLDOUT` user. Upsert `conversions`; a subscriber with no touch in the window is written with `touch_at = null`. A touch that arrives late but falls inside the trailing window is counted on the next run. Idempotent: conversions are computed only from tables that dedupe on `event_id`, and upserted per user and window, so re-running the job or replaying events changes nothing |
| Partition manager | Daily, and at startup | Create this and next month's partitions; drop partitions older than 13 months. The consumer also creates a missing month's partition before inserting an older event |

Consumer updates, by event: `party_created` / `content_selected` /
`content_ended` / `party_ended` → `party_summary` (`content_completed` from
`content_ended`); `participant_joined` → `participation` and the summary's
`participants` / `non_subscribers` counts; `watch_time` → `participation.watched_ms`,
`watched_pct = watchedMs / contentDurationMs`, and the summary's
`participant_minutes`; `chat_sent` / `reactions` → summary counts;
`experiment_exposure` → `exposures` (first only); `subscription_started` →
`subscriptions` (first only); `feedback_submitted` → `feedback` (latest per
author); funnel stages per §5. Other events are kept raw only.

**Order.** Events can arrive in any order across topics (one party's events
on one topic stay in order), so every derived rule compares `ts`, never
arrival order, and the aggregates are the same for any interleaving:
- A `party_summary` row is created by whichever event comes first
- `participation` keeps each person's earliest join per party;
  `exposures` and `subscriptions` keep the first; `feedback` the latest
- `participant_minutes` moves by the change in `watched_ms`, so a repeated
  `watch_time` never double-counts; `watched_pct` is capped at 1
- A funnel's `subscription_started` stage is also counted when the touch
  that puts the user in that funnel (a non-subscriber join, a
  `create_party_blocked`) arrives after their subscription, on the
  subscription's day
- The participant funnel's `participant_joined` stage counts every joiner;
  only its conversion stage needs non-subscriber participation

**Dropped events.** An event older than the retention window is not
written: its month's partition is gone, and one created for it would be
dropped by the next partition run. Each is counted on the Prometheus counter
`analytics_events_dropped_total{reason="retention"}` and logged with the
batch's count and oldest `ts`. A record that isn't a valid envelope is
skipped the same way, under `reason="malformed"`. The analytics service
serves `/metrics` on its own port (not through the web proxy).

Consumer commits its Kafka offset only after the database transaction
commits. A crash replays events, and the `event_id` key makes replay safe.

## 8. Admin metrics API

Served by the analytics service. Base path `/v1/admin/metrics`.

### 8.1 Access
- JWT required (the party service's HS256 token, verified with the shared
  secret): missing or invalid → `401 UNAUTHORIZED`. `role == ADMIN`,
  checked before any query → otherwise `403 FORBIDDEN` (AC-18). Same check
  on every endpoint, no exceptions
- Every request that passes the check writes a row to `admin_audit`,
  including ones then refused for range or rate. If the row can't be
  written, the request fails `503 UNAVAILABLE`: nothing is served unaudited
- Responses contain **aggregates only**. Never `user_id`, email, display
  name, or chat text (AC-19). Enforced by response DTOs that have no such
  fields, plus a test that scans every response
- Rate limit 60 req/min per admin, per analytics node → `429 RATE_LIMITED`:
  a token bucket of 60, refilled at one a second
- Any other path under `/v1/admin/` gets the same 401/403 check, then
  `404 NOT_FOUND`
- Errors use `003` §11's shape `{ code, message }`

### 8.2 Common parameters
| Param | Default | Rule |
|---|---|---|
| `from`, `to` | last 7 days | ISO date, inclusive (Asia/Kolkata days); range ≤ 90 days else `422 INVALID_RANGE`; malformed → `400 VALIDATION_FAILED` |
| `granularity` | `day` | `day \| week` (time series only) |

Range edge cases:
- Neither given: the last 7 days, today (Asia/Kolkata) included
- Only `from`: 7 days starting at `from`. Only `to`: 7 days ending at `to`
- `from` after `to` → `422 INVALID_RANGE`, as is a range over 90 days
  (90 inclusive days is allowed)
- An unknown `metric`, `granularity`, `funnel`, `window`, `rating` or
  `limit` value → `400 VALIDATION_FAILED`

What the range selects, per endpoint (a timestamp is in range if it falls
on one of the range's Asia/Kolkata days):

| Endpoint / metric | Filtered on |
|---|---|
| `/overview` parties, participants, watch %, completion, end reasons, interactions | the party's `created_at` (its participation rows follow the party) |
| `/overview` rating | the feedback's `created_at` |
| `/timeseries` `parties`, `completion_rate` | party `created_at` |
| `/timeseries` `participants`, `non_subscriber_watch_pct` | participation `joined_at` |
| `/timeseries` `rating_mean` | feedback `created_at` |
| `/funnel` | the funnel day (`funnel_daily.day`) |
| `/conversion` | each arm's `exposed_at` |
| `/feedback` | feedback `created_at` |

Time-series buckets are days, or weeks starting Monday (the first bucket
may begin before `from`); the bucket is the Asia/Kolkata date of its first
day.

Responses cached 60s per parameter set (the resolved `from`/`to` included).
Aggregates are minutes-fresh anyway.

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

**Nothing to measure is `null`, not 0.** Counts (`parties`, `participants`,
`users`, `converted`) are 0 when there is nothing to count. A ratio,
percentile or mean with nothing to measure is `null`: `participantsPerParty`
with no parties, `watchPct` with no watch time, `completionRate` with no
title selected, `rating.mean` with no ratings,
`interactionsPerParticipantMinute` with no participant-minutes. `endReasons`
and `rating.distribution` always list every key, 0 if unseen.

**`GET /timeseries?metric=&granularity=`**
`metric` ∈ `parties | participants | completion_rate | rating_mean | non_subscriber_watch_pct`
```json
{ "metric": "parties", "points": [ { "bucket": "2026-12-01", "value": 180 } ] }
```
Every bucket in the range is listed. An empty bucket is 0 for `parties` and
`participants`, `null` for the rest.

**`GET /funnel?funnel=participant|blocked_creator`**
```json
{ "funnel": "participant",
  "stages": [
    { "stage": "invite_opened",        "users": 12000 },
    { "stage": "participant_joined",   "users": 7210, "fromPrevious": 0.60 },
    { "stage": "subscription_started", "users": 540,  "fromPrevious": 0.075 } ] }
```
A stage counted from client-reported events (`cta_clicked`, §1.5) carries
`"clientReported": true`, so it is shown as such and never read as a
conversion. `fromPrevious` is 0 when the previous stage is 0.

**`GET /conversion?window=24h|7d|30d`**
```json
{ "window": "7d",
  "exposed": { "users": 6480, "converted": 486, "rate": 0.075 },
  "holdout": { "users": 720,  "converted": 36,  "rate": 0.050 },
  "liftPct": 50.0,
  "insufficientSample": false }
```
- `exposed`: `PARTY`-arm users exposed in `from`–`to`; converted = those
  with a touch in the window before subscribing (§5)
- `holdout`: `HOLDOUT`-arm users exposed in `from`–`to`; converted = those
  who subscribed within the window after exposure
- `liftPct = (exposed.rate ÷ holdout.rate − 1) × 100`; `null` when the
  holdout rate is 0

`insufficientSample = true` when either arm has fewer than 100 users. The
dashboard shows it as a warning instead of a headline lift number.

**`GET /feedback?rating=&cursor=&limit=50`**
```json
{ "items": [ { "partyId": "…", "rating": 2, "comment": "lagged a lot", "createdAt": "…" } ],
  "nextCursor": "…" }
```
No author field exists to return.
- Newest first, by `createdAt`, then by the feedback's random `event_id`
- `limit` 1–100, default 50; `rating` 1–5 filters to that rating
- `nextCursor` is opaque: an encoding of the last item's `createdAt` and
  `event_id` (never the author key), passed back as `cursor` for the next
  page; `null` on the last page. A cursor that doesn't decode → `400
  VALIDATION_FAILED`

**Engineering SLIs** are not served here. They live in Prometheus and are
viewed in Grafana; the dashboard links out to it.

### 8.4 Dashboard
`/admin` route in the web app, visible only when `/v1/me` returns
`role: ADMIN`. Pages: Overview, Trends, Funnels, Conversion, Feedback. Hiding
the route is convenience; the API check is the control. The web app reaches
the API same-origin: its proxy sends `/v1/admin/*` to the analytics service.
A link to Grafana (`VITE_GRAFANA_URL`) covers the engineering SLIs.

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

- Raw events retained **13 months**, then deleted. An event that arrives
  already older than that is dropped, counted and logged (§7.2)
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
| holdout arm | holdout users counted from exposures, never from joins; a holdout subscription within the window converts, outside it doesn't |
| feedback resubmit | same author twice → one row, latest rating; no author identity stored |
| client-reported | `cta_clicked` never counts as a conversion |
| dropped events | an event older than 13 months is not written; `analytics_events_dropped_total{reason="retention"}` and the log count it |
| late touch | a join arriving after its subscription's first attribution, inside the trailing window, is counted on the next run; re-running and replaying change nothing |
| arrival order | any interleaving of the topics gives the same aggregates |
| least privilege | the party service's role (from `init.sql`) is not a superuser and is refused on every `analytics` table; in CI, the running stack's party service connects as it |
| audit failure | no audit row → `503`, no data |
| nulls | an empty range returns `null` ratios and 0 counts |
