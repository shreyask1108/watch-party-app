package store_test

import (
	"context"
	"slices"
	"testing"
	"time"

	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/store"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

func partitions(t *testing.T, db testdb.DB) []string {
	t.Helper()
	rows, err := db.Pool.Query(context.Background(), `SELECT c.relname FROM pg_inherits i
		JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent
		WHERE p.relname = 'events' ORDER BY 1`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var n string
		_ = rows.Scan(&n)
		out = append(out, n)
	}
	return out
}

// 004 §11 "retention": a partition older than 13 months is dropped; this
// and next month's exist.
func TestPartitionManager(t *testing.T) {
	db := testdb.New(t)
	ctx := context.Background()
	now := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)
	for _, m := range []time.Time{
		time.Date(2025, 10, 1, 0, 0, 0, 0, time.UTC), // 14 months back: dropped
		time.Date(2025, 11, 1, 0, 0, 0, 0, time.UTC), // 13 months back: start of the window, kept
		time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC),
	} {
		if _, err := db.Pool.Exec(ctx, store.CreatePartitionSQL(m)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Pool.Exec(ctx, `INSERT INTO analytics.events VALUES (gen_random_uuid(), 'chat_sent', '2025-10-15', 1, 'u', '{}')`); err != nil {
		t.Fatal(err)
	}
	dropped, err := store.ManagePartitions(ctx, db.Pool, now)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(dropped, []string{"events_y2025m10"}) {
		t.Fatalf("dropped %v", dropped)
	}
	want := []string{"events_y2025m11", "events_y2026m06", "events_y2026m12", "events_y2027m01"}
	if got := partitions(t, db); !slices.Equal(got, want) {
		t.Fatalf("partitions = %v, want %v", got, want)
	}
	if n := db.Int(t, `SELECT count(*) FROM analytics.events`); n != 0 {
		t.Fatalf("events left = %d", n)
	}
	// Idempotent.
	if dropped, err := store.ManagePartitions(ctx, db.Pool, now); err != nil || len(dropped) != 0 {
		t.Fatalf("second run: %v %v", dropped, err)
	}
}

func TestMigrateIsIdempotent(t *testing.T) {
	db := testdb.New(t)
	if err := store.Migrate(context.Background(), db.Pool); err != nil {
		t.Fatal(err)
	}
	if n := db.Int(t, `SELECT count(*) FROM analytics.schema_migrations`); n != 1 {
		t.Fatalf("migrations recorded = %d", n)
	}
}
