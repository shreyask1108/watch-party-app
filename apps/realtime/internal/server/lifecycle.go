package server

import (
	"context"

	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/events"
	"github.com/shreyask1108/watch-party-app/apps/realtime/internal/store"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// hostAbsent starts host grace once the host is RECONNECTING (002 §7.3):
// STATE (it carries hostAbsentSince and graceDeadline, so any one STATE is
// enough to render), then HOST_ABSENT. Playback is untouched.
func (n *Node) hostAbsent(ctx context.Context, pid, hostId string) {
	live, ok, err := n.store.HostAbsent(ctx, pid, hostId, n.now(), n.cfg.Grace)
	if err != nil {
		if n.bg.Err() == nil {
			n.log.Warn("host absence failed", "party", pid, "err", err)
		}
		return
	}
	if !ok {
		return
	}
	n.publish(ctx, pid, live.Message())
	n.publish(ctx, pid, protocol.HostAbsentMessage{
		Type:                     protocol.TypeHostAbsent,
		GraceDeadline:            deref(live.State.GraceDeadline),
		PositionAtHostDisconnect: deref(live.State.PositionAtHostDisconnect),
	})
}

// hostReturned cancels host grace (002 §7.3): STATE, then HOST_RETURNED.
// positionAtHostDisconnect stays in the state for the "jump back" offer.
func (n *Node) hostReturned(ctx context.Context, pid, hostId string) error {
	live, ok, err := n.store.HostReturn(ctx, pid, hostId)
	if err != nil || !ok {
		return err
	}
	n.publish(ctx, pid, live.Message())
	n.publish(ctx, pid, protocol.HostReturnedMessage{Type: protocol.TypeHostReturned})
	return nil
}

// partyEnded runs the end sequence after end_party.lua (002 §9): STATE and
// PARTY_ENDED to everyone (each node closes its sockets EndedLinger later,
// see hub.deliver), then finalize. Finalize emits party_ended: it has the
// party's created_at for durationMs, and does so exactly once (003 §6a).
func (n *Node) partyEnded(ctx context.Context, pid string, e store.Ended) {
	n.publish(ctx, pid, e.Message())
	n.publish(ctx, pid, protocol.PartyEndedMessage{Type: protocol.TypePartyEnded, Reason: e.Reason})
	// Frees the host's active-party slot (003 §3 step 4) and flushes watch time (004 §4).
	n.goBackground(func() { n.finalize(pid, e.Reason, e.PeakParticipants) })
}

// sweepGrace ends parties whose host stayed away past the grace deadline
// (002 §8). The script re-checks the host is still absent, so a host who
// returns at the last moment wins or loses cleanly on the party's slot.
func (n *Node) sweepGrace(ctx context.Context, now int64) (int64, error) {
	return n.sweepParties(ctx, now, n.store.DueGrace, func(d store.Due) error {
		e, ok, err := n.store.ExpireGrace(ctx, d, now)
		if err == nil && ok {
			n.partyEnded(ctx, d.Pid, e)
		}
		return err
	})
}

// sweepContent moves parties that played to the end of their title into
// CONTENT_ENDED (002 §3.4, §8). The party stays open (FR-8, AC-14).
func (n *Node) sweepContent(ctx context.Context, now int64) (int64, error) {
	return n.sweepParties(ctx, now, n.store.DueContent, func(d store.Due) error {
		live, ok, err := n.store.EndContent(ctx, d, now, n.cfg.IdleAfter)
		if err == nil && ok {
			n.publish(ctx, d.Pid, live.Message())
			n.emit(events.TopicLifecycle, "content_ended", d.Pid, "", map[string]any{"contentId": deref(live.State.ContentId)})
		}
		return err
	})
}

// sweepIdle ends parties nobody is in (ABANDONED if nobody ever entered,
// else IDLE), or that have sat in CONTENT_ENDED with no activity for
// IdleAfter (002 §8).
func (n *Node) sweepIdle(ctx context.Context, now int64) (int64, error) {
	return n.sweepParties(ctx, now, n.store.DueIdle, func(d store.Due) error {
		e, ok, err := n.store.ExpireIdle(ctx, d, now, n.cfg.IdleAfter)
		if err == nil && ok {
			n.partyEnded(ctx, d.Pid, e)
		}
		return err
	})
}

// sweepParties walks one party-keyed timer set in batches and reports the lag.
func (n *Node) sweepParties(ctx context.Context, now int64, due func(context.Context, int64, int64) ([]store.Due, error), act func(store.Due) error) (int64, error) {
	var lag int64
	for {
		batch, err := due(ctx, now, sweepBatch)
		if err != nil {
			return lag, err
		}
		if len(batch) > 0 && lag == 0 {
			lag = now - batch[0].Deadline
		}
		for _, d := range batch {
			if err := act(d); err != nil {
				return lag, err
			}
		}
		if len(batch) < sweepBatch || ctx.Err() != nil {
			return lag, ctx.Err()
		}
	}
}

func deref[T any](p *T) T {
	var zero T
	if p == nil {
		return zero
	}
	return *p
}

// emit sends one analytics event; never blocks (004 §1).
func (n *Node) emit(topic, typ, pid, uid string, props map[string]any) {
	n.cfg.Events.Publish(events.Event{Topic: topic, Type: typ, PartyId: pid, UserId: uid, Props: props})
}
