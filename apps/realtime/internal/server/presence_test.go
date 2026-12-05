package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	dto "github.com/prometheus/client_model/go"
	"github.com/redis/go-redis/v9"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/partysvc"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// fakeTime is server time the test moves by hand (Config.Now). It starts at
// the real time so its deadlines sort sensibly against Redis TIME.
type fakeTime struct{ ms atomic.Int64 }

func newFakeTime() *fakeTime {
	f := &fakeTime{}
	f.ms.Store(time.Now().UnixMilli())
	return f
}

func (f *fakeTime) now() int64              { return f.ms.Load() }
func (f *fakeTime) advance(d time.Duration) { f.ms.Add(d.Milliseconds()) }

// withFakeTime drives timers and watch time from f.
func withFakeTime(f *fakeTime) func(*Config) {
	return func(c *Config) { c.Now = f.now }
}

// sweepSeatsNow runs the seats sweeper once, as if this node won the lock.
// The lock key is shared by every test node, so clear it first.
func (n *testNode) sweepSeatsNow() {
	ctx := context.Background()
	n.store.Client().Del(ctx, "sweeper:seats:lock")
	n.sweep(ctx, n.sweepers[0])
}

// quiet asserts nothing arrives for d while keeping the socket open (a
// timed-out read closes it, which would itself start a seat hold): it waits,
// then a PING's PONG must be the next frame.
func (c *client) quiet(d time.Duration) {
	c.t.Helper()
	time.Sleep(d)
	c.send(protocol.PingMessage{Type: protocol.TypePing, T1: 4242})
	c.expect(protocol.TypePong, nil)
}

func (c *client) expectPresence(want protocol.PresenceEvent) protocol.Participant {
	c.t.Helper()
	var m protocol.PresenceMessage
	c.expect(protocol.TypePresence, &m)
	if m.Event != want {
		c.t.Fatalf("presence event = %s, want %s: %+v", m.Event, want, m.Participant)
	}
	return m.Participant
}

func (p *party) member(uid string) string {
	p.t.Helper()
	v, err := p.rdb.HGet(context.Background(), "party:{"+p.pid+"}:members", uid).Result()
	if errors.Is(err, redis.Nil) {
		return ""
	}
	if err != nil {
		p.t.Fatal(err)
	}
	return v
}

func (p *party) seats() int64 {
	p.t.Helper()
	return p.rdb.HLen(context.Background(), "party:{"+p.pid+"}:members").Val()
}

// seatTimer is the uid's seat:reconnect deadline, or 0 if there is none.
func (p *party) seatTimer(uid string) int64 {
	p.t.Helper()
	s, err := p.rdb.ZScore(context.Background(), "seat:reconnect", p.pid+":"+uid).Result()
	if errors.Is(err, redis.Nil) {
		return 0
	}
	if err != nil {
		p.t.Fatal(err)
	}
	return int64(s)
}

// Plan 005/006 gap: someone who joins after you appears without a new snapshot (002 §2 step 9).
func TestLaterJoinerIsAnnounced(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	host.watchJoins()
	host.expectPresence(protocol.PresenceEventJoined) // its own arrival

	kabir, _ := n.connect(t, p.join("u_kabir", "d1"))
	got := host.expectPresence(protocol.PresenceEventJoined)
	want := protocol.Participant{UserId: "u_kabir", DisplayName: "U_kabir", Presence: protocol.PresenceConnected}
	if got != want {
		t.Fatalf("JOINED participant = %+v, want %+v", got, want)
	}

	// The host can moderate them straight away (002 §5).
	host.send(protocol.MuteMessage{Type: protocol.TypeMute, UserId: "u_kabir", Muted: true})
	if p := host.expectPresence(protocol.PresenceEventUpdated); !p.Muted {
		t.Fatalf("after MUTE: %+v", p)
	}
	kabir.expectPresence(protocol.PresenceEventUpdated)
}

// Plan 007: buffering presence appears and clears; READY sets ready (002 §1.3).
func TestStatusDrivesPresenceAndReady(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600000))
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	kabir, _ := n.connect(t, p.join("u_kabir", "d1"))
	status := func(s protocol.ClientStatus) { kabir.send(protocol.StatusMessage{Type: protocol.TypeStatus, State: s}) }

	status(protocol.ClientStatusLoading) // ready is already false: nothing to say
	status(protocol.ClientStatusReady)
	if got := host.expectPresence(protocol.PresenceEventUpdated); !got.Ready || got.Presence != protocol.PresenceConnected {
		t.Fatalf("after READY: %+v", got)
	}
	status(protocol.ClientStatusBuffering)
	if got := host.expectPresence(protocol.PresenceEventUpdated); got.Presence != protocol.PresenceBuffering || !got.Ready {
		t.Fatalf("after BUFFERING: %+v", got)
	}
	status(protocol.ClientStatusBuffering) // no change, no message
	status(protocol.ClientStatusPlaying)
	if got := host.expectPresence(protocol.PresenceEventUpdated); got.Presence != protocol.PresenceConnected {
		t.Fatalf("after PLAYING: %+v", got)
	}
	host.quiet(200 * time.Millisecond)
	if m := p.member("u_kabir"); m != "d1|CONNECTED|" {
		t.Fatalf("member = %q", m)
	}

	for range 3 {
		kabir.expectPresence(protocol.PresenceEventUpdated) // its own, too
	}
	kabir.send(map[string]any{"type": "STATUS", "state": "NAPPING"})
	var e protocol.ErrorMessage
	kabir.expect(protocol.TypeError, &e)
	if e.Code != protocol.ErrorInvalidCommand {
		t.Fatalf("bad STATUS: %+v", e)
	}
}

// Spec 002 §12 "seat hold": participant drop, reconnect at 59s → same seat; at 61s → seat released.
func TestSeatHold(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	kabir, _ := n.connect(t, p.join("u_kabir", "phone"))
	seats := p.seats()

	// Drop at t0: RECONNECTING for everyone, with a deadline 60s out.
	t0 := clock.now()
	_ = kabir.ws.CloseNow()
	if got := host.expectPresence(protocol.PresenceEventUpdated); got.UserId != "u_kabir" || got.Presence != protocol.PresenceReconnecting {
		t.Fatalf("after drop: %+v", got)
	}
	if d := p.seatTimer("u_kabir"); d != t0+60_000 {
		t.Fatalf("seat deadline = %d, want %d", d, t0+60_000)
	}

	// 59s: the sweeper leaves the seat alone, and a reconnect keeps it.
	clock.advance(59 * time.Second)
	n.sweepSeatsNow()
	host.quiet(200 * time.Millisecond)
	_, snap := n.connect(t, p.ticket("u_kabir", "phone"))
	host.watchJoins()
	if got := host.expectPresence(protocol.PresenceEventJoined); got.UserId != "u_kabir" || got.Presence != protocol.PresenceConnected {
		t.Fatalf("after reconnect: %+v", got)
	}
	host.joins = false
	if p.seats() != seats || p.seatTimer("u_kabir") != 0 || len(snap.Participants) != 2 {
		t.Fatalf("seats=%d timer=%d participants=%d", p.seats(), p.seatTimer("u_kabir"), len(snap.Participants))
	}
}

func TestSeatHoldExpiry(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	kabir, _ := n.connect(t, p.join("u_kabir", "phone"))

	_ = kabir.ws.CloseNow()
	host.expectPresence(protocol.PresenceEventUpdated)

	// 61s: released, LEFT published, and the sweeper reports its lag.
	clock.advance(61 * time.Second)
	n.sweepSeatsNow()
	if got := host.expectPresence(protocol.PresenceEventLeft); got.UserId != "u_kabir" || got.DisplayName != "U_kabir" {
		t.Fatalf("LEFT = %+v", got)
	}
	if m := p.member("u_kabir"); m != "" || p.seatTimer("u_kabir") != 0 {
		t.Fatalf("member = %q, timer = %d", m, p.seatTimer("u_kabir"))
	}
	var g dto.Metric
	_ = n.metrics.sweeperLag.WithLabelValues("seats").Write(&g)
	if lag := g.GetGauge().GetValue(); lag < 1 {
		t.Fatalf("sweeper lag = %vs, want ≥ 1s", lag)
	}

	// The seat is gone: only a new join gets back in (003 §5.3).
	n.dial(t, p.ticket("u_kabir", "phone")).expectClosed(closeNotMember)
}

// The host's absence is host grace (002 §7.3), never a seat release.
func TestHostDropIsNotOnTheSeatTimer(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	kabir, _ := n.connect(t, p.join("u_kabir", "phone"))

	_ = host.ws.CloseNow()
	if got := kabir.expectPresence(protocol.PresenceEventUpdated); !got.IsHost || got.Presence != protocol.PresenceReconnecting {
		t.Fatalf("after host drop: %+v", got)
	}
	kabir.expect(protocol.TypeState, nil)
	kabir.expect(protocol.TypeHostAbsent, nil)
	if p.seatTimer("u_asha") != 0 {
		t.Fatal("host seat is on the seat timer")
	}
	// Even a stray entry never releases the host.
	p.rdb.ZAdd(context.Background(), "seat:reconnect", redisZ(float64(clock.now()), p.pid+":u_asha"))
	clock.advance(61 * time.Second)
	n.sweepSeatsNow()
	kabir.quiet(200 * time.Millisecond)
	if p.member("u_asha") == "" {
		t.Fatal("host seat released")
	}
}

// 002 §7.2: LEAVE releases at once with release_seat.lua; the host can't leave.
func TestLeave(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	kabir, _ := n.connect(t, p.join("u_kabir", "d1"))
	ctx := context.Background()
	p.rdb.HSet(ctx, "party:{"+p.pid+"}:profiles", "u_kabir", `{"displayName":"U_kabir","muted":true,"ready":true}`)

	host.send(protocol.LeaveMessage{Type: protocol.TypeLeave})
	var e protocol.ErrorMessage
	host.expect(protocol.TypeError, &e)
	if e.Code != protocol.ErrorInvalidCommand {
		t.Fatalf("host LEAVE: %+v", e)
	}

	kabir.send(protocol.LeaveMessage{Type: protocol.TypeLeave})
	if got := host.expectPresence(protocol.PresenceEventLeft); got.UserId != "u_kabir" {
		t.Fatalf("LEFT = %+v", got)
	}
	kabir.expectPresence(protocol.PresenceEventLeft)
	var fd protocol.ForceDisconnectMessage
	kabir.expect(protocol.TypeForceDisconnect, &fd)
	if fd.Reason != protocol.ForceDisconnectLeft {
		t.Fatalf("reason = %s", fd.Reason)
	}
	kabir.expectClosed(websocket.StatusNormalClosure)

	// No seat hold after the socket closes; the profile keeps muted, ready resets (002 §1.3).
	host.quiet(200 * time.Millisecond)
	if p.member("u_kabir") != "" || p.seatTimer("u_kabir") != 0 {
		t.Fatalf("member = %q, timer = %d", p.member("u_kabir"), p.seatTimer("u_kabir"))
	}
	profile := p.rdb.HGet(ctx, "party:{"+p.pid+"}:profiles", "u_kabir").Val()
	if !strings.Contains(profile, `"muted":true`) || !strings.Contains(profile, `"ready":false`) {
		t.Fatalf("profile = %s", profile)
	}
}

// Realtime's LEAVE and the party service's REST leave run the same script (003 §9b).
func TestReleaseSeatScriptMatchesPartyService(t *testing.T) {
	// Read relative to this package: apps/realtime/internal/server.
	ours := readFile(t, "../store/lua/release_seat.lua")
	theirs := readFile(t, "../../../party/src/main/resources/redis/release_seat.lua")
	if ours != theirs {
		t.Fatal("release_seat.lua differs from apps/party's copy; keep them identical")
	}
}

// Spec 002 §12 "hand-off": second device confirmed → old gets FORCE_DISCONNECT, member count unchanged (AC-13).
func TestHandoffDoesNotHoldTheSeat(t *testing.T) {
	a, b := startNode(t), startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := a.connect(t, p.join("u_asha", "d1"))
	phone, _ := b.connect(t, p.join("u_kabir", "phone"))
	seats := p.seats()

	// The party service's join with forceHandoff (003 §5.2).
	ctx := context.Background()
	p.rdb.HSet(ctx, "party:{"+p.pid+"}:members", "u_kabir", "laptop|HANDOFF_PENDING|")
	p.rdb.HSet(ctx, "party:{"+p.pid+"}:state", "expected_reconnect:u_kabir", time.Now().Add(time.Minute).UnixMilli())
	p.rdb.Publish(ctx, "party:{"+p.pid+"}", envelope(&Target{UserId: "u_kabir", DeviceId: "phone"},
		protocol.ForceDisconnectMessage{Type: protocol.TypeForceDisconnect, Reason: protocol.ForceDisconnectHandoff}))

	var fd protocol.ForceDisconnectMessage
	phone.expect(protocol.TypeForceDisconnect, &fd)
	if fd.Reason != protocol.ForceDisconnectHandoff {
		t.Fatalf("reason = %s", fd.Reason)
	}
	phone.expectClosed(websocket.StatusNormalClosure)
	host.quiet(200 * time.Millisecond) // no RECONNECTING flicker

	a.connect(t, p.ticket("u_kabir", "laptop"))
	if p.seats() != seats || p.member("u_kabir") != "laptop|CONNECTED|" || p.seatTimer("u_kabir") != 0 {
		t.Fatalf("seats=%d member=%q timer=%d", p.seats(), p.member("u_kabir"), p.seatTimer("u_kabir"))
	}
	if _, ok := p.state()["expected_reconnect:u_kabir"]; ok {
		t.Fatal("hand-off deadline not cleared")
	}
}

// 002 §2: a second tab on the same device replaces the first silently, on any node.
func TestSecondTabReplacesTheFirst(t *testing.T) {
	a, b := startNode(t), startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := a.connect(t, p.join("u_asha", "d1"))
	tab1, _ := a.connect(t, p.join("u_kabir", "d1"))

	tab2, _ := b.connect(t, p.ticket("u_kabir", "d1"))
	var fd protocol.ForceDisconnectMessage
	tab1.expect(protocol.TypeForceDisconnect, &fd)
	if fd.Reason != protocol.ForceDisconnectHandoff {
		t.Fatalf("reason = %s", fd.Reason)
	}
	tab1.expectClosed(websocket.StatusNormalClosure)

	// The new tab isn't told anything, keeps working, and no one sees a reconnect.
	tab2.quiet(200 * time.Millisecond)
	host.quiet(100 * time.Millisecond)
	if p.member("u_kabir") != "d1|CONNECTED|" || p.seatTimer("u_kabir") != 0 {
		t.Fatalf("member = %q, timer = %d", p.member("u_kabir"), p.seatTimer("u_kabir"))
	}
	tab2.send(protocol.PingMessage{Type: protocol.TypePing, T1: 1})
	tab2.expect(protocol.TypePong, nil)

	// Same node too.
	tab3, _ := b.connect(t, p.ticket("u_kabir", "d1"))
	tab2.expect(protocol.TypeForceDisconnect, nil)
	tab3.quiet(200 * time.Millisecond)
}

// 002 §7.1: three missed heartbeats → disconnected; heartbeats keep a socket alive.
func TestHeartbeatLiveness(t *testing.T) {
	n := startNode(t, func(c *Config) { c.HeartbeatTimeout = 300 * time.Millisecond })
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	n.connect(t, p.join("u_kabir", "d1")) // never heartbeats

	stop := make(chan struct{})
	defer close(stop)
	go func() {
		tick := time.NewTicker(50 * time.Millisecond)
		defer tick.Stop()
		for {
			select {
			case <-stop:
				return
			case <-tick.C:
				b, _ := json.Marshal(protocol.HeartbeatMessage{Type: protocol.TypeHeartbeat, State: protocol.HeartbeatStatePaused})
				_ = host.ws.Write(context.Background(), websocket.MessageText, b)
			}
		}
	}()

	// The silent socket is dropped and held; the heartbeating host isn't.
	if got := host.expectPresence(protocol.PresenceEventUpdated); got.UserId != "u_kabir" || got.Presence != protocol.PresenceReconnecting {
		t.Fatalf("after silence: %+v", got)
	}
	host.quiet(500 * time.Millisecond)
	if p.member("u_asha") != "d1|CONNECTED|" {
		t.Fatalf("host member = %q", p.member("u_asha"))
	}
}

// A live socket whose member was left RECONNECTING is restored on its next heartbeat.
func TestHeartbeatRestoresAHeldSeat(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	kabir, _ := n.connect(t, p.join("u_kabir", "d1"))
	ctx := context.Background()
	p.rdb.ZAdd(ctx, "seat:reconnect", redisZ(float64(time.Now().Add(time.Minute).UnixMilli()), p.pid+":u_kabir"))
	p.rdb.HSet(ctx, "party:{"+p.pid+"}:members", "u_kabir", "d1|RECONNECTING|")

	kabir.send(protocol.HeartbeatMessage{Type: protocol.TypeHeartbeat, State: protocol.HeartbeatStatePaused})
	if got := host.expectPresence(protocol.PresenceEventUpdated); got.Presence != protocol.PresenceConnected {
		t.Fatalf("after heartbeat: %+v", got)
	}
	if p.member("u_kabir") != "d1|CONNECTED|" || p.seatTimer("u_kabir") != 0 {
		t.Fatalf("member = %q, timer = %d", p.member("u_kabir"), p.seatTimer("u_kabir"))
	}
}

// 004 §4: each heartbeat while PLAYING adds min(since last, 10s); finalize carries the total.
func TestWatchTimeFromHeartbeats(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600000), withStatus(protocol.PartyStatusPlaying))
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	kabir, _ := n.connect(t, p.join("u_kabir", "d1"))
	beat := func() {
		kabir.send(protocol.HeartbeatMessage{Type: protocol.TypeHeartbeat, PositionMs: 1000, State: protocol.HeartbeatStatePlaying, BufferAheadMs: 3000})
		// Heartbeats are not answered; a PING behind it orders the test after it.
		kabir.send(protocol.PingMessage{Type: protocol.TypePing, T1: 1})
		kabir.expect(protocol.TypePong, nil)
	}

	clock.advance(5 * time.Second)
	beat() // +5s
	clock.advance(40 * time.Second)
	beat() // a long gap is capped: +10s
	p.rdb.HSet(context.Background(), "party:{"+p.pid+"}:state", "status", "PAUSED")
	clock.advance(5 * time.Second)
	beat() // paused: +0

	host.send(protocol.EndPartyMessage{Type: protocol.TypeEndParty})
	eventually(t, "finalize", func() bool { _, f := n.party.calls(); return len(f) == 1 })
	_, f := n.party.calls()
	want := []partysvc.Watched{{UserId: "u_kabir", WatchedMs: 15_000}}
	if len(f[0].watched) != 1 || f[0].watched[0] != want[0] {
		t.Fatalf("finalize watched = %+v, want %+v", f[0].watched, want)
	}
}

// Plan 007: drain hints every socket, fails readyz, closes the rest with
// 1012, starts no seat holds, and releases the sweeper locks (002 §11).
func TestDrainStartsNoSeatHolds(t *testing.T) {
	n := startNode(t, func(c *Config) {
		c.DrainHintSpread = 100 * time.Millisecond
		c.DrainWait = 500 * time.Millisecond
	})
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	kabir, _ := n.connect(t, p.join("u_kabir", "d1"))
	ctx := context.Background()
	n.sweepSeatsNow() // now holds the seats lock

	done := make(chan struct{})
	go func() { n.Drain(ctx); close(done) }()

	for _, c := range []*client{host, kabir} {
		var hint protocol.ReconnectHintMessage
		c.expect(protocol.TypeReconnectHint, &hint)
		if hint.AfterMs < 0 || hint.AfterMs > 100 {
			t.Fatalf("afterMs = %d", hint.AfterMs)
		}
	}
	resp, err := http.Get(n.srv.URL + "/readyz")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("readyz during drain = %d", resp.StatusCode)
	}
	n.dial(t, p.ticket("u_kabir", "d1")).expectClosed(closeServiceRestart)

	// One client follows the hint; the other is closed at the end.
	_ = kabir.ws.Close(websocket.StatusNormalClosure, "reconnect hint")
	host.expectClosed(closeServiceRestart)
	<-done

	for _, uid := range []string{"u_asha", "u_kabir"} {
		if m := p.member(uid); m != "d1|CONNECTED|" || p.seatTimer(uid) != 0 {
			t.Fatalf("%s: member = %q, timer = %d", uid, m, p.seatTimer(uid))
		}
	}
	if p.rdb.Exists(ctx, "sweeper:seats:lock").Val() != 0 {
		t.Fatal("sweeper lock not released")
	}
}

// Spec 002 §12 "node restart" for a participant: their node dies, they
// reconnect to another within the hold and keep the same seat (AC-15).
func TestNodeRestartKeepsTheSeat(t *testing.T) {
	a, b := startNode(t), startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := b.connect(t, p.join("u_asha", "d1"))
	a.connect(t, p.join("u_kabir", "phone"))
	seats := p.seats()

	a.stop()
	_, snap := b.connect(t, p.ticket("u_kabir", "phone"))
	if p.seats() != seats || p.member("u_kabir") != "phone|CONNECTED|" || p.seatTimer("u_kabir") != 0 {
		t.Fatalf("seats=%d member=%q timer=%d", p.seats(), p.member("u_kabir"), p.seatTimer("u_kabir"))
	}
	if len(snap.Participants) != 2 {
		t.Fatalf("participants = %+v", snap.Participants)
	}
	_ = host
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestHeartbeatValidation(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")
	c, _ := n.connect(t, p.join("u_asha", "d1"))
	c.send(map[string]any{"type": "HEARTBEAT", "positionMs": -1, "state": "PLAYING", "bufferAheadMs": 0})
	var e protocol.ErrorMessage
	c.expect(protocol.TypeError, &e)
	if e.Code != protocol.ErrorInvalidCommand {
		t.Fatalf("bad heartbeat: %+v", e)
	}
}

// kill simulates the node dying outright: no disconnect handling runs for
// its sockets, so their members stay CONNECTED in Redis.
func (n *testNode) kill() {
	for _, c := range n.hub.all() {
		c.markEnding("KILLED")
	}
	n.stop()
}

func (n *testNode) sweepLivenessNow() {
	ctx := context.Background()
	n.store.Client().Del(ctx, "sweeper:liveness:lock")
	n.sweep(ctx, n.sweepers[1])
}

// A node killed outright leaves its members CONNECTED; the liveness sweeper
// on another node holds their seats once no heartbeat has arrived for 15s.
func TestLivenessCatchesAHardKilledNode(t *testing.T) {
	clock := newFakeTime()
	a, b := startNode(t, withFakeTime(clock)), startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := b.connect(t, p.join("u_asha", "d1"))
	a.connect(t, p.join("u_kabir", "phone"))

	a.kill()
	if m := p.member("u_kabir"); m != "phone|CONNECTED|" {
		t.Fatalf("after kill: member = %q", m)
	}

	clock.advance(14 * time.Second)
	host.send(protocol.HeartbeatMessage{Type: protocol.TypeHeartbeat, State: protocol.HeartbeatStatePaused})
	b.sweepLivenessNow()
	host.quiet(100 * time.Millisecond)

	clock.advance(2 * time.Second)
	b.sweepLivenessNow()
	if got := host.expectPresence(protocol.PresenceEventUpdated); got.UserId != "u_kabir" || got.Presence != protocol.PresenceReconnecting {
		t.Fatalf("after 16s: %+v", got)
	}
	if d := p.seatTimer("u_kabir"); d != clock.now()+60_000 {
		t.Fatalf("seat deadline = %d, want %d", d, clock.now()+60_000)
	}
	var g dto.Metric
	_ = b.metrics.sweeperLag.WithLabelValues("liveness").Write(&g)
	if lag := g.GetGauge().GetValue(); lag < 1 {
		t.Fatalf("liveness lag = %vs, want ≥ 1s", lag)
	}

	// The normal seat hold follows: reconnect keeps the seat.
	b.connect(t, p.ticket("u_kabir", "phone"))
	if p.member("u_kabir") != "phone|CONNECTED|" || p.seatTimer("u_kabir") != 0 {
		t.Fatalf("member = %q, timer = %d", p.member("u_kabir"), p.seatTimer("u_kabir"))
	}
}

// Members heartbeating on a live node are never touched; a stale host is
// held without a seat timer and gets host grace instead (002 §7.3).
func TestLivenessSparesLiveMembersAndTheHostSeat(t *testing.T) {
	clock := newFakeTime()
	a, b := startNode(t, withFakeTime(clock)), startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha")
	a.connect(t, p.join("u_asha", "d1"))
	kabir, _ := b.connect(t, p.join("u_kabir", "phone"))

	a.kill()
	clock.advance(10 * time.Second)
	kabir.send(protocol.HeartbeatMessage{Type: protocol.TypeHeartbeat, State: protocol.HeartbeatStatePaused})
	clock.advance(6 * time.Second)
	b.sweepLivenessNow()

	if got := kabir.expectPresence(protocol.PresenceEventUpdated); got.UserId != "u_asha" || got.Presence != protocol.PresenceReconnecting {
		t.Fatalf("host after 16s: %+v", got)
	}
	if p.seatTimer("u_asha") != 0 {
		t.Fatal("host seat is on the seat timer")
	}
	// A host whose node died gets host grace, as a drop would (002 §7.3).
	kabir.expect(protocol.TypeState, nil)
	kabir.expect(protocol.TypeHostAbsent, nil)
	kabir.quiet(100 * time.Millisecond)
	if m := p.member("u_kabir"); m != "phone|CONNECTED|" {
		t.Fatalf("live member = %q", m)
	}
}

// A drained member is stale only after the drain window: one that follows its
// hint never gets a seat hold, one that never returns is caught (002 §11).
func TestLivenessCatchesADrainedMemberWhoNeverReturns(t *testing.T) {
	clock := newFakeTime()
	drained := startNode(t, withFakeTime(clock), func(c *Config) {
		c.DrainHintSpread = 10 * time.Millisecond
		c.DrainWait = 2 * time.Second
	})
	other := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha")
	drained.connect(t, p.join("u_asha", "d1"))
	kabir, _ := drained.connect(t, p.join("u_kabir", "phone"))

	// Follows its hint: closes once the hint arrives.
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for {
			_, data, err := kabir.ws.Read(ctx)
			if err != nil || strings.Contains(string(data), "RECONNECT_HINT") {
				_ = kabir.ws.Close(websocket.StatusNormalClosure, "reconnect hint")
				return
			}
		}
	}()
	drained.Drain(context.Background())
	if m := p.member("u_kabir"); m != "phone|CONNECTED|" {
		t.Fatalf("after drain: member = %q", m)
	}

	// 16s: past the usual 15s, but within the 2s drain window on top of it.
	clock.advance(16 * time.Second)
	other.sweepLivenessNow()
	if m := p.member("u_kabir"); m != "phone|CONNECTED|" {
		t.Fatalf("within the drain window: member = %q", m)
	}
	clock.advance(2 * time.Second)
	other.sweepLivenessNow()
	if m := p.member("u_kabir"); m != "phone|RECONNECTING|" || p.seatTimer("u_kabir") == 0 {
		t.Fatalf("after the drain window: member = %q, timer = %d", p.member("u_kabir"), p.seatTimer("u_kabir"))
	}
}
