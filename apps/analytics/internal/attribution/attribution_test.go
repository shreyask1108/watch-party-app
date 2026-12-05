package attribution_test

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/attribution"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/ingest"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

var ev = testdb.Ev

type row struct {
	touched bool
	party   *int64
	holdout bool
}

func conversions(t *testing.T, db testdb.DB, uid string) map[string]row {
	t.Helper()
	rows, err := db.Pool.Query(context.Background(), `SELECT attribution_window, touch_at IS NOT NULL, party_id, in_holdout
		FROM analytics.conversions WHERE user_id = $1`, uid)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string]row{}
	for rows.Next() {
		var w string
		var r row
		if err := rows.Scan(&w, &r.touched, &r.party, &r.holdout); err != nil {
			t.Fatal(err)
		}
		out[w] = r
	}
	return out
}

func run(t *testing.T, db testdb.DB) {
	t.Helper()
	if err := attribution.Run(context.Background(), db.Pool, time.Now().Add(-attribution.Lookback)); err != nil {
		t.Fatal(err)
	}
}

// 004 §11 "attribution windows": subscription at T+3d → 7d and 30d, not 24h;
// last touch wins.
func TestAttributionWindows(t *testing.T) {
	db := testdb.New(t)
	b := time.Now().Add(-10 * 24 * time.Hour)
	db.Write(t,
		ev("experiment_exposure", b, 1, "u_kabir", `{"arm":"PARTY"}`),
		ev("participant_joined", b, 1, "u_kabir", `{"isSubscriber":false}`),
		ev("participant_joined", b.Add(12*time.Hour), 2, "u_kabir", `{"isSubscriber":false}`),
		ev("subscription_started", b.Add(12*time.Hour+72*time.Hour), 0, "u_kabir", `{}`),
	)
	run(t, db)
	got := conversions(t, db, "u_kabir")
	if got["24h"].touched || !got["7d"].touched || !got["30d"].touched {
		t.Fatalf("windows = %+v", got)
	}
	if got["24h"].party != nil || *got["7d"].party != 2 || got["7d"].holdout {
		t.Fatalf("last touch = %+v", got)
	}
}

// 004 §11 "holdout arm": holdout users are attributed from their exposure,
// never a join; within the window converts, outside it doesn't.
func TestHoldoutArm(t *testing.T) {
	db := testdb.New(t)
	b := time.Now().Add(-20 * 24 * time.Hour)
	db.Write(t,
		ev("experiment_exposure", b, 1, "u_meera", `{"arm":"HOLDOUT"}`),
		ev("subscription_started", b.Add(10*24*time.Hour), 0, "u_meera", `{}`),
		ev("experiment_exposure", b, 1, "u_dev", `{"arm":"HOLDOUT"}`),
		ev("subscription_started", b.Add(time.Hour), 0, "u_dev", `{}`),
	)
	run(t, db)
	meera := conversions(t, db, "u_meera")
	if meera["24h"].touched || meera["7d"].touched || !meera["30d"].touched || !meera["30d"].holdout || meera["30d"].party != nil {
		t.Fatalf("meera = %+v", meera)
	}
	dev := conversions(t, db, "u_dev")
	if !dev["24h"].touched || !dev["7d"].touched || !dev["30d"].touched {
		t.Fatalf("dev = %+v", dev)
	}
}

// A subscriber with no touch is written with touch_at null; subscribing
// before the touch doesn't count.
func TestUnattributedSubscriber(t *testing.T) {
	db := testdb.New(t)
	b := time.Now().Add(-5 * 24 * time.Hour)
	db.Write(t,
		ev("subscription_started", b, 0, "u_ravi", `{}`),
		ev("participant_joined", b.Add(time.Hour), 1, "u_ravi", `{"isSubscriber":false}`),
	)
	run(t, db)
	got := conversions(t, db, "u_ravi")
	if len(got) != 3 || got["30d"].touched {
		t.Fatalf("got %+v", got)
	}
}

// Late events inside the trailing window are counted on the next run: a
// join that arrives after the subscription was first attributed (Kafka lag,
// a replay) changes the answer.
func TestLateTouchInsideTheTrailingWindow(t *testing.T) {
	db := testdb.New(t)
	b := time.Now().Add(-3 * 24 * time.Hour)
	db.Write(t, ev("subscription_started", b.Add(2*time.Hour), 0, "u_kabir", `{}`))
	run(t, db)
	if got := conversions(t, db, "u_kabir"); got["24h"].touched {
		t.Fatalf("touched before the join arrived: %+v", got)
	}
	db.Write(t, ev("participant_joined", b, 4, "u_kabir", `{"isSubscriber":false}`)) // late
	run(t, db)
	if got := conversions(t, db, "u_kabir"); !got["24h"].touched || *got["24h"].party != 4 {
		t.Fatalf("late touch not counted: %+v", got)
	}
}

// A subscription older than the trailing window is not recomputed.
func TestOutsideTheTrailingWindowIsLeftAlone(t *testing.T) {
	db := testdb.New(t)
	old := time.Now().Add(-attribution.Lookback - 24*time.Hour)
	db.Write(t, ev("subscription_started", old, 0, "u_old", `{}`))
	run(t, db)
	if n := db.Int(t, `SELECT count(*) FROM analytics.conversions WHERE user_id = 'u_old'`); n != 0 {
		t.Fatalf("recomputed a subscription outside the window: %d rows", n)
	}
}

// Idempotent: re-running the job, and replaying the same events (same
// event_id), leave conversions exactly as they were.
func TestAttributionIsIdempotent(t *testing.T) {
	db := testdb.New(t)
	b := time.Now().Add(-5 * 24 * time.Hour)
	events := []ingest.Event{
		ev("experiment_exposure", b, 1, "u_kabir", `{"arm":"PARTY"}`),
		ev("participant_joined", b, 1, "u_kabir", `{"isSubscriber":false}`),
		ev("participant_joined", b.Add(time.Hour), 2, "u_kabir", `{"isSubscriber":false}`),
		ev("subscription_started", b.Add(30*time.Hour), 0, "u_kabir", `{}`),
		ev("experiment_exposure", b, 1, "u_meera", `{"arm":"HOLDOUT"}`),
		ev("subscription_started", b.Add(time.Hour), 0, "u_meera", `{}`),
	}
	db.Write(t, events...)
	run(t, db)
	before := db.Dump(t)["conversions"]
	run(t, db)
	db.Write(t, events...) // replay: every event_id already seen
	run(t, db)
	if after := db.Dump(t)["conversions"]; !reflect.DeepEqual(before, after) || len(after) != 6 {
		t.Fatalf("conversions changed:\nbefore %v\nafter  %v", before, after)
	}
}
