# Local demo

A walkthrough of Watch Party on your own machine, with two browser windows,
in about 15 minutes. Nothing here uses a hosted service: the whole stack runs
in Docker. Steps name the product acceptance criteria they show
(`specs/product/001-watch-party.md` §8).

## 1. Start the stack

From the repository root, with Docker running:

```sh
docker compose -f infra/docker-compose.yml down -v          # optional: start from empty data
docker compose -f infra/docker-compose.yml up --build --wait
```

`--wait` returns once every service is healthy, about 2 minutes on a first
build. Then open **http://localhost:5173**.

`down -v` wipes the database. Use it before a demo, because load and E2E runs
leave thousands of parties behind that would crowd the admin dashboard. It
also undoes the subscriptions made in step 7, so the demo can run again.

To stop: `docker compose -f infra/docker-compose.yml down`.

## 2. Browsers and accounts

Use **Google Chrome** (it plays the catalog's H.264 video) with two windows
that don't share a sign-in:

- **Window A**: a normal Chrome window. This is the **host**.
- **Window B**: an **Incognito** window (⇧⌘N / Ctrl+Shift+N). This is the
  **guest**.

Put them side by side. Sign-in is email only; the identity service is mocked,
so there are no passwords.

| Who | Email | Notes |
|---|---|---|
| Host | `asha@example.test` | Subscriber |
| Guest | `kabir@example.test` | Not a subscriber. Seeded outside the invite holdout, so his join always goes through |
| New user | any new address, e.g. `neha@example.test` | Not a subscriber; for the hosting upsell (step 7) |
| Admin | `admin@example.test` | Sees the metrics dashboard |

Don't use `meera@` or `dev@` as guests. Both are seeded *inside* the invite
holdout experiment (004 §5), so their invite is refused on purpose.

## 3. Create a party (window A)

1. Enter `asha@example.test` → **Continue**. The header shows *Asha* and a
   *Subscriber* badge.
2. **Start a watch party**.
3. Party name: `Friday night`. People: leave `10`. Under *What to watch*,
   pick **Big Buck Bunny**.
4. **Create party**. Asha lands in the room: the title, the playback
   controls (**−10s**, **Play for everyone**, **+10s**, the seek bar at
   0:00 / 10:34) and a row of reactions.
5. **Copy invite link** (top of the room).

## 4. Join (window B) (AC-11)

1. Paste the invite link into window B's address bar. The invite page shows
   the party and the title.
2. **Join** → sign in as `kabir@example.test` → **Continue**. Kabir enters the
   room. He isn't a subscriber, and he is never asked to be one to watch.
3. In window A, the people list now shows *2 of 10*: Asha (*Host*) and
   Kabir, each *Loading…* until their video has buffered, then *Ready*.
4. Kabir has no playback controls: *Only Asha controls playback*.

## 5. Play, pause, seek (AC-1)

All in window A. Watch window B follow each time.

1. **Play for everyone**. Both windows start together.
2. Click **Debug** in the room header of both windows: `drift` stays within a
   few hundred ms and `seq` matches.
3. **Pause**. Both stop at the same frame. **Play** again.
4. **+10s** and **−10s** jump both windows.
5. Drag the **seek bar** to about 5:00 and release. Both windows jump there
   and carry on in sync.

## 6. Chat and reactions (AC-4, AC-5)

1. In window B, type `this bunny 😂` → **Send**. It appears in window A at
   once, attributed to Kabir.
2. Reply from window A. Both windows show the messages in the same order.
3. Tap a reaction in window B. Within half a second it floats up over the
   video in both windows. Reactions are batched, not sent one by one.

## 7. The end of the title: rating and subscribe (AC-14)

1. In window A, drag the seek bar to about **10:25** (the title is 10:34).
   Let it play out.
2. When it ends, both windows show *That's the end*. The party stays open, and
   chat still works (send one message to show it).
3. Both windows show **How was it?** with 1–5 stars.
   - Window B (Kabir): pick 4 stars, add a comment (`Fun with friends`) →
     **Submit** → *Thanks for rating.*
   - Window A (Asha): **Skip**. You'll see the rating again on her home page
     in step 8.
4. Window B also shows the subscribe offer, because Kabir isn't a subscriber:
   *Liked watching together? Subscribe to host your own parties.* Window A
   (a subscriber) doesn't. Click **Subscribe** in window B → *You're
   subscribed*. Back on his home page (step 8), Kabir's header shows the
   *Subscriber* badge.
   Subscriptions are mocked (003 §9e); no payment is involved.

**The hosting upsell** (AC-12), for someone who isn't a subscriber:

5. In window B: **Log out** → sign in as a new address, `neha@example.test`
   → enter the name `Neha` → **Create account and continue**.
6. **Start a watch party**. Neha isn't a subscriber, so creating is refused,
   and the upsell appears: *Hosting needs a subscription. Joining never
   does.*
7. **Subscribe** → *You're subscribed. Ready to host?* → **Start a watch
   party**. The create form opens: Neha can now host.

## 8. End the party

1. In window A: **End party** → confirm *End the party for everyone?* Both
   windows return to their home page with *This party has ended · The host
   ended it*.
2. Refresh Asha's home page. *How was Friday night?* offers the rating she
   skipped: rate it, or **Dismiss**. (Before the refresh, the party can still
   show under *Your open parties* for a moment, marked *Ended*.)
3. The party is listed under *Recently ended*: *Friday night · You ended
   it*.

## 9. Admin dashboard: as a non-admin, then as an admin (AC-18, AC-19)

**As a non-admin.** In window B (Neha, or anyone without the admin role), go
to **http://localhost:5173/admin**. The page sends her back to her home page.
That redirect is only a convenience; the real guard is the metrics API, which
refuses her. To show it, run in a terminal:

```sh
TOKEN=$(curl -s -X POST localhost:5173/v1/auth/login \
  -H 'content-type: application/json' -d '{"email":"kabir@example.test"}' | jq -r .token)
curl -s localhost:5173/v1/admin/metrics/overview -H "authorization: Bearer $TOKEN"
# {"code":"FORBIDDEN","message":"Admins only."}   (HTTP 403)
```

**As an admin.** In window B: **Log out** → sign in as `admin@example.test`.
Admins land straight on **Watch Party metrics**. Walk through the tabs:

- **Overview**: parties, participants, people per party, watch and
  completion rates, the mean rating (Kabir's 4 stars), and end reasons. The
  party from step 8 counts under *Host ended*.
- **Trends**: the same metrics over time.
- **Funnels**: the *Participant* funnel (*Invite opened → Joined a party →
  Subscribed*) and the *Blocked creator* funnel (*Create blocked → Subscribe
  CTA clicked → Subscribed*), which Neha went through in step 7.
- **Conversion**: non-subscribers who saw the party against the invite
  holdout group, and how many of each subscribed within 24h, 7d or
  30d. The attribution job runs every 5 minutes (004 §7.2), so Kabir's
  subscription shows up only after its next run. Until enough users take
  part it reads *Not enough users yet to call a lift*.
- **Feedback**: every rating with its comment: Kabir's *Fun with friends*.

Point out what is *not* there (AC-19): no email addresses, display names or
chat messages anywhere on the dashboard. Rating comments are feedback the
guest chose to send, and are shown without a name.

The *Engineering SLIs in Grafana* link needs a local Grafana, which the
compose stack doesn't include. Skip it.

## If something goes wrong

| Symptom | Likely cause | Do this |
|---|---|---|
| `up --wait` times out | A service is unhealthy, often party on a slow first build | `docker compose -f infra/docker-compose.yml logs party`, then run `up --wait` again |
| Video stays black | The browser can't play H.264 | Use Google Chrome |
| Video doesn't start in one window | Chrome's autoplay rule | Click the video once, or **Tap to unmute** |
| Both windows show the same person | They share a sign-in | Window B must be Incognito (or another Chrome profile) |
| Creating a party is refused for Asha | Host limit: 3 open parties, 10 created a day | End old parties from her home page, or `down -v` and start again |
| Kabir no longer sees the subscribe offer | He subscribed in an earlier run | `down -v` and start again |
| Dashboard numbers are huge, or a funnel step reads over 100% | Leftovers from load or E2E runs, which join without opening an invite | `down -v` before the demo |
