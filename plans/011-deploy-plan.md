# Plan 011 — Deploy

**Status:** Approved
**Implements:** `specs/technical/000-architecture.md` §13
**Branch:** `feat/011-deploy`
**Depends on:** 010

## In scope
- [ ] Production Dockerfiles (multi-stage, non-root) for all apps
- [ ] Fly.io (or Render) deployment: managed Postgres + Redis, Redpanda or
      Upstash Kafka, realtime with ≥2 instances to prove cross-node fan-out
- [ ] Secrets via platform secret store; none in repo
- [ ] Graceful shutdown timeout > drain period (35s)
- [ ] CD: main → deploy staging → smoke test → deploy demo
- [ ] `infra/terraform/`: documented AWS production topology (EKS, ALB,
      ElastiCache, RDS, MSK). Not applied; clearly labelled as reference
- [ ] `docs/demo-script.md`: the step-by-step live demo, including the
      DevTools throttling and host-close scenarios

## Done when
Public URL; two people on different networks can watch in sync; a redeploy
during a party causes reconnects but no party ends.

## Notes carried in from earlier plans
- **Database roles (from plan 009).** Locally, `infra/postgres/init.sql`
  gives the party service's app role `party` CREATE on the database, because
  its Flyway migrations create a schema (V3 `identity_mock`). That is
  accepted for local dev only. In production, schema creation belongs to a
  separate migration role that runs the migrations; the app roles (`party`,
  `analytics`) get only what they use at runtime, with no CREATE on the
  database and no superuser (003 §8, 004 §7)
