# Plan 009 — Feedback, CTA, Analytics

**Status:** Done
**Implements:** `specs/technical/004-analytics.md`; product FR-9, FR-11, §9;
AC-18, AC-19
**Branch:** `feat/009-feedback-analytics`
**Depends on:** 003, 008

## In scope
- [x] Event envelope and all events in spec §3, from both services
- [x] Rating + comment prompt at `CONTENT_ENDED`, again on end screen if skipped
- [x] Subscribe CTA at `CONTENT_ENDED` for non-subscribers; `cta_shown`/`cta_clicked`
- [x] Mock `subscription_started` producer (a "Subscribe" button that flips the
      mock user's flag and emits the event) so attribution is demoable
- [x] `analytics` schema migrations per spec §7.1, separate DB user
- [x] Consumer per §7.2: idempotent insert + derived-table updates in one
      transaction; offset committed after DB commit
- [x] Attribution job (§7.2): 24h/7d/30d, last-touch, control arm rows
- [x] Partition manager: create next month, drop > 13 months
- [x] Admin metrics API (§8): ADMIN-only check before any query, audit row
      per request, 60/min rate limit, 60s cache, all five endpoints
- [x] Response DTOs with no identity fields
- [x] `/admin` dashboard in the web app: Overview, Trends, Funnels,
      Conversion (with insufficient-sample warning), Feedback; link to Grafana

## Tests
Spec §11 table, especially hot-path isolation (broker stopped → product
works), admin-only (AC-18), and the identity scan over every response (AC-19).

## Done when
Run a party with a non-subscriber who then subscribes → the admin dashboard
shows the attributed conversion, funnel counts, and lift against the holdout.
Logging in as a host and calling `/v1/admin/metrics/overview` returns 403.

## Decisions taken before implementation
Approved by the user before any code, and already in the spec commit
`d44dd2c` (000/002/003/004/005): a true holdout arm that never enters the
party (403 `HOLDOUT` with a content link, deterministic salted-hash
assignment, exposure for both arms, end date `HOLDOUT_ENDS_AT`);
client-reported `cta_shown`/`cta_clicked` through `POST /v1/events/cta`
and the mock `POST /v1/me/subscription` behind `EntitlementPort`;
`party_ended` emitted once by finalize with `durationMs` from Postgres;
server-driven rating state (`feedbackOpen`, `rated`, `feedbackDue` on
`GET /v1/me/parties`) for the Home rating card; `watch_time` per
participant at finalize; feedback stored under an HMAC `author_key`;
`exposures`, `subscriptions`, `funnel_members` tables and
`conversions.touch_at`; attribution recomputing the last 31 days.

## Clarifications made during implementation
Where the spec was silent. Reviewed in PR #9: decisions 1–5 (retention
drop, order-independence, null vs 0, audit failure → 503, `clientReported`
funnel stage) approved with conditions, and written into 004 §7.1/§7.2/
§8.1/§8.3/§10/§11, 003 §8 and 005 §8c, with the order rules, the watch-time
rules and empty time-series buckets that go with them. In the second review
round the rest moved into the specs too: date-range filters, range edge
cases, feedback paging and the access edge cases into 004 §8.1–§8.3; the
party-service details into 003 §6a/§9e/§9f/§10/§11. The list below is the
record of what was decided during implementation; the specs are the source
of truth.

**Conditions of the approval, done**
- Dropped events are logged per batch and counted on
  `analytics_events_dropped_total{reason="retention"|"malformed"}`, served
  on the analytics service's `/metrics`; counted once per batch even when
  the batch write is retried
- Attribution re-scans a trailing 31-day window, so a late touch inside it
  is counted on the next run; re-running or replaying (same `event_id`)
  leaves conversions unchanged. Tests for both
- The party service connects as a least-privilege `party` role created by
  the same setup script as the analytics role (`infra/postgres/init.sql`,
  run by the one-shot `db-init`): no superuser, owns `public` and
  `identity_mock`, may create schemas (its V3 migration does), no grants on
  `analytics`. The script also hands over objects a superuser created in an
  older local volume. Tests run that same script with psql and check the
  role is refused on every `analytics` table; CI checks the running stack's
  party service connects as it and is refused
- The web's `ABANDONED` copy now reads "Nobody joined" / "Nobody joined, so
  it closed" (005 §5.1/§8.8)

**Second review round, done**
- `init.sql` creates the `analytics` schema, owned by the analytics role,
  before the party role is granted CREATE on the database, and refuses to
  adopt an existing `analytics` schema that the analytics role doesn't own
  outright. Tested: party can't create, drop or take over the schema, and
  init stops on a party-created one
- The party role's CREATE on the database is accepted for local dev only;
  plan 011 carries the note that in production schema creation belongs to
  a migration role, not the app role (also in 003 §8)
- Conversions are upserts keyed on `(user_id, attribution_window)`, the
  table's primary key (`attribution.go`, `ON CONFLICT … DO UPDATE`)

**Consumer (004 §7.2)**
- **Retention at the door.** An event older than the 13-month window is
  skipped: its partition is gone, and a re-created one would be dropped by
  the next run. Partitions are UTC calendar months
- **Order across topics.** Topics are not ordered with each other, so
  every derived rule compares `ts`, not arrival: participation keeps the
  earliest join per person per party; exposures and subscriptions keep the
  first; feedback keeps the latest. A conversion-stage funnel count is
  backfilled when a touch (non-subscriber join, `create_party_blocked`)
  arrives after that user's `subscription_started`. A test interleaves the
  topics randomly and checks the aggregates don't change
- **Watch time.** `participant_minutes` moves by the change in
  `watched_ms`, so a repeated `watch_time` never double-counts.
  `watched_pct` is capped at 1 (rewatching after a seek back)
- **Participant funnel** counts every joiner, subscribers included; only
  the conversion stage is restricted to non-subscriber participation
- **Rebuild** is `analytics rebuild`: truncate derived tables, replay
  `events` in `(ts, event_id)` order, recompute all conversions

**Admin API (004 §8)**
- **What a range filters.** Overview, `parties`, `completion_rate`: party
  `created_at`. `participants`, `non_subscriber_watch_pct`: `joined_at`.
  Ratings: feedback `created_at`. Conversion arms: `exposed_at`. Funnels:
  the funnel day
- **Empty data.** Aggregates with nothing to measure are `null` (p50/p90,
  watch %, completion, interactions, rating mean, rate time-series
  points); counts are 0. `endReasons` and the rating distribution always
  list every key. Week buckets start on Monday; the response also echoes
  `granularity`
- **Funnel stages** carry `clientReported: true` on `cta_clicked`;
  `fromPrevious` is 0 when the previous stage is 0
- **Feedback paging.** Newest first; `cursor` is opaque (the last item's
  `created_at` and random `event_id`, never the author key); `limit` 1–100;
  `rating` 1–5. Bad values → 400 `VALIDATION_FAILED`
- **Range edge cases.** Only `from` or only `to` given → a 7-day range from
  that end; `from` after `to` → 422 `INVALID_RANGE`
- **Access edge cases.** Any other path under `/v1/admin/` gets the same
  401/403 check, then 404. If the audit row can't be written the request
  fails 503 (no unaudited reads). The rate limit is a token bucket: 60
  burst, refilled at 1/s
- **Freshness.** Conversions appear after the next attribution run (every
  5 minutes, and at startup)

**Party service (003)**
- `party_ended` and `watch_time` are published after the finalize
  transaction commits
- A seeded subscriber calling `POST /v1/me/subscription` gets 200 but no
  `subscription_started` (they didn't start one)
- `POST /v1/events/cta` from an ADMIN → 403 `ADMIN_ACCOUNT`, like the
  other participant-only endpoints
- `HOLDOUT_ENDS_AT` as a date means the start of that day in Asia/Kolkata
  (the host-limit calendar); an ISO instant is also accepted. The hash is
  SHA-256 over `salt ‖ user_id`, first 8 bytes unsigned mod 100

**Web (005)**
- The content-end CTA decides at first render whether it applies, so it
  doesn't vanish on subscribing; the rating-card dismissal lives in
  `sessionStorage`. `VITE_GRAFANA_URL` defaults to `http://localhost:3000`

**Infra**
- See the conditions above: one idempotent `init.sql` for both service
  roles; the analytics service creates its own tables

## Gaps found
- Closed in this PR: the web's `ABANDONED` copy (plan 008 follow-up) and
  the party service connecting as the Postgres superuser

## Done
All in-scope items shipped; CI green on PR #9 at `e697a4b`, including the
compose job's check that the party service connects as its least-privilege
role and is refused on `analytics`. "Done when" verified on the local stack:
a non-subscriber joined and subscribed, and the admin API showed the
attributed conversion, the funnel counts and the lift against a holdout
user's conversion (insufficient sample, as expected with one user per
arm); a host calling `/v1/admin/metrics/overview` got `403 FORBIDDEN`.
