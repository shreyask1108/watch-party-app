# 003 — Party Service

**Status:** Approved
**Implements:** product spec FR-1, FR-2, FR-3, FR-9; AC-9–AC-13
**Location:** `apps/party/` (Java 21, Spring Boot 3)

Stateless REST service: auth, party creation, invites, join and seat claims,
content validation, feedback, and party finalization. Owns Postgres.

---

## 1. Authentication

- `IdentityPort` (mock: `adapters/mock`) handles registration and login,
  issuing an HS256 JWT with `sub = user_id`, `role = USER | ADMIN`, 24h expiry
- `role` comes from the identity record. Registration always creates `USER`;
  `ADMIN` accounts exist only in seed data (`users.json`)
- Mock auth: `POST /v1/auth/register { email, displayName? }` and
  `POST /v1/auth/login { email }` → `{ token, userId, displayName }`.
  `displayName` is optional, trimmed, 1–40 characters (else
  `400 VALIDATION_FAILED`); without it the name is derived from the email's
  local part
  No password, no OTP — this is a stub standing in for the identity service
- Every non-public endpoint validates the JWT. The validation path is
  production-shaped; only issuance is mocked
- **Email is held only by the mock identity adapter**, never by party-service
  tables
- The mock adapter persists accounts in Postgres, in its own `identity_mock`
  schema (§8a), so registrations survive restarts. Party tables never join to
  it; party code reaches it only through `IdentityPort`
- The identity record also carries `region` (ISO 3166-1 alpha-2) and `age`,
  used for content region and age checks (§3, §5, §6). Party service reads
  them through `IdentityPort` at check time and **never stores them**. Mock
  registration defaults to `region = IN`, `age = 18`

## 2. Endpoints

### Public
| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/auth/register` | Mock signup |
| `POST` | `/v1/auth/login` | Mock login |
| `GET` | `/v1/invites/{token}` | Unauthenticated party preview |

### Authenticated
| Method | Path | Purpose |
|---|---|---|
| `GET` | `/v1/catalog?cursor=` | Party-eligible titles for the lobby picker (§9c) |
| `GET` | `/v1/content/{id}/playback` | The caller's own playback URL (§9d) |
| `POST` | `/v1/parties` | Create (subscriber only) |
| `POST` | `/v1/parties/{id}/join` | First join: claim a seat with the invite, get a WS ticket |
| `POST` | `/v1/parties/{id}/reconnect` | Member only: a fresh WS ticket, no invite (§5.3) |
| `POST` | `/v1/parties/{id}/invite/rotate` | Host: revoke and regenerate link |
| `POST` | `/v1/parties/{id}/feedback` | Rating + comment |
| `GET` | `/v1/me` | `{ userId, displayName, isSubscriber, role }` |
| `GET` | `/v1/me/parties` | Host's open parties + recently ended, and parties awaiting the caller's rating (§9a) |
| `POST` | `/v1/events/cta` | Client-reported CTA impression or click (§9f) |
| `POST` | `/v1/me/subscription` | **Mock adapter only:** start the caller's subscription (§9e) |
| `DELETE` | `/v1/parties/{id}/participants/me` | Participant leaves; seat freed immediately (§9b) |

### Internal (realtime → party, network-restricted)
| Method | Path | Purpose |
|---|---|---|
| `POST` | `/internal/content/validate` | Entitlement + `party_enabled` for SELECT_CONTENT |
| `POST` | `/internal/parties/{id}/finalize` | Write `left_at`, `watched_ms`, `end_reason`, `peak_participants`; mark `ENDED` (§6a) |
| `POST` | `/internal/parties/{id}/participants/{userId}/removed` | Host kicked a participant: `left_at`, `participant_left { KICKED }` (§6b) |

## 3. Create party

`POST /v1/parties`, header `Idempotency-Key` (required)

```json
{ "contentId": "bbb" | null, "capacity": 20, "title": "Friday night" }
```

Steps, in order:

1. Validate JWT → `user_id`; `role == ADMIN` → `403 ADMIN_ACCOUNT`
2. Idempotency: `GET idem:{key}` → if present and `user_id` matches, return
   stored response. Different user with same key → `422 IDEMPOTENCY_KEY_REUSED`.
   If absent, claim it with an in-flight marker
   `SET idem:{key} "{user_id}|PENDING" NX EX 30`; losing the `NX` race, or
   finding the caller's own marker, → `409 IDEMPOTENCY_IN_PROGRESS`. Any
   error response before step 10 deletes the marker. The 30s TTL means a
   crashed request can't block the key forever
3. `EntitlementPort.isSubscriber(user_id)` → false → `403 SUBSCRIPTION_REQUIRED`;
   emit `create_party_blocked`
4. Rate limit: active hosted parties < 3 **and** parties created today < 10 →
   else `429 HOST_LIMIT`
5. If `contentId`: `CatalogPort.get` → exists, `type == VOD`, `partyEnabled`,
   region and age rating pass → else `422` with specific reason
6. `2 ≤ capacity ≤ 100` → else `422 INVALID_CAPACITY` (reject, never clamp)
7. Generate `party_id` (Snowflake) and `invite_token` (128-bit CSPRNG, base62)
8. **Postgres transaction:** insert `parties` row
9. **After commit**, seed Redis (`000-architecture.md` §6):
   `state` with `status = READY` if content else `LOBBY`, `seq = 0`,
   `host_user_id`, `capacity`, `duration_ms`, `content` (metadata JSON, or
   `""`), `peak_participants = 0`; `invite:{token}`; empty members.
   First, as a separate command (`000` §6), schedule the empty-party check:
   `ZADD idle:deadlines NX (Redis TIME + 10 min) party_id`. If nobody has
   entered by then, realtime's idle sweeper ends the party `ABANDONED`
   (`002-realtime-service.md` §8), which frees the host's active-party slot.
   `NX` leaves an existing deadline alone. The entry is harmless once
   someone is in the room: the sweeper re-checks and drops it
10. Replace the marker with the response at `idem:{key}` (24h)
11. Kafka `party_created`
12. `201`:

```json
{ "partyId": "…", "inviteUrl": "https://…/wp/{token}", "status": "LOBBY" }
```

**Postgres before Redis.** If step 9 fails, the party exists durably; the
first join rehydrates Redis from Postgres (§5.1). A Redis blip costs latency,
not a lost party.

## 4. Invite preview

`GET /v1/invites/{token}` — **no auth**. Rate limited 30/min per client IP.

**Client IP.** The request's peer address, unless that peer is a trusted
proxy (`TRUSTED_PROXIES`: IP addresses or hostnames, e.g. the nginx
container `web`). Only then is `X-Forwarded-For` used, taking its rightmost
entry: the address the trusted proxy itself saw. A client talking to the
service directly can't spoof the header to dodge the limit, because its
header is ignored. nginx overwrites the header with `$remote_addr`, so a
value the client sends through nginx is discarded too.

```json
{ "partyId": "…", "title": "Friday night", "hostDisplayName": "Ravi",
  "content": { "title": "Big Buck Bunny", "posterUrl": "…" } | null,
  "participantCount": 3, "capacity": 20, "status": "PLAYING" }
```

Unknown or revoked token → `404` with a generic message. Never reveal whether
a party existed.

A successful preview emits `invite_opened { inviteToken }` with no user
(`004-analytics.md` §3): the first stage of the participant funnel.

## 5. Join

`POST /v1/parties/{id}/join`

```json
{ "inviteToken": "…", "deviceId": "…", "deviceLabel": "Chrome on Mac",
  "forceHandoff": false }
```

`deviceLabel` is optional, ≤ 40 characters, chosen by the client (e.g. from
the user agent). It is shown **only to the same user**, in the hand-off
prompt, and never appears in `Participant` or any broadcast.

1. JWT → `user_id`; `role == ADMIN` → `403 ADMIN_ACCOUNT`
2. `invite:{token}` resolves to `id` → else `403 INVALID_INVITE`
3. Party status `ENDED` → `410 PARTY_ENDED` (client routes to content page).
   Status is read from Redis state; if the state key has expired, the
   Postgres row is authoritative (`finalize` sets `status = ENDED`, §6a)
4. Region and age checks against the current content, if any
4a. **Holdout** (`004-analytics.md` §5). Only for a first join: the caller
   is not a subscriber and has no `participants` row for this party, and
   now is before `HOLDOUT_ENDS_AT`. The arm comes from `HoldoutPort`
   (`hash(HOLDOUT_SALT ‖ user_id) mod 100 < HOLDOUT_PCT`; the mock reads
   `users.json`'s `inHoldout` for seeded users). Emit
   `experiment_exposure { experiment: party_invite_holdout, arm, inviteToken }`
   for either arm. `HOLDOUT` → `403 HOLDOUT`, no seat claimed, with the
   plain content link instead of the party:
   `{ "code": "HOLDOUT", "message": "…", "content": { "id", "title", "posterUrl" } | null, "contentUrl": "https://…/content/{id}" | null }`.
   `contentUrl` stands in for the regular player's link to the title
   (`PUBLIC_WEB_URL/content/{id}` here); both are null if no title is
   selected yet
5. **Atomic seat claim** — `claim_seat.lua` (§5.2)
6. Insert `participants` row; if it already exists (a rejoin), clear
   `left_at`
7. Issue ticket: random 128-bit,
   `SET wsticket:{t} '{"pid","userId","deviceId","displayName"}' EX 60`.
   `displayName` comes from `IdentityPort`; realtime stores it on the
   participant's profile and never calls identity itself
8. Kafka `participant_joined { inviteToken, isSubscriber, rejoin }`, and
   `handoff` if the claim took the seat from another device
9. `200 { "wsUrl": "wss://…/ws", "ticket": "…", "title": "Friday night" | null,
   "inviteUrl": "https://…/wp/{token}" }`. `title` and `inviteUrl` (the
   party's *current* link) are for the room header and its copy button

The invite is needed **only for the first join**. Every later connection
(refresh, reconnect, network drop) uses §5.3, which checks membership
instead.

After join the member is `JOINING`: the seat is held and counts toward
capacity and `peak_participants`, but realtime leaves the member out of
`participants` until the WebSocket connects (`000-architecture.md` §8a). If
the party's Redis state is gone by the time the client connects, realtime
closes `4403`; if Redis is unreachable, `1013`. Either way the client calls
reconnect (§5.3), which returns a new ticket, `403 NOT_PARTICIPANT` (the seat
is gone), or `410 PARTY_ENDED`.

### 5.3 Reconnect

`POST /v1/parties/{id}/reconnect`

```json
{ "deviceId": "…", "deviceLabel": "Chrome on Mac", "forceHandoff": false }
```

A fresh WebSocket ticket for someone who is already in the party, from
their own session and the party id. No invite token: a rotated invite link
never locks out people already in the room.

1. JWT → `user_id`; `role == ADMIN` → `403 ADMIN_ACCOUNT`
2. Party unknown → `404 NOT_FOUND`. Status `ENDED` (Redis, else the
   Postgres row) → `410 PARTY_ENDED`
3. **Membership:** `claim_seat.lua` in reconnect mode. It never adds a seat:
   no entry in `party:{pid}:members` (the participant role, `000` §4a) →
   `403 NOT_PARTICIPANT`. A member keeps the seat exactly as §5.2 does:
   same device → OK; `RECONNECTING` → OK on any device; another device →
   `409 DEVICE_CONFLICT` unless `forceHandoff`
4. Issue ticket (as §5 step 7)
5. `200` with the same body as join. A `forceHandoff` that took the seat
   from another device emits `handoff`

The seat holds during the 60s reconnect window, so a dropped connection
always gets back in. Once the seat is gone (left, removed, seat hold
expired, or party state expired) the user needs the invite link again: that
is a new join. No Kafka event: a reconnect is not a join, so network blips
don't inflate the invite funnel.

### 5.1 Rehydration
If `party:{pid}:state` is missing but Postgres has an active party, rebuild
state from the row (`status = LOBBY|READY`, `seq = 0`, `content` from the
catalog) before claiming. `peak_participants` restarts at 0.
Guarded with `SET rehydrate:{pid} NX PX 5000`. Rehydration seeds through the
same path as create, so it schedules the empty-party check too (§3 step 9).

### 5.2 `claim_seat.lua`

```
if SISMEMBER party:{pid}:kicked user_id: return KICKED   // removed by the host
member = HGET members user_id
if member exists:
  if member.device == device: return OK (rejoin, same seat)
  if member.status == RECONNECTING: update device; return OK
  if not forceHandoff: return DEVICE_CONFLICT(member.label)
  set member = "{device}|HANDOFF_PENDING|{label}"
  HSET state expected_reconnect:{user_id} (redis TIME ms + 60000)
  PUBLISH party:{pid} {target: {userId, deviceId: old device},
                       message: FORCE_DISCONNECT {reason: HANDOFF}}
  return OK
if HLEN members >= capacity: return PARTY_FULL
HSET members user_id "{device}|JOINING|{label}"
HSET state peak_participants max(peak_participants, HLEN members)
return OK
```

The peak is raised here, where seats are added, not on WebSocket connect: a
reconnect isn't a new participant, and a seat claimed but never connected
still counted toward capacity.

Members values are `device_id|status|label` (`000-architecture.md` §6);
`label` may be empty. Seats are keyed on `user_id`. Rejoin, hand-off, and
seat-hold reconnect never change the count.

`expected_reconnect:{user_id}` holds a **deadline**, not a flag. Readers treat
it as absent once the deadline has passed, and realtime deletes it when the
new device connects. A flag that never cleared would make a later, genuine
disconnect skip the seat hold or host grace.

Targeted publishes use the channel envelope in `002-realtime-service.md` §4.

| Lua result | HTTP |
|---|---|
| `OK` | `200` |
| `PARTY_FULL` | `409 PARTY_FULL` |
| `DEVICE_CONFLICT` | `409 DEVICE_CONFLICT`, body adds `deviceLabel` (the other device's label, or `null`) — client prompts, retries with `forceHandoff: true` |

## 6. Content validation (internal)

`POST /internal/content/validate { partyId, contentId, hostUserId }`

Re-checks at selection time, since content can be chosen after creation:
host still subscribed, title exists, VOD, `partyEnabled`, host region and
age. Returns `{ ok, content: Content }` (metadata only, shape in
`002-realtime-service.md` §1.3; no playback URL) or `{ ok: false, reason }`,
where `reason` is a content error code from §11.

`reason` is for realtime, not for end users. Realtime never forwards it: it
sends `ERROR INVALID_COMMAND` with a short user-facing sentence mapped from
`reason` (`002-realtime-service.md` §3.5), never a raw internal error message
(`000-architecture.md` §8a).

On success, also writes `content_id` to the `parties` row (and `status =
READY` if it was `LOBBY`), so Postgres never keeps a stale title after
`SELECT_CONTENT` and rehydration (§5.1) restores the current one.

## 6a. Finalize (internal)

`POST /internal/parties/{id}/finalize` → `204`

```json
{ "reason": "HOST_ENDED", "peakParticipants": 6,
  "participants": [ { "userId": "u_ravi", "watchedMs": 412000 } ] }
```

One transaction:
- `parties`: `status = ENDED`, `ended_at = now()` (if not already set),
  `end_reason`, `peak_participants`
- `participants`: `watched_ms` for each listed user; `left_at = now()` where
  still null

`participants` may be empty (until watch time is tracked); `left_at` is still
set for every row where it is null, so no row is left open.

Idempotent: a second call for an ended party changes nothing and returns
`204`. Unknown party → `404 NOT_FOUND`.

Events, only when this call ends the party (its update moves `ended_at`
from null), so retries never double-count (`004-analytics.md` §3):
- `party_ended { reason, durationMs, peakParticipants }`, with
  `durationMs = ended_at − created_at` from the row. Realtime passes the
  reason through and no longer emits `party_ended` itself
  (`002-realtime-service.md` §9)
- One `watch_time { watchedMs, contentDurationMs }` per `participants` row,
  with its final `watched_ms`; `contentDurationMs` from the catalog, or
  null if no title was selected

Both are published only after the transaction commits, so a failed commit
followed by a retry can't emit twice.

## 6b. Participant removed (internal)

`POST /internal/parties/{id}/participants/{userId}/removed` → `204`

Called by realtime after a host `KICK` (`002-realtime-service.md` §5), which
has already released the seat. The party service stays the only writer of
participant rows and participant events:

- `participants.left_at = now()` where still null. This also ends the
  user's playback-URL access (§9d)
- Kafka `participant_left { reason: KICKED }`, only if `left_at` was set by
  this call

Idempotent: a repeat changes nothing and returns `204`. Unknown party →
`404 NOT_FOUND`.

## 7. Feedback

`POST /v1/parties/{id}/feedback { rating: 1..5, comment?: string ≤ 1000 }`

- Caller must be a participant of the party
- Accepted while party is `CONTENT_ENDED` or within 1h of `ENDED`
- Upsert on `(party_id, user_id)` — retries are idempotent
- Kafka `feedback_submitted { rating, comment }` (`004-analytics.md` §3).
  `comment` is the stored text, trimmed, or `null` if none was given. It is
  free text addressed to Hotstar, never chat, and analytics stores it
  detached from its author

## 8. Postgres schema

```sql
CREATE TABLE parties (
  id              BIGINT PRIMARY KEY,               -- Snowflake
  host_user_id    TEXT        NOT NULL,
  title           TEXT,
  content_id      TEXT,
  capacity        SMALLINT    NOT NULL CHECK (capacity BETWEEN 2 AND 100),
  status          TEXT        NOT NULL,
  invite_token    TEXT        NOT NULL UNIQUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at        TIMESTAMPTZ,
  end_reason      TEXT,
  peak_participants SMALLINT
);
CREATE INDEX parties_host_active ON parties (host_user_id) WHERE ended_at IS NULL;
CREATE INDEX parties_host_created ON parties (host_user_id, created_at);

CREATE TABLE participants (
  party_id        BIGINT      NOT NULL REFERENCES parties(id),
  user_id         TEXT        NOT NULL,
  joined_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  left_at         TIMESTAMPTZ,
  watched_ms      BIGINT      NOT NULL DEFAULT 0,
  was_subscriber  BOOLEAN     NOT NULL,
  PRIMARY KEY (party_id, user_id)
);

CREATE TABLE feedback (
  party_id        BIGINT      NOT NULL REFERENCES parties(id),
  user_id         TEXT        NOT NULL,
  rating          SMALLINT    NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment         TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (party_id, user_id)
);
```

Migrations: Flyway, `apps/party/src/main/resources/db/migration/`.

**Database user.** The service connects as its own least-privilege role,
`party`, never as a superuser (a superuser bypasses every grant). The role
owns the service's schemas (`public`, `identity_mock` §8a) and has no
grants on the `analytics` schema (`004-analytics.md` §7). It is created,
with the `analytics` role, by the idempotent setup script
`infra/postgres/init.sql`, which creates the `analytics` schema first (owned
by the analytics role, so `party` can never pre-create it, and refuses to
adopt one it didn't create) and hands over objects a superuser created in a
database migrated before the script existed. Locally the role also has
CREATE on the database, because its Flyway migrations create a schema; in
production, schema creation belongs to a separate migration role, not the
app role (plan 011).

**No PII columns.** `user_id` is pseudonymous; display names and email come
from `IdentityPort` at read time.

## 8a. Mock identity schema

Owned by the mock identity adapter, standing in for the identity service's
own database. Flyway creates it alongside the party schema for convenience;
nothing in the party schema references it.

```sql
CREATE SCHEMA identity_mock;
CREATE TABLE identity_mock.subscriptions (   -- started through §9e
  user_id       TEXT PRIMARY KEY,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE identity_mock.users (
  user_id       TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,   -- normalized: trimmed, lower-case
  display_name  TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('USER', 'ADMIN')),
  region        TEXT NOT NULL,
  age           SMALLINT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

Seed users from `users.json` are upserted at startup. The mock
`EntitlementPort` answers "subscriber" if the seed says so or the user has
a `subscriptions` row; seeding never removes a row, so a subscription
survives restarts.

## 9. Invite rotation

`POST /v1/parties/{id}/invite/rotate` — host only.
New token; `DEL invite:{old}`; `SET invite:{new}`; update row. Connected
participants are unaffected.

## 9a. My parties

`GET /v1/me/parties`

```json
{ "open": [
    { "partyId": "…", "title": "Friday night", "status": "PLAYING",
      "content": { "id": "bbb", "title": "Big Buck Bunny", "posterUrl": "…" } | null,
      "participantCount": 4, "capacity": 20,
      "inviteUrl": "https://…/wp/{token}", "createdAt": "…" } ],
  "createdToday": 2,
  "recent": [
    { "partyId": "…", "title": "…", "endedAt": "…", "endReason": "HOST_ENDED",
      "peakParticipants": 6, "feedbackOpen": true, "rated": false } ],
  "feedbackDue": [
    { "partyId": "…", "title": "Friday night",
      "content": { "id": "bbb", "title": "Big Buck Bunny", "posterUrl": "…" } | null,
      "endedAt": "…", "feedbackClosesAt": "…" } ] }
```

- `open`: `host_user_id = me AND ended_at IS NULL`, newest first. Uses the
  existing `parties_host_active` index. At most 3 by the host limit. A party
  whose live state (Redis) is already `ENDED` is never in `open`: realtime
  announces an end before finalize records it (002 §9), and Home loads in
  that gap. When the response finds such a party, it waits up to 500ms for
  finalize to record the end, then reads `recent` and `feedbackDue`, so the
  party appears there in the same response. If the end isn't recorded within
  the wait, the party is in neither list until it is
- `participantCount` read live from Redis (`HLEN party:{pid}:members`);
  if Redis is unavailable, return the list with `participantCount: null`
  rather than failing the whole response
- `recent`: last 10 ended in the past 7 days, no invite link
- `feedbackOpen`: now is within 1h of `endedAt` (§7's window); `rated`: the
  caller has a `feedback` row for the party
- `feedbackDue`: parties the caller took part in, in any role (a
  `participants` row), that ended within the last hour and that the caller
  hasn't rated, newest first. `recent` lists only parties the caller
  hosted, so this is what drives Home's rating card for participants too
  (`005-ui.md` §5.1). Server-driven, so it survives refresh and devices
- `createdToday`: parties the caller created today, by the same calendar-day
  rule as `HOST_LIMIT` (Asia/Kolkata, §11). With `open.length` it lets Home
  show both FR-1 caps; the server stays the only enforcer
- The host's Rejoin uses the normal join endpoint with the party's current
  token, as a first join from that page. No special path

Requires adding `peak_participants SMALLINT` to `parties`, written by
`/internal/parties/{id}/finalize`.

## 9e. Mock subscription

`POST /v1/me/subscription` → `200 { "isSubscriber": true }`

Exists only with the mock adapters: it stands in for the external
subscription service, so a demo can show a conversion. It records the
caller in `identity_mock.subscriptions` (§8a), which the mock
`EntitlementPort` reads, so the normal `isSubscriber` checks see the change
with no special path. On the first subscription it emits
`subscription_started` on topic `subscription.events` (`004-analytics.md`
§3), as the subscription service would; a repeat changes nothing and emits
nothing. A seeded subscriber gets `200 { "isSubscriber": true }` with no row
and no event: they didn't start a subscription. `ADMIN` → `403
ADMIN_ACCOUNT`.

## 9f. CTA events

`POST /v1/events/cta { "surface": "CONTENT_END" | "CREATE_BLOCKED", "action": "SHOWN" | "CLICKED", "partyId"?: "…" }` → `204`

Emits `cta_shown` or `cta_clicked { surface, clientReported: true }` for the
caller, with `party_id` when given (`004-analytics.md` §1, §3). Unknown
`surface` or `action`, or a non-numeric `partyId` → `400
VALIDATION_FAILED`. `ADMIN` → `403 ADMIN_ACCOUNT` (admins never see a
subscribe prompt). The party service only stamps these: their content is
the client's report.

## 9b. Leave

`DELETE /v1/parties/{id}/participants/me` → `204`

1. Caller is host → `409 HOST_CANNOT_LEAVE` (host ends the party instead)
2. `release_seat.lua` (party keys only): `HDEL members user_id`; set
   `ready = false` on the user's profile, keeping `muted`. Then, as a separate
   command, `ZREM seat:reconnect pid:user_id` (`000-architecture.md` §6)
3. Publish `PRESENCE LEFT` and a targeted `FORCE_DISCONNECT { reason: LEFT }`
   to any open socket for that user (envelope: `002-realtime-service.md` §4).
   The party service does not know `muted` or `ready`, so the `LEFT`
   participant carries `displayName` from `IdentityPort` and defaults for the
   rest; receivers of `LEFT` use only `participant.userId`
4. Set `participants.left_at`; Kafka `participant_left { reason: LEFT }`.
   `watchedMs` is omitted: it lives in Redis and is flushed by realtime

Steps 3–4 run only if step 2 removed a member. Idempotent: leaving a party
you're not in (or an unknown party) returns `204`. The WebSocket
`LEAVE` message calls the same Lua script.

## 9c. Catalog

`GET /v1/catalog?cursor=`

```json
{ "items": [
    { "id": "bbb", "title": "Big Buck Bunny", "durationMs": 634584,
      "posterUrl": "https://…" } ],
  "nextCursor": "20" | null }
```

- Lists only titles the **caller** could select: `type == VOD`,
  `partyEnabled`, available in the caller's region, and `minAge` ≤ the
  caller's age (the same rules as §3 step 5)
- Catalog order, 20 per page. `nextCursor` is opaque to clients; `null` on
  the last page. A malformed cursor → `400 VALIDATION_FAILED`
- No `playbackUrl`: in production that is a signed, party-scoped URL, issued
  only through content selection (§6)

## 9d. Playback URL

`GET /v1/content/{id}/playback`

```json
{ "playbackUrl": "https://…/master.m3u8", "expiresAt": "2026-12-05T11:00:00Z" }
```

- Each viewer fetches their own URL. In production it is signed per user and
  short-lived, so it is never stored in shared state or broadcast
  (`002-realtime-service.md` §1.3). The client's `resolveSource` calls this
- Caller must have an open seat (`participants.left_at IS NULL`) in a party
  that is not ended and whose `content_id` is `{id}` → else
  `403 NOT_PARTICIPANT`, which also covers an unknown `{id}`
- Region and age checks against the caller → `403 REGION_RESTRICTED` /
  `403 AGE_RESTRICTED`
- URL and expiry come from `PlaybackPort` (`000-architecture.md` §9). The mock
  returns the catalog's `playbackUrl` with `expiresAt = now + 1h`

## 10. Mock adapters

`adapters/mock/` — shared seed data, loaded by both services where needed.

| File | Contents |
|---|---|
| `catalog.json` | ~8 titles: `id`, `title`, `type`, `durationMs`, `posterUrl`, `playbackUrl`, `partyEnabled`, `minAge`, `regions[]`. At least one `partyEnabled: false` and one `minAge: 18` for negative tests |
| `users.json` | Seeded users with `isSubscriber`, `role`, `region`, and `age`. At least: one subscriber, one non-subscriber, one `ADMIN`, one user under 18, and users flagged `inHoldout` for the conversion demo |

Media: Blender open movies and public test HLS streams only.

`HoldoutPort` (holdout arm, `004-analytics.md` §5): the production adapter
is the salted hash; the mock uses a seeded user's `inHoldout` flag and the
hash for everyone else. The hash is SHA-256 over the UTF-8 bytes of
`HOLDOUT_SALT` immediately followed by the user id; its first 8 bytes, read
as an unsigned big-endian integer, mod 100. Config: `HOLDOUT_PCT` (10),
`HOLDOUT_SALT`, `HOLDOUT_ENDS_AT` (2027-03-05). `HOLDOUT_ENDS_AT` is a date,
meaning the start of that day in Asia/Kolkata (the host-limit calendar), or
an ISO-8601 instant used as given; assignment stops at that moment.

## 11. Errors

All errors: `{ "code": "…", "message": "…" }` with a stable `code` the client
switches on. Messages are user-presentable. Codes are part of the API
contract: clients switch on `code`, never on HTTP status or message text.

| Code | HTTP | Raised by |
|---|---|---|
| `VALIDATION_FAILED` | 400 | Any: malformed body, missing or out-of-range field |
| `IDEMPOTENCY_KEY_REQUIRED` | 400 | Create: no `Idempotency-Key` header |
| `UNAUTHORIZED` | 401 | Any authenticated endpoint: missing, invalid, or expired JWT |
| `ADMIN_ACCOUNT` | 403 | Create, join, mock subscription, CTA events: caller has `role = ADMIN` |
| `SUBSCRIPTION_REQUIRED` | 403 | Create: caller is not a subscriber. Also a validate `reason` |
| `INVALID_INVITE` | 403 | Join: token unknown, revoked, or for another party |
| `KICKED` | 403 | Join, reconnect: the host removed this user from the party (`002` §5) |
| `NOT_HOST` | 403 | Rotate: caller is not the host |
| `HOLDOUT` | 403 | Join: caller is in the conversion holdout (§5 step 4a); body adds `content` and `contentUrl` |
| `NOT_PARTICIPANT` | 403 | Feedback: caller never joined the party. Playback: no open seat in a live party showing that title. Reconnect: caller holds no seat |
| `REGION_RESTRICTED` | 422 create, 403 join and playback | Title not available in the caller's region. Also a validate `reason` |
| `AGE_RESTRICTED` | 422 create, 403 join and playback | Caller below the title's `minAge`. Also a validate `reason` |
| `NOT_FOUND` | 404 | Preview: unknown or revoked token (generic message). Unknown party on rotate, feedback, validate, finalize, reconnect |
| `ACCOUNT_NOT_FOUND` | 404 | Mock login: no account for that email |
| `ACCOUNT_EXISTS` | 409 | Mock register: email already registered |
| `IDEMPOTENCY_IN_PROGRESS` | 409 | Create: same key is still being processed |
| `PARTY_FULL` | 409 | Join |
| `DEVICE_CONFLICT` | 409 | Join, reconnect: seat held by another device; body adds `deviceLabel` |
| `HOST_CANNOT_LEAVE` | 409 | Leave: caller is the host |
| `FEEDBACK_CLOSED` | 409 | Feedback: party not `CONTENT_ENDED`, and not within 1h of `ENDED` |
| `PARTY_ENDED` | 410 | Join, reconnect |
| `IDEMPOTENCY_KEY_REUSED` | 422 | Create: key already used by another user |
| `INVALID_CAPACITY` | 422 | Create: capacity outside 2–100 |
| `CONTENT_NOT_FOUND` | 422 | Create: unknown `contentId`. Also a validate `reason` |
| `CONTENT_NOT_VOD` | 422 | Create: title is not VOD. Also a validate `reason` |
| `CONTENT_NOT_PARTY_ENABLED` | 422 | Create: title lacks group-viewing rights. Also a validate `reason` |
| `HOST_LIMIT` | 429 | Create: 3 active or 10 today (calendar day, Asia/Kolkata) |
| `RATE_LIMITED` | 429 | Preview: over 30/min for this IP |
| `UNAVAILABLE` | 503 | Any: Postgres or a required Redis call unreachable; retry |
| `INTERNAL` | 500 | Any: unexpected failure |

## 12. Test plan

### Unit
| Test | Asserts |
|---|---|
| capacity bounds | 1 and 101 rejected; 2 and 100 accepted |
| token format | 22-char base62, unique across 10K generations |
| host limits | 4th concurrent and 11th daily create → `HOST_LIMIT` |

### Integration (Testcontainers Postgres + Redis)
| Test | Asserts |
|---|---|
| non-subscriber create | `403 SUBSCRIPTION_REQUIRED`, event emitted (AC-12) |
| idempotent create | same key twice → one party, identical response |
| capacity | 100-cap party admits 100, 101st → `PARTY_FULL` (AC-9) |
| last-seat race | 20 concurrent joins for 1 seat → exactly 1 succeeds (AC-10) |
| rejoin | same user + device rejoins → count unchanged |
| hand-off | second device without force → `DEVICE_CONFLICT`; with force → OK, count unchanged (AC-13) |
| ended party | join → `410` |
| revoked token | old token → `403`; preview → `404` |
| Redis rehydration | delete state key; join rebuilds it from Postgres |
| content validation | `partyEnabled: false` and age-restricted titles rejected with specific reasons |
| feedback upsert | two submissions → one row, latest values |
| no PII | schema inspection: no email/phone/name columns |
| my parties | host with 2 open + 1 ended sees 2 in `open`, 1 in `recent`; another user's parties never appear (AC-16) |
| my parties, end not yet recorded | a party `ENDED` in Redis with `ended_at` still null is not in `open`; if finalize records it within the wait, the same response has it in `recent` and `feedbackDue`, else in neither |
| my parties, Redis down | list returned with `participantCount: null` |
| leave | participant leaves full party → seat freed → new user admitted (AC-17) |
| host leave | `409 HOST_CANNOT_LEAVE` |
| admin cannot participate | admin token on create or join → `403 ADMIN_ACCOUNT` |
| peak participants | 3 joins + 1 leave + 1 rejoin → `peak_participants = 3` |
| ticket payload | ticket JSON carries `displayName` from identity |
| holdout | holdout non-subscriber's first join → `403 HOLDOUT` with content link, no seat, exposure emitted; `PARTY` arm joins with exposure; subscriber and rejoin → no exposure; after `HOLDOUT_ENDS_AT` → joins, no exposure |
| finalize events | `party_ended` with `durationMs` and one `watch_time` per participant, once; a repeat finalize emits nothing |
| mock subscription | flips `isSubscriber` (create then succeeds), survives restart, emits `subscription_started` once |
| cta events | valid body → event with `clientReported`; bad surface → `400` |
| feedback due | participant sees an ended party in `feedbackDue` until rated or 1h passes; `recent` carries `feedbackOpen` and `rated` |
| invite opened | preview emits `invite_opened` with no user |
| playback URL | member of a party showing the title → URL; non-member, other title, or left → `403 NOT_PARTICIPANT` |
| leave keeps mute | leave resets profile `ready`, keeps `muted` |
| kicked | a user in `party:{pid}:kicked` gets `403 KICKED` on join and reconnect |
| removed | `/removed` sets `left_at` and emits `participant_left { KICKED }` once; repeat → `204`, no event; playback URL refused after |
| identity persisted | register, restart the adapter, login succeeds |
| register display name | given name is used; blank or >40 chars → `400`; absent → derived from email |
| created today | `createdToday` counts today's creates, including ended parties |
| reconnect | member gets a ticket without an invite, after the invite is rotated too; no seat → `403 NOT_PARTICIPANT`, never a new seat; other device → `DEVICE_CONFLICT`, `forceHandoff` → OK; ended → `410` |
| join body | join and reconnect return `title` and the current `inviteUrl` |
| preview client IP | untrusted peer: `X-Forwarded-For` ignored, spoofed values share one bucket; trusted proxy: rightmost entry is the client |
