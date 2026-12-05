# Plan 009 — Feedback, CTA, Analytics

**Status:** Approved
**Implements:** `specs/technical/004-analytics.md`; product FR-9, FR-11, §9;
AC-18, AC-19
**Branch:** `feat/009-feedback-analytics`
**Depends on:** 003, 008

## In scope
- [ ] Event envelope and all events in spec §3, from both services
- [ ] Rating + comment prompt at `CONTENT_ENDED`, again on end screen if skipped
- [ ] Subscribe CTA at `CONTENT_ENDED` for non-subscribers; `cta_shown`/`cta_clicked`
- [ ] Mock `subscription_started` producer (a "Subscribe" button that flips the
      mock user's flag and emits the event) so attribution is demoable
- [ ] `analytics` schema migrations per spec §7.1, separate DB user
- [ ] Consumer per §7.2: idempotent insert + derived-table updates in one
      transaction; offset committed after DB commit
- [ ] Attribution job (§7.2): 24h/7d/30d, last-touch, control arm rows
- [ ] Partition manager: create next month, drop > 13 months
- [ ] Admin metrics API (§8): ADMIN-only check before any query, audit row
      per request, 60/min rate limit, 60s cache, all five endpoints
- [ ] Response DTOs with no identity fields
- [ ] `/admin` dashboard in the web app: Overview, Trends, Funnels,
      Conversion (with insufficient-sample warning), Feedback; link to Grafana

## Tests
Spec §11 table, especially hot-path isolation (broker stopped → product
works), admin-only (AC-18), and the identity scan over every response (AC-19).

## Done when
Run a party with a non-subscriber who then subscribes → the admin dashboard
shows the attributed conversion, funnel counts, and lift against the holdout.
Logging in as a host and calling `/v1/admin/metrics/overview` returns 403.
