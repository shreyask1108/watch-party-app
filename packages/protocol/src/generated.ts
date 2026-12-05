/* eslint-disable */
/**
 * GENERATED from schema/protocol.schema.json — do not edit by hand.
 * Regenerate: npm run generate -w @watch-party/protocol
 */

/**
 * WebSocket message protocol. Source of truth: specs/technical/002-realtime-service.md §1. Every $defs name is the type name in TypeScript (src/generated.ts) and Go (go/protocol.go).
 */
export type Protocol = ClientMessage | ServerMessage;
/**
 * Client → server (002 §1.1)
 */
export type ClientMessage =
  | PingMessage
  | HeartbeatMessage
  | StatusMessage
  | CmdMessage
  | SelectContentMessage
  | EndPartyMessage
  | MuteMessage
  | KickMessage
  | ChatSendMessage
  | ReactionMessage
  | LeaveMessage;
export type HeartbeatState = 'PLAYING' | 'PAUSED' | 'BUFFERING';
export type ClientStatus = 'LOADING' | 'READY' | 'BUFFERING' | 'PLAYING';
export type CommandAction = 'PLAY' | 'PAUSE' | 'SEEK';
/**
 * Reactions travel as string IDs, never emoji characters (002 §1.3).
 */
export type ReactionId = 'heart' | 'laugh' | 'wow' | 'sad' | 'angry' | 'fire' | 'clap' | 'party';
/**
 * Server → client (002 §1.2)
 */
export type ServerMessage =
  | SnapshotMessage
  | PongMessage
  | StateMessage
  | ChatBroadcastMessage
  | ReactionsMessage
  | PresenceMessage
  | HostAbsentMessage
  | HostReturnedMessage
  | PartyEndedMessage
  | ForceDisconnectMessage
  | ReconnectHintMessage
  | ErrorMessage;
/**
 * 000-architecture.md §5.3
 */
export type PartyStatus = 'LOBBY' | 'READY' | 'PLAYING' | 'PAUSED' | 'CONTENT_ENDED' | 'ENDED';
export type Presence = 'CONNECTED' | 'RECONNECTING' | 'BUFFERING';
export type PresenceEvent = 'JOINED' | 'UPDATED' | 'LEFT';
/**
 * 002 §9
 */
export type EndReason = 'HOST_ENDED' | 'HOST_TIMEOUT' | 'IDLE' | 'ABANDONED';
export type ForceDisconnectReason = 'HANDOFF' | 'KICKED' | 'LEFT';
/**
 * 002 §1.4
 */
export type ErrorCode =
  | 'NOT_HOST'
  | 'RATE_LIMITED'
  | 'MUTED'
  | 'INVALID_STATE'
  | 'INVALID_COMMAND'
  | 'MESSAGE_TOO_LONG'
  | 'PARTY_ENDED'
  | 'UNAVAILABLE';

export interface PingMessage {
  type: 'PING';
  /**
   * Client local epoch ms at send
   */
  t1: number;
}
export interface HeartbeatMessage {
  type: 'HEARTBEAT';
  positionMs: number;
  state: HeartbeatState;
  bufferAheadMs: number;
}
export interface StatusMessage {
  type: 'STATUS';
  state: ClientStatus;
}
/**
 * Host only. positionMs is required by SEEK; the server validates that, not the schema.
 */
export interface CmdMessage {
  type: 'CMD';
  action: CommandAction;
  positionMs?: number;
  clientSeq: number;
}
export interface SelectContentMessage {
  type: 'SELECT_CONTENT';
  contentId: string;
}
export interface EndPartyMessage {
  type: 'END_PARTY';
}
/**
 * Host only. `muted` is absolute, never a toggle (002 §5).
 */
export interface MuteMessage {
  type: 'MUTE';
  userId: string;
  muted: boolean;
}
export interface KickMessage {
  type: 'KICK';
  userId: string;
}
/**
 * Client CHAT. Length (≤200 code points after trim) is enforced by the server, not the schema.
 */
export interface ChatSendMessage {
  type: 'CHAT';
  clientMsgId: string;
  text: string;
}
export interface ReactionMessage {
  type: 'REACTION';
  reaction: ReactionId;
}
export interface LeaveMessage {
  type: 'LEAVE';
}
export interface SnapshotMessage {
  type: 'SNAPSHOT';
  state: PartyState;
  participants: Participant[];
  /**
   * @maxItems 50
   */
  chat: ChatMessage[];
  serverTime: number;
  you: You;
  content: Content | null;
}
/**
 * 000-architecture.md §5.1 plus durationMs. Empty Redis fields travel as null.
 */
export interface PartyState {
  status: PartyStatus;
  contentId: string | null;
  durationMs: number;
  positionMs: number;
  /**
   * Server epoch ms at which positionMs was true
   */
  anchorAt: number;
  seq: number;
  hostUserId: string;
  capacity: number;
  hostAbsentSince: number | null;
  graceDeadline: number | null;
  positionAtHostDisconnect: number | null;
}
/**
 * 002 §1.3. No email, subscription status, or device information.
 */
export interface Participant {
  userId: string;
  displayName: string;
  isHost: boolean;
  muted: boolean;
  presence: Presence;
  ready: boolean;
}
/**
 * One chat message, as carried in SNAPSHOT.chat and the server CHAT message.
 */
export interface ChatMessage {
  msgId: string;
  clientMsgId: string;
  userId: string;
  displayName: string;
  text: string;
  serverTs: number;
}
export interface You {
  userId: string;
  isHost: boolean;
}
/**
 * 002 §1.3. Metadata only: each viewer fetches its own playback URL (003 §9d).
 */
export interface Content {
  id: string;
  title: string;
  durationMs: number;
  posterUrl: string;
}
export interface PongMessage {
  type: 'PONG';
  t1: number;
  serverTime: number;
}
export interface StateMessage {
  type: 'STATE';
  state: PartyState;
  /**
   * Current title's metadata; null in LOBBY. Every STATE carries it (002 §1.3).
   */
  content: Content | null;
}
/**
 * Server CHAT: the fields of ChatMessage plus type.
 */
export interface ChatBroadcastMessage {
  type: 'CHAT';
  msgId: string;
  clientMsgId: string;
  userId: string;
  displayName: string;
  text: string;
  serverTs: number;
}
export interface ReactionsMessage {
  type: 'REACTIONS';
  counts: Partial<Record<ReactionId, number>>;
  windowMs: number;
}
/**
 * Always carries the whole Participant, never a delta.
 */
export interface PresenceMessage {
  type: 'PRESENCE';
  event: PresenceEvent;
  participant: Participant;
}
export interface HostAbsentMessage {
  type: 'HOST_ABSENT';
  graceDeadline: number;
  positionAtHostDisconnect: number;
}
export interface HostReturnedMessage {
  type: 'HOST_RETURNED';
}
export interface PartyEndedMessage {
  type: 'PARTY_ENDED';
  reason: EndReason;
}
export interface ForceDisconnectMessage {
  type: 'FORCE_DISCONNECT';
  reason: ForceDisconnectReason;
}
export interface ReconnectHintMessage {
  type: 'RECONNECT_HINT';
  afterMs: number;
}
export interface ErrorMessage {
  type: 'ERROR';
  code: ErrorCode;
  message: string;
  /**
   * Correlates to the rejected message, e.g. clientSeq or clientMsgId
   */
  ref?: string;
}
