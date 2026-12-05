package server

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"golang.org/x/time/rate"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/store"
)

// Close codes (002 §2, §4).
const (
	closeNoTicket       websocket.StatusCode = 4401
	closeNotMember      websocket.StatusCode = 4403
	closeSlowConsumer   websocket.StatusCode = 4408
	closeDeviceMismatch websocket.StatusCode = 4409
	// closeServiceRestart ends sockets left at the end of a drain (002 §11).
	closeServiceRestart websocket.StatusCode = 1012
)

// Why a socket is ending, when the server knows. A socket that ends for one
// of these reasons never starts a seat hold (002 §7.2, §10, §11).
const (
	endingDrain      = "DRAIN"
	endingPartyEnded = "PARTY_ENDED"
)

const writeTimeout = 10 * time.Second

// conn is one local socket. Outbound messages go through a bounded queue
// drained by a single writer goroutine; overflow closes the socket with 4408
// and the client reconnects into a fresh snapshot (002 §4).
type conn struct {
	ws      *websocket.Conn
	ticket  store.Ticket
	node    *Node
	limiter *rate.Limiter
	// reacts is the per-user reaction limit; a user has one socket (002 §6).
	reacts *rate.Limiter

	send chan []byte
	done chan struct{}
	once sync.Once

	// Until the snapshot is queued, fan-out is held so SNAPSHOT is always first.
	mu      sync.Mutex
	started bool
	held    [][]byte

	// isHost is fixed for the party's lifetime; set from the snapshot.
	isHost bool
	// ending is set once: a FORCE_DISCONNECT reason, or endingDrain.
	ending atomic.Pointer[string]
	// selfHandoffs counts FORCE_DISCONNECT HANDOFFs this socket published to
	// replace another tab on its own device; it skips that many (002 §2).
	selfHandoffs atomic.Int32
	// liveness drops the socket after the heartbeat timeout (002 §7.1).
	liveness *time.Timer
	// lastBeat is the server time of the last heartbeat, or of connect.
	// Read and written only by the socket's read loop.
	lastBeat int64
	// playingBeats counts heartbeats reporting PLAYING, for drift_sample;
	// bufferingSince is when the current stall began, or 0 (004 §3). Read
	// loop only.
	playingBeats   int64
	bufferingSince int64
}

func newConn(n *Node, ws *websocket.Conn, t store.Ticket) *conn {
	return &conn{
		ws:      ws,
		ticket:  t,
		node:    n,
		limiter: rate.NewLimiter(rate.Limit(n.cfg.CommandsPerSecond), n.cfg.CommandsPerSecond),
		reacts:  rate.NewLimiter(rate.Limit(n.cfg.ReactionsPerSecond), n.cfg.ReactionsPerSecond),
		send:    make(chan []byte, n.cfg.SendQueue),
		done:    make(chan struct{}),
	}
}

// enqueue never blocks. A full queue means a slow consumer: close it.
func (c *conn) enqueue(msg []byte) {
	c.mu.Lock()
	if !c.started {
		if len(c.held) >= cap(c.send) {
			c.mu.Unlock()
			c.overflow()
			return
		}
		c.held = append(c.held, msg)
		c.mu.Unlock()
		return
	}
	c.mu.Unlock()
	c.push(msg)
}

func (c *conn) push(msg []byte) {
	select {
	case <-c.done:
	case c.send <- msg:
	default:
		c.overflow()
	}
}

// start queues the snapshot, then everything fan-out delivered meanwhile.
func (c *conn) start(snapshot []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.push(snapshot)
	for _, m := range c.held {
		c.push(m)
	}
	c.held = nil
	c.started = true
}

func (c *conn) overflow() {
	c.node.metrics.overflows.Inc()
	c.close(closeSlowConsumer, "send queue overflow")
}

// finalMessage marks the last frame for a socket: after writing it, close.
var finalMessage = []byte{}

// enqueueFinal sends msg, then closes the socket once it is written. Used for
// FORCE_DISCONNECT: the server ends the session itself rather than trusting
// the client to leave (002 §5, §10).
func (c *conn) enqueueFinal(msg []byte) {
	c.enqueue(msg)
	c.enqueue(finalMessage)
}

// writeLoop is the only writer to the socket.
func (c *conn) writeLoop() {
	for {
		select {
		case <-c.done:
			return
		case msg := <-c.send:
			if len(msg) == 0 {
				c.close(websocket.StatusNormalClosure, "disconnected by server")
				return
			}
			ctx, cancel := context.WithTimeout(context.Background(), writeTimeout)
			err := c.ws.Write(ctx, websocket.MessageText, msg)
			cancel()
			if err != nil {
				c.close(websocket.StatusGoingAway, "write failed")
				return
			}
		}
	}
}

// markEnding records why the socket is ending; the first reason wins.
func (c *conn) markEnding(reason string) {
	c.ending.CompareAndSwap(nil, &reason)
}

// endingReason is "" for a socket that simply dropped.
func (c *conn) endingReason() string {
	if r := c.ending.Load(); r != nil {
		return *r
	}
	return ""
}

// consumeSelfHandoff reports whether a HANDOFF for this device is the one
// this socket sent itself, and uses it up.
func (c *conn) consumeSelfHandoff() bool {
	for {
		n := c.selfHandoffs.Load()
		if n <= 0 {
			return false
		}
		if c.selfHandoffs.CompareAndSwap(n, n-1) {
			return true
		}
	}
}

// drop closes without a close handshake: the peer has stopped answering.
func (c *conn) drop() {
	c.once.Do(func() {
		close(c.done)
		go func() { _ = c.ws.CloseNow() }()
	})
}

// close is idempotent and never blocks the caller.
func (c *conn) close(code websocket.StatusCode, reason string) {
	c.once.Do(func() {
		close(c.done)
		go func() { _ = c.ws.Close(code, reason) }()
	})
}
