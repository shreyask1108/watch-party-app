// Package snowflake mints time-ordered 64-bit ids (chat msgId, 002 §5):
// 41 bits of ms since Epoch, 10 bits of worker id, 12 bits of sequence.
// Worker ids are leased in Redis so no two live nodes share one.
package snowflake

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"strconv"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	MaxWorker    = 1023
	workerBits   = 10
	sequenceBits = 12
	maxSequence  = 1<<sequenceBits - 1
	// LeaseTTL and RenewEvery: a dead node's id frees up within a minute.
	LeaseTTL   = 60 * time.Second
	RenewEvery = 20 * time.Second
)

// Epoch is 2024-01-01T00:00:00Z.
var Epoch = time.Date(2024, 1, 1, 0, 0, 0, 0, time.UTC)

// Generator is safe for concurrent use.
type Generator struct {
	worker int64
	now    func() time.Time

	mu   sync.Mutex
	last int64
	seq  int64
}

func NewGenerator(worker int) *Generator {
	return &Generator{worker: int64(worker), now: time.Now}
}

// Next waits out a clock that stepped back or a full millisecond rather
// than ever reusing an id.
func (g *Generator) Next() string {
	g.mu.Lock()
	defer g.mu.Unlock()
	ms := g.now().Sub(Epoch).Milliseconds()
	for ms < g.last {
		time.Sleep(time.Duration(g.last-ms) * time.Millisecond)
		ms = g.now().Sub(Epoch).Milliseconds()
	}
	if ms == g.last {
		g.seq = (g.seq + 1) & maxSequence
		if g.seq == 0 {
			for ms <= g.last {
				time.Sleep(time.Millisecond / 10)
				ms = g.now().Sub(Epoch).Milliseconds()
			}
		}
	} else {
		g.seq = 0
	}
	g.last = ms
	return strconv.FormatInt(ms<<(workerBits+sequenceBits)|g.worker<<sequenceBits|g.seq, 10)
}

func leaseKey(n int) string { return fmt.Sprintf("snowflake:worker:%d", n) }

var renewScript = redis.NewScript(`
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0`)

// Lease holds a worker id until ctx ends.
type Lease struct {
	Worker int
}

// Acquire takes the first free worker id, starting at a random offset so
// nodes starting together don't race for the same one, and renews it until
// ctx is done. Losing the lease (e.g. after a long partition) is logged by
// onLost; the node keeps its id, as there's no safe way to switch mid-flight.
func Acquire(ctx context.Context, rdb redis.UniversalClient, nodeId string, onLost func(error)) (Lease, error) {
	start := rand.IntN(MaxWorker + 1)
	for i := 0; i <= MaxWorker; i++ {
		n := (start + i) % (MaxWorker + 1)
		ok, err := rdb.SetNX(ctx, leaseKey(n), nodeId, LeaseTTL).Result()
		if err != nil {
			return Lease{}, err
		}
		if ok {
			go renew(ctx, rdb, n, nodeId, onLost)
			return Lease{Worker: n}, nil
		}
	}
	return Lease{}, errors.New("snowflake: all 1024 worker ids are leased")
}

func renew(ctx context.Context, rdb redis.UniversalClient, n int, nodeId string, onLost func(error)) {
	t := time.NewTicker(RenewEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			// Release on clean shutdown so a restart can reuse it at once.
			if v, err := rdb.Get(context.Background(), leaseKey(n)).Result(); err == nil && v == nodeId {
				rdb.Del(context.Background(), leaseKey(n))
			}
			return
		case <-t.C:
			kept, err := renewScript.Run(ctx, rdb, []string{leaseKey(n)}, nodeId, LeaseTTL.Milliseconds()).Int()
			if err == nil && kept == 0 {
				err = fmt.Errorf("snowflake: lease on worker %d lost", n)
			}
			if err != nil && ctx.Err() == nil && onLost != nil {
				onLost(err)
			}
		}
	}
}
