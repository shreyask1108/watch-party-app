import type { ClientMessage, Participant, ServerMessage } from '@watch-party/protocol';
import { ApiError } from '../api/http';
import type { Joined, ReconnectRequest } from '../api/party';
import { WsClient, type ConnectionStatus, type SocketLike } from '../realtime/WsClient';
import type { RoomState } from '../store/room';
import type { Clock, Scheduler } from '../sync/clock';
import { ClockSync } from '../sync/ClockSync';
import type { PlayerPort } from '../sync/PlayerPort';
import { SyncEngine } from '../sync/SyncEngine';
import { joinErrorCopy, wsErrorCopy } from './errors';

/** Participants are capped at 720p; the host isn't (product spec §7). */
export const PARTICIPANT_MAX_HEIGHT = 720;
/** Bound on outstanding PINGs whose PONG never came (ClockSync times them out). */
const MAX_PENDING_PINGS = 20;

export interface PartySessionDeps {
  api: {
    reconnect(partyId: string, req: ReconnectRequest): Promise<Joined>;
    playback(contentId: string): Promise<{ playbackUrl: string }>;
  };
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

  hostPlay(): void {
    this.engine?.hostPlay();
  }

  hostPause(): void {
    this.engine?.hostPause();
  }

  /** On seek-bar release, not during the drag (001 §11). */
  hostSeek(positionMs: number): void {
    this.engine?.hostSeek(Math.max(0, Math.round(positionMs)));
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
    this.d.store.set({ connection: s });
  }

  // ---- Inbound -------------------------------------------------------------

  private onMessage(m: ServerMessage): void {
    if (this.stopped) return;
    switch (m.type) {
      case 'SNAPSHOT': {
        this.ensureEngine(m.you.isHost);
        this.engine?.applySnapshot(m.state);
        this.d.store.set({
          phase: 'live',
          you: m.you,
          state: m.state,
          participants: m.participants,
          content: m.content,
          lastSeq: m.state.seq,
          failure: null,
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
      case 'PRESENCE':
        this.d.store.set({ participants: applyPresence(this.d.store.get().participants, m.event, m.participant) });
        return;
      case 'ERROR': {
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
      default:
        // CHAT, REACTIONS (plan 006); HOST_ABSENT, HOST_RETURNED (plans 007–008);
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
