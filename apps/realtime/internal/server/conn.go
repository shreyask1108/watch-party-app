package server

import (
	"context"
	"sync"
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

// close is idempotent and never blocks the caller.
func (c *conn) close(code websocket.StatusCode, reason string) {
	c.once.Do(func() {
		close(c.done)
		go func() { _ = c.ws.Close(code, reason) }()
	})
}
