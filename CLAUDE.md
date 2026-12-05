# CLAUDE.md — Watch Party App

## Project
A Watch Party application: synchronized video watching with friends/groups,
likely with chat and reactions alongside playback. The precise scope, user
stories, and architecture are to be defined through the spec process below —
treat anything beyond this paragraph as undecided until a spec says otherwise.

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
  web = React 18 + TypeScript + Vite; realtime = Go; party = Java 21 +
  Spring Boot 3; Redis 7, Postgres 16, Redpanda (Kafka API) locally.
- Shared message protocol lives in `packages/protocol/` and is the single
  source of truth for all three apps.
- External dependencies (catalog, identity, entitlement, DRM) are mocked
  behind ports in `adapters/mock/`. Stub at the boundary, never inside
  logic — no `if (DEMO)` branches.
- Per-app test commands: added to this file by plan 001.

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
