// Package httpapi holds the service's HTTP routes.
package httpapi

import "net/http"

// NewMux returns the service's HTTP handler; register adds the admin API.
func NewMux(register ...func(*http.ServeMux)) *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", healthz)
	for _, r := range register {
		r(mux)
	}
	return mux
}

// healthz reports that the process is alive.
func healthz(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = w.Write([]byte("ok\n"))
}
