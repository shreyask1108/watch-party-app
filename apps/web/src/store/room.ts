import type { Content, EndReason, Participant, PartyState, ReactionId, You } from '@watch-party/protocol';
import { create } from 'zustand';
import { emptyChat, type ChatLog } from '../party/chat';
import type { SyncView } from '../sync/SyncEngine';

/**
 * - `joining`: first connection in progress
 * - `live`: snapshot applied; the room renders
 * - `conflict`: the seat is on another device; ask before taking it over
 * - `handoff`: this device was replaced by another (FORCE_DISCONNECT HANDOFF)
 * - `failed`: join refused for good (full, invalid invite, …)
 * - `ended`: PARTY_ENDED, or join said the party is gone
 * - `left`: this user left (here or on another tab)
 * - `kicked`: removed by the host
 */
export type RoomPhase = 'joining' | 'live' | 'conflict' | 'handoff' | 'failed' | 'ended' | 'left' | 'kicked';

export interface RoomState {
  phase: RoomPhase;
  connection: 'connecting' | 'open' | 'reconnecting' | 'stopped';
  partyId: string | null;
  /** From the join/reconnect response, for the header (003 §5). */
  partyTitle: string | null;
  /** The party's current invite link, for the copy button. */
  inviteUrl: string | null;
  you: You | null;
  state: PartyState | null;
  participants: Participant[];
  content: Content | null;
  view: SyncView | null;
  /** Last `seq` received, for the debug overlay. */
  lastSeq: number | null;
  /** Other device's label for the hand-off prompt (003 §5). */
  conflictLabel: string | null;
  /** Join refusal or similar, shown in place of the room. */
  failure: string | null;
  /** Transient banner (005 §9). */
  notice: string | null;
  /** Rejected title pick, shown next to that title (005 §9). */
  contentError: { contentId: string; message: string } | null;
  endReason: EndReason | null;
  chat: ChatLog;
  /** Older messages may exist on the server ("load more"). */
  chatHasMore: boolean;
  chatLoading: boolean;
  /** Floating reactions currently animating; each key is unique. */
  bursts: { key: number; reaction: ReactionId }[];
  /** "Asha joined" / "Kabir left": quiet, at the bottom, gone after a few seconds. */
  presenceToasts: { key: number; text: string }[];
  /**
   * Host only: where the host was when they dropped, offered as "jump back"
   * after they return (FR-7). Null once used, dismissed, or overtaken by any
   * host command.
   */
  jumpBackMs: number | null;
}

export const initialRoom: RoomState = {
  phase: 'joining',
  connection: 'connecting',
  partyId: null,
  partyTitle: null,
  inviteUrl: null,
  you: null,
  state: null,
  participants: [],
  content: null,
  view: null,
  lastSeq: null,
  conflictLabel: null,
  failure: null,
  notice: null,
  contentError: null,
  endReason: null,
  chat: emptyChat,
  chatHasMore: false,
  chatLoading: false,
  bursts: [],
  presenceToasts: [],
  jumpBackMs: null,
};

export const useRoom = create<RoomState>(() => initialRoom);
