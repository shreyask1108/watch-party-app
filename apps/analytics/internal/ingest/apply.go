package ingest

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

// Applier writes events. authorKey keys the feedback author hash; only the
// analytics service holds it (004 §7.1).
type Applier struct {
	authorKey []byte
}

func NewApplier(authorKey string) *Applier { return &Applier{authorKey: []byte(authorKey)} }

// Insert adds e to the raw log and, only if that inserted a row, updates the
// derived tables. A duplicate event_id changes nothing (004 §1.4). The
// event's month partition must exist.
func (a *Applier) Insert(ctx context.Context, tx pgx.Tx, e Event) (bool, error) {
	tag, err := tx.Exec(ctx, `INSERT INTO analytics.events (event_id, type, ts, party_id, user_id, props)
		VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
		e.EventId, e.Type, e.Ts, e.PartyId, e.UserId, e.RawProps)
	if err != nil || tag.RowsAffected() == 0 {
		return false, err
	}
	return true, a.Derive(ctx, tx, e)
}

// Derive applies one event to the derived tables (004 §7.2). Events arrive
// in any order across topics, so whichever event of a party comes first
// creates its summary row, and "first"/"latest" rules compare ts, not
// arrival.
func (a *Applier) Derive(ctx context.Context, tx pgx.Tx, e Event) error {
	d := deriver{ctx: ctx, tx: tx, e: e}
	switch e.Type {
	case "party_created":
		return d.partyCreated()
	case "content_selected":
		return d.summary(`content_id = $2`, e.str("contentId"))
	case "content_ended":
		return d.summary(`content_completed = true`)
	case "party_ended":
		peak, _ := e.num("peakParticipants")
		return d.summary(`ended_at = $2, end_reason = $3, peak_participants = GREATEST(peak_participants, $4)`,
			e.Ts, e.str("reason"), int64(peak))
	case "participant_joined":
		return d.participantJoined()
	case "watch_time":
		return d.watchTime()
	case "chat_sent":
		return d.summary(`chat_count = chat_count + 1`)
	case "reactions":
		var n int64
		if counts, ok := e.Props["counts"].(map[string]any); ok {
			for _, v := range counts {
				if f, ok := v.(float64); ok && f > 0 {
					n += int64(f)
				}
			}
		}
		return d.summary(`reaction_count = reaction_count + $2`, n)
	case "experiment_exposure":
		return d.exposure()
	case "subscription_started":
		return d.subscription()
	case "feedback_submitted":
		return d.feedback(a.authorKey)
	case "invite_opened":
		// Anonymous: counts opens, one member per event (004 §5).
		return d.funnel("participant", "invite_opened", e.EventId)
	case "create_party_blocked":
		if e.UserId != nil {
			if err := d.funnel("blocked_creator", "create_party_blocked", *e.UserId); err != nil {
				return err
			}
			return d.backfillSubscription("blocked_creator", *e.UserId)
		}
	case "cta_clicked":
		// Client-reported: a funnel stage, never a conversion (004 §1.5).
		if s := e.str("surface"); e.UserId != nil && s != nil && *s == "CREATE_BLOCKED" {
			return d.funnel("blocked_creator", "cta_clicked", *e.UserId)
		}
	}
	// Everything else is kept raw only.
	return nil
}

type deriver struct {
	ctx context.Context
	tx  pgx.Tx
	e   Event
}

func (d deriver) exec(sql string, args ...any) (int64, error) {
	tag, err := d.tx.Exec(d.ctx, sql, args...)
	return tag.RowsAffected(), err
}

// ensureSummary creates the party's summary row if this is its first event.
func (d deriver) ensureSummary() error {
	_, err := d.exec(`INSERT INTO analytics.party_summary (party_id, created_at) VALUES ($1, $2)
		ON CONFLICT DO NOTHING`, *d.e.PartyId, d.e.Ts)
	return err
}

// summary sets columns on the party's summary row; $1 is the party.
func (d deriver) summary(set string, args ...any) error {
	if d.e.PartyId == nil {
		return nil
	}
	if err := d.ensureSummary(); err != nil {
		return err
	}
	_, err := d.exec(`UPDATE analytics.party_summary SET `+set+` WHERE party_id = $1`, append([]any{*d.e.PartyId}, args...)...)
	return err
}

func (d deriver) partyCreated() error {
	if d.e.PartyId == nil {
		return nil
	}
	_, err := d.exec(`INSERT INTO analytics.party_summary (party_id, created_at, content_id) VALUES ($1, $2, $3)
		ON CONFLICT (party_id) DO UPDATE SET created_at = EXCLUDED.created_at,
			content_id = COALESCE(party_summary.content_id, EXCLUDED.content_id)`,
		*d.e.PartyId, d.e.Ts, d.e.str("contentId"))
	return err
}

func (d deriver) participantJoined() error {
	if d.e.PartyId == nil || d.e.UserId == nil {
		return nil
	}
	uid, sub := *d.e.UserId, d.e.boolean("isSubscriber")
	// One row per person per party, at their earliest join; a rejoin
	// processed first is corrected when the first join arrives.
	var inserted bool
	err := d.tx.QueryRow(d.ctx, `INSERT INTO analytics.participation (party_id, user_id, joined_at, is_subscriber, in_holdout)
		VALUES ($1, $2, $3, $4, COALESCE((SELECT arm = 'HOLDOUT' FROM analytics.exposures WHERE user_id = $2), false))
		ON CONFLICT (party_id, user_id) DO UPDATE SET joined_at = EXCLUDED.joined_at
		WHERE EXCLUDED.joined_at < participation.joined_at
		RETURNING xmax = 0`, *d.e.PartyId, uid, d.e.Ts, sub).Scan(&inserted)
	if err != nil && err != pgx.ErrNoRows {
		return err
	}
	if inserted {
		nonSub := 0
		if !sub {
			nonSub = 1
		}
		if err := d.summary(`participants = participants + 1, non_subscribers = non_subscribers + $2`, nonSub); err != nil {
			return err
		}
	}
	if err := d.funnel("participant", "participant_joined", uid); err != nil {
		return err
	}
	if !sub {
		return d.backfillSubscription("participant", uid)
	}
	return nil
}

// backfillSubscription counts the conversion stage for a touch that arrived
// after the user's subscription (topics are not ordered with each other).
func (d deriver) backfillSubscription(funnel, uid string) error {
	var at time.Time
	err := d.tx.QueryRow(d.ctx, `SELECT subscribed_at FROM analytics.subscriptions WHERE user_id = $1`, uid).Scan(&at)
	if err == pgx.ErrNoRows {
		return nil
	}
	if err != nil {
		return err
	}
	return d.funnelOn(dayOf(at), funnel, "subscription_started", uid)
}

// watchTime sets the participant's final watch time; the summary's minutes
// move by the change, so a second value for the same row never double-counts.
func (d deriver) watchTime() error {
	if d.e.PartyId == nil || d.e.UserId == nil {
		return nil
	}
	watched, _ := d.e.num("watchedMs")
	duration, _ := d.e.num("contentDurationMs")
	var old int64
	err := d.tx.QueryRow(d.ctx, `SELECT watched_ms FROM analytics.participation
		WHERE party_id = $1 AND user_id = $2 FOR UPDATE`, *d.e.PartyId, *d.e.UserId).Scan(&old)
	if err == pgx.ErrNoRows {
		return nil // no join recorded for this person: nothing to attach it to
	}
	if err != nil {
		return err
	}
	if _, err := d.exec(`UPDATE analytics.participation SET watched_ms = $3,
			watched_pct = CASE WHEN $4::float8 > 0 THEN LEAST($5::float8 / $4::float8, 1) END
		WHERE party_id = $1 AND user_id = $2`, *d.e.PartyId, *d.e.UserId, int64(watched), duration, watched); err != nil {
		return err
	}
	delta := int64(watched) - old
	return d.summary(`participant_minutes = participant_minutes + $2::numeric / 60000`, delta)
}

// exposure keeps each user's first experiment_exposure (004 §5).
func (d deriver) exposure() error {
	arm := d.e.str("arm")
	if d.e.UserId == nil || arm == nil || (*arm != "PARTY" && *arm != "HOLDOUT") {
		return nil
	}
	if _, err := d.exec(`INSERT INTO analytics.exposures (user_id, arm, exposed_at) VALUES ($1, $2, $3)
		ON CONFLICT (user_id) DO UPDATE SET arm = EXCLUDED.arm, exposed_at = EXCLUDED.exposed_at
		WHERE EXCLUDED.exposed_at < exposures.exposed_at`, *d.e.UserId, *arm, d.e.Ts); err != nil {
		return err
	}
	_, err := d.exec(`UPDATE analytics.participation SET in_holdout =
		(SELECT arm = 'HOLDOUT' FROM analytics.exposures WHERE user_id = $1) WHERE user_id = $1`, *d.e.UserId)
	return err
}

// subscription keeps the first subscription, and counts the conversion stage
// of each funnel the user is in (004 §5).
func (d deriver) subscription() error {
	if d.e.UserId == nil {
		return nil
	}
	uid := *d.e.UserId
	if _, err := d.exec(`INSERT INTO analytics.subscriptions (user_id, subscribed_at) VALUES ($1, $2)
		ON CONFLICT (user_id) DO UPDATE SET subscribed_at = EXCLUDED.subscribed_at
		WHERE EXCLUDED.subscribed_at < subscriptions.subscribed_at`, uid, d.e.Ts); err != nil {
		return err
	}
	var touched, blocked bool
	if err := d.tx.QueryRow(d.ctx, `SELECT
		EXISTS (SELECT 1 FROM analytics.participation WHERE user_id = $1 AND NOT is_subscriber),
		EXISTS (SELECT 1 FROM analytics.funnel_members
			WHERE funnel = 'blocked_creator' AND stage = 'create_party_blocked' AND member = $1)`, uid).Scan(&touched, &blocked); err != nil {
		return err
	}
	if touched {
		if err := d.funnel("participant", "subscription_started", uid); err != nil {
			return err
		}
	}
	if blocked {
		return d.funnel("blocked_creator", "subscription_started", uid)
	}
	return nil
}

// feedback keeps the latest rating per party and author, stored under a
// keyed hash instead of the user id (004 §7.1).
func (d deriver) feedback(key []byte) error {
	rating, ok := d.e.num("rating")
	if d.e.PartyId == nil || d.e.UserId == nil || !ok {
		return nil
	}
	_, err := d.exec(`INSERT INTO analytics.feedback (party_id, author_key, rating, comment, created_at, event_id)
		VALUES ($1, $2, $3, $4, $5, $6)
		ON CONFLICT (party_id, author_key) DO UPDATE SET rating = EXCLUDED.rating, comment = EXCLUDED.comment,
			created_at = EXCLUDED.created_at, event_id = EXCLUDED.event_id
		WHERE EXCLUDED.created_at >= feedback.created_at`,
		*d.e.PartyId, AuthorKey(key, *d.e.PartyId, *d.e.UserId), int16(rating), d.e.str("comment"), d.e.Ts, d.e.EventId)
	return err
}

// AuthorKey is HMAC-SHA256(key, "party_id:user_id"), hex.
func AuthorKey(key []byte, partyId int64, userId string) string {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(strconv.FormatInt(partyId, 10) + ":" + userId))
	return hex.EncodeToString(m.Sum(nil))
}

// funnel counts member once per day in a funnel stage (004 §5), on the
// event's day.
func (d deriver) funnel(funnel, stage, member string) error {
	return d.funnelOn(d.e.Day(), funnel, stage, member)
}

func (d deriver) funnelOn(day, funnel, stage, member string) error {
	n, err := d.exec(`INSERT INTO analytics.funnel_members (day, funnel, stage, member) VALUES ($1, $2, $3, $4)
		ON CONFLICT DO NOTHING`, day, funnel, stage, member)
	if err != nil || n == 0 {
		return err
	}
	_, err = d.exec(`INSERT INTO analytics.funnel_daily (day, funnel, stage, users) VALUES ($1, $2, $3, 1)
		ON CONFLICT (day, funnel, stage) DO UPDATE SET users = funnel_daily.users + 1`, day, funnel, stage)
	return err
}
