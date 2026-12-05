package server

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/events"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/partysvc"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// Plan 009: realtime's analytics events (004 §3, 002 §3.3, §3.5, §6, §7.1).

// sync orders the test after everything c sent before it: messages on one
// socket are handled in order, and PING is always answered.
func (c *client) sync() {
	c.t.Helper()
	c.send(protocol.PingMessage{Type: protocol.TypePing, T1: 1})
	for {
		typ, _, err := c.read(3 * time.Second)
		if err != nil {
			c.t.Fatalf("waiting for PONG: %v", err)
		}
		if typ == protocol.TypePong {
			return
		}
	}
}

func TestPlaybackCommandEvent(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000),
		withStatus(protocol.PartyStatusPaused), withField("position_ms", 1000))
	host, _ := n.connect(t, p.join("u_asha", "d1"))

	host.send(cmd(protocol.CommandActionSeek, 1, ptr(int64(5000))))
	host.expect(protocol.TypeState, nil)
	host.send(cmd(protocol.CommandActionPlay, 2, nil))
	host.expect(protocol.TypeState, nil)

	got := p.events(n, "playback_command")
	if len(got) != 2 {
		t.Fatalf("playback_command events = %+v", got)
	}
	want := []map[string]any{
		{"action": "SEEK", "fromMs": int64(1000), "toMs": int64(5000)},
		{"action": "PLAY", "fromMs": int64(5000), "toMs": int64(5000)},
	}
	for i, e := range got {
		if e.Topic != events.TopicPlayback || e.UserId != "u_asha" {
			t.Fatalf("event %d = %+v", i, e)
		}
		for k, v := range want[i] {
			if e.Props[k] != v {
				t.Fatalf("event %d %s = %v (%T), want %v", i, k, e.Props[k], e.Props[k], v)
			}
		}
	}
}

func TestContentSelectedEvent(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	n.party.validate = partysvc.Validation{Ok: true, Content: &protocol.Content{
		Id: "sintel", Title: "Sintel", DurationMs: 887983, PosterUrl: "https://example.test/sintel.jpg"}}

	host.send(protocol.SelectContentMessage{Type: protocol.TypeSelectContent, ContentId: "sintel"})
	host.expect(protocol.TypeState, nil)

	got := p.events(n, "content_selected")
	if len(got) != 1 || got[0].Topic != events.TopicLifecycle || got[0].Props["contentId"] != "sintel" {
		t.Fatalf("content_selected events = %+v", got)
	}
}

// One reactions event per published window, with no user (002 §6).
func TestReactionsEvent(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), p0host)
	host, _ := n.connect(t, p.join(p0host, "d"))
	guest, _ := n.connect(t, p.join(p.uid("guest"), "d"))

	guest.send(protocol.ReactionMessage{Type: protocol.TypeReaction, Reaction: protocol.ReactionIds[0]})
	guest.send(protocol.ReactionMessage{Type: protocol.TypeReaction, Reaction: protocol.ReactionIds[0]})
	host.expect(protocol.TypeReactions, nil)

	eventually(t, "reactions event", func() bool { return len(p.events(n, "reactions")) == 1 })
	e := p.events(n, "reactions")[0]
	counts, _ := e.Props["counts"].(map[protocol.ReactionId]int64)
	if e.Topic != events.TopicInteraction || e.UserId != "" || counts[protocol.ReactionIds[0]] != 2 {
		t.Fatalf("reactions event = %+v", e)
	}
}

// Every 10th PLAYING heartbeat while the party is PLAYING samples drift:
// reported position minus derived position at server time (002 §7.1).
func TestDriftSample(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000),
		withStatus(protocol.PartyStatusPlaying), withField("position_ms", 1000), withField("anchor_at", clock.now()-2000))
	kabir, _ := n.connect(t, p.join("u_kabir", "d1"))
	beat := func(state protocol.HeartbeatState, pos int64) {
		kabir.send(protocol.HeartbeatMessage{Type: protocol.TypeHeartbeat, PositionMs: pos, State: state, BufferAheadMs: 3000})
	}

	for range 9 {
		beat(protocol.HeartbeatStatePlaying, 3200)
	}
	beat(protocol.HeartbeatStatePaused, 3200) // not counted
	kabir.sync()
	if got := p.events(n, "drift_sample"); len(got) != 0 {
		t.Fatalf("sampled before the 10th PLAYING heartbeat: %+v", got)
	}
	beat(protocol.HeartbeatStatePlaying, 3200) // derived 1000 + 2000 = 3000
	kabir.sync()
	got := p.events(n, "drift_sample")
	if len(got) != 1 || got[0].Topic != events.TopicPlayback || got[0].UserId != "u_kabir" || got[0].Props["driftMs"] != int64(200) {
		t.Fatalf("drift_sample events = %+v", got)
	}

	// The party paused: the 20th PLAYING heartbeat samples nothing.
	p.rdb.HSet(context.Background(), "party:{"+p.pid+"}:state", "status", "PAUSED")
	for range 10 {
		beat(protocol.HeartbeatStatePlaying, 3200)
	}
	kabir.sync()
	if got := p.events(n, "drift_sample"); len(got) != 1 {
		t.Fatalf("sampled while the party was paused: %+v", got)
	}
}

// One buffering event per stall, when STATUS leaves BUFFERING, measured on
// the node (002 §7.1).
func TestBufferingEvent(t *testing.T) {
	clock := newFakeTime()
	n := startNode(t, withFakeTime(clock))
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000))
	kabir, _ := n.connect(t, p.join("u_kabir", "d1"))
	status := func(s protocol.ClientStatus) { kabir.send(protocol.StatusMessage{Type: protocol.TypeStatus, State: s}) }

	status(protocol.ClientStatusBuffering)
	kabir.sync()
	clock.advance(2 * time.Second)
	status(protocol.ClientStatusBuffering) // the same stall
	kabir.sync()
	clock.advance(1500 * time.Millisecond)
	status(protocol.ClientStatusPlaying)
	status(protocol.ClientStatusReady) // not a stall
	kabir.sync()

	got := p.events(n, "buffering")
	if len(got) != 1 || got[0].Topic != events.TopicPlayback || got[0].UserId != "u_kabir" || got[0].Props["durationMs"] != int64(3500) {
		t.Fatalf("buffering events = %+v", got)
	}
}

// 004 §11 "hot-path isolation": with the broker down, commands, chat and
// joins go through at normal speed; events are dropped, never waited on.
func TestBrokerDownLeavesTheHotPathAlone(t *testing.T) {
	kafka, err := events.NewKafka([]string{"127.0.0.1:1"}, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(kafka.Close)
	n := startNode(t, func(c *Config) { c.Events = kafka })
	p := seedParty(t, newRedis(t), p0host, withContent("bbb", 600_000))

	// More events than the producer buffers, so later ones are refused at once.
	start := time.Now()
	for range 20_000 {
		kafka.Publish(events.Event{Topic: events.TopicInteraction, Type: "chat_sent", PartyId: p.pid})
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("publishing with the broker down took %v", d)
	}

	start = time.Now()
	host, _ := n.connect(t, p.join(p0host, "d"))
	guest, _ := n.connect(t, p.join(p.uid("guest"), "d"))
	host.send(cmd(protocol.CommandActionPlay, 1, nil))
	guest.expect(protocol.TypeState, nil)
	guest.send(chat("c1", "still here"))
	if m := host.nextChat(); m.Text != "still here" {
		t.Fatalf("chat = %+v", m)
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("join, command and chat took %v with the broker down", d)
	}
}
