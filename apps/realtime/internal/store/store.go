// Package store is the realtime service's access to live party state in Redis
// (specs/technical/000-architecture.md §5–§6). Every mutation is a Lua script
// on one party's keys; no script touches a global timer set (000 §6).
package store

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
	protocol "github.com/shreyask1108/watch-party-app/packages/protocol/go"
)

const (
	// PartyTTL is refreshed on every state write (000 §6).
	PartyTTL = 6 * time.Hour
	// EndedTTL is the shortened TTL once a party ends (002 §9 step 5).
	EndedTTL = time.Hour

	seatReconnect  = "seat:reconnect"
	graceDeadlines = "grace:deadlines"
	contentEnds    = "content:ends"
	idleDeadlines  = "idle:deadlines"
	// heartbeats holds "pid:uid" scored by last heartbeat, for the liveness sweeper.
	heartbeats = "heartbeats"
)

// Channel is the party's pub/sub channel. The id is a literal hash tag, so all
// of a party's keys share one cluster slot (000 §6).
func Channel(pid string) string { return "party:{" + pid + "}" }

func stateKey(pid string) string       { return Channel(pid) + ":state" }
func membersKey(pid string) string     { return Channel(pid) + ":members" }
func profilesKey(pid string) string    { return Channel(pid) + ":profiles" }
func chatKey(pid string) string        { return Channel(pid) + ":chat" }
func kickedKey(pid string) string      { return Channel(pid) + ":kicked" }
func rebroadcastKey(pid string) string { return Channel(pid) + ":rebroadcast" }
func ticketKey(ticket string) string   { return "wsticket:" + ticket }

// dedupKey embeds the literal party hash tag, so the chat script stays on one slot.
func dedupKey(pid, clientMsgId string) string { return "chat:dedup:{" + pid + "}:" + clientMsgId }
func chatLimitKey(uid string) string          { return "ratelimit:chat:" + uid }

const (
	// ChatCap is the stored window (002 §5); SnapshotChat what SNAPSHOT carries.
	ChatCap      = 1000
	SnapshotChat = 50
)

//go:embed lua/*.lua
var luaFS embed.FS

func script(name string) *redis.Script {
	src, err := luaFS.ReadFile("lua/" + name)
	if err != nil {
		panic(err)
	}
	return redis.NewScript(string(src))
}

var (
	connectScript       = script("connect.lua")
	applyCmdScript      = script("apply_cmd.lua")
	selectContentScript = script("select_content.lua")
	endPartyScript      = script("end_party.lua")
	chatScript          = script("chat.lua")
	tokenBucketScript   = script("token_bucket.lua")
	muteScript          = script("mute.lua")
	kickScript          = script("kick.lua")
)

// Rejection is a script's refusal, carrying the protocol error code to send.
type Rejection struct{ Code protocol.ErrorCode }

func (r *Rejection) Error() string { return string(r.Code) }

// Connect outcomes that close the socket (002 §2).
var (
	ErrNoTicket       = errors.New("ticket missing or used")
	ErrNotMember      = errors.New("not a member")
	ErrDeviceMismatch = errors.New("seat held by another device")
	// ErrPartyEnded: the party's status is ENDED. Nothing was written, so
	// the 1h expiry end_party.lua set stays final (002 §9 step 5).
	ErrPartyEnded = errors.New("party ended")
)

// Store wraps a Redis client. UniversalClient so cluster mode works unchanged.
type Store struct {
	rdb redis.UniversalClient
}

func New(rdb redis.UniversalClient) *Store { return &Store{rdb: rdb} }

// Client exposes the Redis client for pub/sub.
func (s *Store) Client() redis.UniversalClient { return s.rdb }

func (s *Store) Ping(ctx context.Context) error { return s.rdb.Ping(ctx).Err() }

// Now is Redis TIME in epoch ms: the clock every anchor is written in.
func (s *Store) Now(ctx context.Context) (int64, error) {
	t, err := s.rdb.Time(ctx).Result()
	if err != nil {
		return 0, err
	}
	return t.UnixMilli(), nil
}

// Ticket is the payload written by the party service on join (003 §5 step 7).
type Ticket struct {
	Pid         string `json:"pid"`
	UserId      string `json:"userId"`
	DeviceId    string `json:"deviceId"`
	DisplayName string `json:"displayName"`
}

// RedeemTicket is GETDEL: a ticket works once (002 §2 step 2).
func (s *Store) RedeemTicket(ctx context.Context, ticket string) (Ticket, error) {
	raw, err := s.rdb.GetDel(ctx, ticketKey(ticket)).Result()
	if errors.Is(err, redis.Nil) {
		return Ticket{}, ErrNoTicket
	}
	if err != nil {
		return Ticket{}, err
	}
	var t Ticket
	if err := json.Unmarshal([]byte(raw), &t); err != nil || t.Pid == "" || t.UserId == "" {
		return Ticket{}, ErrNoTicket
	}
	return t, nil
}

// Connect marks the member connected and records their profile (002 §2 steps
// 4–5), and counts as a heartbeat at now. previous is the member's status
// before: CONNECTED or BUFFERING means another tab on the same device may
// still hold a socket. hostId is the party's host.
func (s *Store) Connect(ctx context.Context, t Ticket, now int64) (previous, hostId string, err error) {
	res, err := connectScript.Run(ctx, s.rdb,
		[]string{stateKey(t.Pid), membersKey(t.Pid), profilesKey(t.Pid), heartbeatsKey(t.Pid)},
		t.UserId, t.DeviceId, t.DisplayName, int64(PartyTTL.Seconds()), now).StringSlice()
	if err != nil {
		return "", "", err
	}
	switch res[0] {
	case "OK":
	case "NO_STATE", "NOT_MEMBER":
		return "", "", ErrNotMember
	case "ENDED":
		return "", "", ErrPartyEnded
	case "DEVICE_MISMATCH":
		return "", "", ErrDeviceMismatch
	default:
		return "", "", fmt.Errorf("connect.lua returned %q", res[0])
	}
	// Outside the script: the timer sets live on another slot (000 §6).
	if err := s.rdb.ZRem(ctx, seatReconnect, seatEntry(t.Pid, t.UserId)).Err(); err != nil {
		return "", "", err
	}
	return res[1], res[2], s.rdb.ZAdd(ctx, heartbeats, redis.Z{Score: float64(now), Member: seatEntry(t.Pid, t.UserId)}).Err()
}

// Snapshot is everything SNAPSHOT needs from Redis, read in one round trip.
type Snapshot struct {
	State        protocol.PartyState
	Participants []protocol.Participant
	Content      *protocol.Content
	Chat         []protocol.ChatMessage
}

// ReadSnapshot reads state, members, and profiles together. All three share a
// slot, so one pipeline reaches one node.
func (s *Store) ReadSnapshot(ctx context.Context, pid string) (Snapshot, error) {
	pipe := s.rdb.Pipeline()
	stateCmd := pipe.HGetAll(ctx, stateKey(pid))
	membersCmd := pipe.HGetAll(ctx, membersKey(pid))
	profilesCmd := pipe.HGetAll(ctx, profilesKey(pid))
	chatCmd := pipe.LRange(ctx, chatKey(pid), -SnapshotChat, -1)
	if _, err := pipe.Exec(ctx); err != nil {
		return Snapshot{}, err
	}
	fields := stateCmd.Val()
	if len(fields) == 0 {
		return Snapshot{}, ErrNotMember
	}
	state := decodeState(fields)
	content, err := decodeContent(fields["content"])
	if err != nil {
		return Snapshot{}, err
	}
	return Snapshot{
		State:        state,
		Participants: participants(membersCmd.Val(), profilesCmd.Val(), state.HostUserId),
		Content:      content,
		Chat:         decodeChat(chatCmd.Val()),
	}, nil
}

func decodeChat(raw []string) []protocol.ChatMessage {
	out := make([]protocol.ChatMessage, 0, len(raw))
	for _, r := range raw {
		var m protocol.ChatMessage
		if json.Unmarshal([]byte(r), &m) == nil {
			out = append(out, m)
		}
	}
	return out
}

// Profile is a member's party-scoped profile (000 §6).
type Profile struct {
	DisplayName string `json:"displayName"`
	Muted       bool   `json:"muted"`
	Ready       bool   `json:"ready"`
}

// ReadProfile returns the user's profile; found is false if there is none.
func (s *Store) ReadProfile(ctx context.Context, pid, uid string) (Profile, bool, error) {
	raw, err := s.rdb.HGet(ctx, profilesKey(pid), uid).Result()
	if errors.Is(err, redis.Nil) {
		return Profile{}, false, nil
	}
	if err != nil {
		return Profile{}, false, err
	}
	var p Profile
	return p, true, json.Unmarshal([]byte(raw), &p)
}

// TakeToken is a shared token bucket (e.g. chat: 5 per 10s per user, 002 §5).
func (s *Store) TakeToken(ctx context.Context, key string, capacity int, perSecond float64) (bool, error) {
	n, err := tokenBucketScript.Run(ctx, s.rdb, []string{key}, capacity, perSecond).Int()
	return n == 1, err
}

// TakeChatToken is 002 §5 step 2.
func (s *Store) TakeChatToken(ctx context.Context, uid string) (bool, error) {
	return s.TakeToken(ctx, chatLimitKey(uid), 5, 0.5)
}

// Chat outcomes besides success.
var (
	ErrMuted     = errors.New("muted")
	ErrDuplicate = errors.New("duplicate clientMsgId")
)

// AppendChat runs chat.lua: mute re-check, dedup, RPUSH/LTRIM, PUBLISH (002 §5).
func (s *Store) AppendChat(ctx context.Context, pid string, m protocol.ChatMessage, envelope []byte) error {
	msg, err := json.Marshal(m)
	if err != nil {
		return err
	}
	res, err := chatScript.Run(ctx, s.rdb,
		[]string{profilesKey(pid), dedupKey(pid, m.ClientMsgId), chatKey(pid), membersKey(pid), stateKey(pid)},
		m.UserId, string(msg), string(envelope), Channel(pid), int64(PartyTTL.Seconds()), ChatCap).Text()
	if err != nil {
		return err
	}
	switch res {
	case "OK":
		return nil
	case "PARTY_ENDED":
		return ErrPartyEnded
	case "NOT_MEMBER":
		return ErrNotMember
	case "MUTED":
		return ErrMuted
	case "DUPLICATE":
		return ErrDuplicate
	}
	return fmt.Errorf("chat.lua returned %q", res)
}

// ChatBefore is "load more" (002 §5): up to limit messages immediately before
// msgId in list order, oldest first; the latest if before is empty; nothing
// if before has been trimmed away.
func (s *Store) ChatBefore(ctx context.Context, pid, before string, limit int) ([]protocol.ChatMessage, error) {
	all, err := s.rdb.LRange(ctx, chatKey(pid), 0, -1).Result()
	if err != nil {
		return nil, err
	}
	end := len(all)
	if before != "" {
		end = -1
		for i := len(all) - 1; i >= 0; i-- {
			var head struct {
				MsgId string `json:"msgId"`
			}
			if json.Unmarshal([]byte(all[i]), &head) == nil && head.MsgId == before {
				end = i
				break
			}
		}
		if end < 0 {
			return []protocol.ChatMessage{}, nil
		}
	}
	return decodeChat(all[max(0, end-limit):end]), nil
}

// IsMember reports whether uid holds a seat (the participant role, 000 §4a).
func (s *Store) IsMember(ctx context.Context, pid, uid string) (bool, error) {
	return s.rdb.HExists(ctx, membersKey(pid), uid).Result()
}

// SetMuted runs mute.lua (002 §5).
func (s *Store) SetMuted(ctx context.Context, pid, hostId, target string, muted bool) error {
	flag := "0"
	if muted {
		flag = "1"
	}
	res, err := muteScript.Run(ctx, s.rdb, []string{stateKey(pid), membersKey(pid), profilesKey(pid)},
		hostId, target, flag).Text()
	if err != nil {
		return err
	}
	if res != "OK" {
		return &Rejection{Code: protocol.ErrorCode(res)}
	}
	return nil
}

// Kick runs kick.lua, then ZREMs the reconnect timer as a separate command
// (000 §6). Returns the kicked user's display name.
func (s *Store) Kick(ctx context.Context, pid, hostId, target string) (string, error) {
	res, err := kickScript.Run(ctx, s.rdb,
		[]string{stateKey(pid), membersKey(pid), profilesKey(pid), kickedKey(pid)},
		hostId, target, int64(PartyTTL.Seconds())).StringSlice()
	if err != nil {
		return "", err
	}
	if res[0] != "OK" {
		return "", &Rejection{Code: protocol.ErrorCode(res[0])}
	}
	name := ""
	if len(res) > 1 {
		name = res[1]
	}
	return name, s.rdb.ZRem(ctx, seatReconnect, seatEntry(pid, target)).Err()
}

// Live is what every STATE carries: the state and the current title's
// metadata, both from the state hash (002 §1.2).
type Live struct {
	State   protocol.PartyState
	Content *protocol.Content
}

// Message is the STATE message for this live state.
func (l Live) Message() protocol.StateMessage {
	return protocol.StateMessage{Type: protocol.TypeState, State: l.State, Content: l.Content}
}

// ReadState reads the state hash alone.
func (s *Store) ReadState(ctx context.Context, pid string) (Live, bool, error) {
	fields, err := s.rdb.HGetAll(ctx, stateKey(pid)).Result()
	if err != nil || len(fields) == 0 {
		return Live{}, false, err
	}
	live, err := decodeLive(fields)
	return live, err == nil, err
}

// ReadParticipants returns the participant list (for PRESENCE after SELECT_CONTENT).
func (s *Store) ReadParticipants(ctx context.Context, pid string, hostUserId string) ([]protocol.Participant, error) {
	pipe := s.rdb.Pipeline()
	membersCmd := pipe.HGetAll(ctx, membersKey(pid))
	profilesCmd := pipe.HGetAll(ctx, profilesKey(pid))
	if _, err := pipe.Exec(ctx); err != nil {
		return nil, err
	}
	return participants(membersCmd.Val(), profilesCmd.Val(), hostUserId), nil
}

// ApplyCmd runs apply_cmd.lua (002 §3.3) and keeps content:ends in step
// (§3.4). seekMs is required for SEEK. now is server time, for the projected
// end written before a PLAY: the entry exists before the party is PLAYING,
// and is re-scored to the exact end from the new anchor after (000 §6).
// fromMs is the derived position just before the command (004 §3).
func (s *Store) ApplyCmd(ctx context.Context, pid, userId string, action protocol.CommandAction, seekMs *int64, now int64) (live Live, fromMs int64, err error) {
	seek := ""
	if seekMs != nil {
		seek = strconv.FormatInt(*seekMs, 10)
	}
	if action == protocol.CommandActionPlay {
		if before, ok, err := s.ReadState(ctx, pid); err != nil {
			return Live{}, 0, err
		} else if ok && before.State.HostUserId == userId && before.State.DurationMs > 0 {
			remaining := before.State.DurationMs - before.State.PositionMs
			if before.State.Status == protocol.PartyStatusPlaying {
				remaining = before.State.DurationMs - (before.State.PositionMs + now - before.State.AnchorAt)
			}
			if err := s.rdb.ZAdd(ctx, contentEnds, redis.Z{Score: float64(now + max(remaining, 0)), Member: pid}).Err(); err != nil {
				return Live{}, 0, err
			}
		}
	}
	fields, err := runScript(ctx, s.rdb, applyCmdScript, []string{stateKey(pid)},
		userId, string(action), seek, int64(PartyTTL.Seconds()))
	if err != nil {
		return Live{}, 0, err
	}
	if live, err = decodeLive(fields); err != nil {
		return Live{}, 0, err
	}
	fromMs, _ = strconv.ParseInt(fields["from_ms"], 10, 64)
	return live, fromMs, s.scheduleContentEnd(ctx, pid, live.State)
}

// SelectContent runs select_content.lua (002 §3.5 steps 3–4).
func (s *Store) SelectContent(ctx context.Context, pid, userId string, c protocol.Content) (Live, error) {
	meta, err := json.Marshal(c)
	if err != nil {
		return Live{}, err
	}
	live, err := runStateScript(ctx, s.rdb, selectContentScript, []string{stateKey(pid), profilesKey(pid)},
		userId, c.Id, c.DurationMs, string(meta), int64(PartyTTL.Seconds()))
	if err != nil {
		return Live{}, err
	}
	// READY: nothing is playing, so no projected end (002 §3.4).
	return live, s.scheduleContentEnd(ctx, pid, live.State)
}

// ClaimRebroadcast elects this node to republish the party's state for the
// next interval: SET NX PX (002 §4).
func (s *Store) ClaimRebroadcast(ctx context.Context, pid string, interval time.Duration) (bool, error) {
	return s.rdb.SetNX(ctx, rebroadcastKey(pid), "1", interval).Result()
}

// Publish sends one channel envelope (002 §4).
func (s *Store) Publish(ctx context.Context, pid string, envelope []byte) error {
	return s.rdb.Publish(ctx, Channel(pid), envelope).Err()
}

func runStateScript(ctx context.Context, rdb redis.UniversalClient, sc *redis.Script, keys []string, args ...any) (Live, error) {
	fields, err := runScript(ctx, rdb, sc, keys, args...)
	if err != nil {
		return Live{}, err
	}
	return decodeLive(fields)
}

func decodeLive(fields map[string]string) (Live, error) {
	content, err := decodeContent(fields["content"])
	return Live{State: decodeState(fields), Content: content}, err
}

// runScript runs a script that returns {'OK', field, value, ...} or {code}.
func runScript(ctx context.Context, rdb redis.UniversalClient, sc *redis.Script, keys []string, args ...any) (map[string]string, error) {
	res, err := sc.Run(ctx, rdb, keys, args...).StringSlice()
	if err != nil {
		return nil, err
	}
	switch res[0] {
	case "OK":
	case "NO_STATE":
		return nil, &Rejection{Code: protocol.ErrorPartyEnded}
	default:
		return nil, &Rejection{Code: protocol.ErrorCode(res[0])}
	}
	return pairs(res[1:]), nil
}

// decodeState maps the state hash (000 §5.1) to PartyState. Empty fields travel as null.
func decodeState(f map[string]string) protocol.PartyState {
	return protocol.PartyState{
		Status:                   protocol.PartyStatus(f["status"]),
		ContentId:                optString(f["content_id"]),
		DurationMs:               integer(f["duration_ms"]),
		PositionMs:               integer(f["position_ms"]),
		AnchorAt:                 integer(f["anchor_at"]),
		Seq:                      integer(f["seq"]),
		HostUserId:               f["host_user_id"],
		Capacity:                 integer(f["capacity"]),
		HostAbsentSince:          optInt(f["host_absent_since"]),
		GraceDeadline:            optInt(f["grace_deadline"]),
		PositionAtHostDisconnect: optInt(f["position_at_host_disconnect"]),
	}
}

func decodeContent(raw string) (*protocol.Content, error) {
	if raw == "" {
		return nil, nil
	}
	var c protocol.Content
	if err := json.Unmarshal([]byte(raw), &c); err != nil {
		return nil, fmt.Errorf("state content: %w", err)
	}
	return &c, nil
}

type profile struct {
	DisplayName string `json:"displayName"`
	Muted       bool   `json:"muted"`
	Ready       bool   `json:"ready"`
}

// participants joins members (seat and presence) with profiles (name, mute,
// ready). A member still JOINING has claimed a seat but not connected, so is
// not yet in the room.
func participants(members, profiles map[string]string, hostUserId string) []protocol.Participant {
	out := make([]protocol.Participant, 0, len(members))
	for uid, value := range members {
		parts := strings.SplitN(value, "|", 3)
		status := ""
		if len(parts) > 1 {
			status = parts[1]
		}
		if status == "JOINING" {
			continue
		}
		var p profile
		if raw, ok := profiles[uid]; ok {
			_ = json.Unmarshal([]byte(raw), &p)
		}
		out = append(out, protocol.Participant{
			UserId:      uid,
			DisplayName: p.DisplayName,
			IsHost:      uid == hostUserId,
			Muted:       p.Muted,
			Presence:    presence(status),
			Ready:       p.Ready,
		})
	}
	return out
}

// presence maps a member status to Participant.presence. A pending hand-off is
// still in the room.
func presence(status string) protocol.Presence {
	switch status {
	case "RECONNECTING":
		return protocol.PresenceReconnecting
	case "BUFFERING":
		return protocol.PresenceBuffering
	default:
		return protocol.PresenceConnected
	}
}

func integer(s string) int64 {
	n, _ := strconv.ParseInt(s, 10, 64)
	return n
}

func optInt(s string) *int64 {
	if s == "" {
		return nil
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil {
		return nil
	}
	return &n
}

func optString(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
