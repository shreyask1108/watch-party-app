# Plan 005 — Web Client (first demo)

**Status:** In progress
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

## Spec changes made before implementation
Approved by the user at the start of this plan, committed before the code:
- Invite route is `/wp/:token`, matching the links the party service issues
  (005 §1)
- Login asks for a display name for new accounts; register accepts an
  optional `displayName` (005 §4; 003 §1)
- `/create` lets the server decide eligibility: a non-subscriber's visit
  sends a create, and its `403 SUBSCRIPTION_REQUIRED` renders Upsell and
  emits `create_party_blocked` (005 §5.2)
- `GET /v1/me/parties` returns `createdToday` for the Home hero counts
  (005 §5.1; 003 §9a)
- Every `STATE` carries `content: Content | null`, so participants learn a
  newly selected title without reconnecting (002 §1.2, §1.3, §3.5)
- Resolved within existing specs: `4403` re-joins and goes home only on
  `410`; own drift instead of spread and a 0 ready count until plan 007;
  invite tokens kept per party for re-join (005 §8a, §8b, §9)

Party-service work these require:
- [x] Register accepts optional `displayName`
- [x] `createdToday` in `GET /v1/me/parties`
- [x] Protocol + realtime: `STATE` carries `content`

## Tests
- Component tests for host vs participant capability rendering
- Manual demo script in PR: two browsers, create → join → play/pause/seek

## Out of scope
Chat, reactions, presence indicators, grace countdown, end screen.

## Done when
Two browsers stay visibly in sync through play, pause, and seek, with the
debug overlay showing drift under 500ms.
