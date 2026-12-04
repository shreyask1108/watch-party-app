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
- Tech stack, coding style, and test commands are intentionally **not**
  specified yet. This file stays stack-agnostic until the first technical
  spec (`specs/technical/000-architecture.md`) makes that decision — update
  this section once it does.

## Status
Project is in the specification phase. No application code has been written
yet. `specs/`, `plans/`, and `tests/` directories exist as scaffolding only.
