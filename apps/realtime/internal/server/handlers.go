package server

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/events"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/partysvc"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/store"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// handle dispatches one client message (002 §1.1).
func (n *Node) handle(ctx context.Context, c *conn, data []byte) {
	var head struct {
		Type protocol.MessageType `json:"type"`
	}
	if err := json.Unmarshal(data, &head); err != nil {
		n.reject(c, protocol.ErrorInvalidCommand, "Malformed message.", nil)
		return
	}
	newMsg, known := protocol.ClientMessages[head.Type]
	if !known {
		n.reject(c, protocol.ErrorInvalidCommand, "Unknown message type.", nil)
		return
	}
	n.metrics.messagesIn.WithLabelValues(string(head.Type)).Inc()
	msg := newMsg()
	if err := json.Unmarshal(data, msg); err != nil {
		n.reject(c, protocol.ErrorInvalidCommand, "Malformed message.", nil)
		return
	}

	switch m := msg.(type) {
	case *protocol.PingMessage:
		n.send(c, protocol.PongMessage{Type: protocol.TypePong, T1: m.T1, ServerTime: n.clock.Now()})
	case *protocol.CmdMessage:
		n.handleCmd(ctx, c, m)
	case *protocol.SelectContentMessage:
		n.handleSelectContent(ctx, c, m)
	case *protocol.EndPartyMessage:
		n.handleEndParty(ctx, c)
	case *protocol.ChatSendMessage:
		n.handleChat(ctx, c, m)
	case *protocol.ReactionMessage:
		n.handleReaction(c, m)
	case *protocol.MuteMessage:
		n.handleMute(ctx, c, m)
	case *protocol.KickMessage:
		n.handleKick(ctx, c, m)
	case *protocol.HeartbeatMessage:
		n.handleHeartbeat(ctx, c, m)
	case *protocol.StatusMessage:
		n.handleStatus(ctx, c, m)
	case *protocol.LeaveMessage:
		n.handleLeave(ctx, c)
	}
}

// allowHostCommand applies the 5/s host-command limit (002 §3.2). Only the
// host can issue these and the host has one socket, so the per-socket bucket
// is the per-party limit.
func (n *Node) allowHostCommand(c *conn, ref *string) bool {
	if c.limiter.Allow() {
		return true
	}
	n.reject(c, protocol.ErrorRateLimited, "Too many commands. Slow down.", ref)
	return false
}

// handleCmd is PLAY/PAUSE/SEEK (002 §3.3). Host authorization runs inside
// apply_cmd.lua against the live state, on every message.
func (n *Node) handleCmd(ctx context.Context, c *conn, m *protocol.CmdMessage) {
	ref := strconv.FormatInt(m.ClientSeq, 10)
	if !validAction(m.Action) || (m.Action == protocol.CommandActionSeek && (m.PositionMs == nil || *m.PositionMs < 0)) {
		n.reject(c, protocol.ErrorInvalidCommand, "Invalid playback command.", &ref)
		return
	}
	if !n.allowHostCommand(c, &ref) {
		return
	}
	var seek *int64
	if m.Action == protocol.CommandActionSeek {
		seek = m.PositionMs
	}
	live, fromMs, err := n.store.ApplyCmd(ctx, c.ticket.Pid, c.ticket.UserId, m.Action, seek, n.now())
	if err != nil {
		n.storeFailure(c, "CMD", err, &ref)
		return
	}
	n.publish(ctx, c.ticket.Pid, live.Message())
	n.emit(events.TopicPlayback, "playback_command", c.ticket.Pid, c.ticket.UserId, map[string]any{
		"action": string(m.Action), "fromMs": fromMs, "toMs": live.State.PositionMs,
	})
}

// handleSelectContent is 002 §3.5.
func (n *Node) handleSelectContent(ctx context.Context, c *conn, m *protocol.SelectContentMessage) {
	if m.ContentId == "" {
		n.reject(c, protocol.ErrorInvalidCommand, "Choose a title.", nil)
		return
	}
	if !n.allowHostCommand(c, nil) {
		return
	}
	// 1. Host and status, before calling the party service. The script re-checks both.
	current, ok, err := n.store.ReadState(ctx, c.ticket.Pid)
	if err != nil {
		n.storeFailure(c, "SELECT_CONTENT", err, nil)
		return
	}
	state := current.State
	switch {
	case !ok || state.Status == protocol.PartyStatusEnded:
		n.reject(c, protocol.ErrorPartyEnded, "This party has ended.", nil)
		return
	case state.HostUserId != c.ticket.UserId:
		n.notHost(c, "SELECT_CONTENT", nil)
		return
	case state.Status != protocol.PartyStatusLobby && state.Status != protocol.PartyStatusReady &&
		state.Status != protocol.PartyStatusContentEnded:
		n.reject(c, protocol.ErrorInvalidState, "Pause or finish the current title first.", nil)
		return
	}
	// 2. Entitlement and party_enabled, re-checked at selection time.
	v, err := n.cfg.Party.ValidateContent(ctx, c.ticket.Pid, m.ContentId, c.ticket.UserId)
	if err != nil {
		n.log.Warn("validate failed", "party", c.ticket.Pid, "err", err)
		n.reject(c, protocol.ErrorUnavailable, "Couldn't check that title. Try again.", nil)
		return
	}
	if !v.Ok {
		n.reject(c, protocol.ErrorInvalidCommand, contentRejection(v.Reason), nil)
		return
	}
	// 3–4.
	live, err := n.store.SelectContent(ctx, c.ticket.Pid, c.ticket.UserId, *v.Content)
	if err != nil {
		n.storeFailure(c, "SELECT_CONTENT", err, nil)
		return
	}
	// 5. STATE (with the new content), then one PRESENCE UPDATED per member:
	// everyone's ready is now false. 6. content_selected.
	n.publish(ctx, c.ticket.Pid, live.Message())
	n.emit(events.TopicLifecycle, "content_selected", c.ticket.Pid, c.ticket.UserId, map[string]any{"contentId": m.ContentId})
	ps, err := n.store.ReadParticipants(ctx, c.ticket.Pid, live.State.HostUserId)
	if err != nil {
		n.log.Warn("participants read failed", "party", c.ticket.Pid, "err", err)
		return
	}
	for _, p := range ps {
		n.publish(ctx, c.ticket.Pid, protocol.PresenceMessage{
			Type: protocol.TypePresence, Event: protocol.PresenceEventUpdated, Participant: p,
		})
	}
}

// handleEndParty is END_PARTY (002 §3.6): end now with HOST_ENDED, no grace.
func (n *Node) handleEndParty(ctx context.Context, c *conn) {
	if !n.allowHostCommand(c, nil) {
		return
	}
	ended, err := n.store.EndParty(ctx, c.ticket.Pid, c.ticket.UserId, n.now())
	if err != nil {
		n.storeFailure(c, "END_PARTY", err, nil)
		return
	}
	n.partyEnded(ctx, c.ticket.Pid, ended)
}

// finalize retries with backoff; the endpoint is idempotent.
func (n *Node) finalize(pid string, reason protocol.EndReason, peak int64) {
	watched := n.watched(pid)
	backoff := 500 * time.Millisecond
	for attempt := 1; ; attempt++ {
		ctx, cancel := context.WithTimeout(n.bg, 5*time.Second)
		err := n.cfg.Party.Finalize(ctx, pid, reason, peak, watched)
		cancel()
		if err == nil {
			return
		}
		if attempt == 5 {
			n.log.Error("finalize gave up", "party", pid, "err", err)
			return
		}
		n.log.Warn("finalize failed, retrying", "party", pid, "attempt", attempt, "err", err)
		select {
		case <-n.bg.Done():
			return
		case <-time.After(backoff):
			backoff *= 2
		}
	}
}

// watched reads per-user watch time for finalize, sorted by user. On a
// Redis error it is empty: ending the party matters more than the metric.
func (n *Node) watched(pid string) []partysvc.Watched {
	ctx, cancel := context.WithTimeout(n.bg, 5*time.Second)
	defer cancel()
	byUser, err := n.store.ReadWatched(ctx, pid)
	if err != nil {
		n.log.Warn("watch time read failed", "party", pid, "err", err)
		return nil
	}
	out := make([]partysvc.Watched, 0, len(byUser))
	for uid, ms := range byUser {
		out = append(out, partysvc.Watched{UserId: uid, WatchedMs: ms})
	}
	slices.SortFunc(out, func(a, b partysvc.Watched) int { return strings.Compare(a.UserId, b.UserId) })
	return out
}

// storeFailure turns a script rejection into ERROR, and anything else (Redis
// unreachable) into UNAVAILABLE (002 §11).
func (n *Node) storeFailure(c *conn, what string, err error, ref *string) {
	var rej *store.Rejection
	if !errors.As(err, &rej) {
		n.log.Warn("store failed", "op", what, "party", c.ticket.Pid, "err", err)
		n.reject(c, protocol.ErrorUnavailable, "Temporarily unavailable. Try again.", ref)
		return
	}
	switch rej.Code {
	case protocol.ErrorNotHost:
		n.notHost(c, what, ref)
	case protocol.ErrorPartyEnded:
		n.reject(c, protocol.ErrorPartyEnded, "This party has ended.", ref)
	case protocol.ErrorInvalidState:
		n.reject(c, protocol.ErrorInvalidState, "That isn't possible right now.", ref)
	default:
		n.reject(c, rej.Code, "Request rejected.", ref)
	}
}

// notHost rejects and logs with user and party (002 §3.1).
func (n *Node) notHost(c *conn, what string, ref *string) {
	n.log.Warn("non-host command rejected", "op", what, "party", c.ticket.Pid, "user", c.ticket.UserId)
	n.reject(c, protocol.ErrorNotHost, "Only the host can do that.", ref)
}

func (n *Node) reject(c *conn, code protocol.ErrorCode, message string, ref *string) {
	n.send(c, protocol.ErrorMessage{Type: protocol.TypeError, Code: code, Message: message, Ref: ref})
}

// send queues a message for this socket only.
func (n *Node) send(c *conn, msg any) {
	var head struct {
		Type protocol.MessageType `json:"type"`
	}
	b := n.encode(msg)
	_ = json.Unmarshal(b, &head)
	n.metrics.messagesOut.WithLabelValues(string(head.Type)).Inc()
	c.enqueue(b)
}

// contentRejections maps a validate reason (003 §11) to the user-facing
// message (002 §3.5). The reason itself never reaches the client.
var contentRejections = map[string]string{
	"SUBSCRIPTION_REQUIRED":     "A subscription is needed to choose a title.",
	"CONTENT_NOT_FOUND":         "That title isn't available.",
	"CONTENT_NOT_VOD":           "Live titles can't be watched in a party.",
	"CONTENT_NOT_PARTY_ENABLED": "That title can't be watched in a party.",
	"REGION_RESTRICTED":         "That title isn't available in your region.",
	"AGE_RESTRICTED":            "That title is age-restricted.",
}

func contentRejection(reason string) string {
	if m, ok := contentRejections[reason]; ok {
		return m
	}
	return "That title can't be played right now."
}

func validAction(a protocol.CommandAction) bool {
	for _, v := range protocol.CommandActions {
		if a == v {
			return true
		}
	}
	return false
}
