package ingest

import (
	"context"
	"log/slog"
	"time"

	"github.com/twmb/franz-go/pkg/kgo"
)

// Group is the consumer group id.
const Group = "analytics"

// Consumer reads the event topics and commits offsets only after the batch's
// database transaction commits (004 §7.2). A crash in between replays the
// batch; the event_id key makes that safe.
type Consumer struct {
	client *kgo.Client
	writer *Writer
	log    *slog.Logger
}

// NewConsumer joins the analytics consumer group on brokers.
func NewConsumer(brokers []string, writer *Writer, log *slog.Logger, opts ...kgo.Opt) (*Consumer, error) {
	client, err := kgo.NewClient(append([]kgo.Opt{
		kgo.SeedBrokers(brokers...),
		kgo.ConsumerGroup(Group),
		kgo.ConsumeTopics(Topics...),
		kgo.ConsumeResetOffset(kgo.NewOffset().AtStart()),
		kgo.DisableAutoCommit(),
		// Partitions are not revoked mid-batch: a rebalance waits until
		// the batch is written and committed.
		kgo.BlockRebalanceOnPoll(),
		kgo.AllowAutoTopicCreation(),
	}, opts...)...)
	if err != nil {
		return nil, err
	}
	return &Consumer{client: client, writer: writer, log: log}, nil
}

// Run consumes until ctx ends.
func (c *Consumer) Run(ctx context.Context) {
	// A poll blocks rebalances until allowed; leaving the group on Close is
	// one, so the last poll's block must be lifted too.
	defer c.client.AllowRebalance()
	for ctx.Err() == nil {
		fetches := c.client.PollRecords(ctx, 500)
		if ctx.Err() != nil {
			return
		}
		fetches.EachError(func(topic string, p int32, err error) {
			c.log.Warn("fetch failed", "topic", topic, "partition", p, "err", err)
		})
		records := fetches.Records()
		if len(records) > 0 {
			c.process(ctx, records)
		}
		c.client.AllowRebalance()
	}
}

// process writes one polled batch, retrying until it lands, then commits.
func (c *Consumer) process(ctx context.Context, records []*kgo.Record) {
	events := make([]Event, 0, len(records))
	for _, r := range records {
		e, err := Parse(r.Value)
		if err != nil {
			c.writer.metrics.Dropped.WithLabelValues(DropMalformed).Inc()
			c.log.Warn("skipping malformed event", "topic", r.Topic, "offset", r.Offset, "err", err)
			continue
		}
		events = append(events, e)
	}
	events = c.writer.Filter(events)
	for backoff := 100 * time.Millisecond; ; backoff = min(backoff*2, 10*time.Second) {
		_, err := c.writer.Store(ctx, events)
		if err == nil {
			break
		}
		c.log.Warn("batch write failed; retrying", "events", len(events), "err", err)
		select {
		case <-ctx.Done():
			return // not committed: the batch is replayed on restart
		case <-time.After(backoff):
		}
	}
	if err := c.client.CommitRecords(ctx, records...); err != nil {
		// The next commit covers these offsets; a crash first replays them.
		c.log.Warn("offset commit failed", "err", err)
	}
}

// Close leaves the group.
func (c *Consumer) Close() { c.client.Close() }
