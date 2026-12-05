package ingest_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"strconv"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"
	tcredpanda "github.com/testcontainers/testcontainers-go/modules/redpanda"
	"github.com/twmb/franz-go/pkg/kgo"

	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/ingest"
	"github.com/shreyask1108/watch-party-app/apps/analytics/internal/testdb"
)

func record(topic, typ string, pid int64, uid string) *kgo.Record {
	v, _ := json.Marshal(map[string]any{
		"event_id": uuid.NewString(), "type": typ, "ts": time.Now().UnixMilli(),
		"party_id": strconv.FormatInt(pid, 10), "user_id": uid, "props": map[string]any{},
	})
	return &kgo.Record{Topic: topic, Key: []byte(strconv.FormatInt(pid, 10)), Value: v}
}

func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for !f() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// The consumer reads every topic and commits offsets after the database
// commit (004 §7.2): a second consumer in the group starts after what the
// first wrote, and a malformed record is skipped, not retried forever.
func TestConsumerCommitsAfterWrite(t *testing.T) {
	if testing.Short() {
		t.Skip("needs Docker")
	}
	ctx := context.Background()
	rp, err := tcredpanda.Run(ctx, "redpandadata/redpanda:v26.2.8", tcredpanda.WithAutoCreateTopics())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = rp.Terminate(ctx) })
	broker, err := rp.KafkaSeedBroker(ctx)
	if err != nil {
		t.Fatal(err)
	}
	producer, err := kgo.NewClient(kgo.SeedBrokers(broker), kgo.AllowAutoTopicCreation())
	if err != nil {
		t.Fatal(err)
	}
	defer producer.Close()
	produce := func(rs ...*kgo.Record) {
		t.Helper()
		if err := producer.ProduceSync(ctx, rs...).FirstErr(); err != nil {
			t.Fatal(err)
		}
	}
	metrics := ingest.NewMetrics(prometheus.NewRegistry())
	run := func(db testdb.DB) (stop func()) {
		c, err := ingest.NewConsumer([]string{broker}, ingest.NewWriter(db.Pool, ingest.NewApplier(testdb.AuthorKey), nil, metrics, nil), slog.Default())
		if err != nil {
			t.Fatal(err)
		}
		cctx, cancel := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() { c.Run(cctx); close(done) }()
		return func() { cancel(); <-done; c.Close() }
	}

	produce(
		record("party.lifecycle", "party_created", 1, "u_asha"),
		record("party.participant", "participant_joined", 1, "u_kabir"),
		record("party.interaction", "chat_sent", 1, "u_kabir"),
		record("party.playback", "drift_sample", 1, "u_kabir"),
		record("subscription.events", "subscription_started", 0, "u_kabir"),
		&kgo.Record{Topic: "party.interaction", Value: []byte("not json")},
	)
	first := testdb.New(t)
	stop := run(first)
	eventually(t, "first consumer", func() bool { return first.Int(t, `SELECT count(*) FROM analytics.events`) == 5 })
	stop()
	if n := testutil.ToFloat64(metrics.Dropped.WithLabelValues(ingest.DropMalformed)); n != 1 {
		t.Fatalf("malformed dropped = %v", n)
	}

	produce(record("party.interaction", "chat_sent", 2, "u_ravi"))
	second := testdb.New(t)
	stop = run(second)
	defer stop()
	eventually(t, "second consumer", func() bool { return second.Int(t, `SELECT count(*) FROM analytics.events`) >= 1 })
	time.Sleep(time.Second)
	if n := second.Int(t, `SELECT count(*) FROM analytics.events`); n != 1 {
		t.Fatalf("second consumer wrote %d events: offsets were not committed", n)
	}
}
