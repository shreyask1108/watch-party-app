# CLAUDE.md — Watch Party App

## Project
JioHotstar Watch Party: a subscriber hosts a room where invitees —
subscribers or not — watch the same VOD title in sync and chat. Hotstar
admins view feature metrics. Scope: `specs/product/001-watch-party.md`.
Design: `specs/technical/000-architecture.md`. Anything not in a spec is
undecided.

## Development approach: Spec-Driven Development
This project follows a specification-first workflow. The specs and plans are
the source of truth, not any code that may exist.

1. **No code without a spec.** Every feature starts as a product spec in
   `specs/product/`, then gets a corresponding technical spec in
   `specs/technical/`.
2. **No implementation without a plan.** Once a technical spec is approved,
   write an implementation plan in `plans/` before writing any code.
3. **Specs and plans are the source of truth.** If code and spec ever
   disagree, that's a bug in one of them — fix the code, or update the spec
   explicitly. Never let them silently drift apart.
4. **Tests are derived from specs.** Acceptance criteria in product specs and
   contracts/edge cases in technical specs should map to tests in `tests/`.

## Workflow for a new feature
1. Draft `specs/product/NNN-<name>.md` — problem, user stories, acceptance
   criteria, non-goals.
2. Get it reviewed and approved by the user.
3. Draft `specs/technical/NNN-<name>.md` — design, data model, API/interface
   contracts, edge cases, alternatives considered.
4. Get it reviewed and approved by the user.
5. Write `plans/NNN-<name>-plan.md` — task breakdown, sequencing, risks,
   open questions.
6. Only then implement, guided by the plan. Keep the plan updated as a
   checklist while implementing.

## Conventions
- Spec and plan files are numbered (000, 001, 002, ...) in creation order and
  are never renumbered once merged — treat the number as a permanent ID.
- `specs/product/` describes *what* and *why* in plain language a
  non-engineer could review. `specs/technical/` describes *how*.
- Markdown only at the specs/plans layer — no code lives there.
- Stack (decided in `specs/technical/000-architecture.md` §4):
  web = React 18 + TypeScript (strict) + Vite + Vitest; realtime and
  analytics = Go; party = Java 21 + Spring Boot 3 (Gradle, Flyway);
  Redis 7, Postgres 16, Redpanda (Kafka API) locally. Node 24 (`.nvmrc`),
  npm workspaces at the repo root. Each Go app is its own module.
- Shared message protocol lives in `packages/protocol/` and is the single
  source of truth for all three apps:
  - `schema/protocol.schema.json` is authoritative. Each `$defs` name is
    the type name in both languages
  - TS types in `src/generated.ts` are generated — never hand-edit; run
    `npm run generate -w @watch-party/protocol` after changing the schema
  - Go types in `go/protocol.go` are hand-written; `go/protocol_test.go`
    fails if they drift from the schema
  - Add a fixture under `fixtures/client|server/<DefName>.json` for every
    new message; both languages test against them
- External dependencies (catalog, identity, entitlement, DRM) are mocked
  behind ports in `adapters/mock/`. Stub at the boundary, never inside
  logic — no `if (DEMO)` branches.

## Commands
Run from the repo root unless a directory is given. CI runs all of these
(`.github/workflows/ci.yml`).

| Scope | Lint / typecheck | Test | Build |
|---|---|---|---|
| All TS workspaces | `npm run lint`, `npm run typecheck` | `npm test` | `npm run build` |
| `apps/web` | `npm run lint -w @watch-party/web` | `npm test -w @watch-party/web`; coverage gate: `npm run test:coverage -w @watch-party/web` | `npm run build -w @watch-party/web` |
| `packages/protocol` (TS) | `npm run lint -w @watch-party/protocol` | `npm test -w @watch-party/protocol` | — |
| `packages/protocol/go` | `gofmt -l . && go vet ./...` | `go test -count=1 ./...` | — |
| `apps/realtime`, `apps/analytics` | `gofmt -l . && go vet ./...` | `go test -count=1 ./...` | `go build ./...` |
| `apps/party` | (javac `-Xlint:all -Werror`, part of build) | `./gradlew test` | `./gradlew build` |
| `adapters/mock` | — | `npm test -w @watch-party/mock-adapters` | — |

Go commands run inside the module's directory. Use `-count=1` for the
protocol tests: they read files outside the module, which Go's test cache
does not track.

Run locally: `npm ci`, then
`docker compose -f infra/docker-compose.yml up --build --wait`.
Ports: web 5173, party 8080, realtime 8081, analytics 8082, Postgres 5432,
Redis 6379, Redpanda (Kafka) 19092. Each service serves `GET /healthz`.

## Implementing a plan
When asked to implement `plans/NNN-*.md`:
1. Read the plan and every spec it references before writing code.
2. Work on the plan's branch. Create it from up-to-date `main`.
3. Implement **only** that plan's "In scope" items. Anything else — even if
   obviously needed later — is out of scope.
4. Write tests alongside code, not after. Tests assert the behaviour stated
   in the spec, not whatever the code happens to do.
5. Tick the plan's checkboxes as items are completed, and commit the plan
   file with the work.
6. If the spec is wrong, ambiguous, or missing something, **stop and say
   so**. Update the spec (with the user's approval) before changing the
   design in code.
7. Commit in logical units with conventional prefixes (`feat:`, `fix:`,
   `test:`, `docs:`, `chore:`). Push the branch and open a PR to `main`
   with a summary and how to verify.
8. A plan is done only when its "Done when" criteria are met and CI is green.

## Status
Product spec 001 and technical specs 000–004 are approved. Plans 001–011
are approved. Implementation starts with `plans/001-scaffold-plan.md`;
see `plans/README.md` for build order.
