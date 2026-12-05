# Plan 001 — Scaffold

**Status:** In progress
**Implements:** `specs/technical/000-architecture.md` §13, §14
**Branch:** `feat/001-scaffold`
**Depends on:** —

## Goal
A monorepo where every later slice has a home, `docker compose up` starts
the infrastructure, and CI runs on every PR. No application features.

## In scope
- [x] Directory layout per architecture §14: `apps/web`, `apps/realtime`,
      `apps/party`, `apps/analytics`, `packages/protocol`, `adapters/mock`, `infra/`
- [x] `packages/protocol`: JSON Schema for every message in
      `002-realtime-service.md` §1, plus generated/hand-written TS types and Go
      structs. A test that fails if TS, Go, and schema disagree
- [x] `apps/web`: Vite + React 18 + TypeScript strict + Vitest; renders "Watch Party"
- [x] `apps/realtime`: Go module, `/healthz` returning 200, `go test` passing
- [x] `apps/party`: Spring Boot 3 / Java 21 (Gradle), `/healthz`, Flyway wired, one empty migration
- [x] `apps/analytics`: Go module skeleton
- [x] `adapters/mock/catalog.json` and `users.json` per `003-party-service.md` §10
      (≥1 title `partyEnabled: false`, ≥1 `minAge: 18`, ≥1 subscriber, ≥1 non-subscriber,
      ≥1 `role: ADMIN`, some users flagged `inHoldout`)
- [x] `infra/docker-compose.yml`: Postgres 16, Redis 7, Redpanda, all three services, web
- [x] `.github/workflows/ci.yml`: per-app lint, typecheck, unit tests, build
- [x] Update `CLAUDE.md` Conventions: stack, per-app test commands, how to run locally
- [x] Root `README.md`: one-command local start

## Out of scope
Any endpoint beyond `/healthz`. Any UI beyond a placeholder. Any sync logic.

## Done when
- `docker compose -f infra/docker-compose.yml up` brings everything up healthy
- CI is green on the PR
- Protocol consistency test passes
