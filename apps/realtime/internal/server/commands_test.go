package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/partysvc"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/store"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

func cmd(action protocol.CommandAction, seq int64, pos *int64) protocol.CmdMessage {
	return protocol.CmdMessage{Type: protocol.TypeCmd, Action: action, ClientSeq: seq, PositionMs: pos}
}

// Spec 002 §12 "non-host CMD": rejected with NOT_HOST, state unchanged (AC-6).
func TestNonHostCommandIsRejected(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600000))
	guest, _ := n.connect(t, p.join("u_kabir", "d1"))
	before := p.state()

	for _, m := range []any{
		cmd(protocol.CommandActionPlay, 41, nil),
		protocol.SelectContentMessage{Type: protocol.TypeSelectContent, ContentId: "sintel"},
		protocol.EndPartyMessage{Type: protocol.TypeEndParty},
	} {
		guest.send(m)
		var e protocol.ErrorMessage
		guest.expect(protocol.TypeError, &e)
		if e.Code != protocol.ErrorNotHost {
			t.Fatalf("%T → %+v", m, e)
		}
	}
	guest.expectQuiet(200 * time.Millisecond) // nothing was broadcast

	after := p.state()
	if after["seq"] != before["seq"] || after["status"] != before["status"] {
		t.Fatalf("state changed: %v → %v", before, after)
	}
	if validated, _ := n.party.calls(); len(validated) != 0 {
		t.Fatalf("party service called for a non-host: %v", validated)
	}
}

func TestNonHostErrorCarriesClientSeqAsRef(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600000))
	guest, _ := n.connect(t, p.join("u_kabir", "d1"))
	guest.send(cmd(protocol.CommandActionPause, 99, nil))
	var e protocol.ErrorMessage
	guest.expect(protocol.TypeError, &e)
	if e.Ref == nil || *e.Ref != "99" {
		t.Fatalf("ref = %v, want 99", e.Ref)
	}
}

// Spec 002 §12 "command fan-out across nodes": command on A reaches a client on B.
func TestCommandFansOutAcrossNodes(t *testing.T) {
	a, b := startNode(t), startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600000))
	host, _ := a.connect(t, p.join("u_asha", "d1"))
	guest, _ := b.connect(t, p.join("u_kabir", "d1"))

	host.send(cmd(protocol.CommandActionPlay, 1, nil))
	for _, c := range []*client{guest, host} {
		var m protocol.StateMessage
		c.expect(protocol.TypeState, &m)
		if m.State.Status != protocol.PartyStatusPlaying || m.State.Seq != 1 || m.State.AnchorAt == 0 {
			t.Fatalf("state = %+v", m.State)
		}
		// Every STATE carries the title, not only SNAPSHOT (002 §1.3).
		if m.Content == nil || m.Content.Title != "Title bbb" {
			t.Fatalf("content = %+v", m.Content)
		}
	}
}

// Spec 002 §12 "seq monotonic": 50 concurrent commands → every seq exactly once.
func TestSeqIsMonotonicUnderConcurrentCommands(t *testing.T) {
	rdb := newRedis(t)
	s := store.New(rdb)
	p := seedParty(t, rdb, "u_asha", withContent("bbb", 600000))

	seqs := make(chan int64, 50)
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			action := protocol.CommandActionPlay
			if i%2 == 1 {
				action = protocol.CommandActionPause
			}
			st, err := applyState(s, context.Background(), p.pid, "u_asha", action, nil)
			if err != nil {
				t.Error(err)
				return
			}
			seqs <- st.Seq
		}(i)
	}
	wg.Wait()
	close(seqs)
	seen := map[int64]bool{}
	for q := range seqs {
		if seen[q] {
			t.Fatalf("seq %d returned twice", q)
		}
		seen[q] = true
	}
	for q := int64(1); q <= 50; q++ {
		if !seen[q] {
			t.Fatalf("seq %d missing", q)
		}
	}
}

// One host socket processes its commands in order, so every client sees seq strictly increasing.
func TestClientsSeeStrictlyIncreasingSeq(t *testing.T) {
	a, b := startNode(t, func(c *Config) { c.CommandsPerSecond = 1000 }), startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600000))
	host, _ := a.connect(t, p.join("u_asha", "d1"))
	guest, _ := b.connect(t, p.join("u_kabir", "d1"))

	for i := int64(1); i <= 50; i++ {
		action := protocol.CommandActionPlay
		if i%2 == 0 {
			action = protocol.CommandActionPause
		}
		host.send(cmd(action, i, nil))
	}
	for want := int64(1); want <= 50; want++ {
		var m protocol.StateMessage
		guest.expect(protocol.TypeState, &m)
		if m.State.Seq != want {
			t.Fatalf("seq = %d, want %d", m.State.Seq, want)
		}
	}
}

// 002 §3.2: host commands 5/s.
func TestHostCommandsAreRateLimited(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600000))
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	for i := int64(1); i <= 6; i++ {
		host.send(cmd(protocol.CommandActionPause, i, nil))
	}
	states, limited := 0, 0
	for i := 0; i < 6; i++ {
		typ, data, err := host.read(5 * time.Second)
		if err != nil {
			t.Fatal(err)
		}
		switch typ {
		case protocol.TypeState:
			states++
		case protocol.TypeError:
			var e protocol.ErrorMessage
			_ = json.Unmarshal(data, &e)
			if e.Code != protocol.ErrorRateLimited || *e.Ref != "6" {
				t.Fatalf("error = %+v", e)
			}
			limited++
		}
	}
	if states != 5 || limited != 1 {
		t.Fatalf("states=%d limited=%d, want 5 and 1", states, limited)
	}
}

// apply_cmd.lua semantics (002 §3.3).
func TestApplyCommandSemantics(t *testing.T) {
	ctx := context.Background()
	rdb := newRedis(t)
	s := store.New(rdb)
	now := func() int64 { ms, _ := s.Now(ctx); return ms }

	t.Run("PLAY anchors at Redis TIME; PAUSE derives the position", func(t *testing.T) {
		p := seedParty(t, rdb, "h", withContent("c", 600000), withField("position_ms", 1000))
		before := now()
		st, err := applyState(s, ctx, p.pid, "h", protocol.CommandActionPlay, nil)
		if err != nil || st.Status != protocol.PartyStatusPlaying || st.PositionMs != 1000 || st.AnchorAt < before {
			t.Fatalf("play: %+v %v", st, err)
		}
		time.Sleep(300 * time.Millisecond)
		st, _ = applyState(s, ctx, p.pid, "h", protocol.CommandActionPause, nil)
		if st.Status != protocol.PartyStatusPaused || st.PositionMs < 1290 || st.PositionMs > 1500 {
			t.Fatalf("pause: %+v", st)
		}
	})
	t.Run("SEEK clamps to [0, duration] and keeps status", func(t *testing.T) {
		p := seedParty(t, rdb, "h", withContent("c", 600000), withStatus(protocol.PartyStatusPaused))
		st, _ := applyState(s, ctx, p.pid, "h", protocol.CommandActionSeek, ptr[int64](900000))
		if st.PositionMs != 600000 || st.Status != protocol.PartyStatusPaused {
			t.Fatalf("seek past end: %+v", st)
		}
		st, _ = applyState(s, ctx, p.pid, "h", protocol.CommandActionSeek, ptr[int64](-5))
		if st.PositionMs != 0 {
			t.Fatalf("seek before start: %+v", st)
		}
	})
	t.Run("PLAYING position never derives past the duration", func(t *testing.T) {
		p := seedParty(t, rdb, "h", withContent("c", 1000), withStatus(protocol.PartyStatusPlaying),
			withField("position_ms", 900), withField("anchor_at", now()-5000))
		st, _ := applyState(s, ctx, p.pid, "h", protocol.CommandActionPause, nil)
		if st.PositionMs != 1000 {
			t.Fatalf("pause: %+v", st)
		}
	})
	t.Run("SEEK from CONTENT_ENDED pauses; PLAY there is invalid", func(t *testing.T) {
		p := seedParty(t, rdb, "h", withContent("c", 600000), withStatus(protocol.PartyStatusContentEnded))
		if _, err := applyState(s, ctx, p.pid, "h", protocol.CommandActionPlay, nil); !isRejection(err, protocol.ErrorInvalidState) {
			t.Fatalf("play: %v", err)
		}
		st, _ := applyState(s, ctx, p.pid, "h", protocol.CommandActionSeek, ptr[int64](5000))
		if st.Status != protocol.PartyStatusPaused || st.PositionMs != 5000 {
			t.Fatalf("seek: %+v", st)
		}
	})
	t.Run("LOBBY is invalid, ENDED is PARTY_ENDED, missing party is PARTY_ENDED", func(t *testing.T) {
		lobby := seedParty(t, rdb, "h")
		if _, err := applyState(s, ctx, lobby.pid, "h", protocol.CommandActionPlay, nil); !isRejection(err, protocol.ErrorInvalidState) {
			t.Fatalf("lobby: %v", err)
		}
		ended := seedParty(t, rdb, "h", withStatus(protocol.PartyStatusEnded))
		if _, err := applyState(s, ctx, ended.pid, "h", protocol.CommandActionPlay, nil); !isRejection(err, protocol.ErrorPartyEnded) {
			t.Fatalf("ended: %v", err)
		}
		if _, err := applyState(s, ctx, "404", "h", protocol.CommandActionPlay, nil); !isRejection(err, protocol.ErrorPartyEnded) {
			t.Fatalf("missing: %v", err)
		}
	})
}

func isRejection(err error, code protocol.ErrorCode) bool {
	r, ok := err.(*store.Rejection)
	return ok && r.Code == code
}

func TestSeekWithoutPositionIsInvalid(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600000))
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	host.send(cmd(protocol.CommandActionSeek, 3, nil))
	var e protocol.ErrorMessage
	host.expect(protocol.TypeError, &e)
	if e.Code != protocol.ErrorInvalidCommand {
		t.Fatalf("error = %+v", e)
	}
}

// 002 §3.5.
func TestSelectContent(t *testing.T) {
	n := startNode(t)
	rdb := newRedis(t)
	p := seedParty(t, rdb, "u_asha")
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	guest, _ := n.connect(t, p.join("u_kabir", "d1"))
	rdb.HSet(context.Background(), "party:{"+p.pid+"}:profiles", "u_kabir", `{"displayName":"U_kabir","muted":true,"ready":true}`)

	n.party.validate = partysvc.Validation{Ok: true, Content: &protocol.Content{
		Id: "sintel", Title: "Sintel", DurationMs: 887983, PosterUrl: "https://example.test/sintel.jpg"}}
	host.send(protocol.SelectContentMessage{Type: protocol.TypeSelectContent, ContentId: "sintel"})

	var m protocol.StateMessage
	guest.expect(protocol.TypeState, &m)
	if m.State.Status != protocol.PartyStatusReady || *m.State.ContentId != "sintel" ||
		m.State.DurationMs != 887983 || m.State.PositionMs != 0 || m.State.Seq != 1 {
		t.Fatalf("state = %+v", m.State)
	}
	// A participant already in the room learns the new title from STATE itself.
	if m.Content == nil || *m.Content != (protocol.Content{Id: "sintel", Title: "Sintel", DurationMs: 887983, PosterUrl: "https://example.test/sintel.jpg"}) {
		t.Fatalf("content = %+v", m.Content)
	}
	// One PRESENCE UPDATED per member, each with ready reset and muted kept.
	got := map[string]protocol.Participant{}
	for i := 0; i < 2; i++ {
		var pm protocol.PresenceMessage
		guest.expect(protocol.TypePresence, &pm)
		if pm.Event != protocol.PresenceEventUpdated || pm.Participant.Ready {
			t.Fatalf("presence = %+v", pm)
		}
		got[pm.Participant.UserId] = pm.Participant
	}
	if !got["u_kabir"].Muted || !got["u_asha"].IsHost {
		t.Fatalf("participants = %+v", got)
	}
	if validated, _ := n.party.calls(); len(validated) != 1 || validated[0] != p.pid+"/sintel/u_asha" {
		t.Fatalf("validate calls = %v", validated)
	}
	// Metadata only in shared state; a later snapshot carries it.
	if raw := p.state()["content"]; strings.Contains(raw, "playback") {
		t.Fatalf("state content has a playback URL: %s", raw)
	}
	_, snap := n.connect(t, p.join("u_ravi", "d1"))
	if snap.Content == nil || snap.Content.Title != "Sintel" {
		t.Fatalf("snapshot content = %+v", snap.Content)
	}
}

func TestSelectContentRejections(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600000), withStatus(protocol.PartyStatusPlaying))
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	sel := protocol.SelectContentMessage{Type: protocol.TypeSelectContent, ContentId: "sintel"}

	expectErr := func(code protocol.ErrorCode) protocol.ErrorMessage {
		t.Helper()
		var e protocol.ErrorMessage
		host.expect(protocol.TypeError, &e)
		if e.Code != code {
			t.Fatalf("error = %+v, want %s", e, code)
		}
		return e
	}

	host.send(sel) // PLAYING: pause or finish first
	expectErr(protocol.ErrorInvalidState)

	p.rdb.HSet(context.Background(), "party:{"+p.pid+"}:state", "status", "CONTENT_ENDED")
	n.party.validate = partysvc.Validation{Ok: false, Reason: "CONTENT_NOT_PARTY_ENABLED"}
	host.send(sel)
	if e := expectErr(protocol.ErrorInvalidCommand); e.Message != "That title can't be watched in a party." {
		t.Fatalf("message = %q", e.Message)
	}

	// Unknown reasons never leak: a generic sentence instead (002 §1.4).
	n.party.validate = partysvc.Validation{Ok: false, Reason: "java.lang.IllegalStateException: boom"}
	host.send(sel)
	if e := expectErr(protocol.ErrorInvalidCommand); e.Message != "That title can't be played right now." {
		t.Fatalf("message = %q", e.Message)
	}
	if p.state()["content_id"] != "bbb" {
		t.Fatal("rejected title was applied")
	}
}

// 002 §3.6 minimal END_PARTY: ENDED, published, finalize called (frees the host limit).
func TestEndParty(t *testing.T) {
	a, b := startNode(t), startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600000), withField("peak_participants", 4), withField("seq", 3))
	host, _ := a.connect(t, p.join("u_asha", "d1"))
	guest, _ := b.connect(t, p.join("u_kabir", "d1"))
	ctx := context.Background()
	p.rdb.ZAdd(ctx, "content:ends", redisZ(1, p.pid))

	host.send(protocol.EndPartyMessage{Type: protocol.TypeEndParty})
	var st protocol.StateMessage
	guest.expect(protocol.TypeState, &st)
	if st.State.Status != protocol.PartyStatusEnded || st.State.Seq != 4 {
		t.Fatalf("state = %+v", st.State)
	}
	var ended protocol.PartyEndedMessage
	guest.expect(protocol.TypePartyEnded, &ended)
	if ended.Reason != protocol.EndReasonHostEnded {
		t.Fatalf("ended = %+v", ended)
	}

	eventually(t, "finalize", func() bool { _, f := a.party.calls(); return len(f) == 1 })
	_, f := a.party.calls()
	if f[0].pid != p.pid || f[0].reason != protocol.EndReasonHostEnded || f[0].peak != 4 || len(f[0].watched) != 0 {
		t.Fatalf("finalize = %+v", f[0])
	}
	if ttl := p.rdb.TTL(ctx, "party:{"+p.pid+"}:state").Val(); ttl > time.Hour || ttl <= 0 {
		t.Fatalf("state TTL = %v, want ≤ 1h", ttl)
	}
	if p.rdb.ZScore(ctx, "content:ends", p.pid).Err() == nil {
		t.Fatal("still in content:ends")
	}

	host.send(cmd(protocol.CommandActionPlay, 9, nil))
	var e protocol.ErrorMessage
	host.expect(protocol.TypeState, nil)
	host.expect(protocol.TypePartyEnded, nil)
	host.expect(protocol.TypeError, &e)
	if e.Code != protocol.ErrorPartyEnded {
		t.Fatalf("after end: %+v", e)
	}
}

// Spec 002 §12 "node restart": clients reconnect elsewhere; state intact (AC-15).
func TestNodeRestartLosesNoState(t *testing.T) {
	a, b := startNode(t), startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600000))
	host, _ := a.connect(t, p.join("u_asha", "d1"))
	host.send(cmd(protocol.CommandActionPlay, 1, nil))
	var played protocol.StateMessage
	host.expect(protocol.TypeState, &played)

	a.stop()
	if _, _, err := host.read(5 * time.Second); err == nil || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("socket survived its node: %v", err)
	}

	// The client re-runs join (new ticket) and lands on B. Playback is
	// untouched; the host's drop and return each bumped seq (002 §7.3).
	_, snap := b.connect(t, p.ticket("u_asha", "d1"))
	want := played.State
	want.Seq += 2
	want.PositionAtHostDisconnect = snap.State.PositionAtHostDisconnect
	if !reflect.DeepEqual(snap.State, want) || snap.State.PositionAtHostDisconnect == nil {
		t.Fatalf("state after restart = %+v, want %+v", snap.State, want)
	}
}

// 002 §4 rebroadcast: one node wins the SET NX PX election per interval.
func TestRebroadcastIsElectedAcrossNodes(t *testing.T) {
	a, b := startNode(t), startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600000), withField("seq", 5))
	onA, _ := a.connect(t, p.join("u_asha", "d1"))
	b.connect(t, p.join("u_kabir", "d1"))

	a.rebroadcast(context.Background())
	b.rebroadcast(context.Background())
	var m protocol.StateMessage
	onA.expect(protocol.TypeState, &m)
	if m.State.Seq != 5 || m.Content == nil {
		t.Fatalf("rebroadcast state = %+v", m.State)
	}
	onA.expectQuiet(300 * time.Millisecond)
}

// The ticker runs on its own when the interval is short.
func TestRebroadcastTicks(t *testing.T) {
	n := startNode(t, func(c *Config) { c.RebroadcastInterval = 100 * time.Millisecond })
	p := seedParty(t, newRedis(t), "u_asha")
	c, _ := n.connect(t, p.join("u_kabir", "d1"))
	for i := 0; i < 2; i++ {
		_, data, err := c.read(5 * time.Second)
		if err != nil {
			t.Fatal(err)
		}
		// In the lobby, content is present and null.
		if !strings.Contains(string(data), `"content":null`) {
			t.Fatalf("lobby STATE = %s", data)
		}
	}
}

// Spec 002 §12 "slow consumer": blocked socket → closed 4408, others unaffected.
func TestSlowConsumerIsClosedAndOthersAreUnaffected(t *testing.T) {
	n := startNode(t, func(c *Config) { c.SendQueue = 16 })
	p := seedParty(t, newRedis(t), "u_asha")
	slow, _ := n.connect(t, p.join("u_slow", "d1"))
	fast, _ := n.connect(t, p.join("u_fast", "d1"))

	const total = 600
	received := make(chan int, 1)
	go func() {
		count := 0
		for count < total {
			typ, _, err := fast.read(20 * time.Second)
			if err != nil {
				break
			}
			if typ == "BULK" {
				count++
			}
		}
		received <- count
	}()

	// Large frames fill the slow socket's TCP buffers, then its queue.
	pad := strings.Repeat("x", 32<<10)
	for i := 0; i < total; i++ {
		env := fmt.Sprintf(`{"message":{"type":"BULK","i":%d,"pad":%q}}`, i, pad)
		if err := p.rdb.Publish(context.Background(), "party:{"+p.pid+"}", env).Err(); err != nil {
			t.Fatal(err)
		}
	}

	if got := <-received; got != total {
		t.Fatalf("fast client received %d of %d", got, total)
	}
	eventually(t, "overflow", func() bool { return testCounter(n.metrics.overflows) == 1 })

	// The slow client's socket is gone. A blocked peer may not get the close
	// frame through its full buffers, but if it does, the code is 4408.
	for {
		_, _, err := slow.read(10 * time.Second)
		if err == nil {
			continue
		}
		if code := websocket.CloseStatus(err); code != -1 && code != closeSlowConsumer {
			t.Fatalf("close status = %d, want 4408", code)
		}
		break
	}
}

// Every validate reason (003 §11) maps to a fixed user-facing message (002 §3.5).
func TestContentRejectionMessages(t *testing.T) {
	want := map[string]string{
		"SUBSCRIPTION_REQUIRED":     "A subscription is needed to choose a title.",
		"CONTENT_NOT_FOUND":         "That title isn't available.",
		"CONTENT_NOT_VOD":           "Live titles can't be watched in a party.",
		"CONTENT_NOT_PARTY_ENABLED": "That title can't be watched in a party.",
		"REGION_RESTRICTED":         "That title isn't available in your region.",
		"AGE_RESTRICTED":            "That title is age-restricted.",
		"":                          "That title can't be played right now.",
	}
	for reason, msg := range want {
		if got := contentRejection(reason); got != msg {
			t.Errorf("%q → %q, want %q", reason, got, msg)
		}
	}
}

// applyState runs ApplyCmd and keeps the state, for tests of the script's semantics.
func applyState(s *store.Store, ctx context.Context, pid, userId string, action protocol.CommandAction, seek *int64) (protocol.PartyState, error) {
	live, _, err := s.ApplyCmd(ctx, pid, userId, action, seek, time.Now().UnixMilli())
	return live.State, err
}
