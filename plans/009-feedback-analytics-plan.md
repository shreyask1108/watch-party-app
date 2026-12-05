# Plan 009 — Feedback, CTA, Analytics

**Status:** Approved
**Implements:** `specs/technical/004-analytics.md`; product FR-9, §9
**Branch:** `feat/009-feedback-analytics`
**Depends on:** 003, 008

## In scope
- [ ] Event envelope and all events in spec §3, from both services
- [ ] Rating + comment prompt at `CONTENT_ENDED`, again on end screen if skipped
- [ ] Subscribe CTA at `CONTENT_ENDED` for non-subscribers; `cta_shown`/`cta_clicked`
- [ ] Mock `subscription_started` producer (a "Subscribe" button that flips the
      mock user's flag and emits the event) so attribution is demoable
- [ ] `apps/analytics` consumer: dedupe on `event_id`, raw events table,
      aggregates for every product metric in §7
- [ ] Attribution job: 24h/7d/30d windows, last-touch, all touchpoints kept,
      `holdout` flag on users from seed data to demonstrate lift-over-control
- [ ] Read-only metrics page in the web app

## Tests
Spec §9 table, especially hot-path isolation (broker stopped → product works).

## Done when
Run a party with a non-subscriber who then subscribes → dashboard shows the
attributed conversion and funnel counts.
