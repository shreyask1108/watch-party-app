package server

import (
	"context"
	"sync/atomic"
	"time"
)

// clock tracks this node's offset to Redis TIME, the clock every anchor is
// written in (002 §3.3), so PONG and SNAPSHOT serverTime agree with anchors
// without a Redis round trip per PING.
type clock struct {
	now    func(context.Context) (int64, error)
	offset atomic.Int64
}

// sync samples Redis TIME and assumes it was read at the midpoint of the call.
func (c *clock) sync(ctx context.Context) error {
	before := time.Now()
	redisMs, err := c.now(ctx)
	if err != nil {
		return err
	}
	after := time.Now()
	mid := before.Add(after.Sub(before) / 2)
	c.offset.Store(redisMs - mid.UnixMilli())
	return nil
}

// Now is server time in epoch ms.
func (c *clock) Now() int64 { return time.Now().UnixMilli() + c.offset.Load() }
