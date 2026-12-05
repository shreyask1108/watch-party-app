# 004 — Analytics and Metrics

**Status:** Approved
**Implements:** product spec §9 (success metrics), FR-9
**Location:** event production in `apps/party/`, `apps/realtime/`;
consumer in `apps/analytics/`

---

## 1. Principles

1. **Never on the hot path.** Event production is fire-and-forget. A Kafka
   outage must never delay a command, a chat message, or a join
2. **Server-stamped.** `ts` is set by the producing service. Client
   timestamps, where present, are diagnostic only
3. **Pseudonymous.** `user_id` only. No email, no names, **no chat text**
4. **Idempotent.** Every event carries a UUID `event_id`; consumers dedupe

## 2. Envelope

```json
{ "event_id": "uuid", "type": "participant_joined", "ts": 1733380000123,
  "party_id": "…", "user_id": "…", "props": { } }
```

## 3. Events

| Topic | Event | Key props |
|---|---|---|
| `party.lifecycle` | `party_created` | `contentId`, `capacity` |
| | `create_party_blocked` | `reason` |
| | `content_selected` | `contentId` |
| | `content_ended` | `contentId` |
| | `party_ended` | `reason`, `durationMs`, `peakParticipants` |
| `party.participant` | `invite_opened` | `inviteToken` (unauthenticated: `user_id` null) |
| | `participant_joined` | `isSubscriber`, `rejoin`, `inviteToken` |
| | `participant_left` | `watchedMs`, `reason` |
| | `handoff` | — |
| `party.playback` | `playback_command` | `action`, `fromMs`, `toMs` |
| | `buffering` | `durationMs` |
| | `drift_sample` | `driftMs` (sampled 1 in 10 heartbeats) |
| `party.interaction` | `chat_sent` | — |
| | `reactions` | `counts` (per batch window) |
| | `feedback_submitted` | `rating`, `hasComment` |
| | `cta_shown` / `cta_clicked` | `surface: CONTENT_END\|CREATE_BLOCKED` |

## 4. Watch duration

Accumulated server-side from heartbeats, not reported by the client at exit:

- Realtime service keeps `watched_ms` per member in the members hash
- Each heartbeat received while party status is `PLAYING` adds
  `min(sinceLastHeartbeat, 10000)` — the cap prevents a long gap being
  credited as watching
- Flushed to Postgres via `/internal/parties/{id}/finalize` at party end,
  and on `participant_left`

Worst-case loss on abrupt exit: one heartbeat interval (5s). Users who crash
or rage-quit are measured as accurately as those who leave cleanly — the
naive approach would bias the dataset toward satisfied users.

## 5. Conversion attribution

### Touchpoints
Every `participant_joined` with `isSubscriber = false` is a touchpoint.
**All touchpoints are retained**, not only the most recent, so attribution
models can be changed retroactively.

### Join
Consume `subscription_started` from the subscription service's topic. For
each, find the user's touchpoints within the window:

| Window | Reported |
|---|---|
| 24h | Separately |
| 7d | Separately — headline |
| 30d | Separately |

Default model: **last touch.** Multi-touch available from retained data.

### Causation
Self-selection inflates raw conversion. Required for any causal claim:
- **Preferred:** holdout — a random fraction of eligible non-subscribers
  receive a plain content link instead of a party invite
- **Minimum:** matched cohort of non-subscribers with comparable activity and
  no party exposure

Report conversion as **lift over control**, never as a raw rate.

### Two funnels, reported separately
| Funnel | Path |
|---|---|
| Participant | `invite_opened → participant_joined → subscription_started` |
| Blocked creator | `create_party_blocked → cta_clicked → subscription_started` |

## 6. Pipeline

### Production
```
services → Kafka ─┬→ Flink → Druid/ClickHouse    live dashboards
                  └→ S3 (Parquet) → Athena/Redshift   cohorts, attribution
```

### This submission
Flink, Druid, and a data lake are not appropriate to run for a demo.

```
services → Redpanda (Kafka API) → apps/analytics consumer → Postgres analytics schema
```

- **Redpanda**: Kafka-protocol compatible, single container, no ZooKeeper.
  Producers use a standard Kafka client, so production is a config change
- **Consumer**: dedupes on `event_id`, writes raw events to
  `analytics.events` and maintains aggregate tables
- **Dashboard**: a read-only page in the web app querying aggregates

The producer code is identical in both; only the consumer side differs.

## 7. Metrics

### Product
| Metric | Computation |
|---|---|
| Participants per party | p50, p90 of `peakParticipants` |
| Watch duration | `watched_ms` per participant; watch % = watched / content duration |
| Completion rate | `content_ended` parties ÷ all parties with content selected |
| End reason mix | `party_ended` by `reason` |
| Invite funnel | stage counts and drop-off |
| Non-subscriber watch % | watch % where `was_subscriber = false` |
| Interaction rate | (`chat_sent` + reaction counts) ÷ participant-minutes |
| Rating | distribution and mean |
| Attributed conversion | per §5, as lift over control |

### Engineering (SLIs)
| SLI | Target | Source |
|---|---|---|
| Drift p99 | < 500ms | `drift_sample` |
| Command → applied, p99 | < 500ms | client-reported apply latency |
| Join → first frame, p95 | < 3s | client timing event |
| Chat delivery, p95 | < 500ms | server → client ack sampling |
| Reconnects per session | < 2% | connection logs |
| Buffering ratio | < 1% of watch time | `buffering` ÷ `watched_ms` |
| Sweeper lag | < 10s | realtime `/metrics` |

**Drift p99 is the primary health signal** — it directly measures the
feature's core promise.

## 8. Privacy and retention

- Raw events retained **13 months**, then deleted
- Erasure requests propagate to `analytics.events` and every aggregate keyed
  on `user_id`
- `invite_opened` for unauthenticated users carries no user identifier

## 9. Test plan

| Test | Asserts |
|---|---|
| hot-path isolation | broker down → commands, chat, joins succeed unaffected |
| dedupe | same `event_id` twice → one row |
| no chat text | `chat_sent` schema contains no text field |
| watched_ms | 60s playing + 30s paused → ~60s credited |
| abrupt exit | kill client mid-play → `watched_ms` within 5s of truth |
| heartbeat gap cap | 2-minute heartbeat gap credits ≤10s |
| attribution windows | subscription at T+3d attributed in 7d and 30d, not 24h |
