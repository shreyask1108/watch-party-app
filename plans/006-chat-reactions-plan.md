# Plan 006 — Chat and Reactions

**Status:** In progress
**Implements:** `specs/technical/002-realtime-service.md` §5, §6; product FR-6
**Branch:** `feat/006-chat-reactions`
**Depends on:** 004, 005

## In scope
- [x] Server chat path, all steps in §5: mute check, token bucket, code-point
      length cap, dedup, Snowflake `msgId`, RPUSH/LTRIM, PUBLISH, metadata-only event
- [x] Last 50 messages in `SNAPSHOT`
- [x] `GET /v1/parties/{id}/chat?before=&limit=50` (members only)
- [x] Reactions: 400ms node-level batching, 8 `ReactionId`s (spec 002 §1.3), 10/s per user;
      client maps IDs to glyphs
- [x] Host `MUTE` and `KICK` (kick uses `FORCE_DISCONNECT { KICKED }` and
      releases the seat)
- [x] Client: chat panel, optimistic send matched on `clientMsgId`,
      "load more", reaction bar and floating reaction animation
- [x] Client buffers inbound chat until snapshot is applied, merges by `msgId`
- [x] Render text escaped; never as HTML

## Spec changes made before implementation
Approved by the user at the start of this plan:
- `MUTE { userId, muted: boolean }`: absolute, never a toggle (002 §1.1, §5)
- A kick sticks: `party:{pid}:kicked`, refused by `claim_seat.lua` on join
  and reconnect with `403 KICKED` (000 §6; 002 §5; 003 §5.2, §11)
- Kick's durable record goes through the party service:
  `POST /internal/parties/{id}/participants/{userId}/removed` sets `left_at`
  and emits `participant_left { KICKED }` (003 §6b)

Clarified in the spec where it was silent:
- Chat errors carry `ref = clientMsgId`; the chat script touches one slot
  and makes list order equal publish order (002 §5)
- `msgId` uniqueness: realtime nodes lease Snowflake worker ids in Redis
  (002 §5, 000 §6)
- Chat history: JWT verified by realtime, response shape, routed same-origin
  (002 §5)
- `chat_sent` is published by realtime through its own Kafka producer
- Host moderation controls in the room (005 §8.2, §9)

Known gap, carried from plan 005 (005 §8b): a host sees someone who joined
after them only after their next snapshot (refresh or reconnect), so they
can't moderate that person until then. Plan 007's `PRESENCE JOINED` closes
it.

## Tests
Spec §12: chat order across nodes, dedup. Plus: rate limit, code-point cap
with emoji input, reaction batching collapses 500 events to ≤ 6 frames,
muted user rejected, XSS payload rendered inert.

## Done when
Three browsers see identical chat order; a reaction burst stays smooth.
