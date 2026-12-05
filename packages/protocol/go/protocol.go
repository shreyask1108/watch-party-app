// Package protocol holds the Go types for the WebSocket message protocol.
//
// Source of truth: ../schema/protocol.schema.json (specs/technical/002-realtime-service.md §1).
// Every Go type is named after its schema $def. protocol_test.go fails if the
// structs, enums, or message registries drift from the schema.
package protocol

// MessageType is the value of every message's "type" field.
type MessageType string

// Client → server message types (002 §1.1).
const (
	TypePing          MessageType = "PING"
	TypeHeartbeat     MessageType = "HEARTBEAT"
	TypeStatus        MessageType = "STATUS"
	TypeCmd           MessageType = "CMD"
	TypeSelectContent MessageType = "SELECT_CONTENT"
	TypeEndParty      MessageType = "END_PARTY"
	TypeMute          MessageType = "MUTE"
	TypeKick          MessageType = "KICK"
	TypeChat          MessageType = "CHAT" // both directions
	TypeReaction      MessageType = "REACTION"
	TypeLeave         MessageType = "LEAVE"
)

// Server → client message types (002 §1.2).
const (
	TypeSnapshot        MessageType = "SNAPSHOT"
	TypePong            MessageType = "PONG"
	TypeState           MessageType = "STATE"
	TypeReactions       MessageType = "REACTIONS"
	TypePresence        MessageType = "PRESENCE"
	TypeHostAbsent      MessageType = "HOST_ABSENT"
	TypeHostReturned    MessageType = "HOST_RETURNED"
	TypePartyEnded      MessageType = "PARTY_ENDED"
	TypeForceDisconnect MessageType = "FORCE_DISCONNECT"
	TypeReconnectHint   MessageType = "RECONNECT_HINT"
	TypeError           MessageType = "ERROR"
)

// ClientMessages maps each client → server type to a constructor for its struct.
var ClientMessages = map[MessageType]func() any{
	TypePing:          func() any { return &PingMessage{} },
	TypeHeartbeat:     func() any { return &HeartbeatMessage{} },
	TypeStatus:        func() any { return &StatusMessage{} },
	TypeCmd:           func() any { return &CmdMessage{} },
	TypeSelectContent: func() any { return &SelectContentMessage{} },
	TypeEndParty:      func() any { return &EndPartyMessage{} },
	TypeMute:          func() any { return &MuteMessage{} },
	TypeKick:          func() any { return &KickMessage{} },
	TypeChat:          func() any { return &ChatSendMessage{} },
	TypeReaction:      func() any { return &ReactionMessage{} },
	TypeLeave:         func() any { return &LeaveMessage{} },
}

// ServerMessages maps each server → client type to a constructor for its struct.
var ServerMessages = map[MessageType]func() any{
	TypeSnapshot:        func() any { return &SnapshotMessage{} },
	TypePong:            func() any { return &PongMessage{} },
	TypeState:           func() any { return &StateMessage{} },
	TypeChat:            func() any { return &ChatBroadcastMessage{} },
	TypeReactions:       func() any { return &ReactionsMessage{} },
	TypePresence:        func() any { return &PresenceMessage{} },
	TypeHostAbsent:      func() any { return &HostAbsentMessage{} },
	TypeHostReturned:    func() any { return &HostReturnedMessage{} },
	TypePartyEnded:      func() any { return &PartyEndedMessage{} },
	TypeForceDisconnect: func() any { return &ForceDisconnectMessage{} },
	TypeReconnectHint:   func() any { return &ReconnectHintMessage{} },
	TypeError:           func() any { return &ErrorMessage{} },
}

// ---- Enums ----

type PartyStatus string

const (
	PartyStatusLobby        PartyStatus = "LOBBY"
	PartyStatusReady        PartyStatus = "READY"
	PartyStatusPlaying      PartyStatus = "PLAYING"
	PartyStatusPaused       PartyStatus = "PAUSED"
	PartyStatusContentEnded PartyStatus = "CONTENT_ENDED"
	PartyStatusEnded        PartyStatus = "ENDED"
)

var PartyStatuses = []PartyStatus{
	PartyStatusLobby, PartyStatusReady, PartyStatusPlaying,
	PartyStatusPaused, PartyStatusContentEnded, PartyStatusEnded,
}

type HeartbeatState string

const (
	HeartbeatStatePlaying   HeartbeatState = "PLAYING"
	HeartbeatStatePaused    HeartbeatState = "PAUSED"
	HeartbeatStateBuffering HeartbeatState = "BUFFERING"
)

var HeartbeatStates = []HeartbeatState{HeartbeatStatePlaying, HeartbeatStatePaused, HeartbeatStateBuffering}

type ClientStatus string

const (
	ClientStatusLoading   ClientStatus = "LOADING"
	ClientStatusReady     ClientStatus = "READY"
	ClientStatusBuffering ClientStatus = "BUFFERING"
	ClientStatusPlaying   ClientStatus = "PLAYING"
)

var ClientStatuses = []ClientStatus{ClientStatusLoading, ClientStatusReady, ClientStatusBuffering, ClientStatusPlaying}

type CommandAction string

const (
	CommandActionPlay  CommandAction = "PLAY"
	CommandActionPause CommandAction = "PAUSE"
	CommandActionSeek  CommandAction = "SEEK"
)

var CommandActions = []CommandAction{CommandActionPlay, CommandActionPause, CommandActionSeek}

type Presence string

const (
	PresenceConnected    Presence = "CONNECTED"
	PresenceReconnecting Presence = "RECONNECTING"
	PresenceBuffering    Presence = "BUFFERING"
)

var Presences = []Presence{PresenceConnected, PresenceReconnecting, PresenceBuffering}

type PresenceEvent string

const (
	PresenceEventJoined  PresenceEvent = "JOINED"
	PresenceEventUpdated PresenceEvent = "UPDATED"
	PresenceEventLeft    PresenceEvent = "LEFT"
)

var PresenceEvents = []PresenceEvent{PresenceEventJoined, PresenceEventUpdated, PresenceEventLeft}

// ReactionId values travel as string IDs, never emoji characters (002 §1.3).
type ReactionId string

const (
	ReactionHeart ReactionId = "heart"
	ReactionLaugh ReactionId = "laugh"
	ReactionWow   ReactionId = "wow"
	ReactionSad   ReactionId = "sad"
	ReactionAngry ReactionId = "angry"
	ReactionFire  ReactionId = "fire"
	ReactionClap  ReactionId = "clap"
	ReactionParty ReactionId = "party"
)

var ReactionIds = []ReactionId{
	ReactionHeart, ReactionLaugh, ReactionWow, ReactionSad,
	ReactionAngry, ReactionFire, ReactionClap, ReactionParty,
}

type EndReason string

const (
	EndReasonHostEnded   EndReason = "HOST_ENDED"
	EndReasonHostTimeout EndReason = "HOST_TIMEOUT"
	EndReasonIdle        EndReason = "IDLE"
	EndReasonAbandoned   EndReason = "ABANDONED"
)

var EndReasons = []EndReason{EndReasonHostEnded, EndReasonHostTimeout, EndReasonIdle, EndReasonAbandoned}

type ForceDisconnectReason string

const (
	ForceDisconnectHandoff ForceDisconnectReason = "HANDOFF"
	ForceDisconnectKicked  ForceDisconnectReason = "KICKED"
	ForceDisconnectLeft    ForceDisconnectReason = "LEFT"
)

var ForceDisconnectReasons = []ForceDisconnectReason{ForceDisconnectHandoff, ForceDisconnectKicked, ForceDisconnectLeft}

type ErrorCode string

const (
	ErrorNotHost        ErrorCode = "NOT_HOST"
	ErrorRateLimited    ErrorCode = "RATE_LIMITED"
	ErrorMuted          ErrorCode = "MUTED"
	ErrorInvalidState   ErrorCode = "INVALID_STATE"
	ErrorInvalidCommand ErrorCode = "INVALID_COMMAND"
	ErrorMessageTooLong ErrorCode = "MESSAGE_TOO_LONG"
	ErrorPartyEnded     ErrorCode = "PARTY_ENDED"
	ErrorUnavailable    ErrorCode = "UNAVAILABLE"
)

var ErrorCodes = []ErrorCode{
	ErrorNotHost, ErrorRateLimited, ErrorMuted, ErrorInvalidState,
	ErrorInvalidCommand, ErrorMessageTooLong, ErrorPartyEnded, ErrorUnavailable,
}

// ---- Shared types ----

// PartyState is 000-architecture.md §5.1 plus DurationMs. Empty Redis fields travel as null.
type PartyState struct {
	Status                   PartyStatus `json:"status"`
	ContentId                *string     `json:"contentId"`
	DurationMs               int64       `json:"durationMs"`
	PositionMs               int64       `json:"positionMs"`
	AnchorAt                 int64       `json:"anchorAt"`
	Seq                      int64       `json:"seq"`
	HostUserId               string      `json:"hostUserId"`
	Capacity                 int64       `json:"capacity"`
	HostAbsentSince          *int64      `json:"hostAbsentSince"`
	GraceDeadline            *int64      `json:"graceDeadline"`
	PositionAtHostDisconnect *int64      `json:"positionAtHostDisconnect"`
}

// Participant carries no email, subscription status, or device information (002 §1.3).
type Participant struct {
	UserId      string   `json:"userId"`
	DisplayName string   `json:"displayName"`
	IsHost      bool     `json:"isHost"`
	Muted       bool     `json:"muted"`
	Presence    Presence `json:"presence"`
	Ready       bool     `json:"ready"`
}

// Content is metadata only: each viewer fetches its own playback URL (003 §9d).
type Content struct {
	Id         string `json:"id"`
	Title      string `json:"title"`
	DurationMs int64  `json:"durationMs"`
	PosterUrl  string `json:"posterUrl"`
}

type ChatMessage struct {
	MsgId       string `json:"msgId"`
	ClientMsgId string `json:"clientMsgId"`
	UserId      string `json:"userId"`
	DisplayName string `json:"displayName"`
	Text        string `json:"text"`
	ServerTs    int64  `json:"serverTs"`
}

type You struct {
	UserId string `json:"userId"`
	IsHost bool   `json:"isHost"`
}

// ---- Client → server ----

type PingMessage struct {
	Type MessageType `json:"type"`
	T1   int64       `json:"t1"`
}

type HeartbeatMessage struct {
	Type          MessageType    `json:"type"`
	PositionMs    int64          `json:"positionMs"`
	State         HeartbeatState `json:"state"`
	BufferAheadMs int64          `json:"bufferAheadMs"`
}

type StatusMessage struct {
	Type  MessageType  `json:"type"`
	State ClientStatus `json:"state"`
}

// CmdMessage is host only. PositionMs is required by SEEK; the server validates that.
type CmdMessage struct {
	Type       MessageType   `json:"type"`
	Action     CommandAction `json:"action"`
	PositionMs *int64        `json:"positionMs,omitempty"`
	ClientSeq  int64         `json:"clientSeq"`
}

type SelectContentMessage struct {
	Type      MessageType `json:"type"`
	ContentId string      `json:"contentId"`
}

type EndPartyMessage struct {
	Type MessageType `json:"type"`
}

// MuteMessage is host only. Muted is absolute, never a toggle (002 §5).
type MuteMessage struct {
	Type   MessageType `json:"type"`
	UserId string      `json:"userId"`
	Muted  bool        `json:"muted"`
}

type KickMessage struct {
	Type   MessageType `json:"type"`
	UserId string      `json:"userId"`
}

// ChatSendMessage is the client CHAT.
type ChatSendMessage struct {
	Type        MessageType `json:"type"`
	ClientMsgId string      `json:"clientMsgId"`
	Text        string      `json:"text"`
}

type ReactionMessage struct {
	Type     MessageType `json:"type"`
	Reaction ReactionId  `json:"reaction"`
}

type LeaveMessage struct {
	Type MessageType `json:"type"`
}

// ---- Server → client ----

type SnapshotMessage struct {
	Type         MessageType   `json:"type"`
	State        PartyState    `json:"state"`
	Participants []Participant `json:"participants"`
	Chat         []ChatMessage `json:"chat"`
	ServerTime   int64         `json:"serverTime"`
	You          You           `json:"you"`
	Content      *Content      `json:"content"`
}

type PongMessage struct {
	Type       MessageType `json:"type"`
	T1         int64       `json:"t1"`
	ServerTime int64       `json:"serverTime"`
}

// StateMessage carries content too: every STATE is enough to render (002 §1.3).
type StateMessage struct {
	Type    MessageType `json:"type"`
	State   PartyState  `json:"state"`
	Content *Content    `json:"content"`
}

// ChatBroadcastMessage is the server CHAT: ChatMessage plus type.
type ChatBroadcastMessage struct {
	Type MessageType `json:"type"`
	ChatMessage
}

type ReactionsMessage struct {
	Type     MessageType          `json:"type"`
	Counts   map[ReactionId]int64 `json:"counts"`
	WindowMs int64                `json:"windowMs"`
}

// PresenceMessage always carries the whole Participant, never a delta.
type PresenceMessage struct {
	Type        MessageType   `json:"type"`
	Event       PresenceEvent `json:"event"`
	Participant Participant   `json:"participant"`
}

type HostAbsentMessage struct {
	Type                     MessageType `json:"type"`
	GraceDeadline            int64       `json:"graceDeadline"`
	PositionAtHostDisconnect int64       `json:"positionAtHostDisconnect"`
}

type HostReturnedMessage struct {
	Type MessageType `json:"type"`
}

type PartyEndedMessage struct {
	Type   MessageType `json:"type"`
	Reason EndReason   `json:"reason"`
}

type ForceDisconnectMessage struct {
	Type   MessageType           `json:"type"`
	Reason ForceDisconnectReason `json:"reason"`
}

type ReconnectHintMessage struct {
	Type    MessageType `json:"type"`
	AfterMs int64       `json:"afterMs"`
}

type ErrorMessage struct {
	Type    MessageType `json:"type"`
	Code    ErrorCode   `json:"code"`
	Message string      `json:"message"`
	Ref     *string     `json:"ref,omitempty"`
}
