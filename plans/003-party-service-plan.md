# Plan 003 — Party Service

**Status:** Done
**Implements:** `specs/technical/003-party-service.md` §1–§11
**Branch:** `feat/003-party-service`
**Depends on:** 001

## Goal
REST service for auth (mock), create, invite preview, join with atomic seat
claim, content validation, invite rotation, and feedback.

## In scope
- [x] Ports: `IdentityPort`, `CatalogPort`, `EntitlementPort`; mock
      implementations reading `adapters/mock/*.json`; selected by `ADAPTERS=mock`
- [x] JWT issue (mock) and verify (production-shaped), with `role` claim
- [x] `ADMIN` tokens refused on create and join (`403 ADMIN_ACCOUNT`)
- [x] Flyway migration with DDL from spec §8
- [x] `POST /v1/parties` with every step of spec §3, in order, including
      idempotency, subscriber check, host limits, Postgres-then-Redis
- [x] `GET /v1/invites/{token}` unauthenticated, IP rate limited
- [x] `POST /v1/parties/{id}/join` with rehydration (§5.1)
- [x] `claim_seat.lua` (§5.2) loaded via `EVALSHA`
- [x] `POST /v1/parties/{id}/invite/rotate`
- [x] `POST /internal/content/validate`, `POST /internal/parties/{id}/finalize`
- [x] `POST /v1/parties/{id}/feedback`
- [x] `GET /v1/catalog`, `GET /v1/me` (incl. `role`)
- [x] `GET /v1/me/parties` (§9a), incl. `peak_participants` column migration
- [x] `DELETE /v1/parties/{id}/participants/me` + `release_seat.lua` (§9b)
- [x] Kafka producer (fire-and-forget, never blocks a request)
- [x] Error envelope per §11

## Spec changes made during implementation
Approved by the user and committed to the specs before the code that depends
on them:
- Identity records carry `region` and `age`, read through `IdentityPort` at
  check time and never stored by party service; seed data gains both and an
  under-18 user (003 §1, §10)
- Join accepts an optional `deviceLabel`, shown only to the same user; members
  values become `device_id|status|label` (003 §5, 000 §6)
- `expected_reconnect:{user_id}` holds a deadline (now + 60s), treated as
  absent once passed and deleted by realtime on connect (003 §5.2, 002 §2, §10)
- Pub/sub channel envelope `{ target?, message }` for targeted messages;
  receivers of `PRESENCE LEFT` use only `userId` (002 §1.3, §4; 003 §9b)
- Idempotency stays in Redis with a `SET NX EX 30` in-flight marker, deleted
  on error; the `idempotency_keys` table is dropped from 000 §7 (003 §3)
- Finalize request contract; it marks the row `ENDED`, which join falls back
  to once Redis state has expired (003 §5 step 3, §6a)
- `/internal/content/validate` writes `content_id` back to the row (003 §6)
- Full error-code table (003 §11)

Three clarifications made during implementation, flagged in the PR and
then approved by the user:
- §5 step 6 said "update `rejoined_at`", but the §8 DDL has no such column.
  A rejoin now clears `left_at` instead
- 000 §6: `{pid}` is a literal hash tag in party-scoped keys
  (`party:{1234}:state`) and a placeholder elsewhere (`invite:<token>`)
- 003 §11: `NOT_FOUND` also covers an unknown party on `validate`

Approved during PR review, before merge:
- `feedback_submitted` carries `comment` (trimmed text or `null`), per 004 §3,
  replacing `hasComment` (003 §7)
- `GET /v1/catalog` response shape written into the spec (003 §9c)

## Tests
All rows of spec §12, using Testcontainers for Postgres and Redis.

## Out of scope
WebSocket anything. The `FORCE_DISCONNECT` publish in hand-off is implemented
here, but its effect on sockets is verified in plan 007.

## Done when
- Spec §12 tests green, including the 20-way last-seat race
- `curl` walkthrough in the PR description: register → create → preview → join returns a ticket
