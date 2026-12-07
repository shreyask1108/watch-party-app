package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/snowflake"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/store"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// Chat rate limits are per user across all parties, so chat tests use user
// ids unique to their party.
func (p *party) uid(name string) string { return "u" + p.pid + "_" + name }

func chat(id, text string) protocol.ChatSendMessage {
	return protocol.ChatSendMessage{Type: protocol.TypeChat, ClientMsgId: id, Text: text}
}

// nextChat skips anything that isn't CHAT (e.g. PRESENCE).
func (c *client) nextChat() protocol.ChatBroadcastMessage {
	c.t.Helper()
	for {
		typ, data, err := c.read(5 * time.Second)
		if err != nil {
			c.t.Fatalf("waiting for CHAT: %v", err)
		}
		if typ == protocol.TypeChat {
			var m protocol.ChatBroadcastMessage
			_ = json.Unmarshal(data, &m)
			return m
		}
	}
}

func (c *client) nextError() protocol.ErrorMessage {
	c.t.Helper()
	var e protocol.ErrorMessage
	c.expect(protocol.TypeError, &e)
	return e
}

// Spec 002 §12 "chat order": 3 clients across 2 nodes see identical order (AC-5).
func TestChatOrderIsIdenticalAcrossNodes(t *testing.T) {
	a, b := startNode(t), startNode(t)
	p := seedParty(t, newRedis(t), "host")
	c1, _ := a.connect(t, p.join(p.uid("ann"), "d"))
	c2, _ := b.connect(t, p.join(p.uid("bob"), "d"))
	c3, _ := b.connect(t, p.join(p.uid("cat"), "d"))

	var wg sync.WaitGroup
	for i, c := range []*client{c1, c2, c3} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 5; j++ {
				b, _ := json.Marshal(chat(fmt.Sprintf("c%d-%d", i, j), fmt.Sprintf("hi %d.%d", i, j)))
				_ = c.ws.Write(context.Background(), websocket.MessageText, b)
			}
		}()
	}
	wg.Wait()

	var orders [3][]string
	for i, c := range []*client{c1, c2, c3} {
		for j := 0; j < 15; j++ {
			orders[i] = append(orders[i], c.nextChat().MsgId)
		}
	}
	for i := 1; i < 3; i++ {
		if strings.Join(orders[i], ",") != strings.Join(orders[0], ",") {
			t.Fatalf("client %d order differs:\n%v\n%v", i, orders[i], orders[0])
		}
	}
	// History agrees with the live order.
	hist, _ := a.store.ChatBefore(context.Background(), p.pid, "", 50)
	for i, m := range hist {
		if m.MsgId != orders[0][i] {
			t.Fatalf("history[%d] = %s, live %s", i, m.MsgId, orders[0][i])
		}
	}
}

func TestChatMessageIsStampedAndMetadataOnlyEventSent(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "host")
	c, _ := n.connect(t, p.join(p.uid("kabir"), "d"))
	c.send(chat("m1", "  <script>alert(1)</script>‮  "))
	m := c.nextChat()
	// Stored and relayed verbatim (minus controls); escaping is the client's job.
	if m.Text != "<script>alert(1)</script>" || m.ClientMsgId != "m1" || m.UserId != p.uid("kabir") ||
		m.DisplayName == "" || m.MsgId == "" || m.ServerTs == 0 {
		t.Fatalf("chat = %+v", m)
	}
	eventually(t, "chat_sent", func() bool { return len(n.events.all()) == 1 })
	e := n.events.all()[0]
	if e.Type != "chat_sent" || e.Topic != "party.interaction" || e.PartyId != p.pid || e.UserId != p.uid("kabir") || len(e.Props) != 0 {
		t.Fatalf("event = %+v", e)
	}
}

// Spec 002 §12 "chat dedup": the same clientMsgId twice → one message.
func TestChatDedup(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "host")
	c, _ := n.connect(t, p.join(p.uid("kabir"), "d"))
	c.send(chat("same", "once"))
	c.send(chat("same", "once"))
	c.nextChat()
	c.expectQuiet(300 * time.Millisecond) // the duplicate is dropped silently
	if hist, _ := n.store.ChatBefore(context.Background(), p.pid, "", 50); len(hist) != 1 {
		t.Fatalf("history has %d messages", len(hist))
	}
}

// 002 §5 step 2: 5 per 10s per user.
func TestChatRateLimit(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "host")
	c, _ := n.connect(t, p.join(p.uid("kabir"), "d"))
	for i := 0; i < 6; i++ {
		c.send(chat(fmt.Sprintf("r%d", i), "spam"))
	}
	for i := 0; i < 5; i++ {
		c.nextChat()
	}
	e := c.nextError()
	if e.Code != protocol.ErrorRateLimited || e.Ref == nil || *e.Ref != "r5" {
		t.Fatalf("error = %+v", e)
	}
}

// 002 §5 step 3: code points after trimming, so emoji cost one each.
func TestChatLengthCapCountsCodePoints(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), "host")
	c, _ := n.connect(t, p.join(p.uid("kabir"), "d"))

	c.send(chat("ok", strings.Repeat("😀", MaxChatCodePoints))) // 800 bytes, 400 UTF-16 units
	if m := c.nextChat(); len([]rune(m.Text)) != MaxChatCodePoints {
		t.Fatalf("200 emoji arrived as %d runes", len([]rune(m.Text)))
	}
	c.send(chat("long", strings.Repeat("😀", MaxChatCodePoints+1)))
	if e := c.nextError(); e.Code != protocol.ErrorMessageTooLong || *e.Ref != "long" {
		t.Fatalf("error = %+v", e)
	}
	c.send(chat("pad", "   "+strings.Repeat("a", MaxChatCodePoints)+"   ")) // trimmed first
	c.nextChat()
	c.send(chat("empty", " \t\x07 "))
	if e := c.nextError(); e.Code != protocol.ErrorInvalidCommand || *e.Ref != "empty" {
		t.Fatalf("error = %+v", e)
	}
}

// Muted user rejected; MUTE is absolute; muted users can still react.
func TestMute(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), p0host)
	host, _ := n.connect(t, p.join(p0host, "d"))
	kabir := p.uid("kabir")
	guest, _ := n.connect(t, p.join(kabir, "d"))

	for i := 0; i < 2; i++ { // twice: a retry lands on the same state
		host.send(protocol.MuteMessage{Type: protocol.TypeMute, UserId: kabir, Muted: true})
	}
	var pm protocol.PresenceMessage
	guest.expect(protocol.TypePresence, &pm)
	if pm.Event != protocol.PresenceEventUpdated || pm.Participant.UserId != kabir || !pm.Participant.Muted {
		t.Fatalf("presence = %+v", pm)
	}
	guest.expect(protocol.TypePresence, &pm)
	if !pm.Participant.Muted {
		t.Fatal("second MUTE true toggled it off")
	}

	guest.send(chat("m1", "let me talk"))
	if e := guest.nextError(); e.Code != protocol.ErrorMuted || *e.Ref != "m1" {
		t.Fatalf("error = %+v", e)
	}
	guest.send(protocol.ReactionMessage{Type: protocol.TypeReaction, Reaction: protocol.ReactionFire})
	guest.expect(protocol.TypeReactions, nil)

	host.send(protocol.MuteMessage{Type: protocol.TypeMute, UserId: kabir, Muted: false})
	guest.expect(protocol.TypePresence, &pm)
	if pm.Participant.Muted {
		t.Fatal("still muted")
	}
	guest.send(chat("m2", "thanks"))
	guest.nextChat()
}

const p0host = "u_host"

func TestModerationRejections(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), p0host)
	host, _ := n.connect(t, p.join(p0host, "d"))
	kabir := p.uid("kabir")
	guest, _ := n.connect(t, p.join(kabir, "d"))

	guest.send(protocol.MuteMessage{Type: protocol.TypeMute, UserId: p0host, Muted: true})
	if e := guest.nextError(); e.Code != protocol.ErrorNotHost {
		t.Fatalf("non-host mute: %+v", e)
	}
	guest.send(protocol.KickMessage{Type: protocol.TypeKick, UserId: p0host})
	if e := guest.nextError(); e.Code != protocol.ErrorNotHost {
		t.Fatalf("non-host kick: %+v", e)
	}
	for _, m := range []any{
		protocol.MuteMessage{Type: protocol.TypeMute, UserId: p0host, Muted: true},
		protocol.KickMessage{Type: protocol.TypeKick, UserId: p0host},
		protocol.KickMessage{Type: protocol.TypeKick, UserId: "u_nobody"},
	} {
		host.send(m)
		if e := host.nextError(); e.Code != protocol.ErrorInvalidCommand {
			t.Fatalf("%+v → %+v", m, e)
		}
	}
}

// KICK: FORCE_DISCONNECT, seat released, kick remembered, record requested.
func TestKick(t *testing.T) {
	a, b := startNode(t), startNode(t)
	rdb := newRedis(t)
	p := seedParty(t, rdb, p0host)
	host, _ := a.connect(t, p.join(p0host, "d"))
	kabir := p.uid("kabir")
	guest, _ := b.connect(t, p.join(kabir, "d"))
	ctx := context.Background()
	rdb.ZAdd(ctx, "seat:reconnect", redisZ(1, p.pid+":"+kabir))

	host.send(protocol.KickMessage{Type: protocol.TypeKick, UserId: kabir})
	var pm protocol.PresenceMessage
	host.expect(protocol.TypePresence, &pm)
	if pm.Event != protocol.PresenceEventLeft || pm.Participant.UserId != kabir {
		t.Fatalf("presence = %+v", pm)
	}
	var fd protocol.ForceDisconnectMessage
	guest.expect(protocol.TypePresence, nil)
	guest.expect(protocol.TypeForceDisconnect, &fd)
	if fd.Reason != protocol.ForceDisconnectKicked {
		t.Fatalf("force = %+v", fd)
	}
	// The server ends the session itself; it doesn't trust the client to leave.
	guest.expectClosed(websocket.StatusNormalClosure)

	if rdb.HExists(ctx, "party:{"+p.pid+"}:members", kabir).Val() {
		t.Fatal("seat not released")
	}
	if !rdb.SIsMember(ctx, "party:{"+p.pid+"}:kicked", kabir).Val() {
		t.Fatal("kick not remembered")
	}
	if rdb.ZScore(ctx, "seat:reconnect", p.pid+":"+kabir).Err() == nil {
		t.Fatal("seat:reconnect entry left behind")
	}
	eventually(t, "removed record", func() bool { return len(a.party.removals()) == 1 })
	if a.party.removals()[0] != p.pid+"/"+kabir {
		t.Fatalf("removed = %v", a.party.removals())
	}
	// The host is not targeted.
	host.expectQuiet(200 * time.Millisecond)
}

// A socket whose seat is gone can't post.
func TestChatFromASocketWithoutASeatIsClosed(t *testing.T) {
	n := startNode(t)
	rdb := newRedis(t)
	p := seedParty(t, rdb, p0host)
	kabir := p.uid("kabir")
	c, _ := n.connect(t, p.join(kabir, "d"))
	rdb.HDel(context.Background(), "party:{"+p.pid+"}:members", kabir)
	c.send(chat("x", "still here?"))
	c.expectClosed(closeNotMember)
}

func TestSnapshotCarriesTheLast50Messages(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), p0host)
	seedChat(t, n, p, 55)
	_, snap := n.connect(t, p.join(p.uid("late"), "d"))
	if len(snap.Chat) != store.SnapshotChat || snap.Chat[0].Text != "msg 5" || snap.Chat[49].Text != "msg 54" {
		t.Fatalf("snapshot chat: %d messages, %q … %q", len(snap.Chat), snap.Chat[0].Text, snap.Chat[len(snap.Chat)-1].Text)
	}
}

// seedChat appends count messages from a member, bypassing the rate limit.
func seedChat(t *testing.T, n *testNode, p *party, count int) []protocol.ChatMessage {
	t.Helper()
	author := p.uid("author")
	p.join(author, "d")
	var out []protocol.ChatMessage
	for i := 0; i < count; i++ {
		m := protocol.ChatMessage{MsgId: n.cfg.Ids.Next(), ClientMsgId: fmt.Sprint("s", i), UserId: author, DisplayName: "Author", Text: fmt.Sprint("msg ", i), ServerTs: 1}
		if err := n.store.AppendChat(context.Background(), p.pid, m, []byte(`{"message":{"type":"NOOP"}}`)); err != nil {
			t.Fatal(err)
		}
		out = append(out, m)
	}
	return out
}

// 002 §5 Load more.
func TestChatHistoryEndpoint(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), p0host)
	msgs := seedChat(t, n, p, 120)
	member := p.uid("reader")
	p.join(member, "d")

	get := func(uid, query string) (int, []protocol.ChatMessage, string) {
		req, _ := http.NewRequest(http.MethodGet, n.srv.URL+"/v1/parties/"+p.pid+"/chat"+query, nil)
		if uid != "" {
			req.Header.Set("Authorization", "Bearer "+bearer(t, uid))
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var body struct {
			Messages []protocol.ChatMessage `json:"messages"`
			Code     string                 `json:"code"`
		}
		_ = json.NewDecoder(res.Body).Decode(&body)
		return res.StatusCode, body.Messages, body.Code
	}

	code, page, _ := get(member, "")
	if code != 200 || len(page) != 50 || page[0].MsgId != msgs[70].MsgId || page[49].MsgId != msgs[119].MsgId {
		t.Fatalf("latest page: %d, %d messages", code, len(page))
	}
	code, page, _ = get(member, "?before="+msgs[70].MsgId)
	if code != 200 || len(page) != 50 || page[0].MsgId != msgs[20].MsgId || page[49].MsgId != msgs[69].MsgId {
		t.Fatalf("page before 70: %d, %d", code, len(page))
	}
	_, page, _ = get(member, "?before="+msgs[20].MsgId+"&limit=50")
	if len(page) != 20 || page[0].MsgId != msgs[0].MsgId {
		t.Fatalf("first page: %d", len(page))
	}
	_, page, _ = get(member, "?before=1")
	if len(page) != 0 {
		t.Fatalf("unknown before: %d", len(page))
	}
	if code, _, c := get("u_stranger", ""); code != 403 || c != "NOT_PARTICIPANT" {
		t.Fatalf("stranger: %d %s", code, c)
	}
	if code, _, c := get("", ""); code != 401 || c != "UNAUTHORIZED" {
		t.Fatalf("anonymous: %d %s", code, c)
	}
	if code, _, c := get(member, "?limit=51"); code != 400 || c != "VALIDATION_FAILED" {
		t.Fatalf("limit 51: %d %s", code, c)
	}
}

// 002 §6: 500 reactions collapse into a handful of frames, counts intact.
func TestReactionBatching(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), p0host)
	observer, _ := n.connect(t, p.join(p0host, "d"))

	const senders, each = 50, 10 // 10/s per user: each sends its limit
	var clients []*client
	for i := 0; i < senders; i++ {
		c, _ := n.connect(t, p.join(p.uid(fmt.Sprint("r", i)), "d"))
		clients = append(clients, c)
	}
	start := time.Now()
	var wg sync.WaitGroup
	for _, c := range clients {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < each; j++ {
				b, _ := json.Marshal(protocol.ReactionMessage{Type: protocol.TypeReaction, Reaction: protocol.ReactionIds[j%len(protocol.ReactionIds)]})
				_ = c.ws.Write(context.Background(), websocket.MessageText, b)
			}
		}()
	}
	wg.Wait()
	sent := time.Since(start)

	var frames, total int64
	for total < senders*each {
		typ, data, err := observer.read(3 * time.Second)
		if err != nil {
			t.Fatalf("after %d frames / %d reactions: %v", frames, total, err)
		}
		if typ != protocol.TypeReactions {
			continue
		}
		var m protocol.ReactionsMessage
		_ = json.Unmarshal(data, &m)
		if m.WindowMs != 400 {
			t.Fatalf("windowMs = %d", m.WindowMs)
		}
		frames++
		for _, v := range m.Counts {
			total += v
		}
	}
	if limit := int64(sent/(400*time.Millisecond)) + 2; frames > 6 || frames > limit {
		t.Fatalf("%d frames for 500 reactions sent over %v", frames, sent)
	}
}

func TestReactionValidationAndLimit(t *testing.T) {
	n := startNode(t)
	p := seedParty(t, newRedis(t), p0host)
	c, _ := n.connect(t, p.join(p.uid("kabir"), "d"))
	b, _ := json.Marshal(map[string]string{"type": "REACTION", "reaction": "💩"})
	_ = c.ws.Write(context.Background(), websocket.MessageText, b)
	if e := c.nextError(); e.Code != protocol.ErrorInvalidCommand {
		t.Fatalf("emoji character: %+v", e)
	}
	for i := 0; i < 11; i++ {
		c.send(protocol.ReactionMessage{Type: protocol.TypeReaction, Reaction: protocol.ReactionHeart})
	}
	if e := c.nextError(); e.Code != protocol.ErrorRateLimited {
		t.Fatalf("11th in a second: %+v", e)
	}
	var m protocol.ReactionsMessage
	c.expect(protocol.TypeReactions, &m)
	if m.Counts[protocol.ReactionHeart] != 10 {
		t.Fatalf("counts = %v", m.Counts)
	}
}

func TestSnowflakeLeasesAreDistinct(t *testing.T) {
	rdb := newRedis(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	seen := map[int]bool{}
	for i := 0; i < 20; i++ {
		l, err := snowflake.Acquire(ctx, rdb, fmt.Sprint("lease-test-", i), nil)
		if err != nil {
			t.Fatal(err)
		}
		if seen[l.Worker] {
			t.Fatalf("worker %d leased twice", l.Worker)
		}
		seen[l.Worker] = true
	}
}

// endWithChat connects the host and a guest, posts one message so the chat
// list exists, then ends the party. Both have consumed STATE and PARTY_ENDED.
func endWithChat(t *testing.T, n *testNode) (*party, *client, *client) {
	t.Helper()
	p := seedParty(t, newRedis(t), p0host, withContent("bbb", 600_000))
	host, _ := n.connect(t, p.join(p0host, "d"))
	guest, _ := n.connect(t, p.join(p.uid("kabir"), "d"))
	guest.send(chat("before", "hello"))
	host.nextChat()
	guest.nextChat()
	host.send(protocol.EndPartyMessage{Type: protocol.TypeEndParty})
	host.expectEnded(protocol.EndReasonHostEnded)
	guest.expectEnded(protocol.EndReasonHostEnded)
	return p, host, guest
}

// Plan 012, 002 §5 step 0: chat is refused once the party is ENDED,
// including in the 10s close window.
func TestChatRefusedAfterEnd(t *testing.T) {
	n := startNode(t)
	p, host, guest := endWithChat(t, n)
	ctx := context.Background()
	before, _ := p.rdb.LLen(ctx, "party:{"+p.pid+"}:chat").Result()

	guest.send(chat("late", "still here?"))
	e := guest.nextError()
	if e.Code != protocol.ErrorPartyEnded || e.Ref == nil || *e.Ref != "late" {
		t.Fatalf("error = %+v", e)
	}
	host.expectQuiet(300 * time.Millisecond)
	if after, _ := p.rdb.LLen(ctx, "party:{"+p.pid+"}:chat").Result(); after != before {
		t.Fatalf("chat list grew from %d to %d after the end", before, after)
	}
	if d := p.ttl("chat"); d <= 0 || d > store.EndedTTL {
		t.Fatalf("chat TTL = %v, want within %v", d, store.EndedTTL)
	}
	if got := len(p.events(n, "chat_sent")); got != 1 {
		t.Fatalf("chat_sent events = %d, want 1 (the one before the end)", got)
	}
}

// Plan 012: chat.lua itself refuses an ended party, for a node that hasn't
// delivered PARTY_ENDED to the sender's socket yet.
func TestChatScriptRefusesEndedParty(t *testing.T) {
	n := startNode(t)
	p, _, _ := endWithChat(t, n)
	ctx := context.Background()
	before, _ := p.rdb.LLen(ctx, "party:{"+p.pid+"}:chat").Result()

	msg := protocol.ChatMessage{
		MsgId: n.cfg.Ids.Next(), ClientMsgId: "raced", UserId: p.uid("kabir"),
		DisplayName: "Kabir", Text: "raced the end", ServerTs: n.now(),
	}
	err := n.store.AppendChat(ctx, p.pid, msg, envelope(nil, protocol.ChatBroadcastMessage{Type: protocol.TypeChat, ChatMessage: msg}))
	if !errors.Is(err, store.ErrPartyEnded) {
		t.Fatalf("AppendChat on an ended party: err = %v, want ErrPartyEnded", err)
	}
	if after, _ := p.rdb.LLen(ctx, "party:{"+p.pid+"}:chat").Result(); after != before {
		t.Fatalf("chat list grew from %d to %d", before, after)
	}
	if d := p.ttl("chat"); d <= 0 || d > store.EndedTTL {
		t.Fatalf("chat TTL = %v, want within %v", d, store.EndedTTL)
	}
}

// Plan 012, 002 §6: reactions are refused once the party is ENDED.
func TestReactionRefusedAfterEnd(t *testing.T) {
	n := startNode(t)
	p, host, guest := endWithChat(t, n)

	guest.send(protocol.ReactionMessage{Type: protocol.TypeReaction, Reaction: protocol.ReactionHeart})
	if e := guest.nextError(); e.Code != protocol.ErrorPartyEnded {
		t.Fatalf("error = %+v", e)
	}
	host.expectQuiet(600 * time.Millisecond) // longer than one 400ms window
	if got := len(p.events(n, "reactions")); got != 0 {
		t.Fatalf("reactions events = %d after the end", got)
	}
}
