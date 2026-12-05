# Plan 005 — Web Client (first demo)

**Status:** Approved
**Implements:** `specs/technical/001-sync-engine.md` (integration),
`003-party-service.md` (client side), product FR-1–FR-5
**Branch:** `feat/005-web-client`
**Depends on:** 002, 003, 004

## Goal
**First demoable slice.** Log in, create a party, share the link, join from
another browser, and watch in sync with host controls.

## In scope
- [ ] `WsClient.ts`: connect with ticket, jittered exponential reconnect,
      honours `RECONNECT_HINT`, re-runs join on reconnect
- [ ] Wire `WsClient` → `SyncEngine` → `HlsPlayerAdapter`
- [ ] Zustand store subscribing to engine `SyncView` and party data
- [ ] Screens: login (email), home (create party **and the host's party
      list** — open parties with rejoin and copy-link, recent ended below),
      catalog picker,
      invite preview (unauthenticated), party room
- [ ] Party room: player, host controls (play/pause/seek, debounced seek bar),
      participant list, invite link copy, capacity display
- [ ] Participant view: no controls; capabilities from snapshot `you.isHost`
- [ ] Participant "Leave party" button (REST leave); host sees "End party" instead
- [ ] Admin accounts: no party UI; redirected to `/admin` placeholder
- [ ] Non-subscriber "Create party" → upsell screen
- [ ] Error handling for `PARTY_FULL`, `PARTY_ENDED`, `DEVICE_CONFLICT`
      (prompt + retry with `forceHandoff`)
- [ ] Debug overlay (toggle): drift, offset, seq — invaluable for the demo
- [ ] Subtitle/audio track selection is local only

## Tests
- Component tests for host vs participant capability rendering
- Manual demo script in PR: two browsers, create → join → play/pause/seek

## Out of scope
Chat, reactions, presence indicators, grace countdown, end screen.

## Done when
Two browsers stay visibly in sync through play, pause, and seek, with the
debug overlay showing drift under 500ms.
