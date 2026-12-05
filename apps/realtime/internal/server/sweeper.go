package server

import (
	"context"
	"math/rand/v2"
	"time"

	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// sweepBatch bounds one ZRANGEBYSCORE; a run keeps going while batches are full.
const sweepBatch = 100

// sweeper is one timer-set sweeper (002 §8). run handles every overdue item
// and returns the lag: now − the oldest overdue deadline, or 0.
type sweeper struct {
	name string
	run  func(ctx context.Context, now int64) (lagMs int64, err error)
}

// sweep runs s on whichever node takes this interval's lock (SET NX PX).
// Every action re-checks party state in Lua, so a second runner is harmless.
func (n *Node) sweep(ctx context.Context, s sweeper) {
	if n.draining.Load() {
		return
	}
	won, err := n.store.ClaimSweep(ctx, s.name, n.token, n.cfg.SweepLock)
	if err != nil || !won {
		return
	}
	lag, err := s.run(ctx, n.now())
	if err != nil && ctx.Err() == nil {
		n.log.Warn("sweeper failed", "sweeper", s.name, "err", err)
	}
	n.metrics.sweeperLag.WithLabelValues(s.name).Set(float64(lag) / 1000)
}

// releaseSweepLocks frees any lock this node holds, so another node's next
// run need not wait it out (002 §11 drain step 4).
func (n *Node) releaseSweepLocks(ctx context.Context) {
	for _, s := range n.sweepers {
		if err := n.store.ReleaseSweep(ctx, s.name, n.token); err != nil {
			n.log.Warn("sweeper lock release failed", "sweeper", s.name, "err", err)
		}
	}
}

// sweepSeats releases seats whose 60s hold has passed (002 §7.2, §8).
func (n *Node) sweepSeats(ctx context.Context, now int64) (int64, error) {
	var lag int64
	for {
		due, err := n.store.DueSeats(ctx, now, sweepBatch)
		if err != nil {
			return lag, err
		}
		if len(due) > 0 && lag == 0 {
			lag = now - due[0].Deadline
		}
		for _, d := range due {
			released, name, err := n.store.ExpireSeat(ctx, d)
			if err != nil {
				return lag, err
			}
			if released {
				n.left(ctx, d.Pid, d.UserId, name)
			}
		}
		if len(due) < sweepBatch || ctx.Err() != nil {
			return lag, ctx.Err()
		}
	}
}

// Drain is the graceful shutdown (002 §11): fail /readyz, hint every socket
// to reconnect at a jittered moment, wait for them to go, close the rest with
// 1012, and release sweeper locks. Sockets ended by the drain hold no seat.
func (n *Node) Drain(ctx context.Context) {
	n.draining.Store(true)
	spread := n.cfg.DrainHintSpread.Milliseconds()
	for _, c := range n.hub.all() {
		c.markEnding(endingDrain)
		n.send(c, protocol.ReconnectHintMessage{Type: protocol.TypeReconnectHint, AfterMs: rand.Int64N(spread + 1)})
	}
	wait, cancel := context.WithTimeout(ctx, n.cfg.DrainWait)
	defer cancel()
	t := time.NewTicker(50 * time.Millisecond)
	defer t.Stop()
	for n.hub.count() > 0 {
		select {
		case <-wait.Done():
			for _, c := range n.hub.all() {
				c.markEnding(endingDrain)
				c.close(closeServiceRestart, "service restart")
			}
			n.releaseSweepLocks(context.WithoutCancel(ctx))
			return
		case <-t.C:
		}
	}
	n.releaseSweepLocks(context.WithoutCancel(ctx))
}
