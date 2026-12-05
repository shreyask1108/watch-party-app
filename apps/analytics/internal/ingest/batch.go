package ingest

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"

	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/store"
)

// Writer applies batches of events in one transaction each.
type Writer struct {
	pool    *pgxpool.Pool
	applier *Applier
	now     func() time.Time
	metrics *Metrics
	log     *slog.Logger

	mu    sync.Mutex
	known map[string]bool // partitions known to exist
}

// NewWriter: now, metrics and log may be nil (wall clock, unregistered
// counters, the default logger).
func NewWriter(pool *pgxpool.Pool, applier *Applier, now func() time.Time, metrics *Metrics, log *slog.Logger) *Writer {
	if now == nil {
		now = time.Now
	}
	if metrics == nil {
		metrics = NewMetrics(prometheus.NewRegistry())
	}
	if log == nil {
		log = slog.Default()
	}
	return &Writer{pool: pool, applier: applier, now: now, metrics: metrics, log: log, known: map[string]bool{}}
}

// Write filters a batch (Filter) and stores it (Store).
func (w *Writer) Write(ctx context.Context, events []Event) (int, error) {
	return w.Store(ctx, w.Filter(events))
}

// Filter drops events older than the retention window: their partition is
// gone (004 §10). Each is counted on analytics_events_dropped_total and
// logged. Call it once per batch, before any retry.
func (w *Writer) Filter(events []Event) []Event {
	cutoff := store.RetentionCutoff(w.now())
	keep := events[:0:0]
	var old []Event
	for _, e := range events {
		if e.Ts.Before(cutoff) {
			old = append(old, e)
		} else {
			keep = append(keep, e)
		}
	}
	if len(old) > 0 {
		w.metrics.Dropped.WithLabelValues(DropRetention).Add(float64(len(old)))
		w.log.Warn("dropped events older than retention", "count", len(old),
			"oldest", old[0].Ts, "cutoff", cutoff, "first_type", old[0].Type)
	}
	return keep
}

// Store inserts a batch in one transaction and returns how many events were
// new. On error nothing is written, and the caller retries the same batch.
func (w *Writer) Store(ctx context.Context, keep []Event) (int, error) {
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
	if err == nil {
		w.metrics.Inserted.Add(float64(inserted))
	}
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
