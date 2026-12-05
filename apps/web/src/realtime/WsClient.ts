import type { ClientMessage, ServerMessage } from '@watch-party/protocol';
import { isTransient } from '../api/http';
import type { Scheduler, TimerHandle } from '../sync/clock';

/** Backoff for reconnects: full jitter over an exponential cap. */
export const RECONNECT_BASE_MS = 500;
export const RECONNECT_MAX_MS = 30_000;

/** The subset of the browser `WebSocket` this client uses. */
export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type ConnectionStatus = 'connecting' | 'open' | 'reconnecting' | 'stopped';

export interface WsClientDeps {
  /**
   * Runs join and returns a fresh ticket. Called for every connection: a
   * ticket is single-use, so each reconnect re-runs join (002 §2).
   */
  join(): Promise<{ wsUrl: string; ticket: string }>;
  createSocket(url: string): SocketLike;
  scheduler: Scheduler;
  /** In [0, 1). Injected so backoff jitter is deterministic in tests. */
  random(): number;
  onMessage(msg: ServerMessage): void;
  onStatus(status: ConnectionStatus): void;
  /** Join failed in a way retrying can't fix (e.g. PARTY_ENDED). Stops the client. */
  onFatal(error: unknown): void;
}

/**
 * One party connection that survives drops. Every connection attempt runs
 * join for a new ticket, then opens the socket; drops reconnect with
 * jittered exponential backoff, and `RECONNECT_HINT` reconnects at the
 * server's chosen moment (002 §11). The server's `SNAPSHOT` on each connect
 * makes reconnection stateless for the caller.
 */
export class WsClient {
  private socket: SocketLike | null = null;
  private timer: TimerHandle | null = null;
  private attempt = 0;
  /** A reconnect the server asked for; overrides backoff. */
  private hintAt: TimerHandle | null = null;
  private stopped = true;
  /** Bumped per connection so callbacks from an old socket are ignored. */
  private generation = 0;

  constructor(private readonly d: WsClientDeps) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.generation++;
    this.clearTimers();
    this.socket?.close(1000, 'client stop');
    this.socket = null;
    this.d.onStatus('stopped');
  }

  /** Sends if open; otherwise drops: the server's next STATE corrects us. */
  send(msg: ClientMessage): boolean {
    if (!this.socket || this.stopped) return false;
    try {
      this.socket.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  get isOpen(): boolean {
    return this.socket !== null;
  }

  private async connect(): Promise<void> {
    const gen = ++this.generation;
    this.d.onStatus(this.attempt === 0 ? 'connecting' : 'reconnecting');
    let joined: { wsUrl: string; ticket: string };
    try {
      joined = await this.d.join();
    } catch (e) {
      if (gen !== this.generation || this.stopped) return;
      if (isTransient(e)) {
        this.scheduleReconnect();
      } else {
        this.stop();
        this.d.onFatal(e);
      }
      return;
    }
    if (gen !== this.generation || this.stopped) return;

    const url = `${joined.wsUrl}?ticket=${encodeURIComponent(joined.ticket)}`;
    const socket = this.d.createSocket(url);
    socket.onopen = () => {
      if (gen !== this.generation) return;
      this.socket = socket;
      this.attempt = 0;
      this.d.onStatus('open');
    };
    socket.onmessage = (ev) => {
      if (gen !== this.generation || typeof ev.data !== 'string') return;
      let msg: ServerMessage;
      try {
        msg = JSON.parse(ev.data) as ServerMessage;
      } catch {
        return;
      }
      if (msg.type === 'RECONNECT_HINT') this.hint(msg.afterMs);
      this.d.onMessage(msg);
    };
    socket.onerror = () => {};
    socket.onclose = () => {
      if (gen !== this.generation) return;
      this.socket = null;
      if (this.stopped) return;
      // Backoff grows until a socket opens, which resets it.
      this.scheduleReconnect();
    };
  }

  /** The server is draining: reconnect after `afterMs`, even if it closes us first. */
  private hint(afterMs: number): void {
    if (this.timer !== null) this.d.scheduler.clearTimeout(this.timer);
    this.timer = null;
    if (this.hintAt !== null) this.d.scheduler.clearTimeout(this.hintAt);
    this.hintAt = this.d.scheduler.setTimeout(() => {
      this.hintAt = null;
      if (this.stopped) return;
      this.generation++;
      this.socket?.close(1000, 'reconnect hint');
      this.socket = null;
      this.attempt = 0;
      void this.connect();
    }, Math.max(0, afterMs));
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.hintAt !== null) return; // a hinted reconnect is already set
    const cap = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.attempt);
    const delay = Math.floor(this.d.random() * cap);
    this.attempt++;
    this.d.onStatus('reconnecting');
    if (this.timer !== null) this.d.scheduler.clearTimeout(this.timer);
    this.timer = this.d.scheduler.setTimeout(() => {
      this.timer = null;
      void this.connect();
    }, delay);
  }

  private clearTimers(): void {
    if (this.timer !== null) this.d.scheduler.clearTimeout(this.timer);
    if (this.hintAt !== null) this.d.scheduler.clearTimeout(this.hintAt);
    this.timer = this.hintAt = null;
  }
}
