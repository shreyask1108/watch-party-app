package server

import (
	"net/http"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// metrics is per node, on its own registry, so several nodes can run in one
// process (tests) without colliding (002 §11).
type metrics struct {
	registry    *prometheus.Registry
	connections prometheus.Gauge
	messagesIn  *prometheus.CounterVec
	messagesOut *prometheus.CounterVec
	overflows   prometheus.Counter
	sweeperLag  *prometheus.GaugeVec
}

func newMetrics() *metrics {
	m := &metrics{
		registry: prometheus.NewRegistry(),
		connections: prometheus.NewGauge(prometheus.GaugeOpts{
			Name: "realtime_connections", Help: "Open WebSocket connections on this node.",
		}),
		messagesIn: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "realtime_messages_in_total", Help: "Client messages received, by type.",
		}, []string{"type"}),
		messagesOut: prometheus.NewCounterVec(prometheus.CounterOpts{
			Name: "realtime_messages_out_total", Help: "Server messages queued to sockets, by type.",
		}, []string{"type"}),
		overflows: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "realtime_send_queue_overflows_total", Help: "Sockets closed 4408 for a full send queue.",
		}),
		sweeperLag: prometheus.NewGaugeVec(prometheus.GaugeOpts{
			Name: "realtime_sweeper_lag_seconds",
			Help: "Now minus the oldest overdue timer at the sweeper's last run; alert at 10s (002 §8).",
		}, []string{"sweeper"}),
	}
	m.registry.MustRegister(m.connections, m.messagesIn, m.messagesOut, m.overflows, m.sweeperLag,
		collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}))
	return m
}

func (m *metrics) handler() http.Handler {
	return promhttp.HandlerFor(m.registry, promhttp.HandlerOpts{})
}
