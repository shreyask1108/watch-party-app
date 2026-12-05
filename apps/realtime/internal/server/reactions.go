package server

import (
	"sync"
	"time"

	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// reactions batches per party on this node: the first reaction opens a
// window, and when it closes one REACTIONS frame goes out with the counts
// (002 §6). Not persisted.
type reactions struct {
	window time.Duration
	flush  func(pid string, m protocol.ReactionsMessage)

	mu      sync.Mutex
	open    map[string]map[protocol.ReactionId]int64
	timers  map[string]*time.Timer
	stopped bool
}

func newReactions(window time.Duration, flush func(string, protocol.ReactionsMessage)) *reactions {
	return &reactions{
		window: window,
		flush:  flush,
		open:   map[string]map[protocol.ReactionId]int64{},
		timers: map[string]*time.Timer{},
	}
}

func (r *reactions) add(pid string, id protocol.ReactionId) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stopped {
		return
	}
	counts, ok := r.open[pid]
	if !ok {
		counts = map[protocol.ReactionId]int64{}
		r.open[pid] = counts
		r.timers[pid] = time.AfterFunc(r.window, func() { r.close(pid) })
	}
	counts[id]++
}

func (r *reactions) close(pid string) {
	r.mu.Lock()
	counts := r.open[pid]
	delete(r.open, pid)
	delete(r.timers, pid)
	r.mu.Unlock()
	if len(counts) > 0 {
		r.flush(pid, protocol.ReactionsMessage{
			Type: protocol.TypeReactions, Counts: counts, WindowMs: r.window.Milliseconds(),
		})
	}
}

func (r *reactions) stop() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.stopped = true
	for _, t := range r.timers {
		t.Stop()
	}
}
