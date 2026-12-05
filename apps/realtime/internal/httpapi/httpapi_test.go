package httpapi

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

type fakeNode struct{ ready error }

func (f fakeNode) ServeWS(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) }
func (f fakeNode) Ready(context.Context) error                    { return f.ready }
func (f fakeNode) ServeChatHistory(w http.ResponseWriter, _ *http.Request) {
	w.WriteHeader(http.StatusAccepted)
}
func (f fakeNode) MetricsHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("m")) })
}

func get(t *testing.T, node Node, path string) int {
	t.Helper()
	rec := httptest.NewRecorder()
	NewMux(node).ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	return rec.Code
}

func TestHealthzReturns200(t *testing.T) {
	if code := get(t, fakeNode{ready: errors.New("down")}, "/healthz"); code != http.StatusOK {
		t.Fatalf("GET /healthz = %d, want 200 even when not ready", code)
	}
}

func TestReadyzFollowsTheNode(t *testing.T) {
	if code := get(t, fakeNode{}, "/readyz"); code != http.StatusOK {
		t.Fatalf("GET /readyz = %d, want 200", code)
	}
	if code := get(t, fakeNode{ready: errors.New("redis down")}, "/readyz"); code != http.StatusServiceUnavailable {
		t.Fatalf("GET /readyz = %d, want 503", code)
	}
}

func TestMetricsAndWsAreRouted(t *testing.T) {
	if code := get(t, fakeNode{}, "/metrics"); code != http.StatusOK {
		t.Fatalf("GET /metrics = %d, want 200", code)
	}
	if code := get(t, fakeNode{}, "/ws"); code != http.StatusTeapot {
		t.Fatalf("GET /ws = %d, want the node's handler", code)
	}
	if code := get(t, fakeNode{}, "/v1/parties/42/chat"); code != http.StatusAccepted {
		t.Fatalf("GET chat history = %d, want the node's handler", code)
	}
}

func TestUnknownPathReturns404(t *testing.T) {
	if code := get(t, fakeNode{}, "/nope"); code != http.StatusNotFound {
		t.Fatalf("GET /nope = %d, want 404", code)
	}
}
