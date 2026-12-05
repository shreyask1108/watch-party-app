// Package httpapi holds the service's HTTP routes (002 §11 "Endpoints").
package httpapi

import (
	"context"
	"net/http"
)

// Node is what the routes need from a realtime node.
type Node interface {
	ServeWS(w http.ResponseWriter, r *http.Request)
	ServeChatHistory(w http.ResponseWriter, r *http.Request)
	Ready(ctx context.Context) error
	MetricsHandler() http.Handler
}

// NewMux returns the service's HTTP handler.
func NewMux(node Node) *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", healthz)
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		if err := node.Ready(r.Context()); err != nil {
			http.Error(w, "not ready\n", http.StatusServiceUnavailable)
			return
		}
		text(w, "ok\n")
	})
	mux.Handle("GET /metrics", node.MetricsHandler())
	mux.HandleFunc("GET /ws", node.ServeWS)
	// Chat "load more" (002 §5); the web origin proxies exactly this path here.
	mux.HandleFunc("GET /v1/parties/{id}/chat", node.ServeChatHistory)
	return mux
}

// healthz reports that the process is alive.
func healthz(w http.ResponseWriter, _ *http.Request) {
	text(w, "ok\n")
}

func text(w http.ResponseWriter, body string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = w.Write([]byte(body))
}
