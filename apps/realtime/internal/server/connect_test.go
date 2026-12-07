package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/store"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// Spec 002 §12 "ticket single-use": second connect with the same ticket → 4401.
func TestTicketIsSingleUse(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")
	ticket := p.join("u_kabir", "d1")

	n.connect(t, ticket)
	n.dial(t, ticket).expectClosed(closeNoTicket)
	n.dial(t, "never-issued").expectClosed(closeNoTicket)
}

// 002 §2 step 4: no seat → 4403; seat held by another device → 4409.
func TestConnectRequiresTheSeatAndItsDevice(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")

	n.dial(t, p.ticket("u_stranger", "d1")).expectClosed(closeNotMember)

	p.join("u_kabir", "phone")
	n.dial(t, p.ticket("u_kabir", "laptop")).expectClosed(closeDeviceMismatch)
}

// 002 §1.2, §2: SNAPSHOT carries state, participants, chat placeholder, serverTime, you, content.
func TestSnapshotOnConnect(t *testing.T) {
	n := startNode(t)
	rdb := newRedis(t)
	p := seedParty(t, rdb, "u_asha", withContent("bbb", 634584), withField("seq", 7))
	ctx := context.Background()
	rdb.HSet(ctx, "party:{"+p.pid+"}:state", "expected_reconnect:u_asha", time.Now().Add(time.Minute).UnixMilli())
	rdb.ZAdd(ctx, "seat:reconnect", redisZ(1, p.pid+":u_asha"))
	// A muted profile from an earlier visit keeps muted; the name comes from the ticket.
	rdb.HSet(ctx, "party:{"+p.pid+"}:profiles", "u_asha", `{"displayName":"Old","muted":true,"ready":true}`)

	hostTicket := p.join("u_asha", "d1")
	p.join("u_pending", "d9") // claimed a seat, never connected: not in the room yet

	_, snap := n.connect(t, hostTicket)
	redisNow, _ := n.store.Now(ctx)

	if snap.State.Seq != 7 || snap.State.Status != protocol.PartyStatusReady || *snap.State.ContentId != "bbb" {
		t.Fatalf("state = %+v", snap.State)
	}
	if snap.State.HostAbsentSince != nil {
		t.Fatalf("empty fields must be null: %+v", snap.State)
	}
	if snap.Content == nil || snap.Content.Title != "Title bbb" || snap.Content.DurationMs != 634584 {
		t.Fatalf("content = %+v", snap.Content)
	}
	if snap.Chat == nil || len(snap.Chat) != 0 {
		t.Fatalf("chat = %v, want []", snap.Chat)
	}
	if snap.You != (protocol.You{UserId: "u_asha", IsHost: true}) {
		t.Fatalf("you = %+v", snap.You)
	}
	if d := snap.ServerTime - redisNow; d > 1000 || d < -1000 {
		t.Fatalf("serverTime %d is %dms from Redis TIME", snap.ServerTime, d)
	}
	want := []protocol.Participant{{UserId: "u_asha", DisplayName: "U_asha", IsHost: true, Muted: true, Presence: protocol.PresenceConnected, Ready: true}}
	if len(snap.Participants) != 1 || snap.Participants[0] != want[0] {
		t.Fatalf("participants = %+v, want %+v", snap.Participants, want)
	}

	// Connect effects (002 §2 step 5).
	if got := rdb.HGet(ctx, "party:{"+p.pid+"}:members", "u_asha").Val(); got != "d1|CONNECTED|" {
		t.Fatalf("member = %q", got)
	}
	if rdb.HExists(ctx, "party:{"+p.pid+"}:state", "expected_reconnect:u_asha").Val() {
		t.Fatal("expected_reconnect not cleared")
	}
	if rdb.ZScore(ctx, "seat:reconnect", p.pid+":u_asha").Err() == nil {
		t.Fatal("seat:reconnect entry not removed")
	}
}

func TestSnapshotForAGuestInTheLobby(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")
	_, snap := n.connect(t, p.join("u_kabir", "d1"))
	if snap.Content != nil || snap.State.ContentId != nil || snap.You.IsHost {
		t.Fatalf("snapshot = %+v", snap)
	}
	b, _ := json.Marshal(snap)
	if !strings.Contains(string(b), `"content":null`) {
		t.Fatalf("content must be null in the lobby: %s", b)
	}
}

func TestPingPong(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")
	c, _ := n.connect(t, p.join("u_kabir", "d1"))
	c.send(protocol.PingMessage{Type: protocol.TypePing, T1: 12345})
	var pong protocol.PongMessage
	c.expect(protocol.TypePong, &pong)
	now, _ := n.store.Now(context.Background())
	if pong.T1 != 12345 || pong.ServerTime-now > 1000 || now-pong.ServerTime > 1000 {
		t.Fatalf("pong = %+v, redis now %d", pong, now)
	}
}

func TestMalformedAndUnknownMessagesAreRejected(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")
	c, _ := n.connect(t, p.join("u_kabir", "d1"))
	for _, raw := range []string{`not json`, `{"type":"NOPE"}`, `{"type":"PING","t1":"x"}`} {
		if err := c.ws.Write(context.Background(), 1, []byte(raw)); err != nil {
			t.Fatal(err)
		}
		var e protocol.ErrorMessage
		c.expect(protocol.TypeError, &e)
		if e.Code != protocol.ErrorInvalidCommand {
			t.Fatalf("%s → %+v", raw, e)
		}
	}
}

// The node subscribes while it holds a party's sockets, and not after (002 §4).
func TestSubscribesOnFirstAndUnsubscribesOnLastLocalMember(t *testing.T) {
	n := startNode(t)
	rdb := newRedis(t)
	p := seedParty(t, rdb, "u_asha")
	channel := "party:{" + p.pid + "}"
	subs := func() int64 { return rdb.PubSubNumSub(context.Background(), channel).Val()[channel] }

	a, _ := n.connect(t, p.join("u_asha", "d1"))
	b, _ := n.connect(t, p.join("u_kabir", "d1"))
	if subs() != 1 {
		t.Fatalf("subscribers = %d, want 1 for two local members", subs())
	}
	_ = a.ws.CloseNow()
	time.Sleep(100 * time.Millisecond)
	if subs() != 1 {
		t.Fatal("unsubscribed while a local member remains")
	}
	_ = b.ws.CloseNow()
	eventually(t, "unsubscribe", func() bool { return subs() == 0 })
}

func TestReadyzAndMetrics(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha")
	c, _ := n.connect(t, p.join("u_kabir", "d1"))
	c.send(protocol.PingMessage{Type: protocol.TypePing, T1: 1})
	c.expect(protocol.TypePong, nil)

	if code, _ := httpGet(t, n.srv.URL+"/readyz"); code != http.StatusOK {
		t.Fatalf("readyz = %d", code)
	}
	_, body := httpGet(t, n.srv.URL+"/metrics")
	for _, want := range []string{
		"realtime_connections 1",
		`realtime_messages_in_total{type="PING"} 1`,
		`realtime_messages_out_total{type="PONG"} 1`,
		`realtime_messages_out_total{type="SNAPSHOT"} 1`,
		"realtime_send_queue_overflows_total 0",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("metrics missing %q", want)
		}
	}
}

func httpGet(t *testing.T, url string) (int, string) {
	t.Helper()
	res, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(b)
}

func TestNotReadyWithoutRedis(t *testing.T) {
	rdb := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1", DialTimeout: 200 * time.Millisecond})
	defer rdb.Close()
	if err := New(Config{Store: store.New(rdb)}).Ready(context.Background()); err == nil {
		t.Fatal("Ready() = nil with Redis unreachable")
	}
}

// Plan 012, 002 §2 step 4: a ticket issued before the end can't connect
// after it. The close is 4403, as for a missing party, and nothing is
// written, so the 1h expiry set at the end stays final (§9 step 5).
func TestTicketIssuedBeforeEndCannotConnectAfter(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "u_asha", withContent("bbb", 600_000))
	host, _ := n.connect(t, p.join("u_asha", "d1"))
	ticket := p.join("u_kabir", "d1") // seat claimed and ticket issued, never connected

	host.send(protocol.EndPartyMessage{Type: protocol.TypeEndParty})
	host.expectEnded(protocol.EndReasonHostEnded)

	late := n.dial(t, ticket)
	late.expectClosed(closeNotMember)

	if m := p.member("u_kabir"); m != "d1|JOINING|" {
		t.Fatalf("member written after the end: %q", m)
	}
	ctx := context.Background()
	if ok, _ := p.rdb.HExists(ctx, "party:{"+p.pid+"}:profiles", "u_kabir").Result(); ok {
		t.Fatal("profile written after the end")
	}
	if d := p.ttl("profiles"); d <= 0 || d > store.EndedTTL {
		t.Fatalf("profiles TTL = %v, want within %v", d, store.EndedTTL)
	}
	if _, err := p.rdb.ZScore(ctx, "heartbeats", p.pid+":u_kabir").Result(); err != redis.Nil {
		t.Fatalf("heartbeats entry written after the end (err %v)", err)
	}
}
