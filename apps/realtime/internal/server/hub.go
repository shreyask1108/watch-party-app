package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/redis/go-redis/v9"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/store"
)

// subscribeTimeout bounds the wait for Redis to confirm a SUBSCRIBE.
const subscribeTimeout = 5 * time.Second

// hub is the node's connection registry: party → local sockets. The node
// subscribes to party:{pid} while it holds at least one of that party's
// sockets, and unsubscribes when the last one goes (002 §4).
type hub struct {
	ps *redis.PubSub
	// endedLinger is how long a socket stays open after PARTY_ENDED (002 §9).
	endedLinger time.Duration

	mu      sync.Mutex
	parties map[string]*localParty
}

type localParty struct {
	conns map[*conn]struct{}
	// subscribed is closed once Redis confirms the SUBSCRIBE.
	subscribed chan struct{}
}

func newHub(rdb redis.UniversalClient, endedLinger time.Duration) *hub {
	return &hub{ps: rdb.Subscribe(context.Background()), endedLinger: endedLinger, parties: map[string]*localParty{}}
}

// add registers c and returns once the node is subscribed to its party, so
// nothing published after the snapshot read can be missed.
func (h *hub) add(ctx context.Context, c *conn) error {
	pid := c.ticket.Pid
	h.mu.Lock()
	p, ok := h.parties[pid]
	if !ok {
		p = &localParty{conns: map[*conn]struct{}{}, subscribed: make(chan struct{})}
		h.parties[pid] = p
		if err := h.ps.Subscribe(ctx, store.Channel(pid)); err != nil {
			delete(h.parties, pid)
			h.mu.Unlock()
			return err
		}
	}
	p.conns[c] = struct{}{}
	ready := p.subscribed
	h.mu.Unlock()

	wait, cancel := context.WithTimeout(ctx, subscribeTimeout)
	defer cancel()
	select {
	case <-ready:
		return nil
	case <-wait.Done():
		h.remove(c)
		return fmt.Errorf("subscribe %s: %w", pid, wait.Err())
	}
}

// remove unregisters c; the last local socket of a party unsubscribes.
func (h *hub) remove(c *conn) {
	pid := c.ticket.Pid
	h.mu.Lock()
	defer h.mu.Unlock()
	p, ok := h.parties[pid]
	if !ok {
		return
	}
	if _, ok := p.conns[c]; !ok {
		return
	}
	delete(p.conns, c)
	if len(p.conns) == 0 {
		delete(h.parties, pid)
		_ = h.ps.Unsubscribe(context.Background(), store.Channel(pid))
	}
}

// partyIds lists parties with local sockets.
func (h *hub) partyIds() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	ids := make([]string, 0, len(h.parties))
	for pid := range h.parties {
		ids = append(ids, pid)
	}
	return ids
}

// all lists every local socket.
func (h *hub) all() []*conn {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []*conn
	for _, p := range h.parties {
		for c := range p.conns {
			out = append(out, c)
		}
	}
	return out
}

// count is the number of local sockets.
func (h *hub) count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for _, p := range h.parties {
		n += len(p.conns)
	}
	return n
}

// inboundEnvelope is the channel payload (002 §4). message is delivered unchanged.
type inboundEnvelope struct {
	Target *struct {
		UserId   string `json:"userId"`
		DeviceId string `json:"deviceId"`
	} `json:"target,omitempty"`
	Message json.RawMessage `json:"message"`
}

// run delivers pub/sub messages to local sockets until ctx ends. Delivery
// only enqueues: a slow socket never blocks this loop (002 §4).
func (h *hub) run(ctx context.Context, onDeliver func(msgType string, n int), onError func(error)) {
	for {
		msg, err := h.ps.Receive(ctx)
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, redis.ErrClosed) {
				return
			}
			// go-redis reconnects and resubscribes on the next Receive.
			onError(err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(100 * time.Millisecond):
			}
			continue
		}
		switch m := msg.(type) {
		case *redis.Subscription:
			if m.Kind == "subscribe" {
				h.confirm(partyOf(m.Channel))
			}
		case *redis.Message:
			h.deliver(partyOf(m.Channel), []byte(m.Payload), onDeliver, onError)
		}
	}
}

func (h *hub) confirm(pid string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if p, ok := h.parties[pid]; ok {
		select {
		case <-p.subscribed:
		default:
			close(p.subscribed)
		}
	}
}

func (h *hub) deliver(pid string, payload []byte, onDeliver func(string, int), onError func(error)) {
	var env inboundEnvelope
	if err := json.Unmarshal(payload, &env); err != nil || len(env.Message) == 0 {
		onError(fmt.Errorf("party %s: bad envelope: %v", pid, err))
		return
	}
	var head struct {
		Type string `json:"type"`
	}
	_ = json.Unmarshal(env.Message, &head)

	h.mu.Lock()
	p, ok := h.parties[pid]
	var targets []*conn
	if ok {
		for c := range p.conns {
			if env.Target == nil ||
				(c.ticket.UserId == env.Target.UserId &&
					(env.Target.DeviceId == "" || c.ticket.DeviceId == env.Target.DeviceId)) {
				targets = append(targets, c)
			}
		}
	}
	h.mu.Unlock()

	var reason string
	if head.Type == "FORCE_DISCONNECT" {
		var fd struct {
			Reason string `json:"reason"`
		}
		_ = json.Unmarshal(env.Message, &fd)
		reason = fd.Reason
	}
	delivered := 0
	for _, c := range targets {
		if head.Type == "PARTY_ENDED" {
			// Every node closes its own sockets: open long enough for
			// feedback, then 1000 (002 §9 step 2). The close starts no hold.
			c.markEnding(endingPartyEnded)
			c.enqueue(env.Message)
			time.AfterFunc(h.endedLinger, func() { c.close(websocket.StatusNormalClosure, "party ended") })
			delivered++
			continue
		}
		if head.Type != "FORCE_DISCONNECT" {
			c.enqueue(env.Message)
			delivered++
			continue
		}
		// A new tab's notice to the tab it replaces reaches it too (002 §2).
		if reason == "HANDOFF" && c.consumeSelfHandoff() {
			continue
		}
		c.markEnding(reason)
		c.enqueueFinal(env.Message)
		delivered++
	}
	onDeliver(head.Type, delivered)
}

func (h *hub) close() error { return h.ps.Close() }

// partyOf extracts pid from "party:{pid}".
func partyOf(channel string) string {
	return strings.TrimSuffix(strings.TrimPrefix(channel, "party:{"), "}")
}
