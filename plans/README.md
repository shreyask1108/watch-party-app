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

## Build order

| Plan | Slice | Depends on | Branch |
|---|---|---|---|
| 001 | Scaffold | — | `feat/001-scaffold` |
| 002 | Sync engine (pure TS) | 001 | `feat/002-sync-engine` |
| 003 | Party service | 001 | `feat/003-party-service` |
| 004 | Realtime core | 001, 003 | `feat/004-realtime-core` |
| 005 | Web client — **first demo** | 002, 003, 004 | `feat/005-web-client` |
| 006 | Chat and reactions | 004, 005 | `feat/006-chat-reactions` |
| 007 | Presence, reconnect, hand-off | 004, 005 | `feat/007-presence-resilience` |
| 008 | Host grace and lifecycle | 007 | `feat/008-host-grace-lifecycle` |
| 009 | Feedback, CTA, analytics | 003, 008 | `feat/009-feedback-analytics` |
| 010 | E2E and load tests | 005–009 | `feat/010-e2e-load` |
| 011 | Deploy | 010 | `feat/011-deploy` |
| 012 | Ended-party guard (draft) | 006, 008 | `fix/012-ended-party-guard` |

002 and 003 are independent and can be built in either order.
