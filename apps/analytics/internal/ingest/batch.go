package ingest

import (
	"context"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/store"
)

// Writer applies batches of events in one transaction each.
type Writer struct {
	pool    *pgxpool.Pool
	applier *Applier
	now     func() time.Time

	mu    sync.Mutex
	known map[string]bool // partitions known to exist
}

func NewWriter(pool *pgxpool.Pool, applier *Applier, now func() time.Time) *Writer {
	if now == nil {
		now = time.Now
	}
	return &Writer{pool: pool, applier: applier, now: now, known: map[string]bool{}}
}

// Write inserts a batch in one transaction and returns how many events were
// new. Events older than the retention window are skipped: their partition
// is gone (004 §10). On error nothing is written, and the caller retries the
// same batch.
func (w *Writer) Write(ctx context.Context, events []Event) (int, error) {
	cutoff := store.RetentionCutoff(w.now())
	keep := events[:0:0]
	for _, e := range events {
		if !e.Ts.Before(cutoff) {
			keep = append(keep, e)
		}
	}
	if err := w.ensurePartitions(ctx, keep); err != nil {
		return 0, err
	}
	inserted := 0
	err := pgx.BeginFunc(ctx, w.pool, func(tx pgx.Tx) error {
		inserted = 0
		for _, e := range keep {
			ok, err := w.applier.Insert(ctx, tx, e)
			if err != nil {
				return err
			}
			if ok {
				inserted++
			}
		}
		return nil
	})
	return inserted, err
}

// ensurePartitions creates any missing month partition, outside the batch's
// transaction, before an older event's insert would fail (004 §7.2).
func (w *Writer) ensurePartitions(ctx context.Context, events []Event) error {
	for _, e := range events {
		name := store.PartitionFor(e.Ts)
		w.mu.Lock()
		known := w.known[name]
		w.mu.Unlock()
		if known {
			continue
		}
		var exists bool
		if err := w.pool.QueryRow(ctx, `SELECT to_regclass('analytics.' || $1) IS NOT NULL`, name).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			if _, err := w.pool.Exec(ctx, store.CreatePartitionSQL(e.Ts)); err != nil {
				return err
			}
		}
		w.mu.Lock()
		w.known[name] = true
		w.mu.Unlock()
	}
	return nil
}

// Forget drops the known-partition cache; the partition manager calls it
// after dropping partitions.
func (w *Writer) Forget() {
	w.mu.Lock()
	w.known = map[string]bool{}
	w.mu.Unlock()
}

// DerivedTables are every table rebuildable from the raw log (004 §7.1).
var DerivedTables = []string{
	"party_summary", "participation", "exposures", "subscriptions", "conversions",
	"funnel_daily", "funnel_members", "feedback",
}

// Rebuild truncates the derived tables and replays the raw log in ts order.
// The caller recomputes conversions afterwards (attribution).
func Rebuild(ctx context.Context, pool *pgxpool.Pool, applier *Applier) error {
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		for _, t := range DerivedTables {
			if _, err := tx.Exec(ctx, `TRUNCATE analytics.`+t); err != nil {
				return err
			}
		}
		const page = 1000
		after, afterId := time.Time{}, "00000000-0000-0000-0000-000000000000"
		for {
			rows, err := tx.Query(ctx, `SELECT event_id::text, type, ts, party_id, user_id, props FROM analytics.events
				WHERE (ts, event_id) > ($1, $2::uuid) ORDER BY ts, event_id LIMIT $3`, after, afterId, page)
			if err != nil {
				return err
			}
			var batch []Event
			for rows.Next() {
				var e Event
				if err := rows.Scan(&e.EventId, &e.Type, &e.Ts, &e.PartyId, &e.UserId, &e.Props); err != nil {
					rows.Close()
					return err
				}
				batch = append(batch, e)
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return err
			}
			for _, e := range batch {
				if err := applier.Derive(ctx, tx, e); err != nil {
					return err
				}
			}
			if len(batch) < page {
				return nil
			}
			after, afterId = batch[len(batch)-1].Ts, batch[len(batch)-1].EventId
		}
	})
}
