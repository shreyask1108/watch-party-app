package server

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/events"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/store"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// MaxChatCodePoints is counted after cleaning (002 §5): code points, not
// UTF-16 units or bytes, so an emoji costs what it looks like.
const (
	MaxChatCodePoints  = 200
	MaxClientMsgIdLen  = 64
	removedRetryBudget = 5
)

// cleanChat trims and drops control characters, plus the bidi overrides and
// isolates that can make a message display as something else.
func cleanChat(text string) string {
	return strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || (r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069) {
			return -1
		}
		return r
	}, text))
}

// handleChat is 002 §5. Every rejection carries ref = clientMsgId.
func (n *Node) handleChat(ctx context.Context, c *conn, m *protocol.ChatSendMessage) {
	ref := m.ClientMsgId
	if ref == "" || len(ref) > MaxClientMsgIdLen {
		n.reject(c, protocol.ErrorInvalidCommand, "Message couldn't be sent.", nil)
		return
	}
	// 0. Fast path: this socket was told the party ended. chat.lua re-checks,
	// for a message that beats PARTY_ENDED to this node (plan 012).
	if c.endingReason() == endingPartyEnded {
		n.reject(c, protocol.ErrorPartyEnded, "This party has ended.", &ref)
		return
	}
	pid, uid := c.ticket.Pid, c.ticket.UserId
	// 1.
	profile, _, err := n.store.ReadProfile(ctx, pid, uid)
	if err != nil {
		n.chatUnavailable(c, err, ref)
		return
	}
	if profile.Muted {
		n.reject(c, protocol.ErrorMuted, "You're muted in this party", &ref)
		return
	}
	// 2.
	ok, err := n.store.TakeChatToken(ctx, uid)
	if err != nil {
		n.chatUnavailable(c, err, ref)
		return
	}
	if !ok {
		n.reject(c, protocol.ErrorRateLimited, "You're sending messages too fast.", &ref)
		return
	}
	// 3.
	text := cleanChat(m.Text)
	if text == "" {
		n.reject(c, protocol.ErrorInvalidCommand, "Message is empty.", &ref)
		return
	}
	if utf8.RuneCountInString(text) > MaxChatCodePoints {
		n.reject(c, protocol.ErrorMessageTooLong, "Message is too long", &ref)
		return
	}
	// 5.
	name := profile.DisplayName
	if name == "" {
		name = c.ticket.DisplayName
	}
	msg := protocol.ChatMessage{
		MsgId: n.cfg.Ids.Next(), ClientMsgId: ref, UserId: uid, DisplayName: name, Text: text, ServerTs: n.now(),
	}
	// 4, 6, 7 in one script.
	err = n.store.AppendChat(ctx, pid, msg, envelope(nil, protocol.ChatBroadcastMessage{Type: protocol.TypeChat, ChatMessage: msg}))
	switch {
	case errors.Is(err, store.ErrDuplicate):
		return // the original was delivered; drop silently
	case errors.Is(err, store.ErrPartyEnded):
		n.reject(c, protocol.ErrorPartyEnded, "This party has ended.", &ref)
		return
	case errors.Is(err, store.ErrMuted):
		n.reject(c, protocol.ErrorMuted, "You're muted in this party", &ref)
		return
	case errors.Is(err, store.ErrNotMember):
		c.close(closeNotMember, "not a member")
		return
	case err != nil:
		n.chatUnavailable(c, err, ref)
		return
	}
	// 8. Metadata only, never text.
	n.cfg.Events.Publish(events.Event{Topic: events.TopicInteraction, Type: "chat_sent", PartyId: pid, UserId: uid})
}

func (n *Node) chatUnavailable(c *conn, err error, ref string) {
	n.log.Warn("chat failed", "party", c.ticket.Pid, "err", err)
	n.reject(c, protocol.ErrorUnavailable, "Temporarily unavailable. Try again.", &ref)
}

// handleReaction is 002 §6: validate, limit, batch.
func (n *Node) handleReaction(c *conn, m *protocol.ReactionMessage) {
	// Once this socket has been told the party ended, no reaction is batched,
	// so no REACTIONS frame or reactions event follows the end (plan 012).
	if c.endingReason() == endingPartyEnded {
		n.reject(c, protocol.ErrorPartyEnded, "This party has ended.", nil)
		return
	}
	if !validReaction(m.Reaction) {
		n.reject(c, protocol.ErrorInvalidCommand, "Unknown reaction.", nil)
		return
	}
	if !c.reacts.Allow() {
		n.reject(c, protocol.ErrorRateLimited, "Too many reactions.", nil)
		return
	}
	n.react.add(c.ticket.Pid, m.Reaction)
}

func validReaction(r protocol.ReactionId) bool {
	for _, v := range protocol.ReactionIds {
		if r == v {
			return true
		}
	}
	return false
}

// handleMute is 002 §5 Moderation: absolute, then PRESENCE UPDATED.
func (n *Node) handleMute(ctx context.Context, c *conn, m *protocol.MuteMessage) {
	if m.UserId == "" {
		n.reject(c, protocol.ErrorInvalidCommand, "Choose someone.", nil)
		return
	}
	if !n.allowHostCommand(c, nil) {
		return
	}
	if err := n.store.SetMuted(ctx, c.ticket.Pid, c.ticket.UserId, m.UserId, m.Muted); err != nil {
		n.moderationFailure(c, "MUTE", err)
		return
	}
	live, ok, err := n.store.ReadState(ctx, c.ticket.Pid)
	if err != nil || !ok {
		return
	}
	ps, err := n.store.ReadParticipants(ctx, c.ticket.Pid, live.State.HostUserId)
	if err != nil {
		return
	}
	for _, p := range ps {
		if p.UserId == m.UserId {
			n.publish(ctx, c.ticket.Pid, protocol.PresenceMessage{
				Type: protocol.TypePresence, Event: protocol.PresenceEventUpdated, Participant: p,
			})
		}
	}
}

// handleKick is 002 §5 Moderation: remember, release, tell everyone, record.
func (n *Node) handleKick(ctx context.Context, c *conn, m *protocol.KickMessage) {
	if m.UserId == "" {
		n.reject(c, protocol.ErrorInvalidCommand, "Choose someone.", nil)
		return
	}
	if !n.allowHostCommand(c, nil) {
		return
	}
	pid := c.ticket.Pid
	name, err := n.store.Kick(ctx, pid, c.ticket.UserId, m.UserId)
	if err != nil {
		n.moderationFailure(c, "KICK", err)
		return
	}
	// LEFT: receivers use only userId (002 §1.3).
	n.publish(ctx, pid, protocol.PresenceMessage{
		Type: protocol.TypePresence, Event: protocol.PresenceEventLeft,
		Participant: protocol.Participant{UserId: m.UserId, DisplayName: name, Presence: protocol.PresenceConnected},
	})
	n.publishTo(ctx, pid, &Target{UserId: m.UserId}, protocol.ForceDisconnectMessage{
		Type: protocol.TypeForceDisconnect, Reason: protocol.ForceDisconnectKicked,
	})
	target := m.UserId
	n.goBackground(func() { n.recordRemoved(pid, target) })
}

// recordRemoved retries the party service's durable record (003 §6b); it is idempotent.
func (n *Node) recordRemoved(pid, uid string) {
	backoff := 500 * time.Millisecond
	for attempt := 1; ; attempt++ {
		ctx, cancel := context.WithTimeout(n.bg, 5*time.Second)
		err := n.cfg.Party.Removed(ctx, pid, uid)
		cancel()
		if err == nil {
			return
		}
		if attempt == removedRetryBudget {
			n.log.Error("participant removed record gave up", "party", pid, "user", uid, "err", err)
			return
		}
		select {
		case <-n.bg.Done():
			return
		case <-time.After(backoff):
			backoff *= 2
		}
	}
}

func (n *Node) moderationFailure(c *conn, what string, err error) {
	var rej *store.Rejection
	if errors.As(err, &rej) && rej.Code == protocol.ErrorInvalidCommand {
		n.reject(c, protocol.ErrorInvalidCommand, "That person isn't in the party.", nil)
		return
	}
	n.storeFailure(c, what, err, nil)
}
