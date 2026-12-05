package events

import (
	"encoding/json"
	"regexp"
	"testing"
	"time"
)

func TestEnvelopeShape(t *testing.T) {
	at := time.UnixMilli(1733380000123)
	b, err := Encode(Event{Topic: TopicInteraction, Type: "chat_sent", PartyId: "42", UserId: "u_kabir"}, at)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	if m["type"] != "chat_sent" || m["party_id"] != "42" || m["user_id"] != "u_kabir" || m["ts"] != float64(1733380000123) {
		t.Fatalf("envelope = %s", b)
	}
	if !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(m["event_id"].(string)) {
		t.Fatalf("event_id %v", m["event_id"])
	}
	if props, ok := m["props"].(map[string]any); !ok || len(props) != 0 {
		t.Fatalf("props = %v, want {}", m["props"])
	}
	if len(m) != 6 {
		t.Fatalf("unexpected fields: %s", b)
	}
}

func TestMissingIdsAreNull(t *testing.T) {
	b, _ := Encode(Event{Type: "x"}, time.Now())
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	if m["party_id"] != nil || m["user_id"] != nil {
		t.Fatalf("envelope = %s", b)
	}
}
