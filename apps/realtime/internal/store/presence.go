package store

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// SeatHold is how long a dropped participant keeps their seat (002 §7.2).
const SeatHold = 60 * time.Second

func watchedKey(pid string) string { return Channel(pid) + ":watched" }
func lockKey(name string) string   { return "sweeper:" + name + ":lock" }

var (
	releaseSeatScript = script("release_seat.lua")
	statusScript      = script("status.lua")
	heartbeatScript   = script("heartbeat.lua")
	disconnectScript  = script("disconnect.lua")
	seatExpireScript  = script("seat_expire.lua")
	releaseLockScript = script("release_lock.lua")
)

// participantFrom builds one Participant from a script's {member, profile, host} reply.
func participantFrom(uid string, res []string) protocol.Participant {
	profiles := map[string]string{}
	if res[2] != "" {
		profiles[uid] = res[2]
	}
	return participants(map[string]string{uid: res[1]}, profiles, res[3])[0]
}

// SetStatus applies a client STATUS to the member's presence and ready flag
// (002 §1.3). It returns the participant if anything changed, else nil.
func (s *Store) SetStatus(ctx context.Context, pid, uid, device string, status protocol.ClientStatus) (*protocol.Participant, error) {
	res, err := statusScript.Run(ctx, s.rdb, []string{stateKey(pid), membersKey(pid), profilesKey(pid)},
		uid, device, string(status)).StringSlice()
	if err != nil || res[0] != "CHANGED" {
		return nil, err
	}
	p := participantFrom(uid, res)
	return &p, nil
}

// Heartbeat credits watch time (004 §4) and, if the member was left
// RECONNECTING while this socket is alive, restores them: the participant is
// returned in that case, else nil.
func (s *Store) Heartbeat(ctx context.Context, pid, uid, device string, creditMs int64) (*protocol.Participant, error) {
	res, err := heartbeatScript.Run(ctx, s.rdb,
		[]string{stateKey(pid), membersKey(pid), profilesKey(pid), watchedKey(pid)},
		uid, device, creditMs, int64(PartyTTL.Seconds())).StringSlice()
	if err != nil || res[0] != "RESTORED" {
		return nil, err
	}
	// Outside the script: the timer set lives on another slot (000 §6).
	if err := s.rdb.ZRem(ctx, seatReconnect, seatEntry(pid, uid)).Err(); err != nil {
		return nil, err
	}
	p := participantFrom(uid, res)
	return &p, nil
}

// HoldSeat marks a dropped member RECONNECTING (002 §7.2). With timer, the
// seat:reconnect entry is written first, so a crash between the two leaves at
// worst a stale entry the sweeper discards (000 §6). Returns nil if the
// member wasn't held (left, removed, handed off, or the party ended).
func (s *Store) HoldSeat(ctx context.Context, pid, uid, device string, deadline int64, timer bool) (*protocol.Participant, error) {
	if timer {
		if err := s.rdb.ZAdd(ctx, seatReconnect, redis.Z{Score: float64(deadline), Member: seatEntry(pid, uid)}).Err(); err != nil {
			return nil, err
		}
	}
	res, err := disconnectScript.Run(ctx, s.rdb, []string{stateKey(pid), membersKey(pid), profilesKey(pid)},
		uid, device).StringSlice()
	if err != nil || res[0] != "RECONNECTING" {
		return nil, err
	}
	p := participantFrom(uid, res)
	return &p, nil
}

// ReleaseSeat runs release_seat.lua, the script the party service's REST
// leave uses (003 §9b), then ZREMs the reconnect timer. removed is false if
// the user held no seat.
func (s *Store) ReleaseSeat(ctx context.Context, pid, uid string) (bool, error) {
	n, err := releaseSeatScript.Run(ctx, s.rdb, []string{membersKey(pid), profilesKey(pid)}, uid).Int()
	if err != nil {
		return false, err
	}
	return n == 1, s.rdb.ZRem(ctx, seatReconnect, seatEntry(pid, uid)).Err()
}

func seatEntry(pid, uid string) string { return pid + ":" + uid }

// DueSeat is one overdue seat:reconnect entry.
type DueSeat struct {
	Pid, UserId string
	Entry       string
	Deadline    int64
}

// DueSeats lists up to limit seat holds whose deadline is at or before now,
// oldest first.
func (s *Store) DueSeats(ctx context.Context, now int64, limit int64) ([]DueSeat, error) {
	zs, err := s.rdb.ZRangeByScoreWithScores(ctx, seatReconnect, &redis.ZRangeBy{
		Min: "-inf", Max: strconv.FormatInt(now, 10), Count: limit,
	}).Result()
	if err != nil {
		return nil, err
	}
	out := make([]DueSeat, 0, len(zs))
	for _, z := range zs {
		entry, _ := z.Member.(string)
		pid, uid, ok := strings.Cut(entry, ":")
		if !ok {
			pid = "" // malformed: ExpireSeat only removes it
		}
		out = append(out, DueSeat{Pid: pid, UserId: uid, Entry: entry, Deadline: int64(z.Score)})
	}
	return out, nil
}

// ExpireSeat releases an overdue hold if the member is still RECONNECTING,
// then removes the timer entry either way (002 §8). Returns the released
// user's display name, or released = false if the re-check failed.
func (s *Store) ExpireSeat(ctx context.Context, d DueSeat) (released bool, name string, err error) {
	if d.Pid != "" {
		var res []string
		res, err = seatExpireScript.Run(ctx, s.rdb, []string{stateKey(d.Pid), membersKey(d.Pid), profilesKey(d.Pid)},
			d.UserId).StringSlice()
		if err != nil {
			return false, "", err
		}
		if res[0] == "RELEASED" {
			released, name = true, res[1]
		}
	}
	return released, name, s.rdb.ZRem(ctx, seatReconnect, d.Entry).Err()
}

// ClaimSweep takes a sweeper's per-run lock: SET NX PX (002 §8).
func (s *Store) ClaimSweep(ctx context.Context, name, token string, ttl time.Duration) (bool, error) {
	return s.rdb.SetNX(ctx, lockKey(name), token, ttl).Result()
}

// ReleaseSweep drops the lock if this node still holds it (002 §11 drain).
func (s *Store) ReleaseSweep(ctx context.Context, name, token string) error {
	return releaseLockScript.Run(ctx, s.rdb, []string{lockKey(name)}, token).Err()
}

// ReadWatched returns accumulated watch time per user (004 §4).
func (s *Store) ReadWatched(ctx context.Context, pid string) (map[string]int64, error) {
	raw, err := s.rdb.HGetAll(ctx, watchedKey(pid)).Result()
	if err != nil {
		return nil, err
	}
	out := make(map[string]int64, len(raw))
	for uid, v := range raw {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil {
			return nil, fmt.Errorf("watched %s: %w", uid, err)
		}
		out[uid] = n
	}
	return out, nil
}
