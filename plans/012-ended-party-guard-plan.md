# Plan 012 — Ended-party guard

**Status:** In progress (approved with heartbeats added to scope)
**Implements:** `specs/technical/002-realtime-service.md` §2, §5, §6, §7.1,
§9 step 5; prepares product spec §10 (display-name retention)
**Branch:** `fix/012-ended-party-guard`
**Depends on:** 006, 008

## Why

When a party ends, `end_party.lua` sets every party key to expire after
`EndedTTL`, 1 hour (`apps/realtime/internal/store/store.go:24`,
`end_party.lua:68`). Two writes can still happen after that and reset an
expiry to `PartyTTL`, 6 hours:

| Path | What happens after the end | Display names kept |
|---|---|---|
| Chat during the 10s close window | `handleChat` (`server/moderation.go:36`) and `chat.lua` never check status, so the message is stored and `chat.lua:15` sets the chat list to 6h | In each chat message |
| Connect with a ticket issued just before the end | `connect.lua` checks only that the state key exists, so the member goes back to `CONNECTED` and `connect.lua:29` sets profiles to 6h | In `party:{pid}:profiles` |

So display names can outlive the party by up to 6 hours, not 1. This plan
makes the 1-hour limit hold, so that product §10 can state it.

## Refusal rules

A party is **ended** when its state hash says `status = ENDED`. A missing
state key already counts as gone (`000-architecture.md` §8a). Once a party
is ended:

| Message | Refusal | Writes |
|---|---|---|
| WebSocket connect | Close `4403`: the same code as a missing party state (002 §2, 000 §8a). No `SNAPSHOT`, no `PRESENCE JOINED`. The client follows its existing `4403` path: reconnect returns `410 PARTY_ENDED` and it routes home (005 §8a, §9) | None: no member status, profile, heartbeat or `expected_reconnect` write, and no `ZREM seat:reconnect` or `ZADD heartbeats` |
| `CHAT` | `ERROR PARTY_ENDED`, `ref = clientMsgId`, message "This party has ended." (the sentence realtime already uses for this code) | None: no dedup key, no list push, no publish, no `chat_sent` event |
| `REACTION` | `ERROR PARTY_ENDED`, message "This party has ended." | Not added to the node's batch, so no `REACTIONS` frame and no `reactions` event |
| `HEARTBEAT` | None sent: heartbeats are fire-and-forget, so it is dropped silently | None: no heartbeat, watch-time or member write, and no `ZREM seat:reconnect` or `ZADD heartbeats` |

**Chat during the 10-second close window is refused.** The window exists
to deliver `PARTY_ENDED` and let open sockets close cleanly. Feedback goes
over REST and isn't affected. Clients route home on `ENDED` (005 §8.8), so
nobody is expected to chat in it; a client that hasn't processed
`PARTY_ENDED` yet gets the error.

Reactions are refused for the same reason. They store nothing in Redis, so
this is about consistency and analytics, not retention: a reaction after
the end should not produce a `REACTIONS` frame or a `reactions` event.

## How each check works

- **Connect and chat: in Lua, on the party's slot.** The check runs in
  the same script as the write, so it serializes with `end_party.lua`.
  Whichever runs second sees the other's result, and nothing written after
  the end can reset the expiry
- **Heartbeats: in Lua too.** `heartbeat.lua` checks status before its
  first write, so `party:{pid}:heartbeats` keeps the 1-hour expiry
  `end_party.lua` set
- **Chat and reactions: a fast path on the socket.** When a node delivers
  `PARTY_ENDED` it already marks the socket (`server/hub.go:215`,
  `endingPartyEnded`). Chat and reactions sent on a marked socket are
  refused without a Redis call. For chat this is only a shortcut: the Lua
  check is what guarantees the limit, because a message can arrive before
  this node has delivered `PARTY_ENDED`
- **Reactions and the race.** A reaction that reaches a node after the end
  but before that node delivers `PARTY_ENDED` is still batched. That's
  accepted: reactions are never stored, and the batch is at most 400ms

## In scope

- [ ] `connect.lua`: after the existing "state exists" check, read
      `status`; if `ENDED`, return `{'ENDED'}` before any write.
      `Store.Connect` maps `ENDED` to a new `ErrPartyEnded`; `ServeWS`
      closes `4403` ("party ended") for it, as it does for `ErrNotMember`.
      The Go side runs no `ZREM`/`ZADD` for it
- [ ] `chat.lua`: add `party:{pid}:state` as `KEYS[5]` (same `{pid}` slot
      as the other four). Before the membership check: missing state or
      `status = ENDED` → return `'PARTY_ENDED'`. `Store.AppendChat` maps it
      to `ErrPartyEnded`; `handleChat` sends `ERROR PARTY_ENDED` with
      `ref = clientMsgId`
- [ ] `handleChat`: refuse up front if the socket is marked
      `endingPartyEnded`
- [ ] `handleReaction`: refuse with `ERROR PARTY_ENDED` if the socket is
      marked `endingPartyEnded`, before validation and the rate limit
- [ ] `heartbeat.lua`: before any write, missing state or
      `status = ENDED` → return `{'ENDED'}`. The Go caller does nothing
      more for it: no reply, no `ZREM`/`ZADD`, no `drift_sample`
- [ ] `end_party.lua`: **no behaviour change.** It already sets `EndedTTL`
      on all seven party keys it is given (state, members, profiles,
      watched, heartbeats, chat, kicked). Update its header comment to say
      that no script may write a party key after `ENDED`, so the expiry it
      sets is final. The test below pins it
- [ ] Spec text in the same PR, committed before the code (see "Spec
      changes")

## Out of scope

- Deleting profiles or chat at the end instead of letting them expire
- Party service changes: join and reconnect already refuse `ENDED`

## Tests

Integration, Testcontainers Redis, in `apps/realtime/internal/server/`.
Each one fails on today's `main` and passes after the fix.

| Test | Steps | Asserts | Fails today because |
|---|---|---|---|
| `TestTicketIssuedBeforeEndCannotConnectAfter` (`connect_test.go`) | Claim a seat and issue a ticket; end the party; connect with the ticket | Socket closed `4403`; no `SNAPSHOT`; member status and profile unchanged; profiles TTL ≤ `EndedTTL`; no `heartbeats` sorted-set entry for that member | It connects, sets the member `CONNECTED` and sets profiles to 6h |
| `TestChatRefusedAfterEnd` (`chat_test.go`) | Two members connected; end the party; in the 10s window, send `CHAT` | `ERROR PARTY_ENDED` with `ref = clientMsgId`; chat list length unchanged; chat TTL ≤ `EndedTTL`; the other member gets no `CHAT`; no `chat_sent` event | The message is stored, broadcast and counted, and the list is set to 6h |
| `TestChatScriptRefusesEndedParty` (`chat_test.go`) | End the party, then call the store's `AppendChat` directly, as a node that hasn't delivered `PARTY_ENDED` yet would | `ErrPartyEnded`; list and TTL unchanged | `chat.lua` has no status check |
| `TestReactionRefusedAfterEnd` (`chat_test.go`) | End the party; in the 10s window, send `REACTION` | `ERROR PARTY_ENDED`; no `REACTIONS` frame within one window; no `reactions` event | The reaction is batched and published |
| `TestHeartbeatAfterEndKeepsExpiry` (`lifecycle_test.go`) | Member connected; end the party; in the 10s window, send `HEARTBEAT` | `party:{pid}:heartbeats` TTL ≤ `EndedTTL` and its value for the member unchanged | `heartbeat.lua:18` resets the key to 6h |
| `TestEndedPartyKeysExpireWithinAnHour` (`lifecycle_test.go`) | End a party with chat and members; then attempt a chat, a reaction, a heartbeat and a late connect | TTL of every party key (state, members, profiles, watched, heartbeats, chat, kicked) is > 0 and ≤ `EndedTTL` | Chat, heartbeat and connect reset their keys to 6h |

Existing tests that must still pass unchanged: `TestEndedSocketsCloseAfterLinger`,
`TestChatFromASocketWithoutASeatIsClosed`, `TestConnectRequiresTheSeatAndItsDevice`,
and the rest of the realtime suite.

## Spec changes

**In the implementation PR, committed before the code**, since these are
behaviour rules in `002-realtime-service.md`:

- §2, after step 4: "Party status `ENDED` → close `4403`, as for a missing
  party state. Nothing is written."
- §5, as a new first step: "Party status `ENDED` → `ERROR PARTY_ENDED`,
  including during the 10s close window (§9)." And the sentence after the
  steps becomes: "Steps 0 and 1 (re-checked), 4, 6 and 7 run in one Lua
  script."
- §6: "Once the party is `ENDED`, `REACTION` → `ERROR PARTY_ENDED`."
- §7.1: "Once the party is `ENDED`, a heartbeat writes nothing."
- §9 step 5, appended: "Nothing extends these TTLs: once `ENDED`, connect,
  chat and reactions are refused and heartbeats write nothing (§2, §5,
  §6, §7.1)."

**Once this plan's PR is merged**, product spec §10, replacing "Watch Party
stores **no PII**. Personal data stays in the identity service; all records
and analytics carry a pseudonymous `user_id`":

> Watch Party stores no email or other identity data: that stays in the
> identity service, and all records and analytics carry a pseudonymous
> `user_id`. Display names are user-provided. They are kept only in the
> party's live state, for chat and the participant list, and deleted at
> most one hour after the party ends.

Then `docs/hld.md` §4 ("Identity: never stored by Watch Party") gets the
same one-hour limit.

## Risks

- A client that sends chat in the 10s window now sees an error. The web
  client routes home on `ENDED`, and its `PARTY_ENDED` copy is "This party
  has ended" (005 §9), so the user sees the end message they would have
  seen anyway
- Adding a key to `chat.lua` changes its signature. It has one caller,
  `Store.AppendChat`

## Decisions

1. **`heartbeat.lua` after the end** (approved in review of PR #16). It
   reset `party:{pid}:heartbeats` to 6h during the 10s window, breaking
   002 §9 step 5. Now in scope: a heartbeat on an ended party writes
   nothing and gets no reply

## Done when

All six tests above pass, the full realtime suite passes, CI is green,
and 002 §2, §5, §6 and §9 carry the new rules. After merge, the product
§10 sentence above is proposed in its own PR.
