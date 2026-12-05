package testdb

import (
	"context"
	"encoding/json"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/ingest"
)

// AuthorKey is the feedback author key tests use.
const AuthorKey = "test-feedback-author-key"

// Ev builds an event as a producer would send it; pid 0 = no party, uid "" =
// no user. props is a JSON object.
func Ev(typ string, ts time.Time, pid int64, uid, props string) ingest.Event {
	env := map[string]any{
		"event_id": uuid.NewString(), "type": typ, "ts": ts.UnixMilli(),
		"party_id": nil, "user_id": nil, "props": json.RawMessage(props),
	}
	if pid != 0 {
		env["party_id"] = strconv.FormatInt(pid, 10)
	}
	if uid != "" {
		env["user_id"] = uid
	}
	raw, _ := json.Marshal(env)
	e, err := ingest.Parse(raw)
	if err != nil {
		panic(err)
	}
	return e
}

// Write applies events through the consumer's writer.
func (db DB) Write(t *testing.T, events ...ingest.Event) int {
	t.Helper()
	n, err := ingest.NewWriter(db.Pool, ingest.NewApplier(AuthorKey), nil, nil, nil).Write(context.Background(), events)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// Int runs a query returning one integer.
func (db DB) Int(t *testing.T, sql string, args ...any) int64 {
	t.Helper()
	var n int64
	if err := db.Pool.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return n
}

// Dump returns every derived table's rows as JSON text, sorted, for
// comparing aggregates.
func (db DB) Dump(t *testing.T) map[string][]string {
	t.Helper()
	out := map[string][]string{}
	for _, table := range append(ingest.DerivedTables, "events") {
		rows, err := db.Pool.Query(context.Background(),
			`SELECT to_jsonb(x)::text FROM analytics.`+table+` x ORDER BY 1`)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			var s string
			if err := rows.Scan(&s); err != nil {
				t.Fatal(err)
			}
			out[table] = append(out[table], s)
		}
		rows.Close()
	}
	return out
}
