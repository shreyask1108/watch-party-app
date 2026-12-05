import type {
  CmdMessage,
  CommandAction,
  PartyState,
  PartyStatus,
  StatusMessage,
} from '@watch-party/protocol';
import type { Clock, Scheduler, TimerHandle } from './clock';
import {
  BUFFER_POLL_MS,
  COMMAND_PENDING_TIMEOUT_MS,
  CORRECTION_INTERVAL_MS,
  DEAD_ZONE_MS,
  GIVE_UP_AFTER_MS,
  GIVE_UP_RETRY_MS,
  HARD_SEEK_MS,
  LOOP_GAP_RESYNC_MS,
  QUALITY_FLOOR_HEIGHT_PX,
  QUALITY_FLOOR_MS,
  RATE_FAST,
  RATE_NORMAL,
  RATE_SLOW,
  SAFE_BUFFER_MS,
  STALLS_FOR_QUALITY_FLOOR,
  STALL_WINDOW_MS,
  STARTUP_ESTIMATE_MS,
} from './constants';
import type { PlayerPort, Unsubscribe } from './PlayerPort';
import { clampPosition, derivePosition } from './position';

export type EngineOutbound = StatusMessage | CmdMessage;

/** The part of `ClockSync` the engine uses. */
export interface ServerClock {
  serverNow(): number;
  readonly offsetMs: number;
  whenSynced(): Promise<void>;
  resyncOnce(): Promise<void>;
}

export interface SyncEngineDeps {
  clock: Clock;
  scheduler: Scheduler;
  player: PlayerPort;
  clockSync: ServerClock;
  send(msg: EngineOutbound): void;
  resolveSource(contentId: string): Promise<string>;
  /** 720 for participants, `null` for the host (product spec §7). */
  baseMaxHeight: number | null;
}

/** Spec 001 §13. */
export interface SyncView {
  status: PartyStatus;
  buffering: boolean;
  driftMs: number;
  offsetMs: number;
  struggling: boolean;
}

/**
 * - `none`: no content (LOBBY)
 * - `loading`: resolving and loading the source
 * - `positioning`: two-phase positioning (§8), for a join or a recovery
 * - `ready`: content loaded and positioned; the correction loop may run
 * - `failed`: the source failed to load; waiting for a retry
 */
type Stage = 'none' | 'loading' | 'positioning' | 'ready' | 'failed';

interface Wait {
  timer: TimerHandle;
  resolve: (completed: boolean) => void;
}

/**
 * Keeps the local player aligned with the party's authoritative state
 * (spec 001). Applies server state, never originates it: the only things it
 * sends are informational `STATUS` and, for the host, `CMD`.
 */
export class SyncEngine {
  private readonly d: SyncEngineDeps;
  private state: PartyState | null = null;
  private contentId: string | null = null;
  private stage: Stage = 'none';
  /** Bumped to cancel an in-flight load or positioning run. */
  private run = 0;
  private wait: Wait | null = null;
  private readySent = false;

  private buffering = false;
  private struggling = false;
  /** canplay arrived while a host command was pending (§11). */
  private recoveryDeferred = false;
  private giveUpTimer: TimerHandle | null = null;
  private retryTimer: TimerHandle | null = null;

  private stallTimes: number[] = [];
  private floorTimer: TimerHandle | null = null;

  private pending: { clientSeq: number; timer: TimerHandle } | null = null;
  private nextClientSeq = 0;

  private rate = RATE_NORMAL;
  private driftMs = 0;
  private loopTimer: TimerHandle | null = null;
  private lastTickAt = 0;
  private snapshotSeen = false;

  private readonly unsubs: Unsubscribe[] = [];
  private readonly listeners = new Set<(view: SyncView) => void>();
  private lastView: SyncView;
  private started = false;
  private disposed = false;

  constructor(deps: SyncEngineDeps) {
    this.d = deps;
    this.lastView = this.computeView();
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.unsubs.push(this.d.player.onStall(() => this.handleStall()));
    this.unsubs.push(this.d.player.onCanPlay(() => this.handleCanPlay()));
    this.applyCap();
    this.lastTickAt = this.d.clock.now();
    this.scheduleTick();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelRun();
    for (const u of this.unsubs.splice(0)) u();
    for (const t of [this.loopTimer, this.giveUpTimer, this.retryTimer, this.floorTimer, this.pending?.timer]) {
      if (t != null) this.d.scheduler.clearTimeout(t);
    }
    this.loopTimer = this.giveUpTimer = this.retryTimer = this.floorTimer = null;
    this.pending = null;
    this.listeners.clear();
  }

  // ---- View ---------------------------------------------------------------

  getView(): SyncView {
    return this.lastView;
  }

  subscribe(listener: (view: SyncView) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---- Inbound server messages ------------------------------------------

  /** `SNAPSHOT` on connect. Any snapshot after the first is a reconnect (§4). */
  applySnapshot(state: PartyState): void {
    if (this.snapshotSeen) void this.d.clockSync.resyncOnce();
    this.snapshotSeen = true;
    this.applyState(state);
  }

  /** `STATE` (§6). Full state, so stale or duplicate messages are no-ops. */
  applyState(next: PartyState): void {
    if (this.disposed) return;
    if (this.state && next.seq <= this.state.seq) return;
    this.state = next;
    // A newer seq reconciles whatever the host applied optimistically (§11).
    this.clearPending();

    if (next.contentId !== this.contentId) {
      if (next.contentId === null) this.unload();
      else void this.acquire(next.contentId);
    } else if (this.stage === 'positioning') {
      // e.g. the host seeked mid-join: the prefetch point is stale (§8).
      this.cancelRun();
      void this.position(this.run);
    } else if (this.stage === 'ready') {
      if (this.buffering) {
        // Recovery positions against the latest state when it runs (§9).
        if (next.status !== 'PLAYING') this.d.player.pause();
        this.resumeDeferredRecovery();
      } else {
        this.applyToPlayer(next, HARD_SEEK_MS);
      }
    }
    // `loading` and `failed` read the latest state once they proceed.
    this.notify();
  }

  /** `ERROR` whose `ref` is a `clientSeq` this engine sent (§11). */
  commandRejected(clientSeq: number): void {
    if (this.pending?.clientSeq !== clientSeq) return;
    this.revert();
  }

  // ---- Host commands (§11) ----------------------------------------------

  hostPlay(): number {
    return this.command('PLAY');
  }

  hostPause(): number {
    return this.command('PAUSE');
  }

  /** Call on seek-bar release, not during the drag. */
  hostSeek(positionMs: number): number {
    return this.command('SEEK', positionMs);
  }

  // ---- Lifecycle signals -------------------------------------------------

  /** `visibilitychange` to visible (§12). */
  onVisible(): void {
    void this.resyncAndCorrect();
  }

  /** User asked to retry from the "connection struggling" state (§10). */
  retry(): void {
    if (!this.struggling || this.disposed) return;
    this.clearTimer('retryTimer');
    if (this.stage === 'failed' && this.contentId !== null) {
      void this.acquire(this.contentId);
      return;
    }
    if (!this.buffering) return;
    this.armGiveUp();
    this.recover();
  }

  // ---- Applying state to the player -------------------------------------

  private applyToPlayer(s: PartyState, seekThresholdMs: number): void {
    const expected = this.expected(s);
    const drift = this.d.player.currentTimeMs() - expected;
    if (s.status === 'PLAYING') {
      if (Math.abs(drift) >= seekThresholdMs) {
        this.d.player.seek(expected);
        this.setRate(RATE_NORMAL);
      }
      this.play();
    } else {
      this.d.player.pause();
      this.setRate(RATE_NORMAL);
      if (Math.abs(drift) > DEAD_ZONE_MS) this.d.player.seek(expected);
    }
  }

  private command(action: CommandAction, positionMs?: number): number {
    const clientSeq = this.nextClientSeq++;
    const s = this.state;
    const clamped = s && positionMs !== undefined ? this.clamp(positionMs, s) : positionMs;
    if (this.stage === 'ready' && !this.buffering) {
      if (action === 'PLAY') this.play();
      else if (action === 'PAUSE') this.d.player.pause();
      else if (clamped !== undefined) this.d.player.seek(clamped);
    }
    this.clearPending();
    this.pending = {
      clientSeq,
      timer: this.d.scheduler.setTimeout(() => this.revert(), COMMAND_PENDING_TIMEOUT_MS),
    };
    const msg: CmdMessage = { type: 'CMD', action, clientSeq };
    if (action === 'SEEK' && clamped !== undefined) msg.positionMs = Math.round(clamped);
    this.d.send(msg);
    return clientSeq;
  }

  /** The held state is still authoritative; put the player back on it. */
  private revert(): void {
    this.clearPending();
    if (this.state && this.stage === 'ready') {
      if (this.buffering) this.resumeDeferredRecovery();
      else this.applyToPlayer(this.state, DEAD_ZONE_MS);
    }
  }

  private clearPending(): void {
    if (this.pending) this.d.scheduler.clearTimeout(this.pending.timer);
    this.pending = null;
  }

  // ---- Correction loop (§7) and sleep detection (§12) --------------------

  private scheduleTick(): void {
    this.loopTimer = this.d.scheduler.setTimeout(() => this.tick(), CORRECTION_INTERVAL_MS);
  }

  private tick(): void {
    const now = this.d.clock.now();
    const slept = now - this.lastTickAt > LOOP_GAP_RESYNC_MS;
    this.lastTickAt = now;
    if (slept) void this.resyncAndCorrect();
    else this.correct();
    if (!this.disposed) this.scheduleTick();
  }

  private async resyncAndCorrect(): Promise<void> {
    await this.d.clockSync.resyncOnce();
    this.correct();
  }

  private correct(): void {
    const s = this.state;
    if (
      this.disposed ||
      !s ||
      s.status !== 'PLAYING' ||
      this.stage !== 'ready' ||
      this.buffering ||
      this.pending
    ) {
      return;
    }
    const expected = this.expected(s);
    const drift = this.d.player.currentTimeMs() - expected; // + ahead, − behind
    const abs = Math.abs(drift);
    if (abs < DEAD_ZONE_MS) {
      this.setRate(RATE_NORMAL);
    } else if (abs < HARD_SEEK_MS) {
      this.setRate(drift > 0 ? RATE_SLOW : RATE_FAST);
    } else {
      this.d.player.seek(expected);
      this.setRate(RATE_NORMAL);
    }
    this.driftMs = drift;
    this.notify();
  }

  // ---- Join acquisition (§8) ----------------------------------------------

  private async acquire(contentId: string): Promise<void> {
    this.cancelRun();
    const run = this.run;
    this.contentId = contentId;
    this.stage = 'loading';
    this.readySent = false;
    this.endBuffering();
    this.d.player.pause();
    this.d.send({ type: 'STATUS', state: 'LOADING' });
    this.notify();
    try {
      const url = await this.d.resolveSource(contentId);
      if (run !== this.run) return;
      await this.d.player.load(url);
      if (run !== this.run) return;
    } catch {
      if (run !== this.run) return;
      this.stage = 'failed';
      this.struggling = true;
      this.retryTimer = this.d.scheduler.setTimeout(() => this.retry(), GIVE_UP_RETRY_MS);
      this.notify();
      return;
    }
    this.struggling = false;
    this.applyCap(); // a new source may reset the player's rendition cap
    await this.position(run);
  }

  /**
   * Two-phase positioning, shared by join and buffering recovery. Returns
   * without effect if a newer run superseded it.
   */
  private async position(run: number): Promise<void> {
    const s0 = this.state;
    if (!s0) return;
    this.stage = 'positioning';
    this.d.player.pause();
    this.setRate(RATE_NORMAL);

    let prefetchAt: number;
    if (s0.status === 'PLAYING') {
      await this.d.clockSync.whenSynced();
      if (run !== this.run) return;
      prefetchAt = this.clamp(this.derived(s0) + STARTUP_ESTIMATE_MS, s0);
    } else {
      prefetchAt = this.clamp(s0.positionMs, s0); // no clock math when paused
    }
    this.d.player.seek(prefetchAt);

    // Phase 1: buffer at the prefetch point.
    const buffered = await this.waitUntil(
      run,
      () => this.d.player.bufferedAheadMs(prefetchAt) >= SAFE_BUFFER_MS,
      () => BUFFER_POLL_MS,
    );
    if (!buffered) return;
    if (!this.readySent) {
      this.readySent = true;
      this.d.send({ type: 'STATUS', state: 'READY' });
    }

    // Phase 2: never seek behind the prefetch point; that region is not
    // buffered. Wait (paused) for the party to reach it.
    const reached = await this.waitUntil(
      run,
      () => !this.isPlaying() || this.derived(this.state as PartyState) >= prefetchAt,
      () => Math.max(1, Math.ceil(prefetchAt - this.derived(this.state as PartyState))),
    );
    if (!reached) return;
    // Buffering outlasted the estimate and the party has moved past what is
    // buffered: resuming there would stall. Prefetch again (§10 safe buffer).
    const s = this.state as PartyState;
    if (s.status === 'PLAYING' && this.d.player.bufferedAheadMs(this.expected(s)) < SAFE_BUFFER_MS) {
      return this.position(run);
    }
    this.reanchor();
    this.positioned();
  }

  /** Seek to the derived position of the latest state, and play if playing. */
  private reanchor(): void {
    const s = this.state as PartyState;
    this.d.player.seek(this.expected(s));
    this.setRate(RATE_NORMAL);
    if (s.status === 'PLAYING') this.play();
    else this.d.player.pause();
  }

  private positioned(): void {
    this.stage = 'ready';
    this.driftMs = 0;
    if (this.buffering) {
      this.endBuffering();
      this.d.send({ type: 'STATUS', state: 'PLAYING' });
    }
    this.notify();
  }

  private unload(): void {
    this.cancelRun();
    this.contentId = null;
    this.stage = 'none';
    this.endBuffering();
    this.d.player.pause();
  }

  // ---- Buffering recovery (§9) and death-spiral guards (§10) --------------

  private handleStall(): void {
    if (this.stage !== 'ready' || this.buffering || !this.isPlaying()) return;
    this.buffering = true;
    this.recordStall();
    this.d.send({ type: 'STATUS', state: 'BUFFERING' });
    this.armGiveUp();
    this.notify();
  }

  private handleCanPlay(): void {
    // While struggling we have stopped retrying; only retry() resumes.
    if (!this.buffering || this.struggling || this.stage !== 'ready') return;
    // The host's own optimistic seek can stall the player. Recovering now
    // would reposition against the pre-command state and yank the host
    // back; wait until the command resolves.
    if (this.pending) {
      this.recoveryDeferred = true;
      return;
    }
    this.recover();
  }

  private resumeDeferredRecovery(): void {
    if (!this.recoveryDeferred || this.pending || this.struggling) return;
    this.recoveryDeferred = false;
    this.recover();
  }

  private recover(): void {
    const s = this.state as PartyState;
    const target = this.expected(s);
    if (this.d.player.bufferedAheadMs(target) >= SAFE_BUFFER_MS) {
      // Short stall: the party's position is already buffered.
      this.reanchor();
      this.positioned();
      return;
    }
    this.cancelRun();
    void this.position(this.run);
  }

  private armGiveUp(): void {
    this.clearTimer('giveUpTimer');
    this.giveUpTimer = this.d.scheduler.setTimeout(() => this.giveUp(), GIVE_UP_AFTER_MS);
  }

  private giveUp(): void {
    this.giveUpTimer = null;
    if (!this.buffering) return;
    this.struggling = true;
    this.cancelRun();
    if (this.stage === 'positioning') this.stage = 'ready';
    this.retryTimer = this.d.scheduler.setTimeout(() => this.retry(), GIVE_UP_RETRY_MS);
    this.notify();
  }

  private endBuffering(): void {
    this.buffering = false;
    this.struggling = false;
    this.recoveryDeferred = false;
    this.clearTimer('giveUpTimer');
    this.clearTimer('retryTimer');
  }

  private recordStall(): void {
    const now = this.d.clock.now();
    this.stallTimes = this.stallTimes.filter((t) => now - t < STALL_WINDOW_MS);
    this.stallTimes.push(now);
    if (this.stallTimes.length >= STALLS_FOR_QUALITY_FLOOR && this.floorTimer === null) {
      this.stallTimes = [];
      this.floorTimer = this.d.scheduler.setTimeout(() => {
        this.floorTimer = null;
        this.applyCap();
      }, QUALITY_FLOOR_MS);
      this.applyCap();
    }
  }

  /** Lower of the base cap and the death-spiral floor; null is unlimited. */
  private applyCap(): void {
    const floor = this.floorTimer !== null ? QUALITY_FLOOR_HEIGHT_PX : null;
    const base = this.d.baseMaxHeight;
    const cap = base === null ? floor : floor === null ? base : Math.min(base, floor);
    this.d.player.setMaxHeight(cap);
  }

  // ---- Helpers -----------------------------------------------------------

  private derived(s: PartyState): number {
    return derivePosition(s, this.d.clockSync.serverNow());
  }

  private expected(s: PartyState): number {
    return this.clamp(this.derived(s), s);
  }

  private clamp(ms: number, s: PartyState): number {
    return clampPosition(ms, s.durationMs > 0 ? s.durationMs : this.d.player.durationMs());
  }

  private isPlaying(): boolean {
    return this.state?.status === 'PLAYING';
  }

  private play(): void {
    // Autoplay rejection is surfaced by the UI layer (plan 005), not here.
    this.d.player.play().catch(() => undefined);
  }

  private setRate(rate: number): void {
    if (rate === this.rate) return;
    this.rate = rate;
    this.d.player.setPlaybackRate(rate);
  }

  /** Re-checks `done` after `nextDelay()` ms until it holds or the run is cancelled. */
  private waitUntil(run: number, done: () => boolean, nextDelay: () => number): Promise<boolean> {
    return new Promise((resolve) => {
      const check = (): void => {
        this.wait = null;
        if (run !== this.run || this.disposed) return resolve(false);
        if (done()) return resolve(true);
        this.wait = { timer: this.d.scheduler.setTimeout(check, nextDelay()), resolve };
      };
      check();
    });
  }

  private cancelRun(): void {
    this.run++;
    if (this.wait) {
      this.d.scheduler.clearTimeout(this.wait.timer);
      this.wait.resolve(false);
      this.wait = null;
    }
  }

  private clearTimer(key: 'giveUpTimer' | 'retryTimer'): void {
    const t = this[key];
    if (t !== null) this.d.scheduler.clearTimeout(t);
    this[key] = null;
  }

  private computeView(): SyncView {
    return {
      status: this.state?.status ?? 'LOBBY',
      buffering: this.buffering,
      driftMs: this.driftMs,
      offsetMs: this.d.clockSync.offsetMs,
      struggling: this.struggling,
    };
  }

  private notify(): void {
    const next = this.computeView();
    const prev = this.lastView;
    if (
      prev.status === next.status &&
      prev.buffering === next.buffering &&
      prev.driftMs === next.driftMs &&
      prev.offsetMs === next.offsetMs &&
      prev.struggling === next.struggling
    ) {
      return;
    }
    this.lastView = next;
    for (const l of this.listeners) l(next);
  }
}
