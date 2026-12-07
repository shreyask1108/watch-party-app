// Package server is one realtime node: WebSocket connections, host commands,
// and cross-node fan-out (specs/technical/002-realtime-service.md §2–§4). It
// holds no party state beyond the set of local connections.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/auth"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/events"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/partysvc"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/store"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// PartyService is the party service's internal API (003 §6, §6a).
type PartyService interface {
	ValidateContent(ctx context.Context, partyId, contentId, hostUserId string) (partysvc.Validation, error)
	Finalize(ctx context.Context, partyId string, reason protocol.EndReason, peak int64, watched []partysvc.Watched) error
	Removed(ctx context.Context, partyId, userId string) error
}

// IdSource mints chat msgIds (Snowflake, 002 §5).
type IdSource interface {
	Next() string
}

type Config struct {
	Store  *store.Store
	Party  PartyService
	Log    *slog.Logger
	Ids    IdSource
	Events events.Publisher
	// Auth verifies the bearer token on the chat history endpoint.
	Auth *auth.Verifier

	// RebroadcastInterval is the state safety-net period (002 §4: 10s).
	RebroadcastInterval time.Duration
	// SendQueue bounds each socket's outbound queue (002 §4: 256).
	SendQueue int
	// CommandsPerSecond limits host commands (002 §3.2: 5/s).
	CommandsPerSecond int
	// ClockSyncInterval is how often the Redis clock offset is resampled.
	ClockSyncInterval time.Duration
	// ReactionWindow batches reactions per party per node (002 §6: 400ms).
	ReactionWindow time.Duration
	// ReactionsPerSecond is the per-user reaction limit (002 §6: 10/s).
	ReactionsPerSecond int

	// HeartbeatTimeout drops a silent socket: 3 missed 5s heartbeats (002 §7.1).
	// The liveness sweeper uses the same limit for members whose node is gone.
	HeartbeatTimeout time.Duration
	// SeatHold is how long a dropped participant keeps their seat (002 §7.2: 60s).
	SeatHold time.Duration
	// SweepInterval and SweepLock pace the sweepers (002 §8: every 5s, PX 4000).
	SweepInterval time.Duration
	SweepLock     time.Duration
	// DrainHintSpread bounds RECONNECT_HINT afterMs; DrainWait is how long a
	// drain waits for sockets to leave before closing the rest (002 §11: 30s, 35s).
	DrainHintSpread time.Duration
	DrainWait       time.Duration
	// Grace is the host-absence policy (002 §7.3: 300s, 60s after more
	// than 3 absences in 10 min).
	Grace store.Grace
	// IdleAfter is how long CONTENT_ENDED may sit with no activity before
	// the idle sweeper ends the party (002 §8: 15 min).
	IdleAfter time.Duration
	// EndedLinger is how long sockets stay open after PARTY_ENDED, so
	// feedback can be submitted, before closing 1000 (002 §9: 10s).
	EndedLinger time.Duration
	// Now overrides server time (epoch ms) for timers and watch time. Tests
	// use it to move time; production leaves it nil for the Redis-synced clock.
	Now func() int64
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
	if c.ReactionWindow == 0 {
		c.ReactionWindow = 400 * time.Millisecond
	}
	if c.ReactionsPerSecond == 0 {
		c.ReactionsPerSecond = 10
	}
	if c.Events == nil {
		c.Events = events.Nop{}
	}
	if c.HeartbeatTimeout == 0 {
		c.HeartbeatTimeout = 15 * time.Second
	}
	if c.SeatHold == 0 {
		c.SeatHold = store.SeatHold
	}
	if c.SweepInterval == 0 {
		c.SweepInterval = 5 * time.Second
	}
	if c.SweepLock == 0 {
		c.SweepLock = 4 * time.Second
	}
	if c.DrainHintSpread == 0 {
		c.DrainHintSpread = 30 * time.Second
	}
	if c.DrainWait == 0 {
		c.DrainWait = 35 * time.Second
	}
	if c.Grace == (store.Grace{}) {
		c.Grace = store.DefaultGrace
	}
	if c.IdleAfter == 0 {
		c.IdleAfter = 15 * time.Minute
	}
	if c.EndedLinger == 0 {
		c.EndedLinger = 10 * time.Second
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
	react   *reactions
	// token identifies this node's sweeper locks.
	token    string
	sweepers []sweeper
	draining atomic.Bool

	// bg carries work that outlives a socket, such as finalize retries.
	bg     context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
	// handlers counts running ServeWS calls, so Close lets their disconnect
	// writes finish rather than cutting them off half done.
	handlers sync.WaitGroup
}

func New(cfg Config) *Node {
	cfg.defaults()
	bg, cancel := context.WithCancel(context.Background())
	n := &Node{
		cfg:     cfg,
		store:   cfg.Store,
		hub:     newHub(cfg.Store.Client(), cfg.EndedLinger),
		metrics: newMetrics(),
		clock:   &clock{now: cfg.Store.Now},
		log:     cfg.Log,
		bg:      bg,
		cancel:  cancel,
		token:   strconv.FormatUint(rand.Uint64(), 36),
	}
	n.sweepers = []sweeper{
		{name: "seats", run: n.sweepSeats},
		{name: "liveness", run: n.sweepLiveness},
		{name: "grace", run: n.sweepGrace},
		{name: "content", run: n.sweepContent},
		{name: "idle", run: n.sweepIdle},
	}
	n.react = newReactions(cfg.ReactionWindow, func(pid string, m protocol.ReactionsMessage) {
		n.publish(n.bg, pid, m)
		// One event per window, with no user (002 §6, 004 §3).
		n.emit(events.TopicInteraction, "reactions", pid, "", map[string]any{"counts": m.Counts})
	})
	return n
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
	for _, s := range n.sweepers {
		n.goBackground(func() { n.every(n.cfg.SweepInterval, func(ctx context.Context) { n.sweep(ctx, s) }) })
	}
	n.goBackground(func() {
		n.every(n.cfg.ClockSyncInterval, func(ctx context.Context) {
			if err := n.clock.sync(ctx); err != nil {
				n.log.Warn("clock sync failed", "err", err)
			}
		})
	})
}

// handlerGrace bounds how long Close waits for socket handlers to finish.
const handlerGrace = 10 * time.Second

// Close stops background work and the pub/sub connection, after giving
// socket handlers that are already ending up to handlerGrace to finish.
// Sockets are left to the HTTP server's shutdown or a prior Drain.
func (n *Node) Close() {
	done := make(chan struct{})
	go func() { n.handlers.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(handlerGrace):
	}
	n.react.stop()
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

// errDraining fails /readyz so the load balancer stops routing here (002 §11).
var errDraining = errors.New("draining")

// Ready reports whether this node can serve: Redis reachable, not draining (002 §11).
func (n *Node) Ready(ctx context.Context) error {
	if n.draining.Load() {
		return errDraining
	}
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	return n.store.Ping(ctx)
}

// now is server time in epoch ms (Config.Now in tests).
func (n *Node) now() int64 {
	if n.cfg.Now != nil {
		return n.cfg.Now()
	}
	return n.clock.Now()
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
		live, ok, err := n.store.ReadState(ctx, pid)
		if err != nil || !ok {
			continue
		}
		n.publish(ctx, pid, live.Message())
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
	n.handlers.Add(1)
	defer n.handlers.Done()

	if n.draining.Load() {
		_ = ws.Close(closeServiceRestart, "draining")
		return
	}
	ticket, err := n.store.RedeemTicket(ctx, r.URL.Query().Get("ticket"))
	previous, hostId := "", ""
	if err == nil {
		previous, hostId, err = n.store.Connect(ctx, ticket, n.now())
	}
	switch {
	case err == nil:
	case errors.Is(err, store.ErrNoTicket):
		_ = ws.Close(closeNoTicket, "invalid ticket")
		return
	case errors.Is(err, store.ErrNotMember):
		_ = ws.Close(closeNotMember, "not a member")
		return
	case errors.Is(err, store.ErrPartyEnded):
		// As for a missing party (002 §2 step 4): the client's reconnect
		// then gets 410 PARTY_ENDED and routes home.
		_ = ws.Close(closeNotMember, "party ended")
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
	c.lastBeat = n.now()
	if err := n.hub.add(ctx, c); err != nil {
		n.log.Warn("subscribe failed", "party", ticket.Pid, "err", err)
		_ = ws.Close(websocket.StatusTryAgainLater, "unavailable")
		return
	}
	n.metrics.connections.Inc()
	c.isHost = ticket.UserId == hostId
	c.liveness = time.AfterFunc(n.cfg.HeartbeatTimeout, c.drop)
	defer func() {
		c.liveness.Stop()
		n.hub.remove(c)
		n.metrics.connections.Dec()
		c.close(websocket.StatusNormalClosure, "")
		n.disconnected(c)
	}()
	go c.writeLoop()
	// A drain that began while this socket was joining doesn't hold its seat.
	if n.draining.Load() {
		c.markEnding(endingDrain)
		c.close(closeServiceRestart, "draining")
		return
	}
	// Another tab on this device is replaced silently (002 §2). The notice
	// reaches this socket too, which skips it.
	if previous == "CONNECTED" || previous == "BUFFERING" {
		c.selfHandoffs.Add(1)
		n.publishTo(ctx, ticket.Pid, &Target{UserId: ticket.UserId, DeviceId: ticket.DeviceId},
			protocol.ForceDisconnectMessage{Type: protocol.TypeForceDisconnect, Reason: protocol.ForceDisconnectHandoff})
	}

	// Step 6: the host is back, so host grace ends; the snapshot below
	// already shows it.
	if c.isHost {
		if err := n.hostReturned(ctx, ticket.Pid, ticket.UserId); err != nil {
			n.log.Warn("host return failed", "party", ticket.Pid, "err", err)
		}
	}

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
		Chat:         snap.Chat,
		ServerTime:   n.clock.Now(),
		You:          protocol.You{UserId: ticket.UserId, IsHost: ticket.UserId == snap.State.HostUserId},
		Content:      snap.Content,
	}))
	n.metrics.messagesOut.WithLabelValues(string(protocol.TypeSnapshot)).Inc()
	// Step 9: everyone already in the room learns of this arrival.
	n.announce(ctx, ticket.Pid, protocol.PresenceEventJoined, snap.Participants, ticket.UserId)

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

// Target narrows a channel envelope to one user, or one device (002 §4).
type Target struct {
	UserId   string `json:"userId"`
	DeviceId string `json:"deviceId,omitempty"`
}

// envelope wraps a server message for the party channel (002 §4).
func envelope(target *Target, msg any) []byte {
	env, err := json.Marshal(struct {
		Target  *Target `json:"target,omitempty"`
		Message any     `json:"message"`
	}{target, msg})
	if err != nil {
		panic(err)
	}
	return env
}

// publish sends msg to every socket of the party, on every node (002 §4).
func (n *Node) publish(ctx context.Context, pid string, msg any) {
	n.publishTo(ctx, pid, nil, msg)
}

func (n *Node) publishTo(ctx context.Context, pid string, target *Target, msg any) {
	if err := n.store.Publish(ctx, pid, envelope(target, msg)); err != nil {
		n.log.Warn("publish failed", "party", pid, "err", err)
	}
}
