package ingest_test

import (
	"bytes"
	"context"
	"log/slog"
	"math/rand"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/attribution"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/ingest"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

var ev = testdb.Ev

// story is one party with every derived event type, in production order,
// with each event's topic.
func story(base time.Time) []ingest.Event {
	at := func(d time.Duration) time.Time { return base.Add(d) }
	const pid = 101
	return []ingest.Event{
		ev("create_party_blocked", at(0), 0, "u_kabir", `{"reason":"SUBSCRIPTION_REQUIRED"}`),
		ev("cta_shown", at(time.Second), 0, "u_kabir", `{"surface":"CREATE_BLOCKED","clientReported":true}`),
		ev("cta_clicked", at(2*time.Second), 0, "u_kabir", `{"surface":"CREATE_BLOCKED","clientReported":true}`),
		ev("party_created", at(time.Minute), pid, "u_asha", `{"contentId":"bbb","capacity":20}`),
		ev("invite_opened", at(2*time.Minute), pid, "", `{"inviteToken":"t"}`),
		ev("invite_opened", at(3*time.Minute), pid, "", `{"inviteToken":"t"}`),
		ev("experiment_exposure", at(4*time.Minute), pid, "u_kabir", `{"experiment":"party_invite_holdout","arm":"PARTY","inviteToken":"t"}`),
		ev("experiment_exposure", at(4*time.Minute), pid, "u_meera", `{"experiment":"party_invite_holdout","arm":"HOLDOUT","inviteToken":"t"}`),
		ev("participant_joined", at(5*time.Minute), pid, "u_asha", `{"isSubscriber":true,"rejoin":false}`),
		ev("participant_joined", at(6*time.Minute), pid, "u_kabir", `{"isSubscriber":false,"rejoin":false,"inviteToken":"t"}`),
		ev("participant_joined", at(9*time.Minute), pid, "u_kabir", `{"isSubscriber":false,"rejoin":true,"inviteToken":"t"}`),
		ev("content_selected", at(7*time.Minute), pid, "u_asha", `{"contentId":"sintel"}`),
		ev("playback_command", at(8*time.Minute), pid, "u_asha", `{"action":"PLAY","fromMs":0,"toMs":0}`),
		ev("chat_sent", at(10*time.Minute), pid, "u_kabir", `{}`),
		ev("chat_sent", at(11*time.Minute), pid, "u_asha", `{}`),
		ev("reactions", at(12*time.Minute), pid, "", `{"counts":{"heart":3,"laugh":2}}`),
		ev("drift_sample", at(13*time.Minute), pid, "u_kabir", `{"driftMs":40}`),
		ev("buffering", at(14*time.Minute), pid, "u_kabir", `{"durationMs":1200}`),
		ev("content_ended", at(20*time.Minute), pid, "", `{"contentId":"sintel"}`),
		ev("party_ended", at(30*time.Minute), pid, "", `{"reason":"HOST_ENDED","durationMs":1740000,"peakParticipants":2}`),
		ev("watch_time", at(30*time.Minute), pid, "u_asha", `{"watchedMs":600000,"contentDurationMs":900000}`),
		ev("watch_time", at(30*time.Minute), pid, "u_kabir", `{"watchedMs":300000,"contentDurationMs":900000}`),
		ev("feedback_submitted", at(31*time.Minute), pid, "u_kabir", `{"rating":2,"comment":"lagged a lot"}`),
		ev("feedback_submitted", at(32*time.Minute), pid, "u_kabir", `{"rating":4,"comment":"better after reload"}`),
		ev("feedback_submitted", at(33*time.Minute), pid, "u_asha", `{"rating":5}`),
		ev("subscription_started", at(72*time.Hour), 0, "u_kabir", `{}`),
		ev("subscription_started", at(5*time.Hour), 0, "u_meera", `{}`),
	}
}

func topic(typ string) string {
	switch typ {
	case "party_created", "create_party_blocked", "content_selected", "content_ended", "party_ended":
		return "lifecycle"
	case "playback_command", "buffering", "drift_sample":
		return "playback"
	case "chat_sent", "reactions", "feedback_submitted", "cta_shown", "cta_clicked":
		return "interaction"
	case "subscription_started":
		return "subscription"
	}
	return "participant"
}

func base() time.Time { return time.Now().Add(-5 * 24 * time.Hour).Truncate(time.Millisecond) }

func TestDerivedTables(t *testing.T) {
	db := testdb.New(t)
	b := base()
	db.Write(t, story(b)...)

	var created, ended time.Time
	var content, reason string
	var completed bool
	var peak, participants, nonSubs, chats, reacts int64
	var minutes float64
	if err := db.Pool.QueryRow(context.Background(), `SELECT created_at, content_id, ended_at, end_reason, content_completed,
		peak_participants, participants, non_subscribers, chat_count, reaction_count, participant_minutes::float8
		FROM analytics.party_summary WHERE party_id = 101`).Scan(&created, &content, &ended, &reason, &completed,
		&peak, &participants, &nonSubs, &chats, &reacts, &minutes); err != nil {
		t.Fatal(err)
	}
	if !created.Equal(b.Add(time.Minute)) || content != "sintel" || !ended.Equal(b.Add(30*time.Minute)) || reason != "HOST_ENDED" ||
		!completed || peak != 2 || participants != 2 || nonSubs != 1 || chats != 2 || reacts != 5 || minutes != 15 {
		t.Fatalf("summary: %v %s %v %s %v peak=%d parts=%d non=%d chat=%d react=%d min=%v",
			created, content, ended, reason, completed, peak, participants, nonSubs, chats, reacts, minutes)
	}
	// One row per person; the rejoin doesn't add one. Watch % from watch_time.
	var joined time.Time
	var pct float64
	var holdout bool
	if err := db.Pool.QueryRow(context.Background(), `SELECT joined_at, watched_pct, in_holdout FROM analytics.participation
		WHERE party_id = 101 AND user_id = 'u_kabir'`).Scan(&joined, &pct, &holdout); err != nil {
		t.Fatal(err)
	}
	if !joined.Equal(b.Add(6*time.Minute)) || pct < 0.333 || pct > 0.334 || holdout {
		t.Fatalf("participation: %v %v %v", joined, pct, holdout)
	}
	if n := db.Int(t, `SELECT count(*) FROM analytics.participation`); n != 2 {
		t.Fatalf("participation rows = %d", n)
	}
	if n := db.Int(t, `SELECT count(*) FROM analytics.exposures WHERE arm = 'HOLDOUT'`); n != 1 {
		t.Fatalf("holdout exposures = %d", n)
	}
	if n := db.Int(t, `SELECT count(*) FROM analytics.subscriptions`); n != 2 {
		t.Fatalf("subscriptions = %d", n)
	}
	// Funnels: opens counted per event, people per day; cta_clicked counted
	// only on the blocked-creator funnel; meera (holdout, never joined) is in
	// neither funnel's conversion stage.
	want := map[string]int64{
		"participant/invite_opened": 2, "participant/participant_joined": 2, "participant/subscription_started": 1,
		"blocked_creator/create_party_blocked": 1, "blocked_creator/cta_clicked": 1, "blocked_creator/subscription_started": 1,
	}
	rows, _ := db.Pool.Query(context.Background(), `SELECT funnel || '/' || stage, sum(users) FROM analytics.funnel_daily GROUP BY 1`)
	got := map[string]int64{}
	for rows.Next() {
		var k string
		var n int64
		_ = rows.Scan(&k, &n)
		got[k] = n
	}
	rows.Close()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("funnels = %v, want %v", got, want)
	}
}

// 004 §11 "dedupe": the same event_id twice → one row, counted once.
func TestDedupe(t *testing.T) {
	db := testdb.New(t)
	chat := ev("chat_sent", base(), 7, "u_kabir", `{}`)
	if n := db.Write(t, chat, chat); n != 1 {
		t.Fatalf("inserted %d of a duplicated batch", n)
	}
	if n := db.Write(t, chat); n != 0 {
		t.Fatalf("re-inserted %d", n)
	}
	if n := db.Int(t, `SELECT count(*) FROM analytics.events`); n != 1 {
		t.Fatalf("events = %d", n)
	}
	if n := db.Int(t, `SELECT chat_count FROM analytics.party_summary WHERE party_id = 7`); n != 1 {
		t.Fatalf("chat_count = %d", n)
	}
}

// 004 §11 "replay safety": a crash after the DB commit and before the offset
// commit replays the batch; nothing changes.
func TestReplaySafety(t *testing.T) {
	db := testdb.New(t)
	events := story(base())
	db.Write(t, events...)
	before := db.Dump(t)
	if n := db.Write(t, events...); n != 0 {
		t.Fatalf("replay inserted %d", n)
	}
	if after := db.Dump(t); !reflect.DeepEqual(before, after) {
		t.Fatal("replay changed aggregates")
	}
}

// 004 §11 "rebuild": truncate derived tables, replay events → identical.
func TestRebuild(t *testing.T) {
	db := testdb.New(t)
	ctx := context.Background()
	db.Write(t, story(base())...)
	if err := attribution.Run(ctx, db.Pool, time.Time{}); err != nil {
		t.Fatal(err)
	}
	before := db.Dump(t)
	if err := ingest.Rebuild(ctx, db.Pool, ingest.NewApplier(testdb.AuthorKey)); err != nil {
		t.Fatal(err)
	}
	if n := db.Int(t, `SELECT count(*) FROM analytics.conversions`); n != 0 {
		t.Fatalf("conversions not truncated: %d", n)
	}
	if err := attribution.Run(ctx, db.Pool, time.Time{}); err != nil {
		t.Fatal(err)
	}
	if after := db.Dump(t); !reflect.DeepEqual(before, after) {
		t.Fatalf("rebuild differs:\nbefore %v\nafter  %v", before, after)
	}
}

// Topics are not ordered with each other (004 §7.2): any interleaving that
// keeps each topic's own order gives the same aggregates.
func TestArrivalOrderAcrossTopics(t *testing.T) {
	events := story(base())
	ref := testdb.New(t)
	ref.Write(t, events...)
	want := ref.Dump(t)
	for seed := int64(1); seed <= 5; seed++ {
		r := rand.New(rand.NewSource(seed))
		queues := map[string][]ingest.Event{}
		var names []string
		for _, e := range events {
			k := topic(e.Type)
			if _, ok := queues[k]; !ok {
				names = append(names, k)
			}
			queues[k] = append(queues[k], e)
		}
		var mixed []ingest.Event
		for len(mixed) < len(events) {
			k := names[r.Intn(len(names))]
			if len(queues[k]) > 0 {
				mixed = append(mixed, queues[k][0])
				queues[k] = queues[k][1:]
			}
		}
		db := testdb.New(t)
		for _, e := range mixed {
			db.Write(t, e)
		}
		if got := db.Dump(t); !reflect.DeepEqual(got, want) {
			t.Fatalf("seed %d: aggregates differ:\ngot  %v\nwant %v", seed, got, want)
		}
	}
}

// 004 §11 "feedback resubmit" and "feedback detached".
func TestFeedbackIsDetachedAndLatestWins(t *testing.T) {
	db := testdb.New(t)
	b := base()
	db.Write(t,
		ev("feedback_submitted", b.Add(2*time.Minute), 9, "u_kabir", `{"rating":4,"comment":"better"}`),
		ev("feedback_submitted", b, 9, "u_kabir", `{"rating":2,"comment":"lagged"}`), // older, arrives later
	)
	if n := db.Int(t, `SELECT count(*) FROM analytics.feedback`); n != 1 {
		t.Fatalf("feedback rows = %d", n)
	}
	if n := db.Int(t, `SELECT rating FROM analytics.feedback`); n != 4 {
		t.Fatalf("rating = %d", n)
	}
	if n := db.Int(t, `SELECT count(*) FROM information_schema.columns
		WHERE table_schema = 'analytics' AND table_name = 'feedback' AND column_name LIKE '%user%'`); n != 0 {
		t.Fatal("analytics.feedback has a user column")
	}
	var key string
	_ = db.Pool.QueryRow(context.Background(), `SELECT author_key FROM analytics.feedback`).Scan(&key)
	if strings.Contains(key, "kabir") || key != ingest.AuthorKey([]byte(testdb.AuthorKey), 9, "u_kabir") {
		t.Fatalf("author_key = %q", key)
	}
	// The same person in another party gets an unrelated key.
	if ingest.AuthorKey([]byte(testdb.AuthorKey), 10, "u_kabir") == key {
		t.Fatal("author key joins across parties")
	}
}

// 004 §11 "client-reported": cta_clicked never counts as a conversion.
func TestCtaClickedIsNeverAConversion(t *testing.T) {
	db := testdb.New(t)
	b := base()
	db.Write(t,
		ev("create_party_blocked", b, 0, "u_kabir", `{"reason":"SUBSCRIPTION_REQUIRED"}`),
		ev("cta_clicked", b.Add(time.Second), 0, "u_kabir", `{"surface":"CREATE_BLOCKED","clientReported":true}`),
		ev("cta_clicked", b.Add(2*time.Second), 5, "u_ravi", `{"surface":"CONTENT_END","clientReported":true,"partyId":"5"}`),
	)
	if err := attribution.Run(context.Background(), db.Pool, time.Time{}); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		`SELECT count(*) FROM analytics.subscriptions`,
		`SELECT count(*) FROM analytics.conversions`,
		`SELECT count(*) FROM analytics.funnel_daily WHERE stage = 'subscription_started'`,
		`SELECT count(*) FROM analytics.funnel_daily WHERE stage = 'cta_clicked' AND funnel <> 'blocked_creator'`,
	} {
		if n := db.Int(t, q); n != 0 {
			t.Fatalf("%s = %d", q, n)
		}
	}
	if n := db.Int(t, `SELECT users FROM analytics.funnel_daily WHERE stage = 'cta_clicked'`); n != 1 {
		t.Fatalf("CONTENT_END click counted in the blocked-creator funnel: %d", n)
	}
}

// Late events land in their own month, created on demand; events past
// retention are dropped, counted and logged (004 §7.2, §10).
func TestPartitionOnDemandAndRetention(t *testing.T) {
	db := testdb.New(t)
	old := time.Now().AddDate(0, -3, 0)
	ancient := time.Now().AddDate(0, -15, 0)
	metrics := ingest.NewMetrics(prometheus.NewRegistry())
	var logged bytes.Buffer
	w := ingest.NewWriter(db.Pool, ingest.NewApplier(testdb.AuthorKey), nil, metrics, slog.New(slog.NewJSONHandler(&logged, nil)))
	n, err := w.Write(context.Background(), []ingest.Event{
		ev("chat_sent", old, 1, "u", `{}`), ev("chat_sent", ancient, 1, "u", `{}`), ev("chat_sent", ancient, 2, "u", `{}`)})
	if err != nil || n != 1 {
		t.Fatalf("inserted %d (%v), want only the 3-month-old event", n, err)
	}
	if got := testutil.ToFloat64(metrics.Dropped.WithLabelValues(ingest.DropRetention)); got != 2 {
		t.Fatalf("dropped metric = %v, want 2", got)
	}
	if got := testutil.ToFloat64(metrics.Inserted); got != 1 {
		t.Fatalf("inserted metric = %v", got)
	}
	if !strings.Contains(logged.String(), `"msg":"dropped events older than retention","count":2`) {
		t.Fatalf("log = %s", logged.String())
	}
	if n := db.Int(t, `SELECT count(*) FROM analytics.events WHERE ts < now() - interval '14 months'`); n != 0 {
		t.Fatal("event older than retention was kept")
	}
}
