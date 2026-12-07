package server

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/redis/go-redis/v9"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/events"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/store"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// Plan 008: host grace and the party lifecycle (002 §3.4, §7.3, §8, §9; FR-7, FR-8).

// sweepNow runs one sweeper by name, as if this node won its lock.
func (n *testNode) sweepNow(name string) {
	ctx := context.Background()
	n.store.Client().Del(ctx, "sweeper:"+name+":lock")
	for _, s := range n.sweepers {
		if s.name == name {
			n.sweep(ctx, s)
			return
		}
	}
	panic("no sweeper " + name)
}

// timer is pid's score in a party-keyed timer set, or 0 if it has none.
func (p *party) timer(key string) int64 {
	p.t.Helper()
	s, err := p.rdb.ZScore(context.Background(), key, p.pid).Result()
	if errors.Is(err, redis.Nil) {
		return 0
	}
	if err != nil {
		p.t.Fatal(err)
	}
	return int64(s)
}

// finalized is n's finalize calls for p alone: sweepers scan the global timer
// sets, so they also end other tests' leftover parties.
func (p *party) finalized(n *testNode) []finalizeCall {
	_, all := n.party.calls()
	var out []finalizeCall
	for _, f := range all {
		if f.pid == p.pid {
			out = append(out, f)
		}
	}
	return out
}

// expectHostAbsent reads PRESENCE UPDATED (host RECONNECTING), STATE, HOST_ABSENT.
func (c *client) expectHostAbsent() (protocol.PartyState, protocol.HostAbsentMessage) {
	c.t.Helper()
	if got := c.expectPresence(protocol.PresenceEventUpdated); !got.IsHost || got.Presence != protocol.PresenceReconnecting {
		c.t.Fatalf("host presence = %+v", got)
	}
	var st protocol.StateMessage
	c.expect(protocol.TypeState, &st)
	var absent protocol.HostAbsentMessage
	c.expect(protocol.TypeHostAbsent, &absent)
	return st.State, absent
}

// expectHostReturned reads STATE then HOST_RETURNED.
func (c *client) expectHostReturned() protocol.PartyState {
	c.t.Helper()
	var st protocol.StateMessage
	c.expect(protocol.TypeState, &st)
	c.expect(protocol.TypeHostReturned, nil)
	return st.State
}

func (c *client) expectEnded(reason protocol.EndReason) {
	c.t.Helper()
	var st protocol.StateMessage
	c.expect(protocol.TypeState, &st)
	if st.State.Status != protocol.PartyStatusEnded {
		c.t.Fatalf("state = %+v", st.State)
	}
	var e protocol.PartyEndedMessage
	c.expect(protocol.TypePartyEnded, &e)
	if e.Reason != reason {
		c.t.Fatalf("PARTY_ENDED reason = %s, want %s", e.Reason, reason)
	}
}

// AC-7, AC-8: a host drop starts a 5-minute grace window everyone can count
// down from; playback keeps going; the host's return restores control and
// keeps the jump-back position.
func TestHostAbsenceAndReturn(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000))
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	guest, _ := n.connect(t, p.join("u_kabir", "d1"))
	host.send(cmd(protocol.CommandActionPlay, 1, nil))
	var played protocol.StateMessage
	guest.expect(protocol.TypeState, &played)
	host.expect(protocol.TypeState, nil)

	clock.advance(30 * time.Second)
	t0 := clock.now()
	_ = host.ws.CloseNow()
	st, absent := guest.expectHostAbsent()

	if absent.GraceDeadline != t0+300_000 || st.GraceDeadline == nil || *st.GraceDeadline != absent.GraceDeadline {
		t.Fatalf("grace deadline = %d (state %v), want %d", absent.GraceDeadline, st.GraceDeadline, t0+300_000)
	}
	if st.HostAbsentSince == nil || *st.HostAbsentSince != t0 {
		t.Fatalf("hostAbsentSince = %v, want %d", st.HostAbsentSince, t0)
	}
	// Derived at the drop: 30s of fake time plus the real time since PLAY.
	wantPos := t0 - played.State.AnchorAt
	if absent.PositionAtHostDisconnect != wantPos || *st.PositionAtHostDisconnect != wantPos {
		t.Fatalf("position at disconnect = %d, want %d", absent.PositionAtHostDisconnect, wantPos)
	}
	// AC-8: playback is untouched: same status, same anchor.
	if st.Status != protocol.PartyStatusPlaying || st.AnchorAt != played.State.AnchorAt || st.PositionMs != played.State.PositionMs {
		t.Fatalf("playback changed during grace: %+v", st)
	}
	if p.timer("grace:deadlines") != t0+300_000 {
		t.Fatalf("grace:deadlines = %d", p.timer("grace:deadlines"))
	}

	// The host reconnects: grace cancelled for everyone; the host's snapshot
	// keeps where they dropped so the UI can offer to jump back.
	clock.advance(2 * time.Minute)
	host, snap := n.connect(t, p.ticket("u_asha", "d1"))
	back := guest.expectHostReturned()
	if back.HostAbsentSince != nil || back.GraceDeadline != nil || back.Seq != st.Seq+1 {
		t.Fatalf("after return: %+v", back)
	}
	if snap.State.HostAbsentSince != nil || snap.State.PositionAtHostDisconnect == nil || *snap.State.PositionAtHostDisconnect != wantPos {
		t.Fatalf("host snapshot = %+v", snap.State)
	}
	if p.timer("grace:deadlines") != 0 {
		t.Fatal("grace entry survived the return")
	}
	// Full control, including rewinding (FR-7).
	host.send(cmd(protocol.CommandActionSeek, 2, ptr(int64(0))))
	var sought protocol.StateMessage
	host.expect(protocol.TypeState, &sought)
	if sought.State.PositionMs != 0 {
		t.Fatalf("seek after return: %+v", sought.State)
	}
}

// 002 §12 "grace expiry": 300s with no host → PARTY_ENDED HOST_TIMEOUT.
func TestGraceExpiry(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000), withField("peak_participants", 2))
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	guest, _ := n.connect(t, p.join("u_kabir", "d1"))
	_ = host.ws.CloseNow()
	guest.expectHostAbsent()

	clock.advance(299 * time.Second)
	n.sweepNow("grace")
	guest.quiet(100 * time.Millisecond)
	if p.state()["status"] == "ENDED" {
		t.Fatal("ended before the deadline")
	}

	clock.advance(2 * time.Second)
	n.sweepNow("grace")
	guest.expectEnded(protocol.EndReasonHostTimeout)
	if p.timer("grace:deadlines") != 0 {
		t.Fatal("grace entry left after the end")
	}
	eventually(t, "finalize", func() bool { return len(p.finalized(n)) == 1 })
	if f := p.finalized(n); f[0].reason != protocol.EndReasonHostTimeout || f[0].peak != 2 {
		t.Fatalf("finalize = %+v", f[0])
	}
	// Finalize emits party_ended, exactly once, with durationMs (003 §6a);
	// realtime only passes the reason through.
	if got := p.events(n, "party_ended"); len(got) != 0 {
		t.Fatalf("realtime emitted party_ended: %+v", got)
	}
}

// 002 §12 "grace race": the host returns 1ms before the deadline while the
// sweeper is running. The sweeper's re-check sees the return; the party lives.
func TestGraceRace(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000))
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	guest, _ := n.connect(t, p.join("u_kabir", "d1"))
	_ = host.ws.CloseNow()
	_, absent := guest.expectHostAbsent()

	clock.ms.Store(absent.GraceDeadline - 1)
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				n.sweepNow("grace")
			}
		}
	}()
	n.connect(t, p.ticket("u_asha", "d1"))
	guest.expectHostReturned()
	// The sweeper read the entry before the return removed it, and only
	// acts after the deadline: its re-check must still see the host back.
	p.rdb.ZAdd(context.Background(), "grace:deadlines", redisZ(float64(absent.GraceDeadline), p.pid))
	clock.ms.Store(absent.GraceDeadline + 1)
	time.Sleep(100 * time.Millisecond)
	close(stop)
	wg.Wait()
	n.sweepNow("grace")

	guest.quiet(100 * time.Millisecond)
	if s := p.state()["status"]; s != "PLAYING" && s != "READY" {
		t.Fatalf("status = %s, party should survive", s)
	}
	if p.timer("grace:deadlines") != 0 {
		t.Fatal("stale grace entry not removed")
	}
	if f := p.finalized(n); len(f) != 0 {
		t.Fatalf("finalized: %+v", f)
	}
}

// 002 §12 "double sweeper": two nodes sweep the same overdue party at once;
// it ends exactly once.
func TestDoubleSweeperEndsOnce(t *testing.T) {
	clock := newFakeTime()
	a, b := startNode(t, withFakeTime(clock)), startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000))
	host, _ := a.connect(t, p.join("u_asha", "d1"))
	guest, _ := b.connect(t, p.join("u_kabir", "d1"))
	_ = host.ws.CloseNow()
	guest.expectHostAbsent()
	clock.advance(301 * time.Second)

	// Both run the action directly, bypassing the lock that normally keeps
	// them apart: the script's re-check alone must make the end single.
	ctx := context.Background()
	var wg sync.WaitGroup
	for _, n := range []*testNode{a, b} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := n.sweepGrace(ctx, clock.now()); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()

	guest.expectEnded(protocol.EndReasonHostTimeout)
	guest.expectQuiet(300 * time.Millisecond)
	time.Sleep(100 * time.Millisecond)
	if got := len(p.finalized(a)) + len(p.finalized(b)); got != 1 {
		t.Fatalf("finalized %d times", got)
	}
}

// Flap cap (002 §7.3): more than 3 absences in 10 minutes → 60s grace.
func TestFlapCapShortensGrace(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000))
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	guest, _ := n.connect(t, p.join("u_kabir", "d1"))

	flap := func() int64 {
		t.Helper()
		_ = host.ws.CloseNow()
		_, absent := guest.expectHostAbsent()
		grace := absent.GraceDeadline - clock.now()
		clock.advance(30 * time.Second)
		host, _ = n.connect(t, p.ticket("u_asha", "d1"))
		guest.expectHostReturned()
		clock.advance(30 * time.Second)
		return grace
	}
	for i := 1; i <= 3; i++ {
		if g := flap(); g != 300_000 {
			t.Fatalf("absence %d: grace = %dms, want 300000", i, g)
		}
	}
	if g := flap(); g != 60_000 {
		t.Fatalf("4th absence in 10 min: grace = %dms, want 60000", g)
	}
	// Once the early episodes age out of the window, grace is back to 300s.
	clock.advance(10 * time.Minute)
	if g := flap(); g != 300_000 {
		t.Fatalf("after the window: grace = %dms, want 300000", g)
	}
}

// A host taken for gone by the liveness sweeper while its socket lives
// (say, Redis lost heartbeats) is restored by its next heartbeat, and the
// grace that started is cancelled.
func TestHostHeartbeatCancelsMistakenGrace(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock), func(c *Config) { c.HeartbeatTimeout = time.Hour })
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	guest, _ := n.connect(t, p.join("u_kabir", "d1"))

	ctx := context.Background()
	stale := clock.now() - 2*time.Hour.Milliseconds()
	p.rdb.HSet(ctx, "party:{"+p.pid+"}:heartbeats", "u_asha", stale)
	p.rdb.ZAdd(ctx, "heartbeats", redisZ(float64(stale), p.pid+":u_asha"))
	if _, err := n.sweepLiveness(ctx, clock.now()); err != nil {
		t.Fatal(err)
	}
	guest.expectHostAbsent()

	host.send(protocol.HeartbeatMessage{Type: protocol.TypeHeartbeat, State: protocol.HeartbeatStatePaused})
	if got := guest.expectPresence(protocol.PresenceEventUpdated); !got.IsHost || got.Presence != protocol.PresenceConnected {
		t.Fatalf("host after heartbeat: %+v", got)
	}
	guest.expectHostReturned()
	if p.timer("grace:deadlines") != 0 {
		t.Fatal("grace entry survived")
	}
}

// 002 §12 "content end" and AC-14: playing to the end → CONTENT_ENDED; the
// party stays open and chat still works. content:ends follows PLAY, PAUSE
// and SEEK (§3.4).
func TestContentEnd(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000))
	host, _ := n.connect(t, p.join(p.uid("asha"), "d1"))
	// Seeded with host u_asha; use the chat-safe id as host instead.
	p.rdb.HSet(context.Background(), "party:{"+p.pid+"}:state", "host_user_id", p.uid("asha"))
	guest, _ := n.connect(t, p.join(p.uid("kabir"), "d1"))

	play := func(seq int64) protocol.PartyState {
		t.Helper()
		host.send(cmd(protocol.CommandActionPlay, seq, nil))
		var st protocol.StateMessage
		guest.expect(protocol.TypeState, &st)
		host.expect(protocol.TypeState, nil)
		return st.State
	}
	st := play(1)
	if want := st.AnchorAt + st.DurationMs - st.PositionMs; p.timer("content:ends") != want {
		t.Fatalf("content:ends = %d, want %d", p.timer("content:ends"), want)
	}
	host.send(cmd(protocol.CommandActionPause, 2, nil))
	guest.expect(protocol.TypeState, nil)
	host.expect(protocol.TypeState, nil)
	if p.timer("content:ends") != 0 {
		t.Fatal("PAUSE left a content:ends entry")
	}
	st = play(3)
	host.send(cmd(protocol.CommandActionSeek, 4, ptr(int64(590_000))))
	var sought protocol.StateMessage
	guest.expect(protocol.TypeState, &sought)
	host.expect(protocol.TypeState, nil)
	if want := sought.State.AnchorAt + 10_000; p.timer("content:ends") != want {
		t.Fatalf("after SEEK: content:ends = %d, want %d", p.timer("content:ends"), want)
	}

	// An early entry (e.g. the estimate written before PLAY) is re-scored,
	// not acted on.
	p.rdb.ZAdd(context.Background(), "content:ends", redisZ(1, p.pid))
	n.sweepNow("content")
	guest.quiet(100 * time.Millisecond)
	if p.state()["status"] != "PLAYING" || p.timer("content:ends") != sought.State.AnchorAt+10_000 {
		t.Fatalf("early entry: status %s, content:ends %d", p.state()["status"], p.timer("content:ends"))
	}

	// Past the end: CONTENT_ENDED, and the idle clock starts.
	clock.ms.Store(sought.State.AnchorAt + 11_000)
	n.sweepNow("content")
	var ended protocol.StateMessage
	guest.expect(protocol.TypeState, &ended)
	host.expect(protocol.TypeState, nil)
	if ended.State.Status != protocol.PartyStatusContentEnded || ended.State.PositionMs != 600_000 {
		t.Fatalf("content end: %+v", ended.State)
	}
	if p.timer("content:ends") != 0 || p.timer("idle:deadlines") != clock.now()+15*60_000 {
		t.Fatalf("content:ends %d, idle %d", p.timer("content:ends"), p.timer("idle:deadlines"))
	}
	// 004 §3: content_ended, from the content sweeper.
	if got := p.events(n, "content_ended"); len(got) != 1 || got[0].Topic != events.TopicLifecycle || got[0].Props["contentId"] != "bbb" {
		t.Fatalf("content_ended events = %+v", got)
	}

	// AC-14: still open, chat live.
	guest.send(chat("c1", "that ending!"))
	if m := host.nextChat(); m.Text != "that ending!" {
		t.Fatalf("chat = %+v", m)
	}
	if p.state()["status"] != "CONTENT_ENDED" {
		t.Fatal("party left CONTENT_ENDED")
	}
}

// Idle (002 §8): 15 min in CONTENT_ENDED with no activity → IDLE; a chat
// message is activity.
func TestIdleAfterContentEnded(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000),
		withStatus(protocol.PartyStatusContentEnded), withField("position_ms", 600_000))
	p.rdb.HSet(context.Background(), "party:{"+p.pid+"}:state", "host_user_id", p.uid("asha"), "anchor_at", clock.now())
	host, _ := n.connect(t, p.join(p.uid("asha"), "d1"))
	start := clock.now()
	p.rdb.ZAdd(context.Background(), "idle:deadlines", redisZ(float64(start+15*60_000), p.pid))

	clock.advance(14 * time.Minute)
	host.send(chat("c1", "anyone want another?"))
	host.nextChat()
	chatAt := clock.now()

	clock.advance(time.Minute + time.Second)
	n.sweepNow("idle")
	host.quiet(100 * time.Millisecond)
	if p.state()["status"] != "CONTENT_ENDED" || p.timer("idle:deadlines") != chatAt+15*60_000 {
		t.Fatalf("status %s, idle %d, want rescheduled to %d", p.state()["status"], p.timer("idle:deadlines"), chatAt+15*60_000)
	}

	clock.ms.Store(chatAt + 15*60_000)
	n.sweepNow("idle")
	host.expectEnded(protocol.EndReasonIdle)
	eventually(t, "finalize", func() bool { return len(p.finalized(n)) == 1 })
}

// Idle (002 §8): a party nobody ever entered → ABANDONED. A member still
// JOINING (seat claimed, never connected) is not in the room.
func TestIdleEmptyPartyIsAbandoned(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha")
	p.join("u_asha", "d1") // never connects
	p.rdb.ZAdd(context.Background(), "idle:deadlines", redisZ(float64(clock.now()), p.pid))

	// A party with someone in it is left alone, and drops out of the set.
	busy := seedParty(t, newRedis(t), "u_ravi")
	n.connect(t, busy.join("u_ravi", "d1"))
	p.rdb.ZAdd(context.Background(), "idle:deadlines", redisZ(float64(clock.now()), busy.pid))

	n.sweepNow("idle")
	if p.state()["status"] != "ENDED" || p.state()["end_reason"] != "ABANDONED" {
		t.Fatalf("empty party: %v", p.state())
	}
	if busy.state()["status"] != "LOBBY" || busy.timer("idle:deadlines") != 0 {
		t.Fatalf("busy party: %v, idle %d", busy.state(), busy.timer("idle:deadlines"))
	}
	eventually(t, "finalize", func() bool { return len(p.finalized(n)) == 1 })
	if f := p.finalized(n); f[0].reason != protocol.EndReasonAbandoned {
		t.Fatalf("finalize = %+v", f[0])
	}
}

// 002 §9 step 2: sockets stay open after PARTY_ENDED, then close 1000; the
// closes start no grace or seat hold.
func TestEndedSocketsCloseAfterLinger(t *testing.T) {
	n := startNode(t, func(c *Config) { c.EndedLinger = 300 * time.Millisecond })
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000))
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	guest, _ := n.connect(t, p.join("u_kabir", "d1"))

	host.send(protocol.EndPartyMessage{Type: protocol.TypeEndParty})
	guest.expectEnded(protocol.EndReasonHostEnded)
	host.expectEnded(protocol.EndReasonHostEnded)
	// Still open inside the linger: a PING is answered.
	guest.send(protocol.PingMessage{Type: protocol.TypePing, T1: 1})
	guest.expect(protocol.TypePong, nil)
	guest.expectClosed(websocket.StatusNormalClosure)
	host.expectClosed(websocket.StatusNormalClosure)

	time.Sleep(100 * time.Millisecond)
	if p.timer("grace:deadlines") != 0 || p.seatTimer("u_kabir") != 0 {
		t.Fatal("closing an ended party started a timer")
	}
	if p.state()["host_absent_since"] != "" {
		t.Fatalf("host absence on an ended party: %v", p.state())
	}
}

// Idle (002 §8): a room that emptied after people came is IDLE, not
// ABANDONED: someone joined, then left.
func TestIdleEmptiedPartyIsIdle(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha")
	guest, _ := n.connect(t, p.join("u_kabir", "d1"))
	guest.send(protocol.LeaveMessage{Type: protocol.TypeLeave})
	eventually(t, "seat released", func() bool { return p.member("u_kabir") == "" })
	p.rdb.ZAdd(context.Background(), "idle:deadlines", redisZ(float64(clock.now()), p.pid))

	n.sweepNow("idle")
	if p.state()["status"] != "ENDED" || p.state()["end_reason"] != "IDLE" {
		t.Fatalf("emptied party: %v", p.state())
	}
	eventually(t, "finalize", func() bool { return len(p.finalized(n)) == 1 })
	if f := p.finalized(n); f[0].reason != protocol.EndReasonIdle {
		t.Fatalf("finalize = %+v", f[0])
	}
}

// ttl is the remaining expiry of party:{pid}:<suffix>.
func (p *party) ttl(suffix string) time.Duration {
	p.t.Helper()
	d, err := p.rdb.TTL(context.Background(), "party:{"+p.pid+"}:"+suffix).Result()
	if err != nil {
		p.t.Fatal(err)
	}
	return d
}

// roundTrip waits until the socket has handled everything sent before it:
// one socket's messages are handled in order.
func (c *client) roundTrip() {
	c.t.Helper()
	c.send(protocol.PingMessage{Type: protocol.TypePing, T1: 1})
	for {
		typ, data, err := c.read(5 * time.Second)
		if err != nil {
			c.t.Fatalf("waiting for PONG: %v", err)
		}
		if typ == protocol.TypePong {
			return
		}
		_ = data
	}
}

// Plan 012, 002 §7.1: a heartbeat after the end writes nothing, so the
// heartbeats key keeps the 1h expiry set at the end.
func TestHeartbeatAfterEndKeepsExpiry(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000))
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	guest, _ := n.connect(t, p.join("u_kabir", "d1"))
	host.send(protocol.EndPartyMessage{Type: protocol.TypeEndParty})
	host.expectEnded(protocol.EndReasonHostEnded)
	guest.expectEnded(protocol.EndReasonHostEnded)
	ctx := context.Background()
	beat, _ := p.rdb.HGet(ctx, "party:{"+p.pid+"}:heartbeats", "u_kabir").Result()

	time.Sleep(5 * time.Millisecond)
	guest.send(protocol.HeartbeatMessage{Type: protocol.TypeHeartbeat, State: protocol.HeartbeatStatePaused})
	guest.roundTrip()

	if d := p.ttl("heartbeats"); d <= 0 || d > store.EndedTTL {
		t.Fatalf("heartbeats TTL = %v, want within %v", d, store.EndedTTL)
	}
	if now, _ := p.rdb.HGet(ctx, "party:{"+p.pid+"}:heartbeats", "u_kabir").Result(); now != beat {
		t.Fatalf("heartbeat written after the end: %s → %s", beat, now)
	}
}

// Plan 012, 002 §9 step 5: after the end, no chat, reaction, heartbeat or
// late connect extends any party key past the 1h expiry end_party.lua set.
func TestEndedPartyKeysExpireWithinAnHour(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000))
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	guestId := "u" + p.pid + "_kabir" // chat limits are per user across parties
	guest, _ := n.connect(t, p.join(guestId, "d1"))
	n.connect(t, p.join("u_meera", "d1"))
	late := p.join("u_dev", "d1") // ticket issued before the end

	// Make every party key exist: watched (a PLAYING heartbeat), chat, kicked.
	host.send(cmd(protocol.CommandActionPlay, 1, nil))
	eventually(t, "playing", func() bool { return p.state()["status"] == "PLAYING" })
	time.Sleep(20 * time.Millisecond)
	guest.send(protocol.HeartbeatMessage{Type: protocol.TypeHeartbeat, State: protocol.HeartbeatStatePlaying})
	guest.send(chat("before", "hello"))
	host.send(protocol.KickMessage{Type: protocol.TypeKick, UserId: "u_meera"})
	ctx := context.Background()
	eventually(t, "keys", func() bool {
		w, _ := p.rdb.HGet(ctx, "party:{"+p.pid+"}:watched", guestId).Int64()
		c, _ := p.rdb.LLen(ctx, "party:{"+p.pid+"}:chat").Result()
		k, _ := p.rdb.SCard(ctx, "party:{"+p.pid+"}:kicked").Result()
		return w > 0 && c == 1 && k == 1
	})

	host.send(protocol.EndPartyMessage{Type: protocol.TypeEndParty})
	eventually(t, "ended", func() bool { return p.state()["status"] == "ENDED" })

	guest.send(chat("late", "still here?"))
	guest.send(protocol.ReactionMessage{Type: protocol.TypeReaction, Reaction: protocol.ReactionHeart})
	guest.send(protocol.HeartbeatMessage{Type: protocol.TypeHeartbeat, State: protocol.HeartbeatStatePaused})
	guest.roundTrip()
	lateConn := n.dial(t, late)
	_, _, _ = lateConn.read(2 * time.Second) // closed, or (before the fix) SNAPSHOT
	time.Sleep(100 * time.Millisecond)

	for _, k := range []string{"state", "members", "profiles", "watched", "heartbeats", "chat", "kicked"} {
		if d := p.ttl(k); d <= 0 || d > store.EndedTTL {
			t.Errorf("%s TTL = %v, want within %v", k, d, store.EndedTTL)
		}
	}
}
