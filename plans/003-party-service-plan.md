# Plan 003 — Party Service

**Status:** Approved
**Implements:** `specs/technical/003-party-service.md` §1–§11
**Branch:** `feat/003-party-service`
**Depends on:** 001

## Goal
REST service for auth (mock), create, invite preview, join with atomic seat
claim, content validation, invite rotation, and feedback.

## In scope
- [ ] Ports: `IdentityPort`, `CatalogPort`, `EntitlementPort`; mock
      implementations reading `adapters/mock/*.json`; selected by `ADAPTERS=mock`
- [ ] JWT issue (mock) and verify (production-shaped), with `role` claim
- [ ] `ADMIN` tokens refused on create and join (`403 ADMIN_ACCOUNT`)
- [ ] Flyway migration with DDL from spec §8
- [ ] `POST /v1/parties` with every step of spec §3, in order, including
      idempotency, subscriber check, host limits, Postgres-then-Redis
- [ ] `GET /v1/invites/{token}` unauthenticated, IP rate limited
- [ ] `POST /v1/parties/{id}/join` with rehydration (§5.1)
- [ ] `claim_seat.lua` (§5.2) loaded via `EVALSHA`
- [ ] `POST /v1/parties/{id}/invite/rotate`
- [ ] `POST /internal/content/validate`, `POST /internal/parties/{id}/finalize`
- [ ] `POST /v1/parties/{id}/feedback`
- [ ] `GET /v1/catalog`, `GET /v1/me` (incl. `role`)
- [ ] `GET /v1/me/parties` (§9a), incl. `peak_participants` column migration
- [ ] `DELETE /v1/parties/{id}/participants/me` + `release_seat.lua` (§9b)
- [ ] Kafka producer (fire-and-forget, never blocks a request)
- [ ] Error envelope per §11

## Tests
All rows of spec §12, using Testcontainers for Postgres and Redis.

## Out of scope
WebSocket anything. The `FORCE_DISCONNECT` publish in hand-off is implemented
here, but its effect on sockets is verified in plan 007.

## Done when
- Spec §12 tests green, including the 20-way last-seat race
- `curl` walkthrough in the PR description: register → create → preview → join returns a ticket
