package admin

import (
	"context"
	"encoding/base64"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
)

// MinArmUsers: below this in either arm, lift is not reported as a headline
// (004 §8.3).
const MinArmUsers = 100

func (a *API) overview(ctx context.Context, r Range, _ url.Values) (any, error) {
	o := Overview{EndReasons: map[string]int64{}, Rating: Rating{Distribution: map[string]int64{}}}
	for _, reason := range []string{"HOST_ENDED", "HOST_TIMEOUT", "IDLE", "ABANDONED"} {
		o.EndReasons[reason] = 0
	}
	db := a.cfg.Pool
	// Parties created in the range, and their participation.
	if err := db.QueryRow(ctx, `
WITH p AS (SELECT * FROM analytics.party_summary WHERE created_at >= $1 AND created_at < $2)
SELECT
  (SELECT count(*) FROM p),
  (SELECT count(*) FROM analytics.participation j JOIN p USING (party_id)),
  (SELECT count(DISTINCT j.user_id) FROM analytics.participation j JOIN p USING (party_id)),
  (SELECT percentile_disc(0.5) WITHIN GROUP (ORDER BY peak_participants)::float8 FROM p),
  (SELECT percentile_disc(0.9) WITHIN GROUP (ORDER BY peak_participants)::float8 FROM p),
  (SELECT avg(watched_pct)::float8 FROM analytics.participation j JOIN p USING (party_id) WHERE watched_pct IS NOT NULL),
  (SELECT avg(watched_pct)::float8 FROM analytics.participation j JOIN p USING (party_id) WHERE watched_pct IS NOT NULL AND NOT is_subscriber),
  (SELECT count(*) FILTER (WHERE content_completed)::float8 / NULLIF(count(*) FILTER (WHERE content_id IS NOT NULL), 0) FROM p),
  (SELECT (sum(chat_count) + sum(reaction_count))::float8 / NULLIF(sum(participant_minutes), 0)::float8 FROM p)`,
		r.Start, r.End).Scan(&o.Parties, &o.Participants, &o.UniqueJoiners,
		&o.ParticipantsPerParty.P50, &o.ParticipantsPerParty.P90,
		&o.WatchPct.All, &o.WatchPct.NonSubscribers, &o.CompletionRate, &o.InteractionsPerParticipantMinute); err != nil {
		return nil, err
	}
	rows, err := db.Query(ctx, `SELECT end_reason, count(*) FROM analytics.party_summary
		WHERE created_at >= $1 AND created_at < $2 AND end_reason IS NOT NULL GROUP BY end_reason`, r.Start, r.End)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var reason string
		var n int64
		if err := rows.Scan(&reason, &n); err != nil {
			return nil, err
		}
		o.EndReasons[reason] = n
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// Ratings given in the range.
	for i := 1; i <= 5; i++ {
		o.Rating.Distribution[strconv.Itoa(i)] = 0
	}
	rows, err = db.Query(ctx, `SELECT rating, count(*) FROM analytics.feedback
		WHERE created_at >= $1 AND created_at < $2 GROUP BY rating`, r.Start, r.End)
	if err != nil {
		return nil, err
	}
	var total, sum int64
	for rows.Next() {
		var rating int
		var n int64
		if err := rows.Scan(&rating, &n); err != nil {
			return nil, err
		}
		o.Rating.Distribution[strconv.Itoa(rating)] = n
		total += n
		sum += int64(rating) * n
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if total > 0 {
		mean := float64(sum) / float64(total)
		o.Rating.Mean = &mean
	}
	return o, nil
}

// timeseriesSQL: each metric's per-bucket value; $1 = 'day' | 'week'.
var timeseriesSQL = map[string]string{
	"parties": `SELECT date_trunc($1, created_at AT TIME ZONE 'Asia/Kolkata')::date, count(*)::float8
		FROM analytics.party_summary WHERE created_at >= $2 AND created_at < $3 GROUP BY 1`,
	"participants": `SELECT date_trunc($1, joined_at AT TIME ZONE 'Asia/Kolkata')::date, count(*)::float8
		FROM analytics.participation WHERE joined_at >= $2 AND joined_at < $3 GROUP BY 1`,
	"completion_rate": `SELECT date_trunc($1, created_at AT TIME ZONE 'Asia/Kolkata')::date,
		count(*) FILTER (WHERE content_completed)::float8 / NULLIF(count(*) FILTER (WHERE content_id IS NOT NULL), 0)
		FROM analytics.party_summary WHERE created_at >= $2 AND created_at < $3 GROUP BY 1`,
	"rating_mean": `SELECT date_trunc($1, created_at AT TIME ZONE 'Asia/Kolkata')::date, avg(rating)::float8
		FROM analytics.feedback WHERE created_at >= $2 AND created_at < $3 GROUP BY 1`,
	"non_subscriber_watch_pct": `SELECT date_trunc($1, joined_at AT TIME ZONE 'Asia/Kolkata')::date, avg(watched_pct)::float8
		FROM analytics.participation WHERE joined_at >= $2 AND joined_at < $3
		AND NOT is_subscriber AND watched_pct IS NOT NULL GROUP BY 1`,
}

// countMetrics are zero, not null, in an empty bucket.
var countMetrics = map[string]bool{"parties": true, "participants": true}

func (a *API) timeseries(ctx context.Context, r Range, q url.Values) (any, error) {
	metric := q.Get("metric")
	sql, ok := timeseriesSQL[metric]
	if !ok {
		return nil, invalid("metric must be one of parties, participants, completion_rate, rating_mean, non_subscriber_watch_pct.")
	}
	gran := q.Get("granularity")
	if gran == "" {
		gran = "day"
	}
	if gran != "day" && gran != "week" {
		return nil, invalid("granularity must be day or week.")
	}
	rows, err := a.cfg.Pool.Query(ctx, sql, gran, r.Start, r.End)
	if err != nil {
		return nil, err
	}
	values := map[string]*float64{}
	for rows.Next() {
		var bucket time.Time
		var v *float64
		if err := rows.Scan(&bucket, &v); err != nil {
			return nil, err
		}
		values[bucket.Format(time.DateOnly)] = v
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := Timeseries{Metric: metric, Granularity: gran, Points: []Point{}}
	for _, b := range buckets(r, gran) {
		v := values[b]
		if v == nil && countMetrics[metric] {
			zero := 0.0
			v = &zero
		}
		out.Points = append(out.Points, Point{Bucket: b, Value: v})
	}
	return out, nil
}

// buckets lists the range's days, or the Mondays of its weeks.
func buckets(r Range, gran string) []string {
	start := r.Start
	if gran == "week" {
		offset := (int(start.Weekday()) + 6) % 7 // days since Monday
		start = start.AddDate(0, 0, -offset)
	}
	step := 1
	if gran == "week" {
		step = 7
	}
	var out []string
	for d := start; d.Before(r.End); d = d.AddDate(0, 0, step) {
		out = append(out, d.Format(time.DateOnly))
	}
	return out
}

// funnelStages in order (004 §5). cta_clicked is client-reported.
var funnelStages = map[string][]string{
	"participant":     {"invite_opened", "participant_joined", "subscription_started"},
	"blocked_creator": {"create_party_blocked", "cta_clicked", "subscription_started"},
}

func (a *API) funnel(ctx context.Context, r Range, q url.Values) (any, error) {
	name := q.Get("funnel")
	if name == "" {
		name = "participant"
	}
	stages, ok := funnelStages[name]
	if !ok {
		return nil, invalid("funnel must be participant or blocked_creator.")
	}
	rows, err := a.cfg.Pool.Query(ctx, `SELECT stage, sum(users) FROM analytics.funnel_daily
		WHERE funnel = $1 AND day >= $2::date AND day <= $3::date GROUP BY stage`, name, r.FromDate(), r.ToDate())
	if err != nil {
		return nil, err
	}
	counts := map[string]int64{}
	for rows.Next() {
		var stage string
		var n int64
		if err := rows.Scan(&stage, &n); err != nil {
			return nil, err
		}
		counts[stage] = n
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := Funnel{Funnel: name, Stages: []Stage{}}
	for i, s := range stages {
		st := Stage{Stage: s, Users: counts[s], ClientReported: s == "cta_clicked"}
		if i > 0 {
			prev := counts[stages[i-1]]
			ratio := 0.0
			if prev > 0 {
				ratio = float64(st.Users) / float64(prev)
			}
			st.FromPrevious = &ratio
		}
		out.Stages = append(out.Stages, st)
	}
	return out, nil
}

func (a *API) conversion(ctx context.Context, r Range, q url.Values) (any, error) {
	window := q.Get("window")
	if window == "" {
		window = "7d"
	}
	if window != "24h" && window != "7d" && window != "30d" {
		return nil, invalid("window must be 24h, 7d or 30d.")
	}
	out := Conversion{Window: window}
	// Intention to treat: each arm's denominator is its exposures in the
	// range; converted = a conversion row with a touch in the window (004 §5).
	rows, err := a.cfg.Pool.Query(ctx, `
SELECT e.arm, count(*), count(c.touch_at)
FROM analytics.exposures e
LEFT JOIN analytics.conversions c ON c.user_id = e.user_id AND c.attribution_window = $3
WHERE e.exposed_at >= $1 AND e.exposed_at < $2
GROUP BY e.arm`, r.Start, r.End, window)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var arm string
		var users, converted int64
		if err := rows.Scan(&arm, &users, &converted); err != nil {
			return nil, err
		}
		a := Arm{Users: users, Converted: converted}
		if users > 0 {
			a.Rate = float64(converted) / float64(users)
		}
		if arm == "HOLDOUT" {
			out.Holdout = a
		} else {
			out.Exposed = a
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if out.Holdout.Rate > 0 {
		lift := (out.Exposed.Rate/out.Holdout.Rate - 1) * 100
		out.LiftPct = &lift
	}
	out.InsufficientSample = out.Exposed.Users < MinArmUsers || out.Holdout.Users < MinArmUsers
	return out, nil
}

const (
	defaultFeedbackLimit = 50
	maxFeedbackLimit     = 100
)

func (a *API) feedback(ctx context.Context, r Range, q url.Values) (any, error) {
	limit := defaultFeedbackLimit
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > maxFeedbackLimit {
			return nil, invalid("limit must be 1 to 100.")
		}
		limit = n
	}
	var rating *int
	if v := q.Get("rating"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 5 {
			return nil, invalid("rating must be 1 to 5.")
		}
		rating = &n
	}
	// Newest first; the cursor is the last item's (created_at, event_id).
	// event_id is random, so the cursor says nothing about the author.
	before, beforeId := r.End, "ffffffff-ffff-ffff-ffff-ffffffffffff"
	if v := q.Get("cursor"); v != "" {
		t, id, ok := decodeCursor(v)
		if !ok {
			return nil, invalid("cursor is not valid.")
		}
		before, beforeId = t, id
	}
	rows, err := a.cfg.Pool.Query(ctx, `SELECT party_id, rating, comment, created_at, event_id::text
		FROM analytics.feedback
		WHERE created_at >= $1 AND created_at < $2 AND (created_at, event_id) < ($3, $4::uuid)
		  AND ($5::int IS NULL OR rating = $5)
		ORDER BY created_at DESC, event_id DESC LIMIT $6`,
		r.Start, r.End, before, beforeId, rating, limit+1)
	if err != nil {
		return nil, err
	}
	out := FeedbackPage{Items: []FeedbackItem{}}
	var lastAt time.Time
	var lastId string
	for rows.Next() {
		var pid int64
		var it FeedbackItem
		var at time.Time
		var id string
		if err := rows.Scan(&pid, &it.Rating, &it.Comment, &at, &id); err != nil {
			return nil, err
		}
		if len(out.Items) == limit {
			c := encodeCursor(lastAt, lastId)
			out.NextCursor = &c
			break
		}
		it.PartyId = strconv.FormatInt(pid, 10)
		it.CreatedAt = at.UTC().Format(time.RFC3339Nano)
		out.Items = append(out.Items, it)
		lastAt, lastId = at, id
	}
	rows.Close()
	return out, rows.Err()
}

func encodeCursor(t time.Time, id string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(strconv.FormatInt(t.UnixMicro(), 10) + "_" + id))
}

func decodeCursor(c string) (time.Time, string, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(c)
	if err != nil {
		return time.Time{}, "", false
	}
	us, id, ok := strings.Cut(string(raw), "_")
	n, err := strconv.ParseInt(us, 10, 64)
	if !ok || err != nil {
		return time.Time{}, "", false
	}
	if _, err := uuid.Parse(id); err != nil {
		return time.Time{}, "", false
	}
	return time.UnixMicro(n), id, true
}
