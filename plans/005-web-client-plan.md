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
- [x] `WsClient.ts`: connect with ticket, jittered exponential reconnect,
      honours `RECONNECT_HINT`, re-runs join on reconnect
- [x] Wire `WsClient` → `SyncEngine` → `HlsPlayerAdapter`
- [x] Zustand store subscribing to engine `SyncView` and party data
- [x] Screens: login (email), home (create party **and the host's party
      list** — open parties with rejoin and copy-link, recent ended below),
      catalog picker,
      invite preview (unauthenticated), party room
- [x] Party room: player, host controls (play/pause/seek, debounced seek bar),
      participant list, invite link copy, capacity display
- [x] Participant view: no controls; capabilities from snapshot `you.isHost`
- [x] Participant "Leave party" button (REST leave); host sees "End party" instead
- [x] Admin accounts: no party UI; redirected to `/admin` placeholder
- [x] Non-subscriber "Create party" → upsell screen
- [x] Error handling for `PARTY_FULL`, `PARTY_ENDED`, `DEVICE_CONFLICT`
      (prompt + retry with `forceHandoff`)
- [x] Debug overlay (toggle): drift, offset, seq — invaluable for the demo
- [x] Subtitle/audio track selection is local only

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
- Resolved within existing specs: own drift instead of spread and a 0 ready
  count until plan 007 (005 §8b)

Approved during PR #5 review:
- Reconnect never uses the invite: `POST /v1/parties/{id}/reconnect`
  re-mints a ticket from the session and party id, checked against current
  membership. Join and reconnect return `title` and `inviteUrl`. The client
  stores the party id only (003 §5, §5.3; 005 §8a, §9)
- Invite preview rate limit reads `X-Forwarded-For` only from a configured
  trusted proxy (003 §4)
- The live end-of-party toast is third person; Home keeps first person
  (005 §8.8)
- Later joiners in the host's list stay a documented gap until plan 007
  (005 §8b)

Party-service work these require:
- [x] Register accepts optional `displayName`
- [x] `createdToday` in `GET /v1/me/parties`
- [x] Protocol + realtime: `STATE` carries `content`
- [x] Reconnect endpoint; join/reconnect return `title`, `inviteUrl`
- [x] Trusted-proxy client IP for the preview rate limit
- [x] Client: reconnect by party id, no stored invite token; third-person live toast

Found while running the demo in real Chrome and fixed here:
- `HlsPlayerAdapter` reported the `waiting` event that browsers fire for
  every seek as a stall. The engine's recovery then seeked again, looping
  every ~70ms and counting each loop toward the 480p floor. A `waiting`
  during a seek now counts only if the seek target isn't buffered (seek
  still running after 500ms, or completes without playable data)

## Tests
- Component tests for host vs participant capability rendering
- Manual demo script in PR: two browsers, create → join → play/pause/seek

## Out of scope
Chat, reactions, presence indicators, grace countdown, end screen.

## Done when
Two browsers stay visibly in sync through play, pause, and seek, with the
debug overlay showing drift under 500ms.
