package server

import (
	"context"
	"time"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/events"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// maxWatchCreditMs caps what one heartbeat credits, so a long gap is never
// counted as watching (004 §4).
const maxWatchCreditMs = 10_000

// driftSampleEvery: one drift_sample per this many PLAYING heartbeats (004 §3).
const driftSampleEvery = 10

// disconnectTimeout bounds the seat-hold writes after a socket ends.
const disconnectTimeout = 5 * time.Second

// handleHeartbeat is 002 §7.1: liveness, and watch time while PLAYING (004 §4).
func (n *Node) handleHeartbeat(ctx context.Context, c *conn, m *protocol.HeartbeatMessage) {
	if !validHeartbeatState(m.State) || m.PositionMs < 0 || m.BufferAheadMs < 0 {
		n.reject(c, protocol.ErrorInvalidCommand, "Invalid heartbeat.", nil)
		return
	}
	c.liveness.Reset(n.cfg.HeartbeatTimeout)
	now := n.now()
	credit := min(max(now-c.lastBeat, 0), maxWatchCreditMs)
	c.lastBeat = now
	if m.State == protocol.HeartbeatStatePlaying {
		c.playingBeats++
		if c.playingBeats%driftSampleEvery == 0 {
			n.sampleDrift(ctx, c, m.PositionMs, now)
		}
	}
	restored, err := n.store.Heartbeat(ctx, c.ticket.Pid, c.ticket.UserId, c.ticket.DeviceId, credit, now)
	if err != nil {
		// Informational: no reply. The next heartbeat tries again.
		n.log.Warn("heartbeat failed", "party", c.ticket.Pid, "err", err)
		return
	}
	if restored != nil {
		n.publishPresence(ctx, c.ticket.Pid, protocol.PresenceEventUpdated, *restored)
		// A host wrongly taken for gone (e.g. by the liveness sweeper) is
		// plainly here: cancel the grace that started.
		if restored.IsHost {
			if err := n.hostReturned(ctx, c.ticket.Pid, c.ticket.UserId); err != nil {
				n.log.Warn("host return failed", "party", c.ticket.Pid, "err", err)
			}
		}
	}
}

// sampleDrift emits drift_sample if the party is PLAYING: the reported
// position minus the derived one at the node's server time (002 §7.1).
func (n *Node) sampleDrift(ctx context.Context, c *conn, positionMs, now int64) {
	live, ok, err := n.store.ReadState(ctx, c.ticket.Pid)
	if err != nil || !ok || live.State.Status != protocol.PartyStatusPlaying {
		return
	}
	derived := live.State.PositionMs + now - live.State.AnchorAt
	n.emit(events.TopicPlayback, "drift_sample", c.ticket.Pid, c.ticket.UserId, map[string]any{"driftMs": positionMs - derived})
}

// handleStatus is 002 §1.3: BUFFERING shows on everyone's list; READY counts
// toward "N of M ready". A stall's length goes to analytics when it ends.
func (n *Node) handleStatus(ctx context.Context, c *conn, m *protocol.StatusMessage) {
	if !validClientStatus(m.State) {
		n.reject(c, protocol.ErrorInvalidCommand, "Invalid status.", nil)
		return
	}
	switch now := n.now(); {
	case m.State == protocol.ClientStatusBuffering && c.bufferingSince == 0:
		c.bufferingSince = now
	case m.State != protocol.ClientStatusBuffering && c.bufferingSince != 0:
		n.emit(events.TopicPlayback, "buffering", c.ticket.Pid, c.ticket.UserId, map[string]any{"durationMs": max(now-c.bufferingSince, 0)})
		c.bufferingSince = 0
	}
	p, err := n.store.SetStatus(ctx, c.ticket.Pid, c.ticket.UserId, c.ticket.DeviceId, m.State)
	if err != nil {
		n.log.Warn("status failed", "party", c.ticket.Pid, "err", err)
		return
	}
	if p != nil {
		n.publishPresence(ctx, c.ticket.Pid, protocol.PresenceEventUpdated, *p)
	}
}

// handleLeave is 002 §7.2: release now, with the REST leave's script. The
// host ends the party instead.
func (n *Node) handleLeave(ctx context.Context, c *conn) {
	pid, uid := c.ticket.Pid, c.ticket.UserId
	live, ok, err := n.store.ReadState(ctx, pid)
	if err != nil {
		n.storeFailure(c, "LEAVE", err, nil)
		return
	}
	if !ok || live.State.Status == protocol.PartyStatusEnded {
		n.reject(c, protocol.ErrorPartyEnded, "This party has ended.", nil)
		return
	}
	if live.State.HostUserId == uid {
		n.reject(c, protocol.ErrorInvalidCommand, "The host can't leave. End the party instead.", nil)
		return
	}
	profile, _, err := n.store.ReadProfile(ctx, pid, uid)
	if err != nil {
		n.storeFailure(c, "LEAVE", err, nil)
		return
	}
	removed, err := n.store.ReleaseSeat(ctx, pid, uid)
	if err != nil {
		n.storeFailure(c, "LEAVE", err, nil)
		return
	}
	if !removed {
		return
	}
	n.left(ctx, pid, uid, profile.DisplayName)
	n.publishTo(ctx, pid, &Target{UserId: uid}, protocol.ForceDisconnectMessage{
		Type: protocol.TypeForceDisconnect, Reason: protocol.ForceDisconnectLeft,
	})
}

// disconnected runs after a socket ends (002 §7.2). A drop holds the seat as
// RECONNECTING for SeatHold; a socket the server ended (hand-off, second
// tab, kick, leave, drain, party end) does not. The host's seat is never put
// on the seat timer: a host drop starts host grace instead (002 §7.3).
func (n *Node) disconnected(c *conn) {
	if c.endingReason() != "" {
		return
	}
	ctx, cancel := context.WithTimeout(n.bg, disconnectTimeout)
	defer cancel()
	pid := c.ticket.Pid
	deadline := n.now() + n.cfg.SeatHold.Milliseconds()
	p, err := n.store.HoldSeat(ctx, pid, c.ticket.UserId, c.ticket.DeviceId, deadline, !c.isHost)
	if err != nil {
		if n.bg.Err() == nil {
			n.log.Warn("seat hold failed", "party", pid, "user", c.ticket.UserId, "err", err)
		}
		return
	}
	if p != nil {
		n.publishPresence(ctx, pid, protocol.PresenceEventUpdated, *p)
		if c.isHost {
			n.hostAbsent(ctx, pid, c.ticket.UserId)
		}
	}
}

// announce publishes event for uid, taken from a participant list.
func (n *Node) announce(ctx context.Context, pid string, event protocol.PresenceEvent, ps []protocol.Participant, uid string) {
	for _, p := range ps {
		if p.UserId == uid {
			n.publishPresence(ctx, pid, event, p)
			return
		}
	}
}

// left publishes PRESENCE LEFT; receivers use only userId (002 §1.3).
func (n *Node) left(ctx context.Context, pid, uid, name string) {
	n.publishPresence(ctx, pid, protocol.PresenceEventLeft, protocol.Participant{
		UserId: uid, DisplayName: name, Presence: protocol.PresenceConnected,
	})
}

func (n *Node) publishPresence(ctx context.Context, pid string, event protocol.PresenceEvent, p protocol.Participant) {
	n.publish(ctx, pid, protocol.PresenceMessage{Type: protocol.TypePresence, Event: event, Participant: p})
}

func validHeartbeatState(s protocol.HeartbeatState) bool {
	for _, v := range protocol.HeartbeatStates {
		if s == v {
			return true
		}
	}
	return false
}

func validClientStatus(s protocol.ClientStatus) bool {
	for _, v := range protocol.ClientStatuses {
		if s == v {
			return true
		}
	}
	return false
}
