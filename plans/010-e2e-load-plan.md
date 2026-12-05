# Plan 010 — E2E and Load Tests

**Status:** Approved
**Implements:** `specs/technical/002-realtime-service.md` §12 (E2E),
`000-architecture.md` §12; product §8 (all ACs)
**Branch:** `feat/010-e2e-load`
**Depends on:** 005–009

## In scope
- [ ] Playwright with multiple browser contexts against docker-compose stack
- [ ] Drift sampler helper: reads `video.currentTime` from every context at
      the same instant, asserts spread
- [ ] One E2E test per product AC not already covered by integration tests;
      an AC → test traceability table in `tests/README.md`
- [ ] Network throttling via CDP for AC-3
- [ ] k6 WebSocket script: 10K connections across ~1K parties, steady commands
      and chat; report fan-out p99 and memory/connection
- [ ] CI: E2E on main; **drift assertion failure blocks merge**

## Done when
Every product acceptance criterion has a green automated test and the
traceability table has no gaps.
