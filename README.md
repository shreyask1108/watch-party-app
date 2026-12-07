# Watch Party App

Synchronized watch parties: a subscriber hosts a room where invitees watch the
same VOD title in sync and chat. Scope: `specs/product/001-watch-party.md`.
Design: `specs/technical/000-architecture.md`.

This project is built using **spec-driven development** — see
[`CLAUDE.md`](./CLAUDE.md) for the workflow. In short: product spec →
technical spec → implementation plan → code, in that order, each step
approved before the next begins.

## Design docs

Summaries of the approved specs, readable in one sitting. The specs stay
the source of truth; each doc links to the spec sections it summarises.

- [`docs/hld.md`](docs/hld.md) — high-level design: scope, components,
  data stores, key decisions, failure and scaling
- [`docs/lld.md`](docs/lld.md) — low-level design: sequence diagrams for
  the main flows, the sync model, data model, API surface, analytics

## Run locally

Requires Docker. One command:

```sh
docker compose -f infra/docker-compose.yml up --build --wait
```

This starts Postgres 16, Redis 7, Redpanda, the party, realtime, and analytics
services, and the web app, and waits until all of them are healthy. Then open
http://localhost:5173.

| Service | URL |
|---|---|
| Web | http://localhost:5173 |
| Party (Java) | http://localhost:8080/healthz |
| Realtime (Go) | http://localhost:8081/healthz |
| Analytics (Go) | http://localhost:8082/healthz |

Stop with `docker compose -f infra/docker-compose.yml down` (add `-v` to wipe
Postgres data).

## Develop

Tooling: Node 24, Go 1.24+, Java 21. Install the JS workspaces with `npm ci`.
Per-app lint, test, and build commands are listed in `CLAUDE.md`.

## Repository layout

```
apps/
  web/          React client
  realtime/     Go realtime (WebSocket) service
  party/        Java party service (REST, Postgres)
  analytics/    Go event consumer and admin metrics API
packages/
  protocol/     message schema shared by all apps (JSON Schema → TS, Go)
adapters/mock/  seed data for mocked catalog, identity, entitlement
infra/          docker-compose
specs/
  product/      product specs — problem, user stories, acceptance criteria
  technical/    technical specs — architecture, data model, API contracts
plans/          implementation plans, one per approved spec (build order in plans/README.md)
tests/
  unit/
  integration/
  e2e/
```

## Status

🚧 Scaffold (plan 001). Services expose only `/healthz`; features land in
plans 002–011.
