import type { ChatMessage, ClientMessage, ErrorCode, Participant, ReactionId, ServerMessage } from '@watch-party/protocol';
import { ApiError } from '../api/http';
import type { Joined, ReconnectRequest } from '../api/party';
import { WsClient, type ConnectionStatus, type SocketLike } from '../realtime/WsClient';
import type { RoomState } from '../store/room';
import type { Clock, Scheduler, TimerHandle } from '../sync/clock';
import { ClockSync } from '../sync/ClockSync';
import type { PlayerPort } from '../sync/PlayerPort';
import { SyncEngine } from '../sync/SyncEngine';
import { addPending, appendMessage, codePoints, MAX_CHAT_CODE_POINTS, mergeSnapshot, prependHistory, setPending } from './chat';
import { joinErrorCopy, wsErrorCopy } from './errors';

/** Participants are capped at 720p; the host isn't (product spec §7). */
export const PARTICIPANT_MAX_HEIGHT = 720;
/** Bound on outstanding PINGs whose PONG never came (ClockSync times them out). */
const MAX_PENDING_PINGS = 20;
/** A send with no echo or error by now is shown as failed, with retry. */
export const CHAT_SEND_TIMEOUT_MS = 10_000;
/** "Load more" page size (002 §5). */
export const CHAT_PAGE = 50;
/** Floating glyphs per reaction id per frame; a big burst still reads as a burst. */
export const MAX_BURSTS_PER_REACTION = 6;
export const BURST_LIFETIME_MS = 2_000;
/** Liveness and watch time ride on this (002 §7.1); the server drops a socket after 15s of silence. */
export const HEARTBEAT_INTERVAL_MS = 5_000;
export const PRESENCE_TOAST_MS = 4_000;

export interface PartySessionDeps {
  api: {
    reconnect(partyId: string, req: ReconnectRequest): Promise<Joined>;
    playback(contentId: string): Promise<{ playbackUrl: string }>;
    chatHistory(partyId: string, before: string | null): Promise<{ messages: ChatMessage[] }>;
  };
  /** clientMsgId source; injectable for tests. */
  newId?(): string;
  partyId: string;
  deviceId: string;
  deviceLabel: string;
  /** The invite page's join; used for the first connection only. */
  initialTicket: Joined | null;
  player: PlayerPort;
  clock: Clock & Scheduler;
  createSocket(url: string): SocketLike;
  random(): number;
  store: { get(): RoomState; set(partial: Partial<RoomState>): void };
}

/**
 * One party room: ticket → WebSocket → clock sync → sync engine → player.
 * Framework-free; React renders the store it writes to.
 *
 * The invite is used once, by the invite page's join. Every connection here
 * after that first ticket reconnects by party id, checked against current
 * membership (003 §5.3, 005 §8a), so a rotated link never locks anyone out.
 *
 * The engine and clock sync are created on the first SNAPSHOT, because the
 * rendition cap depends on `you.isHost` (001 §3), and live for the whole
 * session. Reconnects only re-apply a snapshot.
 */
export class PartySession {
  private readonly ws: WsClient;
  private engine: SyncEngine | null = null;
  private clockSync: ClockSync | null = null;
  private unsubView: (() => void) | null = null;
  private readonly pings = new Map<number, (pong: { t1: number; serverTime: number }) => void>();
  private ticket: Joined | null;
  private forceHandoff = false;
  private stopped = false;
  /** Title the host last asked for, to place a rejection next to it (005 §9). */
  private pendingContentId: string | null = null;
  /** CHAT that arrives before this connection's SNAPSHOT is applied waits here. */
  private snapshotApplied = false;
  private chatBuffer: ChatMessage[] = [];
  private readonly sendTimers = new Map<string, number>();
  private burstKey = 0;
  private toastKey = 0;
  private heartbeatTimer: TimerHandle | null = null;

  constructor(private readonly d: PartySessionDeps) {
    this.ticket = d.initialTicket;
    this.ws = new WsClient({
      join: () => this.ticketFor(),
      createSocket: d.createSocket,
      scheduler: d.clock,
      random: d.random,
      onMessage: (m) => this.onMessage(m),
      onStatus: (s) => this.onStatus(s),
      onFatal: (e) => this.onJoinRefused(e),
    });
  }

  start(): void {
    this.d.store.set({ phase: 'joining', partyId: this.d.partyId });
    this.ws.start();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.ws.stop();
    for (const t of this.sendTimers.values()) this.d.clock.clearTimeout(t);
    this.sendTimers.clear();
    if (this.heartbeatTimer !== null) this.d.clock.clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.unsubView?.();
    this.engine?.dispose();
    this.clockSync?.stop();
    this.engine = null;
    this.clockSync = null;
  }

  // ---- User actions --------------------------------------------------------

  /** The hand-off prompt's "continue here" (003 §5, 005 §9). */
  takeOver(): void {
    if (this.stopped) return;
    this.forceHandoff = true;
    this.d.store.set({ phase: 'joining', conflictLabel: null });
    this.ws.stop();
    this.ws.start();
  }

  // Any host command answers the "jump back" offer: the host has taken over.
  hostPlay(): void {
    this.dismissJumpBack();
    this.engine?.hostPlay();
  }

  hostPause(): void {
    this.dismissJumpBack();
    this.engine?.hostPause();
  }

  /** On seek-bar release, not during the drag (001 §11). */
  hostSeek(positionMs: number): void {
    this.dismissJumpBack();
    this.engine?.hostSeek(Math.max(0, Math.round(positionMs)));
  }

  /** The returning host's one-tap jump back to where they dropped (FR-7, 002 §7.3). */
  jumpBack(): void {
    const to = this.d.store.get().jumpBackMs;
    if (to === null) return;
    this.hostSeek(to);
  }

  dismissJumpBack(): void {
    if (this.d.store.get().jumpBackMs !== null) this.d.store.set({ jumpBackMs: null });
  }

  selectContent(contentId: string): void {
    this.pendingContentId = contentId;
    this.d.store.set({ contentError: null });
    this.send({ type: 'SELECT_CONTENT', contentId });
  }

  endParty(): void {
    this.send({ type: 'END_PARTY' });
  }

  onVisible(): void {
    this.engine?.onVisible();
  }

  retryPlayback(): void {
    this.engine?.retry();
  }

  dismissNotice(): void {
    this.d.store.set({ notice: null });
  }

  // ---- Chat and reactions (002 §5, §6) ------------------------------------

  /** Shown at once as pending; the server's echo (matched on clientMsgId) confirms it. */
  sendChat(text: string): void {
    const trimmed = text.trim();
    if (!trimmed || codePoints(trimmed) > MAX_CHAT_CODE_POINTS || this.stopped) return;
    const clientMsgId = this.d.newId?.() ?? crypto.randomUUID();
    this.updateChat((log) => addPending(log, { clientMsgId, text: trimmed, status: 'sending', error: null }));
    this.transmitChat(clientMsgId, trimmed);
  }

  /** Same clientMsgId: if the first attempt did land, the server drops the repeat. */
  retryChat(clientMsgId: string): void {
    const p = this.d.store.get().chat.pending.find((x) => x.clientMsgId === clientMsgId);
    if (!p) return;
    this.updateChat((log) => setPending(log, clientMsgId, 'sending', null));
    this.transmitChat(clientMsgId, p.text);
  }

  async loadMoreChat(): Promise<void> {
    const { chat, chatLoading } = this.d.store.get();
    if (chatLoading) return;
    this.d.store.set({ chatLoading: true });
    try {
      const page = await this.d.api.chatHistory(this.d.partyId, chat.messages[0]?.msgId ?? null);
      this.d.store.set({
        chat: prependHistory(this.d.store.get().chat, page.messages),
        chatHasMore: page.messages.length === CHAT_PAGE,
      });
    } catch {
      this.d.store.set({ notice: "Couldn't load earlier messages. Try again." });
    } finally {
      this.d.store.set({ chatLoading: false });
    }
  }

  react(reaction: ReactionId): void {
    this.send({ type: 'REACTION', reaction });
  }

  /** Absolute, never a toggle (002 §5). */
  mute(userId: string, muted: boolean): void {
    this.send({ type: 'MUTE', userId, muted });
  }

  kick(userId: string): void {
    this.send({ type: 'KICK', userId });
  }

  private transmitChat(clientMsgId: string, text: string): void {
    const old = this.sendTimers.get(clientMsgId);
    if (old !== undefined) this.d.clock.clearTimeout(old);
    if (!this.ws.send({ type: 'CHAT', clientMsgId, text })) {
      this.updateChat((log) => setPending(log, clientMsgId, 'failed', 'Not sent — reconnecting'));
      return;
    }
    this.sendTimers.set(
      clientMsgId,
      this.d.clock.setTimeout(() => {
        this.sendTimers.delete(clientMsgId);
        this.updateChat((log) => setPending(log, clientMsgId, 'failed', 'Not sent'));
      }, CHAT_SEND_TIMEOUT_MS),
    );
  }

  private updateChat(f: (log: RoomState['chat']) => RoomState['chat']): void {
    this.d.store.set({ chat: f(this.d.store.get().chat) });
  }

  private confirmChat(msg: ChatMessage): void {
    const timer = this.sendTimers.get(msg.clientMsgId);
    if (timer !== undefined && msg.userId === this.d.store.get().you?.userId) {
      this.d.clock.clearTimeout(timer);
      this.sendTimers.delete(msg.clientMsgId);
    }
    this.updateChat((log) => appendMessage(log, msg, this.d.store.get().you?.userId ?? null));
  }

  private chatRejected(clientMsgId: string, code: ErrorCode, message: string): boolean {
    if (!this.d.store.get().chat.pending.some((p) => p.clientMsgId === clientMsgId)) return false;
    const timer = this.sendTimers.get(clientMsgId);
    if (timer !== undefined) this.d.clock.clearTimeout(timer);
    this.sendTimers.delete(clientMsgId);
    const copy =
      code === 'RATE_LIMITED' ? 'Slow down — try again in a moment'
      : code === 'MUTED' ? "You're muted in this party"
      : code === 'UNAVAILABLE' ? 'Not sent — try again'
      : (wsErrorCopy(code, message) ?? 'Not sent');
    this.updateChat((log) => setPending(log, clientMsgId, 'failed', copy));
    return true;
  }

  private burst(counts: Partial<Record<ReactionId, number>>): void {
    const added: RoomState['bursts'] = [];
    for (const [reaction, n] of Object.entries(counts) as [ReactionId, number][]) {
      for (let i = 0; i < Math.min(n, MAX_BURSTS_PER_REACTION); i++) added.push({ key: ++this.burstKey, reaction });
    }
    if (added.length === 0) return;
    this.d.store.set({ bursts: [...this.d.store.get().bursts, ...added] });
    const keys = new Set(added.map((b) => b.key));
    this.d.clock.setTimeout(() => {
      this.d.store.set({ bursts: this.d.store.get().bursts.filter((b) => !keys.has(b.key)) });
    }, BURST_LIFETIME_MS);
  }

  private presenceToast(text: string): void {
    const key = ++this.toastKey;
    this.d.store.set({ presenceToasts: [...this.d.store.get().presenceToasts, { key, text }] });
    this.d.clock.setTimeout(() => {
      this.d.store.set({ presenceToasts: this.d.store.get().presenceToasts.filter((t) => t.key !== key) });
    }, PRESENCE_TOAST_MS);
  }

  // ---- Heartbeats (002 §7.1) ----------------------------------------------

  private scheduleHeartbeat(): void {
    this.heartbeatTimer = this.d.clock.setTimeout(() => {
      this.heartbeat();
      this.scheduleHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
  }

  /** Sent whether or not the socket is open; a closed one drops it. */
  private heartbeat(): void {
    const { state, view } = this.d.store.get();
    if (!state || this.stopped) return;
    const positionMs = Math.max(0, Math.round(this.d.player.currentTimeMs()));
    this.send({
      type: 'HEARTBEAT',
      positionMs,
      state: view?.buffering ? 'BUFFERING' : state.status === 'PLAYING' ? 'PLAYING' : 'PAUSED',
      bufferAheadMs: Math.max(0, Math.round(this.d.player.bufferedAheadMs(positionMs))),
    });
  }

  // ---- Tickets -------------------------------------------------------------

  private async ticketFor(): Promise<Joined> {
    const handed = this.ticket;
    this.ticket = null;
    const joined =
      handed ??
      (await this.d.api.reconnect(this.d.partyId, {
        deviceId: this.d.deviceId,
        deviceLabel: this.d.deviceLabel,
        forceHandoff: this.forceHandoff,
      }));
    this.forceHandoff = false;
    this.d.store.set({ partyTitle: joined.title, inviteUrl: joined.inviteUrl });
    return joined;
  }

  private onJoinRefused(e: unknown): void {
    if (e instanceof ApiError && e.code === 'DEVICE_CONFLICT') {
      const label = e.body.deviceLabel;
      this.d.store.set({ phase: 'conflict', conflictLabel: typeof label === 'string' ? label : null });
      return;
    }
    if (e instanceof ApiError && e.code === 'PARTY_ENDED') {
      // A reconnect (e.g. after 4403) that finds the party gone (005 §9).
      this.d.store.set({ phase: 'ended', failure: joinErrorCopy(e), endReason: null });
      this.stop();
      return;
    }
    this.d.store.set({ phase: 'failed', failure: joinErrorCopy(e, this.d.store.get().state?.capacity) });
    this.stop();
  }

  private onStatus(s: ConnectionStatus): void {
    if (this.stopped && s !== 'stopped') return;
    // A new connection gets a new SNAPSHOT; chat waits for it (plan 006).
    if (s !== 'open') this.snapshotApplied = false;
    this.d.store.set({ connection: s });
  }

  // ---- Inbound -------------------------------------------------------------

  private onMessage(m: ServerMessage): void {
    if (this.stopped) return;
    switch (m.type) {
      case 'SNAPSHOT': {
        this.ensureEngine(m.you.isHost);
        this.engine?.applySnapshot(m.state);
        const first = this.d.store.get().chat.messages.length === 0;
        let chat = mergeSnapshot(this.d.store.get().chat, m.chat);
        for (const msg of this.chatBuffer) chat = appendMessage(chat, msg, m.you.userId);
        this.chatBuffer = [];
        this.snapshotApplied = true;
        this.d.store.set({
          phase: 'live',
          you: m.you,
          // A host connecting with a retained drop position has just come
          // back from an absence: offer to jump back there (002 §7.3).
          jumpBackMs: m.you.isHost && m.state.hostAbsentSince === null ? m.state.positionAtHostDisconnect : null,
          state: m.state,
          participants: m.participants,
          content: m.content,
          lastSeq: m.state.seq,
          failure: null,
          chat,
          // Older history may exist if the snapshot's window was full.
          chatHasMore: first ? m.chat.length === CHAT_PAGE : this.d.store.get().chatHasMore,
        });
        if (m.state.status === 'ENDED') this.ended(null);
        return;
      }
      case 'STATE': {
        this.engine?.applyState(m.state);
        const current = this.d.store.get().state;
        // Same seq rule as the engine (001 §6): never step back.
        if (!current || m.state.seq > current.seq) {
          this.d.store.set({ state: m.state, content: m.content, lastSeq: m.state.seq });
          if (m.content && m.content.id === this.pendingContentId) this.pendingContentId = null;
        }
        // PARTY_ENDED follows with the reason; it ends the session.
        return;
      }
      case 'PONG': {
        const resolve = this.pings.get(m.t1);
        this.pings.delete(m.t1);
        resolve?.(m);
        return;
      }
      case 'PRESENCE': {
        const { participants, you } = this.d.store.get();
        const known = participants.find((x) => x.userId === m.participant.userId);
        this.d.store.set({ participants: applyPresence(participants, m.event, m.participant) });
        // A returning RECONNECTING participant is already listed: not a join.
        if (m.participant.userId !== you?.userId) {
          if (m.event === 'JOINED' && !known) this.presenceToast(`${m.participant.displayName || 'Someone'} joined`);
          if (m.event === 'LEFT' && known) this.presenceToast(`${known.displayName || 'Someone'} left`);
        }
        return;
      }
      case 'CHAT': {
        const msg: ChatMessage = {
          msgId: m.msgId, clientMsgId: m.clientMsgId, userId: m.userId,
          displayName: m.displayName, text: m.text, serverTs: m.serverTs,
        };
        if (!this.snapshotApplied) this.chatBuffer.push(msg);
        else this.confirmChat(msg);
        return;
      }
      case 'REACTIONS':
        this.burst(m.counts);
        return;
      case 'ERROR': {
        if (m.ref !== undefined && this.chatRejected(m.ref, m.code, m.message)) return;
        if (m.ref !== undefined && /^\d+$/.test(m.ref)) this.engine?.commandRejected(Number(m.ref));
        if (m.code === 'PARTY_ENDED') {
          this.ended(null);
          return;
        }
        const copy = wsErrorCopy(m.code, m.message);
        if (m.code === 'INVALID_COMMAND' && this.pendingContentId) {
          this.d.store.set({ contentError: { contentId: this.pendingContentId, message: m.message } });
          this.pendingContentId = null;
        } else if (copy) {
          this.d.store.set({ notice: copy });
        }
        return;
      }
      case 'PARTY_ENDED':
        this.ended(m.reason);
        return;
      case 'FORCE_DISCONNECT':
        this.stop();
        if (m.reason === 'HANDOFF') this.d.store.set({ phase: 'handoff' });
        else if (m.reason === 'KICKED') this.d.store.set({ phase: 'kicked' });
        else this.d.store.set({ phase: 'left' });
        return;
      case 'HOST_ABSENT': {
        // STATE carries the same fields; this keeps the countdown right if
        // that STATE was missed. The countdown renders locally from
        // graceDeadline (002 §7.3).
        const current = this.d.store.get().state;
        if (current) {
          this.d.store.set({
            state: { ...current, graceDeadline: m.graceDeadline, positionAtHostDisconnect: m.positionAtHostDisconnect },
          });
        }
        return;
      }
      case 'HOST_RETURNED': {
        const current = this.d.store.get().state;
        if (current && current.graceDeadline !== null) {
          this.d.store.set({ state: { ...current, hostAbsentSince: null, graceDeadline: null } });
        }
        return;
      }
      default:
        // RECONNECT_HINT is handled inside WsClient.
        return;
    }
  }

  /** `reason` is null when we only learn the party is over (an ENDED snapshot, a refused command). */
  private ended(reason: RoomState['endReason']): void {
    this.d.store.set({ phase: 'ended', endReason: reason });
    this.stop();
  }

  private ensureEngine(isHost: boolean): void {
    if (this.engine) return;
    const clockSync = new ClockSync(this.d.clock, this.d.clock, (t1) => this.ping(t1));
    const engine = new SyncEngine({
      clock: this.d.clock,
      scheduler: this.d.clock,
      player: this.d.player,
      clockSync,
      send: (msg) => this.send(msg),
      resolveSource: async (contentId) => (await this.d.api.playback(contentId)).playbackUrl,
      baseMaxHeight: isHost ? null : PARTICIPANT_MAX_HEIGHT,
    });
    this.clockSync = clockSync;
    this.engine = engine;
    this.unsubView = engine.subscribe((view) => this.d.store.set({ view }));
    this.d.store.set({ view: engine.getView() });
    engine.start();
    void clockSync.start();
    this.scheduleHeartbeat();
  }

  private ping(t1: number): Promise<{ t1: number; serverTime: number }> {
    return new Promise((resolve) => {
      if (this.pings.size >= MAX_PENDING_PINGS) {
        const oldest = this.pings.keys().next().value;
        if (oldest !== undefined) this.pings.delete(oldest);
      }
      this.pings.set(t1, resolve);
      this.send({ type: 'PING', t1 });
    });
  }

  private send(msg: ClientMessage): void {
    this.ws.send(msg);
  }
}

/** PRESENCE always carries the whole participant; LEFT uses only userId (002 §1.3). */
export function applyPresence(list: Participant[], event: string, p: Participant): Participant[] {
  const others = list.filter((x) => x.userId !== p.userId);
  if (event === 'LEFT') return others;
  const at = list.findIndex((x) => x.userId === p.userId);
  if (at < 0) return [...list, p];
  const next = [...list];
  next[at] = p;
  return next;
}
