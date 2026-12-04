# specs/

Specifications are the source of truth for this project. See `CLAUDE.md` at
the repo root for the full workflow.

- `product/` — *what* and *why*. User stories, flows, acceptance criteria.
  Written so a non-engineer could review and approve it.
- `technical/` — *how*. Architecture, data model, API/interface contracts,
  edge cases, alternatives considered. Written once the corresponding
  product spec is approved.

## Numbering

Files are numbered `NNN-<short-name>.md` in the order they're created
(`000`, `001`, `002`, ...). Numbers are permanent IDs — once a spec is
merged, its number is never reused or reassigned, even if the spec is later
superseded (mark it "Superseded by NNN" instead).

## Lifecycle

A spec file should state its status near the top: `Draft`, `In review`,
`Approved`, or `Superseded`. Only `Approved` specs should be the basis for a
plan in `../plans/`.
