// Package attribution is the attribution job (specs/technical/004-analytics.md
// §5, §7.2): last-touch conversion per window, with the holdout arm
// attributed from its exposure.
package attribution

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Lookback is the trailing window: every run recomputes all subscriptions
// this recent, so a touch event that arrives late (Kafka lag, a replay) still
// counts as long as it falls inside it. It covers the longest attribution
// window (30d) plus a day of lag. Runs are idempotent: conversions are a pure
// function of tables that dedupe on event_id, upserted per user and window.
const Lookback = 31 * 24 * time.Hour

// Windows are the reported attribution windows.
var Windows = []struct{ Label, Interval string }{
	{"24h", "24 hours"}, {"7d", "7 days"}, {"30d", "30 days"},
}

// Run recomputes conversions for every subscription since since. A PARTY-arm
// (or never-exposed) subscriber is attributed to their last non-subscriber
// party join within the window before subscribing; a HOLDOUT subscriber to
// their exposure, if they subscribed within the window after it. No touch
// in the window → touch_at null.
func Run(ctx context.Context, pool *pgxpool.Pool, since time.Time) error {
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		for _, w := range Windows {
			if _, err := tx.Exec(ctx, `
INSERT INTO analytics.conversions (user_id, attribution_window, subscribed_at, party_id, touch_at, in_holdout)
SELECT s.user_id, $1, s.subscribed_at,
       CASE WHEN holdout THEN NULL ELSE t.party_id END,
       CASE WHEN holdout THEN
              CASE WHEN e.exposed_at <= s.subscribed_at AND e.exposed_at >= s.subscribed_at - $2::interval
                   THEN e.exposed_at END
            ELSE t.joined_at END,
       holdout
FROM analytics.subscriptions s
LEFT JOIN analytics.exposures e ON e.user_id = s.user_id
CROSS JOIN LATERAL (SELECT COALESCE(e.arm = 'HOLDOUT', false) AS holdout) h
LEFT JOIN LATERAL (
  SELECT p.party_id, p.joined_at FROM analytics.participation p
  WHERE p.user_id = s.user_id AND NOT p.is_subscriber
    AND p.joined_at <= s.subscribed_at AND p.joined_at >= s.subscribed_at - $2::interval
  ORDER BY p.joined_at DESC, p.party_id DESC LIMIT 1) t ON true
WHERE s.subscribed_at >= $3
ON CONFLICT (user_id, attribution_window) DO UPDATE SET
  subscribed_at = EXCLUDED.subscribed_at, party_id = EXCLUDED.party_id,
  touch_at = EXCLUDED.touch_at, in_holdout = EXCLUDED.in_holdout`, w.Label, w.Interval, since); err != nil {
				return err
			}
		}
		return nil
	})
}
