package server

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/golang-jwt/jwt/v5"
	dto "github.com/prometheus/client_model/go"
	"github.com/redis/go-redis/v9"
	tcredis "github.com/testcontainers/testcontainers-go/modules/redis"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/auth"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/events"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/httpapi"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/partysvc"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/snowflake"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/store"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// One Redis 7 for the package. Tests use distinct party ids instead of flushing.
var redisURL string

func TestMain(m *testing.M) {
	ctx := context.Background()
	c, err := tcredis.Run(ctx, "redis:7-alpine")
	if err != nil {
		fmt.Fprintln(os.Stderr, "start redis:", err)
		os.Exit(1)
	}
	redisURL, err = c.ConnectionString(ctx)
	if err != nil {
		fmt.Fprintln(os.Stderr, "redis url:", err)
		os.Exit(1)
	}
	code := m.Run()
	_ = c.Terminate(ctx)
	os.Exit(code)
}

func newRedis(t *testing.T) *redis.Client {
	t.Helper()
	opts, err := redis.ParseURL(redisURL)
	if err != nil {
		t.Fatal(err)
	}
	rdb := redis.NewClient(opts)
	t.Cleanup(func() { _ = rdb.Close() })
	return rdb
}

var nextPid atomic.Int64

func init() { nextPid.Store(time.Now().UnixNano() / 1000) }

// party is a party seeded the way the party service seeds it (003 §3 step 9).
type party struct {
	t    *testing.T
	rdb  *redis.Client
	pid  string
	host string
}

type seedOpt func(map[string]any)

func withContent(id string, durationMs int64) seedOpt {
	return func(f map[string]any) {
		meta, _ := json.Marshal(protocol.Content{Id: id, Title: "Title " + id, DurationMs: durationMs, PosterUrl: "https://example.test/" + id + ".jpg"})
		f["status"], f["content_id"], f["duration_ms"], f["content"] = "READY", id, durationMs, string(meta)
	}
}

func withStatus(s protocol.PartyStatus) seedOpt {
	return func(f map[string]any) { f["status"] = string(s) }
}

func withField(k string, v any) seedOpt {
	return func(f map[string]any) { f[k] = v }
}

func seedParty(t *testing.T, rdb *redis.Client, host string, opts ...seedOpt) *party {
	t.Helper()
	pid := fmt.Sprint(nextPid.Add(1))
	fields := map[string]any{
		"status": "LOBBY", "content_id": "", "duration_ms": 0, "position_ms": 0, "anchor_at": 0,
		"seq": 0, "host_user_id": host, "capacity": 20, "host_absent_since": "", "grace_deadline": "",
		"position_at_host_disconnect": "", "content": "", "peak_participants": 0,
	}
	for _, o := range opts {
		o(fields)
	}
	if err := rdb.HSet(context.Background(), "party:{"+pid+"}:state", fields).Err(); err != nil {
		t.Fatal(err)
	}
	return &party{t: t, rdb: rdb, pid: pid, host: host}
}

// join claims a seat and issues a ticket, as the party service's join does.
func (p *party) join(uid, device string) string {
	p.t.Helper()
	ctx := context.Background()
	if err := p.rdb.HSet(ctx, "party:{"+p.pid+"}:members", uid, device+"|JOINING|").Err(); err != nil {
		p.t.Fatal(err)
	}
	return p.ticket(uid, device)
}

func (p *party) ticket(uid, device string) string {
	p.t.Helper()
	ticket := fmt.Sprintf("t-%s-%s-%d", p.pid, uid, nextPid.Add(1))
	payload, _ := json.Marshal(store.Ticket{Pid: p.pid, UserId: uid, DeviceId: device, DisplayName: strings.ToUpper(uid[:1]) + uid[1:]})
	if err := p.rdb.Set(context.Background(), "wsticket:"+ticket, payload, time.Minute).Err(); err != nil {
		p.t.Fatal(err)
	}
	return ticket
}

func (p *party) state() map[string]string {
	p.t.Helper()
	f, err := p.rdb.HGetAll(context.Background(), "party:{"+p.pid+"}:state").Result()
	if err != nil {
		p.t.Fatal(err)
	}
	return f
}

// fakeParty stands in for the party service's internal API.
type fakeParty struct {
	mu        sync.Mutex
	validate  partysvc.Validation
	validated []string
	finalized []finalizeCall
	removed   []string
}

func (f *fakeParty) Removed(_ context.Context, pid, uid string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.removed = append(f.removed, pid+"/"+uid)
	return nil
}

func (f *fakeParty) removals() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.removed...)
}

// recorder captures analytics events.
type recorder struct {
	mu     sync.Mutex
	events []events.Event
}

func (r *recorder) Publish(e events.Event) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, e)
}

func (r *recorder) all() []events.Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]events.Event(nil), r.events...)
}

// events lists the analytics events of one type this party produced on n.
func (p *party) events(n *testNode, typ string) []events.Event {
	var out []events.Event
	for _, e := range n.events.all() {
		if e.Type == typ && e.PartyId == p.pid {
			out = append(out, e)
		}
	}
	return out
}

const jwtSecret = "dev-only-secret-change-me-0123456789abcdef"

// bearer mints a token the way the party service does (003 §1).
func bearer(t *testing.T, uid string) string {
	t.Helper()
	s, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub": uid, "role": "USER", "exp": time.Now().Add(time.Hour).Unix(),
	}).SignedString([]byte(jwtSecret))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

type finalizeCall struct {
	pid     string
	reason  protocol.EndReason
	peak    int64
	watched []partysvc.Watched
}

func (f *fakeParty) ValidateContent(_ context.Context, pid, contentId, host string) (partysvc.Validation, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.validated = append(f.validated, pid+"/"+contentId+"/"+host)
	return f.validate, nil
}

func (f *fakeParty) Finalize(_ context.Context, pid string, reason protocol.EndReason, peak int64, watched []partysvc.Watched) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.finalized = append(f.finalized, finalizeCall{pid, reason, peak, watched})
	return nil
}

func (f *fakeParty) calls() ([]string, []finalizeCall) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.validated...), append([]finalizeCall(nil), f.finalized...)
}

// testNode is one in-process realtime node behind an httptest server.
type testNode struct {
	*Node
	srv    *httptest.Server
	party  *fakeParty
	events *recorder
	once   sync.Once
}

func startNode(t *testing.T, tweak ...func(*Config)) *testNode {
	t.Helper()
	fp := &fakeParty{}
	rec := &recorder{}
	rdb := newRedis(t)
	leaseCtx, cancelLease := context.WithCancel(context.Background())
	t.Cleanup(cancelLease)
	lease, err := snowflake.Acquire(leaseCtx, rdb, fmt.Sprintf("test-%d", nextPid.Add(1)), nil)
	if err != nil {
		t.Fatal(err)
	}
	verifier, err := auth.NewVerifier(jwtSecret)
	if err != nil {
		t.Fatal(err)
	}
	cfg := Config{
		Store:  store.New(rdb),
		Party:  fp,
		Ids:    snowflake.NewGenerator(lease.Worker),
		Events: rec,
		Auth:   verifier,
		Log:    slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelError})),
		// Long by default; tests drive rebroadcast and sweepers directly.
		RebroadcastInterval: time.Hour,
		SweepInterval:       time.Hour,
	}
	for _, f := range tweak {
		f(&cfg)
	}
	n := New(cfg)
	n.Start()
	tn := &testNode{Node: n, srv: httptest.NewServer(httpapi.NewMux(n)), party: fp, events: rec}
	t.Cleanup(tn.stop)
	return tn
}

// stop simulates the node dying: its sockets drop without a close handshake
// (httptest doesn't track hijacked connections, so drop them here).
func (n *testNode) stop() {
	n.once.Do(func() {
		n.hub.mu.Lock()
		for _, p := range n.hub.parties {
			for c := range p.conns {
				_ = c.ws.CloseNow()
			}
		}
		n.hub.mu.Unlock()
		n.srv.Close()
		n.Close()
	})
}

// client is a test WebSocket client. Every connect announces itself with
// PRESENCE JOINED (002 §2 step 9); tests that aren't about presence skip
// those frames unless they call watchJoins.
type client struct {
	t     *testing.T
	ws    *websocket.Conn
	joins bool
}

// watchJoins makes read return PRESENCE JOINED frames too.
func (c *client) watchJoins() *client {
	c.joins = true
	return c
}

func (n *testNode) dial(t *testing.T, ticket string) *client {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(n.srv.URL, "http")+"/ws?ticket="+ticket, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	ws.SetReadLimit(1 << 20)
	t.Cleanup(func() { _ = ws.CloseNow() })
	return &client{t: t, ws: ws}
}

// connect dials and consumes the SNAPSHOT.
func (n *testNode) connect(t *testing.T, ticket string) (*client, protocol.SnapshotMessage) {
	t.Helper()
	c := n.dial(t, ticket)
	var snap protocol.SnapshotMessage
	c.expect(protocol.TypeSnapshot, &snap)
	return c, snap
}

func (c *client) send(msg any) {
	c.t.Helper()
	b, _ := json.Marshal(msg)
	if err := c.ws.Write(context.Background(), websocket.MessageText, b); err != nil {
		c.t.Fatalf("write: %v", err)
	}
}

// read returns the next message's type and raw bytes.
func (c *client) read(timeout time.Duration) (protocol.MessageType, []byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	for {
		_, data, err := c.ws.Read(ctx)
		if err != nil {
			return "", nil, err
		}
		var head struct {
			Type  protocol.MessageType   `json:"type"`
			Event protocol.PresenceEvent `json:"event"`
		}
		_ = json.Unmarshal(data, &head)
		if !c.joins && head.Type == protocol.TypePresence && head.Event == protocol.PresenceEventJoined {
			continue
		}
		return head.Type, data, nil
	}
}

// expect reads the next message, which must be of type want, into out.
func (c *client) expect(want protocol.MessageType, out any) {
	c.t.Helper()
	typ, data, err := c.read(5 * time.Second)
	if err != nil {
		c.t.Fatalf("waiting for %s: %v", want, err)
	}
	if typ != want {
		c.t.Fatalf("got %s, want %s: %s", typ, want, data)
	}
	if out != nil {
		if err := json.Unmarshal(data, out); err != nil {
			c.t.Fatal(err)
		}
	}
}

// expectClosed asserts the server closed the socket with code.
func (c *client) expectClosed(code websocket.StatusCode) {
	c.t.Helper()
	_, data, err := c.read(5 * time.Second)
	if err == nil {
		c.t.Fatalf("got a message, want close %d: %s", code, data)
	}
	if got := websocket.CloseStatus(err); got != code {
		c.t.Fatalf("close status = %d (%v), want %d", got, err, code)
	}
}

// expectQuiet asserts nothing arrives within d.
func (c *client) expectQuiet(d time.Duration) {
	c.t.Helper()
	if typ, data, err := c.read(d); err == nil {
		c.t.Fatalf("unexpected %s: %s", typ, data)
	}
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func ptr[T any](v T) *T { return &v }

func redisZ(score float64, member string) redis.Z { return redis.Z{Score: score, Member: member} }

func testCounter(c interface{ Write(*dto.Metric) error }) float64 {
	var m dto.Metric
	_ = c.Write(&m)
	return m.GetCounter().GetValue()
}
