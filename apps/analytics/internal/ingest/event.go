// Package ingest is the analytics consumer (specs/technical/004-analytics.md
// §7.2): every event is inserted once into the raw log, and only an event
// that inserted a row updates the derived tables, in the same transaction.
package ingest

import (
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"github.com/google/uuid"
)

// Topics the consumer reads (004 §3).
var Topics = []string{
	"party.lifecycle", "party.participant", "party.playback", "party.interaction", "subscription.events",
}

// IST is the reporting day's zone (Asia/Kolkata has no DST).
var IST = time.FixedZone("Asia/Kolkata", 5*3600+1800)

// Event is the envelope of 004 §2.
type Event struct {
	EventId string
	Type    string
	Ts      time.Time
	PartyId *int64
	UserId  *string
	Props   map[string]any
	// Raw props, stored as they came.
	RawProps json.RawMessage
}

type envelope struct {
	EventId string          `json:"event_id"`
	Type    string          `json:"type"`
	Ts      int64           `json:"ts"`
	PartyId *string         `json:"party_id"`
	UserId  *string         `json:"user_id"`
	Props   json.RawMessage `json:"props"`
}

// Parse decodes one Kafka record's value.
func Parse(value []byte) (Event, error) {
	var env envelope
	if err := json.Unmarshal(value, &env); err != nil {
		return Event{}, err
	}
	if _, err := uuid.Parse(env.EventId); err != nil {
		return Event{}, errors.New("event_id is not a UUID")
	}
	if env.Type == "" || env.Ts <= 0 {
		return Event{}, errors.New("missing type or ts")
	}
	e := Event{EventId: env.EventId, Type: env.Type, Ts: time.UnixMilli(env.Ts).UTC(), UserId: env.UserId}
	if env.PartyId != nil {
		if id, err := strconv.ParseInt(*env.PartyId, 10, 64); err == nil {
			e.PartyId = &id
		}
	}
	if e.UserId != nil && *e.UserId == "" {
		e.UserId = nil
	}
	e.RawProps = env.Props
	if len(e.RawProps) == 0 || string(e.RawProps) == "null" {
		e.RawProps = json.RawMessage("{}")
	}
	if err := json.Unmarshal(e.RawProps, &e.Props); err != nil {
		return Event{}, errors.New("props is not an object")
	}
	return e, nil
}

// Day is the event's reporting day (Asia/Kolkata).
func (e Event) Day() string { return dayOf(e.Ts) }

func dayOf(t time.Time) string { return t.In(IST).Format(time.DateOnly) }

func (e Event) str(k string) *string {
	if s, ok := e.Props[k].(string); ok {
		return &s
	}
	return nil
}

func (e Event) num(k string) (float64, bool) {
	f, ok := e.Props[k].(float64)
	return f, ok
}

func (e Event) boolean(k string) bool {
	b, _ := e.Props[k].(bool)
	return b
}
