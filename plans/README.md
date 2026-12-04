# plans/

An implementation plan translates one **approved** technical spec into an
actionable sequence of work: task breakdown, ordering/dependencies, risks,
and open questions. A plan is not a spec — it doesn't redefine *what* is
being built, only *how and in what order* to build it.

## Lifecycle

A plan file should state its status near the top:

- `Draft` — being written, not yet ready to execute against
- `Approved` — reviewed and ready to implement from
- `In progress` — being executed; update the task checklist as work lands
- `Done` — implementation complete and matches the plan (or deviations are
  noted and reconciled)

## Numbering

Same convention as `specs/`: `NNN-<short-name>-plan.md`, numbered in
creation order. A plan typically references the spec number(s) it
implements (e.g. "Implements specs/technical/002-sync-engine.md").

## Before implementing

Do not create a plan here until the technical spec it's based on is marked
`Approved` in `specs/technical/`.
