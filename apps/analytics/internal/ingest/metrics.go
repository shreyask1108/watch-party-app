package ingest

import "github.com/prometheus/client_golang/prometheus"

// Metrics are the consumer's counters, served on /metrics.
type Metrics struct {
	// Dropped counts events not written, by reason: "retention" (older than
	// the 13-month window, 004 §10) or "malformed" (not a valid envelope).
	Dropped *prometheus.CounterVec
	// Inserted counts new events written; replays and duplicates don't count.
	Inserted prometheus.Counter
}

// NewMetrics registers the consumer's counters on reg.
func NewMetrics(reg prometheus.Registerer) *Metrics {
	m := &Metrics{
		Dropped: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "analytics_events_dropped_total",
			Help: "Events not written, by reason (retention, malformed).",
		}, []string{"reason"}),
		Inserted: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "analytics_events_inserted_total",
			Help: "New events written to the raw log.",
		}),
	}
	reg.MustRegister(m.Dropped, m.Inserted)
	for _, r := range []string{DropRetention, DropMalformed} {
		m.Dropped.WithLabelValues(r)
	}
	return m
}

// Drop reasons.
const (
	DropRetention = "retention"
	DropMalformed = "malformed"
)
