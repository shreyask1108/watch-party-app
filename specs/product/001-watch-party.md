# 001 — Watch Party

**Status:** Approved
**Owner:** @shreyask1108
**Created:** 2026-12-05

---

## 1. Problem

Streaming is socially isolating. People who would have watched together in one
room now watch alone, coordinating over a parallel WhatsApp call with
"3, 2, 1, press play" — which drifts within minutes.

Separately, non-subscribers have no low-friction way to experience the product.
Trailers and free tiers show the catalog; they don't show what it's like to
*use* it with people you like.

Watch Party addresses both: a shared viewing room where a subscriber hosts and
invitees — subscribers or not — watch the same title in sync and talk while
they do.

## 2. Goals

1. Multiple people watch the same VOD title in sync (≤500ms apart)
2. They can talk during playback with no perceptible lag
3. Joining late is frictionless — land in sync, see recent chat
4. Non-subscribers experience the full product inside a party
5. Measurable impact on subscription conversion

## 3. Non-goals

- Live-streaming parties (designed for, not built — see technical spec)
- Voice or video chat between participants
- Content moderation tooling beyond host mute/kick
- Cross-account identity linking for attribution
- Offline/downloaded content in parties
- Mid-roll ad synchronization

## 4. Users

There are three kinds of people. Two are **party roles** — the same account
can host one party and be a participant in another. One is an **account
role** held only by Hotstar staff.

| Role | Kind | Who | Can |
|---|---|---|---|
| **Host** | Party role | Subscriber who created the party | Control playback, pick content, end party, see their parties |
| **Participant** | Party role | Anyone who joined via link — subscriber or not | Watch, chat, react, leave |
| **Admin** | Account role | Hotstar employees | View feature metrics. **Nothing else** — no hosting, joining, chat access, or user identities |

A party has exactly one host. Host control cannot be transferred.
Metrics are internal: hosts and participants never see them.

## 5. User stories

### Hosting
- As a subscriber, I create a watch party so I can watch with friends
- As a host, I set a capacity so the party doesn't grow beyond who I invited
- As a host, I pick a title either when creating the party or afterwards in a
  lobby, so I don't have to decide before everyone arrives
- As a host, I play, pause, and seek, and everyone follows
- As a host, I can change the title mid-party without re-inviting anyone
- As a host, I decide when the party ends — including after the film finishes

### Joining
- As anyone with the link, I see what the party is before being asked to log in
- As an invitee, I log in or register, then land directly in the party
- As a late joiner, I start at the position everyone else is at
- As a late joiner, I see the recent conversation so I'm not lost
- As a non-subscriber, I watch the full title with no feature gating
- As a user on two devices, I'm asked before my session hands off

### Watching together
- As a participant, my playback stays within half a second of everyone else's
- As a participant, my connection hiccup doesn't pause the party for others
- As a participant, after buffering I rejoin the party's position rather than
  falling behind
- As a participant, I chat and react during playback
- As a participant, my subtitle and audio language choices are my own

### Ending
- As a participant, if the host drops I'm told, and I keep watching while they
  have a chance to return
- As a participant, I rate the experience when the film ends
- As a non-subscriber, I'm offered a subscription at the moment the shared
  experience peaks

## 6. Functional requirements

### FR-1 Party creation
- Only users with an active subscription can create a party
- Host sets capacity; system maximum is **100** participants
- A subscriber may host **3 concurrent** parties and **10 per day**
- Content may be selected at creation or later from a lobby state
- Creation returns a shareable invite link
- Non-subscribers attempting to create see an upsell (instrumented)

### FR-1a My parties
- On login, a host sees a list of **their own parties that are still open**
  (any status except ended), newest first
- Each entry shows: title, content (if selected), status, participant count
  and capacity, and the invite link
- From the list the host can **rejoin** a party or **copy its link**
- The list also shows the host's **10 most recently ended** parties from the
  last 7 days, read-only, so they can see what happened
- Participants have no such list; they get back in through the invite link

### FR-2 Invite links
- One link per party, **reusable** by anyone, any number of times
- Opaque, non-guessable token — not the party ID
- Valid for the party's lifetime; host can revoke and regenerate
- Opens the app if installed, web otherwise
- Carries no identity — login happens at the join screen

### FR-3 Join
- Login or registration is **required**; no anonymous participation
- Unauthenticated preview of the party is shown before the login wall
- Joining is permitted at any point while the party is live
- Capacity is enforced atomically; seats are keyed on user, not connection
- One account occupies one seat; a second device prompts for hand-off
- A participant can **leave** explicitly; their seat is freed immediately.
  The host cannot leave — the host ends the party instead
- A participant who disconnects keeps their seat for **60 seconds** in a
  `RECONNECTING` state before it is released

### FR-4 Synchronization
- Playback position is authoritative on the **server**; no client is the truth
- Only the host may play, pause, or seek — enforced server-side
- All participants, host included, stay within **500ms**
- Participants cannot control their own playback position
- A participant who buffers does **not** pause the party
- After recovering, a participant jumps forward to the party's current
  position, forfeiting what they missed

### FR-5 Late join
- Late joiners begin at the party's current position
- Late joiners receive the most recent 50 chat messages
- If the party is paused, late joiners land paused at the same frame

### FR-6 Chat and reactions
- Text chat visible to all participants, delivered within **500ms**
- Emoji reactions, aggregated during bursts
- Last 50 messages shown initially; older loaded on demand
- Chat is **discarded** when the party ends — no durable storage
- Rate limiting prevents flooding
- Host can mute or remove a participant

### FR-7 Host disconnection
- An unintentional host disconnect starts a **5-minute** grace window
- Playback **continues** during the window; no one can issue commands
- All participants see a countdown
- Host reconnecting within the window restores full control, **including the
  ability to rewind** to any earlier position
- On reconnect the host is offered a one-tap jump back to the position at which
  they dropped (`position_at_host_disconnect`)
- On expiry the party ends and participants return to the home screen
- An explicit "End party" closes immediately, with no grace window

### FR-8 Party end
- A party ends when: content finishes **and the host chooses to end**, the host
  ends it explicitly, the host grace window expires, or the party is empty
- When content finishes, the party **remains open** — chat continues and the
  host may select another title
- An idle party auto-closes after ~15 minutes of no activity

### FR-9 Feedback and conversion
- Rating (1-tap) plus optional free text, prompted when content finishes
- Subscription CTA presented at the same moment
- Both surfaces instrumented for attribution

### FR-10 Multi-device consistency
- A user's party session follows them across devices via explicit hand-off
- The user is asked to confirm before the session moves

### FR-11 Admin metrics dashboard
- Hotstar staff with the **admin** account role can view a metrics dashboard
- Only admins can reach the dashboard or its data. Hosts and participants
  are refused, even if they call the API directly
- The dashboard shows the success metrics in §9: overview, trends over time,
  invite and blocked-creator funnels, conversion lift against the holdout,
  and feedback comments
- Admins see **aggregates only** — never who a user is, never email, never
  chat. Feedback comments are shown without the author's identity
- Every admin data request is recorded in an audit log
- Admin accounts cannot host or join parties

## 7. Content

- **VOD only.** Live streaming is explicitly out of scope for this release
- Titles must carry a `party_enabled` rights flag — group viewing rights are
  licensed separately from standard streaming rights
- Region availability and age rating are enforced per participant
- Participants' playback rights **derive from the host's entitlement**, scoped
  to the party and expiring with it
- Participant video quality is capped at **720p** regardless of the host's
  tier, so a party cannot be a route to free premium-quality playback

## 8. Acceptance criteria

| ID | Criterion |
|---|---|
| AC-1 | With 5 participants, measured position spread stays ≤500ms for 10 minutes of playback including 3 pauses and 2 seeks |
| AC-2 | A participant joining 15 minutes into a party begins within 500ms of the others |
| AC-3 | A participant throttled to a stall for 20s rejoins at the party's current position, not where they stalled |
| AC-4 | A chat message is visible to all participants within 500ms at p95 |
| AC-5 | Participants see messages in identical order |
| AC-6 | A non-host command sent directly over the socket is rejected |
| AC-7 | Host disconnect shows a countdown to all; reconnect within 5 min restores control; expiry ends the party |
| AC-8 | Playback continues uninterrupted throughout the host's grace window |
| AC-9 | A 100-capacity party admits exactly 100; the 101st receives a clear error |
| AC-10 | Concurrent joins at the last seat admit exactly one |
| AC-11 | A non-subscriber watches the full title without gating |
| AC-12 | A non-subscriber creating a party is blocked and shown an upsell |
| AC-13 | Second-device login prompts for hand-off; confirming moves the session and leaves seat count unchanged |
| AC-14 | Content finishing leaves the party open with chat active |
| AC-15 | A node restart does not end any party; clients reconnect and resync |
| AC-16 | A host who logs in again sees each of their open parties and can rejoin one or copy its link |
| AC-17 | A participant who leaves frees their seat immediately; a full party can then admit someone new |
| AC-18 | A non-admin calling any metrics API receives a refusal; an admin receives data |
| AC-19 | No metrics response contains an email, display name, or chat text |

## 9. Success metrics

These are visible only to admins (FR-11).

### Primary
| Metric | Definition |
|---|---|
| Attributed conversions | Non-subscriber participants who subscribe within 24h / 7d / 30d, **measured against a holdout** |
| Participants per party | p50 and p90 |
| Watch duration | Server-derived from heartbeats, resilient to abrupt exits |
| Completion rate | Parties whose title played to the end ÷ parties that selected a title (`004-analytics.md` §9) |

### Secondary
| Metric | Why |
|---|---|
| Invite funnel | link opened → logged in → joined, with per-stage drop-off |
| Non-subscriber watch % | Strongest single predictor of conversion |
| Interaction rate | Messages + reactions per participant |
| Repeat hosting / joining | Retention signal |
| Blocked-create → subscribe | Separate, higher-intent funnel |
| Rating | Distribution, not just mean |

### Measurement caveat
Non-subscribers who join parties are self-selected and would convert above
baseline regardless. **A holdout or matched cohort is required** for any causal
claim about this feature's impact.

## 10. Privacy

- Watch Party stores **no PII**. Personal data stays in the identity service;
  all records and analytics carry a pseudonymous `user_id`
- Participants never see each other's email addresses
- Chat is not persisted beyond the party
- Analytics events carry message metadata, never message text
- Erasure requests must propagate to the analytics store, not only the
  operational database
- Consent and retention policy per India's DPDP Act

## 11. Resolved questions

| # | Question | Resolution |
|---|---|---|
| 1 | Participant reconnect grace | **60s seat hold** in a `RECONNECTING` state |
| 2 | Participant video quality ceiling | **Capped at 720p** regardless of host tier |
| 3 | Host "approve joiners" toggle | **Not in v1**; capacity and link revoke are the controls |
| 4 | Abuse cap on hosting | **3 concurrent**, **10/day** per subscriber |
| 5 | Playback during the host grace window | **Continues.** Pausing would penalise every participant for one person's network. See FR-7, AC-8 |
| 6 | Can a returning host rewind? | **Yes** — full seek authority, plus a one-tap jump back to `position_at_host_disconnect` |

No open questions remain. Changes from here require a spec revision.

## 12. Decision log

| Decision | Rationale |
|---|---|
| Host must be a subscriber | Makes free viewing structurally impossible without a paying account; turns the feature into a referral loop |
| No host transfer | Keeps the authority model simple; grace window covers transient drops |
| Playback continues during host grace | Pausing punishes everyone for one person's network |
| Buffering participant skips forward | One bad connection must not hold up the party |
| Chat discarded at party end | No durable storage cost, no moderation liability, no retention policy for data nobody reads |
| Content end does not end the party | Post-film conversation is a feature, not an edge case |
| Login required to join | A durable `user_id` is a prerequisite for conversion attribution |
| Admin is an account role, separate from host/participant | Staff analytics access must not depend on, or grant, any party capability |
| Admins see aggregates only | Metrics are for judging the feature, not for looking up individuals |
| No scheduling in v1 | Parties start when created; the host's party list covers getting back in |
| Returning host keeps full seek authority | Host owns the timeline; a rewind after reconnect is an ordinary seek, not a special case |
| 60s participant seat hold | A lift ride should not cost a seat in a capacity-capped party |
| 720p participant cap | Prevents a party being a route to free premium-quality playback |
