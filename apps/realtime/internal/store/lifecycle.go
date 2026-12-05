package store

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/redis/go-redis/v9"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

// Host grace and party lifecycle (002 §3.4, §7.3, §8, §9). Every script here
// touches only one party's keys; the timer-set writes around them follow
// 000 §6: ZADD before the state change, ZREM (or re-score) after.

// Grace is the host-absence policy (002 §7.3).
type Grace struct {
	// Normal is the usual grace window (300s).
	Normal time.Duration
	// Flap is the shortened window once the host has flapped (60s).
	Flap time.Duration
	// Window and Limit: more than Limit absences starting within Window,
	// this one included, get Flap instead of Normal (3 in 10 min).
	Window time.Duration
	Limit  int
}

// DefaultGrace is 002 §7.3.
var DefaultGrace = Grace{Normal: 5 * time.Minute, Flap: time.Minute, Window: 10 * time.Minute, Limit: 3}

var (
	hostAbsentScript = script("host_absent.lua")
	hostReturnScript = script("host_return.lua")
	contentEndScript = script("content_end.lua")
)

// HostAbsent starts host grace for a host already marked RECONNECTING
// (002 §7.3). The grace:deadlines entry is written first, at the earliest
// deadline the script could choose, and re-scored to the real one after; a
// sweeper finding the early score re-checks and re-schedules. ok is false if
// the script skipped (the host is back, an absence is already running, or
// the party ended).
func (s *Store) HostAbsent(ctx context.Context, pid, hostId string, now int64, g Grace) (Live, bool, error) {
	earliest := now + min(g.Normal, g.Flap).Milliseconds()
	if err := s.rdb.ZAdd(ctx, graceDeadlines, redis.Z{Score: float64(earliest), Member: pid}).Err(); err != nil {
		return Live{}, false, err
	}
	fields, ok, err := runOptional(ctx, s.rdb, hostAbsentScript, []string{stateKey(pid), membersKey(pid)},
		hostId, now, g.Normal.Milliseconds(), g.Flap.Milliseconds(), g.Window.Milliseconds(), g.Limit,
		int64(PartyTTL.Seconds()))
	if err != nil || !ok {
		return Live{}, false, err
	}
	live, err := decodeLive(fields)
	if err != nil {
		return Live{}, false, err
	}
	if d := live.State.GraceDeadline; d != nil && *d != earliest {
		if err := s.rdb.ZAdd(ctx, graceDeadlines, redis.Z{Score: float64(*d), Member: pid}).Err(); err != nil {
			return Live{}, false, err
		}
	}
	return live, true, nil
}

// HostReturn cancels host grace when the host is back (002 §7.3). ok is
// false if there was no absence to cancel.
func (s *Store) HostReturn(ctx context.Context, pid, hostId string) (Live, bool, error) {
	fields, ok, err := runOptional(ctx, s.rdb, hostReturnScript, []string{stateKey(pid)},
		hostId, int64(PartyTTL.Seconds()))
	if err != nil || !ok {
		return Live{}, false, err
	}
	if err := s.rdb.ZRem(ctx, graceDeadlines, pid).Err(); err != nil {
		return Live{}, false, err
	}
	// A new absence that began between the script and the ZREM lost its
	// timer entry to that ZREM: put it back.
	if d, err := s.rdb.HGet(ctx, stateKey(pid), "grace_deadline").Result(); err == nil && d != "" {
		if n, err := strconv.ParseInt(d, 10, 64); err == nil {
			if err := s.rdb.ZAdd(ctx, graceDeadlines, redis.Z{Score: float64(n), Member: pid}).Err(); err != nil {
				return Live{}, false, err
			}
		}
	}
	live, err := decodeLive(fields)
	return live, err == nil, err
}

// DueGrace, DueContent and DueIdle list up to limit parties whose entry in
// that timer set is at or before now, oldest first. Due.UserId is empty.
func (s *Store) DueGrace(ctx context.Context, now, limit int64) ([]Due, error) {
	return s.dueParties(ctx, graceDeadlines, now, limit)
}

func (s *Store) DueContent(ctx context.Context, now, limit int64) ([]Due, error) {
	return s.dueParties(ctx, contentEnds, now, limit)
}

func (s *Store) DueIdle(ctx context.Context, now, limit int64) ([]Due, error) {
	return s.dueParties(ctx, idleDeadlines, now, limit)
}

func (s *Store) dueParties(ctx context.Context, key string, now, limit int64) ([]Due, error) {
	zs, err := s.rdb.ZRangeByScoreWithScores(ctx, key, &redis.ZRangeBy{
		Min: "-inf", Max: strconv.FormatInt(now, 10), Count: limit,
	}).Result()
	if err != nil {
		return nil, err
	}
	out := make([]Due, 0, len(zs))
	for _, z := range zs {
		pid, _ := z.Member.(string)
		out = append(out, Due{Pid: pid, Entry: pid, Deadline: int64(z.Score)})
	}
	return out, nil
}

// settle finishes a sweeper action on one timer entry (002 §8): re-score it
// if the script says the deadline is later, else remove it unless a newer
// write replaced it since the sweeper read it.
func (s *Store) settle(ctx context.Context, key string, d Due, later string) error {
	if later != "" {
		n, err := strconv.ParseInt(later, 10, 64)
		if err == nil {
			return s.rdb.ZAdd(ctx, key, redis.Z{Score: float64(n), Member: d.Entry}).Err()
		}
	}
	return zremIfScript.Run(ctx, s.rdb, []string{key}, d.Entry, d.Deadline).Err()
}

// EndContent is the content sweeper's action (002 §3.4, §8): if the party is
// still PLAYING and has reached the end of the title, CONTENT_ENDED. The idle
// deadline is written first (000 §6); idleAfter is how long CONTENT_ENDED may
// sit with no activity. ok is false if the re-check failed.
func (s *Store) EndContent(ctx context.Context, d Due, now int64, idleAfter time.Duration) (Live, bool, error) {
	if err := s.rdb.ZAdd(ctx, idleDeadlines, redis.Z{Score: float64(now + idleAfter.Milliseconds()), Member: d.Pid}).Err(); err != nil {
		return Live{}, false, err
	}
	res, err := contentEndScript.Run(ctx, s.rdb, []string{stateKey(d.Pid)}, now, int64(PartyTTL.Seconds())).StringSlice()
	if err != nil {
		return Live{}, false, err
	}
	later := ""
	if res[0] == "LATER" {
		later = res[1]
	}
	if err := s.settle(ctx, contentEnds, d, later); err != nil {
		return Live{}, false, err
	}
	if res[0] != "OK" {
		return Live{}, false, nil
	}
	live, err := decodeLive(pairs(res[1:]))
	return live, err == nil, err
}

// Ended is the outcome of ending a party: the final state, why, and the peak
// to report.
type Ended struct {
	Live
	Reason           protocol.EndReason
	PeakParticipants int64
}

// EndParty is the host's END_PARTY (002 §3.6, §9).
func (s *Store) EndParty(ctx context.Context, pid, hostId string, now int64) (Ended, error) {
	res, err := s.end(ctx, pid, "HOST_ENDED", hostId, now, 0)
	if err != nil {
		return Ended{}, err
	}
	switch res[0] {
	case "OK":
		return s.ended(ctx, pid, res)
	case "NO_STATE":
		return Ended{}, &Rejection{Code: protocol.ErrorPartyEnded}
	default:
		return Ended{}, &Rejection{Code: protocol.ErrorCode(res[0])}
	}
}

// ExpireGrace is the grace sweeper's action (002 §8): end HOST_TIMEOUT if
// the host is still absent and the deadline has passed. ok is false if the
// re-check failed; the timer entry is settled either way.
func (s *Store) ExpireGrace(ctx context.Context, d Due, now int64) (Ended, bool, error) {
	return s.sweepEnd(ctx, graceDeadlines, d, "HOST_TIMEOUT", now, 0)
}

// ExpireIdle is the idle sweeper's action (002 §8): with nobody in the room,
// end ABANDONED if nobody ever entered, else IDLE; or IDLE if the party has
// sat in CONTENT_ENDED with no activity for idleAfter.
func (s *Store) ExpireIdle(ctx context.Context, d Due, now int64, idleAfter time.Duration) (Ended, bool, error) {
	return s.sweepEnd(ctx, idleDeadlines, d, "IDLE", now, idleAfter.Milliseconds())
}

func (s *Store) sweepEnd(ctx context.Context, key string, d Due, mode string, now, idleMs int64) (Ended, bool, error) {
	res, err := s.end(ctx, d.Pid, mode, "", now, idleMs)
	if err != nil {
		return Ended{}, false, err
	}
	if res[0] == "OK" {
		e, err := s.ended(ctx, d.Pid, res)
		return e, err == nil, err
	}
	later := ""
	if res[0] == "LATER" {
		later = res[1]
	}
	return Ended{}, false, s.settle(ctx, key, d, later)
}

func (s *Store) end(ctx context.Context, pid, mode, hostId string, now, idleMs int64) ([]string, error) {
	return endPartyScript.Run(ctx, s.rdb,
		[]string{stateKey(pid), membersKey(pid), profilesKey(pid), watchedKey(pid), heartbeatsKey(pid),
			chatKey(pid), kickedKey(pid)},
		mode, hostId, now, int64(EndedTTL.Seconds()), idleMs).StringSlice()
}

// ended removes an ended party from every party-keyed timer set, as separate
// commands (002 §9, 000 §6), and decodes the outcome.
func (s *Store) ended(ctx context.Context, pid string, res []string) (Ended, error) {
	pipe := s.rdb.Pipeline()
	pipe.ZRem(ctx, graceDeadlines, pid)
	pipe.ZRem(ctx, contentEnds, pid)
	pipe.ZRem(ctx, idleDeadlines, pid)
	// seat:reconnect and heartbeats entries are "pid:uid"; their sweepers
	// discard an ended party's entries.
	if _, err := pipe.Exec(ctx); err != nil {
		return Ended{}, err
	}
	fields := pairs(res[1:])
	peak, _ := strconv.ParseInt(fields["peak_participants"], 10, 64)
	live, err := decodeLive(fields)
	return Ended{Live: live, Reason: protocol.EndReason(fields["end_reason"]), PeakParticipants: peak}, err
}

// scheduleContentEnd keeps content:ends in step with a playback change
// (002 §3.4): a PLAYING party is scored at its projected end; any other
// status has no entry.
func (s *Store) scheduleContentEnd(ctx context.Context, pid string, st protocol.PartyState) error {
	if st.Status != protocol.PartyStatusPlaying {
		return s.rdb.ZRem(ctx, contentEnds, pid).Err()
	}
	return s.rdb.ZAdd(ctx, contentEnds, redis.Z{Score: float64(projectedEnd(st)), Member: pid}).Err()
}

func projectedEnd(st protocol.PartyState) int64 {
	return st.AnchorAt + (st.DurationMs - st.PositionMs)
}

// runOptional runs a script that returns {'OK', field, value, ...} or {'SKIP'}.
func runOptional(ctx context.Context, rdb redis.UniversalClient, sc *redis.Script, keys []string, args ...any) (map[string]string, bool, error) {
	res, err := sc.Run(ctx, rdb, keys, args...).StringSlice()
	if err != nil {
		return nil, false, err
	}
	switch res[0] {
	case "OK":
		return pairs(res[1:]), true, nil
	case "SKIP":
		return nil, false, nil
	}
	return nil, false, errors.New("unexpected script reply " + res[0])
}

func pairs(res []string) map[string]string {
	fields := make(map[string]string, len(res)/2)
	for i := 0; i+1 < len(res); i += 2 {
		fields[res[i]] = res[i+1]
	}
	return fields
}
