// Package events publishes analytics events (specs/technical/004-analytics.md
// §2–§3) without ever blocking the hot path: a full buffer drops the event.
package events

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"
)

// Topics (004 §3).
const (
	TopicLifecycle   = "party.lifecycle"
	TopicPlayback    = "party.playback"
	TopicInteraction = "party.interaction"
)

// Event is one analytics event before it is enveloped. Props carry
// pseudonymous metadata only: never chat text.
type Event struct {
	Topic   string
	Type    string
	PartyId string
	UserId  string
	Props   map[string]any
}

// Envelope is 004 §2.
type Envelope struct {
	EventId string         `json:"event_id"`
	Type    string         `json:"type"`
	Ts      int64          `json:"ts"`
	PartyId *string        `json:"party_id"`
	UserId  *string        `json:"user_id"`
	Props   map[string]any `json:"props"`
}

func Encode(e Event, now time.Time) ([]byte, error) {
	var id [16]byte
	_, _ = rand.Read(id[:])
	id[6] = id[6]&0x0f | 0x40 // UUID v4
	id[8] = id[8]&0x3f | 0x80
	h := hex.EncodeToString(id[:])
	env := Envelope{
		EventId: h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32],
		Type:    e.Type,
		Ts:      now.UnixMilli(),
		PartyId: optional(e.PartyId),
		UserId:  optional(e.UserId),
		Props:   e.Props,
	}
	if env.Props == nil {
		env.Props = map[string]any{}
	}
	return json.Marshal(env)
}

func optional(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

type Publisher interface {
	Publish(Event)
}

// Nop drops everything; used when no brokers are configured.
type Nop struct{}

func (Nop) Publish(Event) {}

// Kafka produces asynchronously, keyed by party id so one party's events stay
// ordered. Kafka being down costs events, never latency (000 §10).
type Kafka struct {
	client  *kgo.Client
	log     *slog.Logger
	dropped atomic.Int64
}

func NewKafka(brokers []string, log *slog.Logger) (*Kafka, error) {
	client, err := kgo.NewClient(
		kgo.SeedBrokers(brokers...),
		kgo.MaxBufferedRecords(10_000),
		kgo.ProducerLinger(5*time.Millisecond),
		kgo.RecordDeliveryTimeout(10*time.Second),
		kgo.RequiredAcks(kgo.LeaderAck()),
		kgo.DisableIdempotentWrite(),
		kgo.AllowAutoTopicCreation(),
	)
	if err != nil {
		return nil, err
	}
	return &Kafka{client: client, log: log}, nil
}

func (k *Kafka) Publish(e Event) {
	value, err := Encode(e, time.Now())
	if err != nil {
		k.log.Warn("event encode failed", "type", e.Type, "err", err)
		return
	}
	rec := &kgo.Record{Topic: e.Topic, Key: []byte(e.PartyId), Value: value}
	// TryProduce never blocks: a full buffer fails the record immediately.
	k.client.TryProduce(context.Background(), rec, func(_ *kgo.Record, err error) {
		if err != nil {
			if n := k.dropped.Add(1); n == 1 || n%1000 == 0 {
				k.log.Warn("events dropped", "total", n, "err", err)
			}
		}
	})
}

func (k *Kafka) Close() { k.client.Close() }
