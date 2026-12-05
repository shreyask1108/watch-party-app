package store

import (
	"context"
	"fmt"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// RetentionMonths is how long raw events are kept (004 §10).
const RetentionMonths = 13

// Partitions are monthly, in UTC: analytics.events_yYYYYmMM covers
// [first of the month, first of the next).
var partitionName = regexp.MustCompile(`^events_y(\d{4})m(\d{2})$`)

// MonthStart is the first instant of t's month, UTC.
func MonthStart(t time.Time) time.Time {
	t = t.UTC()
	return time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, time.UTC)
}

// PartitionFor names the partition holding events at t.
func PartitionFor(t time.Time) string {
	m := MonthStart(t)
	return fmt.Sprintf("events_y%04dm%02d", m.Year(), int(m.Month()))
}

// CreatePartitionSQL is idempotent DDL for t's month.
func CreatePartitionSQL(t time.Time) string {
	m := MonthStart(t)
	return fmt.Sprintf(`CREATE TABLE IF NOT EXISTS analytics.%s PARTITION OF analytics.events
		FOR VALUES FROM ('%s') TO ('%s')`, PartitionFor(m), m.Format(time.RFC3339), m.AddDate(0, 1, 0).Format(time.RFC3339))
}

// RetentionCutoff is the start of the oldest month kept at now: a partition
// whose month starts before it holds only events older than 13 months.
func RetentionCutoff(now time.Time) time.Time {
	return MonthStart(now).AddDate(0, -RetentionMonths, 0)
}

// ManagePartitions is the partition manager (004 §7.2): create this and next
// month's partitions, drop those older than the retention window. It returns
// the partitions dropped.
func ManagePartitions(ctx context.Context, pool *pgxpool.Pool, now time.Time) ([]string, error) {
	for _, m := range []time.Time{now, MonthStart(now).AddDate(0, 1, 0)} {
		if _, err := pool.Exec(ctx, CreatePartitionSQL(m)); err != nil {
			return nil, err
		}
	}
	rows, err := pool.Query(ctx, `SELECT c.relname FROM pg_inherits i
		JOIN pg_class c ON c.oid = i.inhrelid
		JOIN pg_class p ON p.oid = i.inhparent
		JOIN pg_namespace n ON n.oid = p.relnamespace
		WHERE n.nspname = 'analytics' AND p.relname = 'events'`)
	if err != nil {
		return nil, err
	}
	var names []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		names = append(names, name)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	cutoff := RetentionCutoff(now)
	var dropped []string
	for _, name := range names {
		m := partitionName.FindStringSubmatch(name)
		if m == nil {
			continue
		}
		start, err := time.Parse("2006-01", m[1]+"-"+m[2])
		if err != nil || !start.Before(cutoff) {
			continue
		}
		if _, err := pool.Exec(ctx, `DROP TABLE analytics.`+name); err != nil {
			return dropped, err
		}
		dropped = append(dropped, name)
	}
	return dropped, nil
}
