# tests/

Split by feedback-loop speed, since each tier typically uses different
tooling and runs at a different cadence:

- `unit/` — fast, isolated, no I/O. Run on every save/commit.
- `integration/` — multiple components together (e.g. API + database).
  Run in CI on every push.
- `e2e/` — full user flows against a running system. Run before merge/deploy.

## Policy

Tests are added **per spec**, not upfront. When a technical spec is approved
and a plan is written for it, the plan should call out which acceptance
criteria (from the product spec) and which contracts/edge cases (from the
technical spec) need test coverage, and in which of the three tiers above.

No test framework or runner is chosen yet — that's a technical-spec decision
(see `specs/technical/`), not assumed here.
