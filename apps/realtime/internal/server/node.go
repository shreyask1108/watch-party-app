// Package server is one realtime node: WebSocket connections, host commands,
// and cross-node fan-out (specs/technical/002-realtime-service.md §2–§4). It
// holds no party state beyond the set of local connections.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/partysvc"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/store"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// PartyService is the party service's internal API (003 §6, §6a).
type PartyService interface {
	ValidateContent(ctx context.Context, partyId, contentId, hostUserId string) (partysvc.Validation, error)
	Finalize(ctx context.Context, partyId string, reason protocol.EndReason, peak int64, watched []partysvc.Watched) error
}

type Config struct {
	Store *store.Store
	Party PartyService
	Log   *slog.Logger

	// RebroadcastInterval is the state safety-net period (002 §4: 10s).
	RebroadcastInterval time.Duration
	// SendQueue bounds each socket's outbound queue (002 §4: 256).
	SendQueue int
	// CommandsPerSecond limits host commands (002 §3.2: 5/s).
	CommandsPerSecond int
	// ClockSyncInterval is how often the Redis clock offset is resampled.
	ClockSyncInterval time.Duration
}

func (c *Config) defaults() {
	if c.RebroadcastInterval == 0 {
		c.RebroadcastInterval = 10 * time.Second
	}
	if c.SendQueue == 0 {
		c.SendQueue = 256
	}
	if c.CommandsPerSecond == 0 {
		c.CommandsPerSecond = 5
	}
	if c.ClockSyncInterval == 0 {
		c.ClockSyncInterval = 30 * time.Second
	}
	if c.Log == nil {
		c.Log = slog.Default()
	}
}

// maxMessageBytes bounds a client frame; the largest legitimate one is CHAT.
const maxMessageBytes = 8 << 10

type Node struct {
	cfg     Config
	store   *store.Store
	hub     *hub
	metrics *metrics
	clock   *clock
	log     *slog.Logger

	// bg carries work that outlives a socket, such as finalize retries.
	bg     context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

func New(cfg Config) *Node {
	cfg.defaults()
	bg, cancel := context.WithCancel(context.Background())
	return &Node{
		cfg:     cfg,
		store:   cfg.Store,
		hub:     newHub(cfg.Store.Client()),
		metrics: newMetrics(),
		clock:   &clock{now: cfg.Store.Now},
		log:     cfg.Log,
		bg:      bg,
		cancel:  cancel,
	}
}

// Start runs the fan-out loop, the rebroadcast ticker, and clock sync until Close.
func (n *Node) Start() {
	if err := n.clock.sync(n.bg); err != nil {
		n.log.Warn("clock sync failed", "err", err)
	}
	n.goBackground(func() {
		n.hub.run(n.bg, n.delivered, func(err error) { n.log.Warn("pubsub", "err", err) })
	})
	n.goBackground(func() { n.every(n.cfg.RebroadcastInterval, n.rebroadcast) })
	n.goBackground(func() {
		n.every(n.cfg.ClockSyncInterval, func(ctx context.Context) {
			if err := n.clock.sync(ctx); err != nil {
				n.log.Warn("clock sync failed", "err", err)
			}
		})
	})
}

// Close stops background work and the pub/sub connection. Sockets are left
// to the HTTP server's shutdown.
func (n *Node) Close() {
	n.cancel()
	_ = n.hub.close()
	n.wg.Wait()
}

func (n *Node) goBackground(f func()) {
	n.wg.Add(1)
	go func() {
		defer n.wg.Done()
		f()
	}()
}

func (n *Node) every(d time.Duration, f func(context.Context)) {
	t := time.NewTicker(d)
	defer t.Stop()
	for {
		select {
		case <-n.bg.Done():
			return
		case <-t.C:
			f(n.bg)
		}
	}
}

// Ready reports whether this node can serve: Redis reachable (002 §11).
func (n *Node) Ready(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	return n.store.Ping(ctx)
}

func (n *Node) MetricsHandler() http.Handler { return n.metrics.handler() }

func (n *Node) delivered(msgType string, sockets int) {
	if msgType != "" && sockets > 0 {
		n.metrics.messagesOut.WithLabelValues(msgType).Add(float64(sockets))
	}
}

// rebroadcast republishes STATE for each party with local sockets, once per
// interval across all nodes: the SET NX PX winner publishes (002 §4).
func (n *Node) rebroadcast(ctx context.Context) {
	for _, pid := range n.hub.partyIds() {
		won, err := n.store.ClaimRebroadcast(ctx, pid, n.cfg.RebroadcastInterval)
		if err != nil || !won {
			continue
		}
		state, ok, err := n.store.ReadState(ctx, pid)
		if err != nil || !ok {
			continue
		}
		n.publish(ctx, pid, protocol.StateMessage{Type: protocol.TypeState, State: state})
	}
}

// ServeWS is GET /ws?ticket= (002 §2).
func (n *Node) ServeWS(w http.ResponseWriter, r *http.Request) {
	// The single-use ticket is the credential, not a cookie, so a cross-site
	// page can't ride an existing session: no origin restriction is needed.
	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	ws.SetReadLimit(maxMessageBytes)
	ctx := r.Context()

	ticket, err := n.store.RedeemTicket(ctx, r.URL.Query().Get("ticket"))
	if err == nil {
		err = n.store.Connect(ctx, ticket)
	}
	switch {
	case err == nil:
	case errors.Is(err, store.ErrNoTicket):
		_ = ws.Close(closeNoTicket, "invalid ticket")
		return
	case errors.Is(err, store.ErrNotMember):
		_ = ws.Close(closeNotMember, "not a member")
		return
	case errors.Is(err, store.ErrDeviceMismatch):
		_ = ws.Close(closeDeviceMismatch, "seat held by another device")
		return
	default:
		n.log.Warn("connect failed", "err", err)
		_ = ws.Close(websocket.StatusTryAgainLater, "unavailable")
		return
	}

	c := newConn(n, ws, ticket)
	if err := n.hub.add(ctx, c); err != nil {
		n.log.Warn("subscribe failed", "party", ticket.Pid, "err", err)
		_ = ws.Close(websocket.StatusTryAgainLater, "unavailable")
		return
	}
	n.metrics.connections.Inc()
	defer func() {
		n.hub.remove(c)
		n.metrics.connections.Dec()
		c.close(websocket.StatusNormalClosure, "")
	}()
	go c.writeLoop()

	snap, err := n.store.ReadSnapshot(ctx, ticket.Pid)
	if err != nil {
		n.log.Warn("snapshot failed", "party", ticket.Pid, "err", err)
		c.close(websocket.StatusTryAgainLater, "unavailable")
		return
	}
	c.start(n.encode(protocol.SnapshotMessage{
		Type:         protocol.TypeSnapshot,
		State:        snap.State,
		Participants: snap.Participants,
		Chat:         []protocol.ChatMessage{}, // plan 006
		ServerTime:   n.clock.Now(),
		You:          protocol.You{UserId: ticket.UserId, IsHost: ticket.UserId == snap.State.HostUserId},
		Content:      snap.Content,
	}))
	n.metrics.messagesOut.WithLabelValues(string(protocol.TypeSnapshot)).Inc()

	for {
		_, data, err := ws.Read(ctx)
		if err != nil {
			return
		}
		n.handle(ctx, c, data)
	}
}

// encode marshals a server message. Server messages are fixed structs, so a
// failure is a programming error.
func (n *Node) encode(msg any) []byte {
	b, err := json.Marshal(msg)
	if err != nil {
		panic(err)
	}
	return b
}

// publish sends msg to every socket of the party, on every node (002 §4).
func (n *Node) publish(ctx context.Context, pid string, msg any) {
	env, err := json.Marshal(struct {
		Message any `json:"message"`
	}{msg})
	if err != nil {
		panic(err)
	}
	if err := n.store.Publish(ctx, pid, env); err != nil {
		n.log.Warn("publish failed", "party", pid, "err", err)
	}
}
