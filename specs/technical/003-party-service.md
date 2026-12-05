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
- Mock auth: `POST /v1/auth/register { email }` and
  `POST /v1/auth/login { email }` → `{ token, userId, displayName }`.
  No password, no OTP — this is a stub standing in for the identity service
- Every non-public endpoint validates the JWT. The validation path is
  production-shaped; only issuance is mocked
- **Email is held only by the mock identity adapter**, never by party-service
  tables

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
| `GET` | `/v1/catalog?cursor=` | Party-eligible titles for the lobby picker |
| `POST` | `/v1/parties` | Create (subscriber only) |
| `POST` | `/v1/parties/{id}/join` | Claim seat, get WS ticket |
| `POST` | `/v1/parties/{id}/invite/rotate` | Host: revoke and regenerate link |
| `POST` | `/v1/parties/{id}/feedback` | Rating + comment |
| `GET` | `/v1/me` | `{ userId, displayName, isSubscriber, role }` |
| `GET` | `/v1/me/parties` | Host's open parties + recently ended (§9a) |
| `DELETE` | `/v1/parties/{id}/participants/me` | Participant leaves; seat freed immediately (§9b) |

### Internal (realtime → party, network-restricted)
| Method | Path | Purpose |
|---|---|---|
| `POST` | `/internal/content/validate` | Entitlement + `party_enabled` for SELECT_CONTENT |
| `POST` | `/internal/parties/{id}/finalize` | Write `left_at`, `watched_ms`, `end_reason` |

## 3. Create party

`POST /v1/parties`, header `Idempotency-Key` (required)

```json
{ "contentId": "bbb" | null, "capacity": 20, "title": "Friday night" }
```

Steps, in order:

1. Validate JWT → `user_id`; `role == ADMIN` → `403 ADMIN_ACCOUNT`
2. Idempotency: `GET idem:{key}` → if present and `user_id` matches, return
   stored response. Different user with same key → `422`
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
   `host_user_id`, `capacity`, `duration_ms`; `invite:{token}`;
   empty members
10. Store response at `idem:{key}` (24h)
11. Kafka `party_created`
12. `201`:

```json
{ "partyId": "…", "inviteUrl": "https://…/wp/{token}", "status": "LOBBY" }
```

**Postgres before Redis.** If step 9 fails, the party exists durably; the
first join rehydrates Redis from Postgres (§5.1). A Redis blip costs latency,
not a lost party.

## 4. Invite preview

`GET /v1/invites/{token}` — **no auth**. Rate limited 30/min per IP.

```json
{ "partyId": "…", "title": "Friday night", "hostDisplayName": "Ravi",
  "content": { "title": "Big Buck Bunny", "posterUrl": "…" } | null,
  "participantCount": 3, "capacity": 20, "status": "PLAYING" }
```

Unknown or revoked token → `404` with a generic message. Never reveal whether
a party existed.

## 5. Join

`POST /v1/parties/{id}/join`

```json
{ "inviteToken": "…", "deviceId": "…", "forceHandoff": false }
```

1. JWT → `user_id`; `role == ADMIN` → `403 ADMIN_ACCOUNT`
2. `invite:{token}` resolves to `id` → else `403`
3. Party status `ENDED` → `410 PARTY_ENDED` (client routes to content page)
4. Region and age checks against the current content, if any
5. **Atomic seat claim** — `claim_seat.lua` (§5.2)
6. Insert `participants` row (or update `rejoined_at` if exists)
7. Issue ticket: random 128-bit, `SET wsticket:{t} "{pid}:{uid}:{device}" EX 60`
8. Kafka `participant_joined { inviteToken, isSubscriber, rejoin }`
9. `200 { "wsUrl": "wss://…/ws", "ticket": "…" }`

### 5.1 Rehydration
If `party:{pid}:state` is missing but Postgres has an active party, rebuild
state from the row (`status = LOBBY|READY`, `seq = 0`) before claiming.
Guarded with `SET rehydrate:{pid} NX PX 5000`.

### 5.2 `claim_seat.lua`

```
member = HGET members user_id
if member exists:
  if member.device == device: return OK (rejoin, same seat)
  if member.status == RECONNECTING: update device; return OK
  if not forceHandoff: return DEVICE_CONFLICT(member.device_label)
  set member.device = device, status = HANDOFF_PENDING
  set state.expected_reconnect for user
  PUBLISH targeted FORCE_DISCONNECT to old device
  return OK
if HLEN members >= capacity: return PARTY_FULL
HSET members user_id "{device}|JOINING"
return OK
```

Seats are keyed on `user_id`. Rejoin, hand-off, and seat-hold reconnect never
change the count.

| Lua result | HTTP |
|---|---|
| `OK` | `200` |
| `PARTY_FULL` | `409 PARTY_FULL` |
| `DEVICE_CONFLICT` | `409 DEVICE_CONFLICT { deviceLabel }` — client prompts, retries with `forceHandoff: true` |

## 6. Content validation (internal)

`POST /internal/content/validate { partyId, contentId, hostUserId }`

Re-checks at selection time, since content can be chosen after creation:
host still subscribed, title exists, VOD, `partyEnabled`, host region and
age. Returns `{ ok, content: Content }` (shape in `002-realtime-service.md` §1.3)
or `{ ok: false, reason }`.

## 7. Feedback

`POST /v1/parties/{id}/feedback { rating: 1..5, comment?: string ≤ 1000 }`

- Caller must be a participant of the party
- Accepted while party is `CONTENT_ENDED` or within 1h of `ENDED`
- Upsert on `(party_id, user_id)` — retries are idempotent
- Kafka `feedback_submitted { rating, hasComment }`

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

**No PII columns.** `user_id` is pseudonymous; display names and email come
from `IdentityPort` at read time.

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
  "recent": [
    { "partyId": "…", "title": "…", "endedAt": "…", "endReason": "HOST_ENDED",
      "peakParticipants": 6 } ] }
```

- `open`: `host_user_id = me AND ended_at IS NULL`, newest first. Uses the
  existing `parties_host_active` index. At most 3 by the host limit
- `participantCount` read live from Redis (`HLEN party:{pid}:members`);
  if Redis is unavailable, return the list with `participantCount: null`
  rather than failing the whole response
- `recent`: last 10 ended in the past 7 days, no invite link
- Rejoin uses the normal join endpoint with the party's current token.
  No special path

Requires adding `peak_participants SMALLINT` to `parties`, written by
`/internal/parties/{id}/finalize`.

## 9b. Leave

`DELETE /v1/parties/{id}/participants/me` → `204`

1. Caller is host → `409 HOST_CANNOT_LEAVE` (host ends the party instead)
2. `release_seat.lua`: `HDEL members user_id`; `ZREM seat:reconnect pid:user_id`
3. Publish `PRESENCE LEFT` and a targeted `FORCE_DISCONNECT { reason: LEFT }`
   to any open socket for that user
4. Set `participants.left_at`; Kafka `participant_left { reason: LEFT }`

Idempotent: leaving a party you're not in returns `204`. The WebSocket
`LEAVE` message calls the same Lua script.

## 10. Mock adapters

`adapters/mock/` — shared seed data, loaded by both services where needed.

| File | Contents |
|---|---|
| `catalog.json` | ~8 titles: `id`, `title`, `type`, `durationMs`, `posterUrl`, `playbackUrl`, `partyEnabled`, `minAge`, `regions[]`. At least one `partyEnabled: false` and one `minAge: 18` for negative tests |
| `users.json` | Seeded users with `isSubscriber` and `role`. At least: one subscriber, one non-subscriber, one `ADMIN`, and users flagged `inHoldout` for the conversion demo |

Media: Blender open movies and public test HLS streams only.

## 11. Errors

All errors: `{ "code": "…", "message": "…" }` with a stable `code` the client
switches on. Messages are user-presentable.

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
| my parties, Redis down | list returned with `participantCount: null` |
| leave | participant leaves full party → seat freed → new user admitted (AC-17) |
| host leave | `409 HOST_CANNOT_LEAVE` |
| admin cannot participate | admin token on create or join → `403 ADMIN_ACCOUNT` |
