# Plan 006 — Chat and Reactions

**Status:** Approved
**Implements:** `specs/technical/002-realtime-service.md` §5, §6; product FR-6
**Branch:** `feat/006-chat-reactions`
**Depends on:** 004, 005

## In scope
- [ ] Server chat path, all steps in §5: mute check, token bucket, code-point
      length cap, dedup, Snowflake `msgId`, RPUSH/LTRIM, PUBLISH, metadata-only event
- [ ] Last 50 messages in `SNAPSHOT`
- [ ] `GET /v1/parties/{id}/chat?before=&limit=50` (members only)
- [ ] Reactions: 400ms node-level batching, 8 `ReactionId`s (spec 002 §1.3), 10/s per user;
      client maps IDs to glyphs
- [ ] Host `MUTE` and `KICK` (kick uses `FORCE_DISCONNECT { KICKED }` and
      releases the seat)
- [ ] Client: chat panel, optimistic send matched on `clientMsgId`,
      "load more", reaction bar and floating reaction animation
- [ ] Client buffers inbound chat until snapshot is applied, merges by `msgId`
- [ ] Render text escaped; never as HTML

## Tests
Spec §12: chat order across nodes, dedup. Plus: rate limit, code-point cap
with emoji input, reaction batching collapses 500 events to ≤ 6 frames,
muted user rejected, XSS payload rendered inert.

## Done when
Three browsers see identical chat order; a reaction burst stays smooth.
