package partysvc

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// Request and response shapes from 003 §6 and §6a.
func TestValidateAndFinalizeContracts(t *testing.T) {
	var bodies = map[string]string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		bodies[r.URL.Path] = string(b)
		switch r.URL.Path {
		case "/internal/content/validate":
			_, _ = w.Write([]byte(`{"ok":true,"content":{"id":"bbb","title":"Big Buck Bunny","durationMs":634584,"posterUrl":"https://p"}}`))
		case "/internal/parties/42/finalize", "/internal/parties/42/participants/u_kabir/removed":
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	c := New(srv.URL)

	v, err := c.ValidateContent(context.Background(), "42", "bbb", "u_asha")
	if err != nil || !v.Ok || v.Content.DurationMs != 634584 {
		t.Fatalf("validate = %+v, %v", v, err)
	}
	assertJSON(t, bodies["/internal/content/validate"], `{"partyId":"42","contentId":"bbb","hostUserId":"u_asha"}`)

	if err := c.Finalize(context.Background(), "42", protocol.EndReasonHostEnded, 3, nil); err != nil {
		t.Fatal(err)
	}
	// participants is [] when watch time isn't tracked yet, never null.
	assertJSON(t, bodies["/internal/parties/42/finalize"], `{"reason":"HOST_ENDED","peakParticipants":3,"participants":[]}`)

	if err := c.Finalize(context.Background(), "7", protocol.EndReasonHostEnded, 0, nil); err == nil {
		t.Fatal("finalize of an unknown party succeeded")
	}
	if err := c.Removed(context.Background(), "42", "u_kabir"); err != nil {
		t.Fatalf("removed: %v", err)
	}
}

func assertJSON(t *testing.T, got, want string) {
	t.Helper()
	var g, w any
	if err := json.Unmarshal([]byte(got), &g); err != nil {
		t.Fatalf("body %q: %v", got, err)
	}
	_ = json.Unmarshal([]byte(want), &w)
	gb, _ := json.Marshal(g)
	wb, _ := json.Marshal(w)
	if string(gb) != string(wb) {
		t.Fatalf("body = %s, want %s", gb, wb)
	}
}
