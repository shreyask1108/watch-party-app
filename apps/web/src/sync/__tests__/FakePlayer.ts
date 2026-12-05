import type { FakeClock, TimerHandle } from '../clock';
import type { PlayerPort, Unsubscribe } from '../PlayerPort';

export interface FakePlayerOptions {
  durationMs?: number;
  /** Media ms downloaded per wall ms while the network is up. */
  fillRate?: number;
  /** Like hls.js maxBufferLength: stop fetching this far ahead of playback. */
  maxBufferAheadMs?: number;
  /** Seeks outside the buffer restart it at this granularity, like HLS segments. */
  segmentMs?: number;
  /** Buffer needed ahead of a stalled position before `canplay` fires. */
  canPlayAheadMs?: number;
  /** Wall ms that `load()` takes. */
  loadDelayMs?: number;
}

const TICK_MS = 50;

/**
 * A simulated video element driven by FakeClock: one contiguous buffered
 * range that the "network" extends, playback that consumes it, a stall when
 * playback reaches the end of the buffer, and `canplay` once enough refills.
 */
export class FakePlayer implements PlayerPort {
  readonly durationMsValue: number;
  fillRate: number;
  networkUp = true;
  maxBufferAheadMs: number;
  readonly segmentMs: number;
  readonly canPlayAheadMs: number;
  readonly loadDelayMs: number;

  // Observable call log.
  readonly seeks: { atWallMs: number; toMs: number }[] = [];
  readonly rates: number[] = [];
  readonly maxHeights: (number | null)[] = [];
  readonly loads: string[] = [];
  /** Wall time of every play() call. */
  readonly plays: number[] = [];
  /** Buffer ahead of the playhead at each play() call. */
  readonly bufferedAtPlay: number[] = [];
  pauseCalls = 0;

  private pos = 0;
  private bufStart = 0;
  private bufEnd = 0;
  private playing = false;
  private rate = 1;
  private stalled = false;
  private stallReported = false;
  private lastAt: number;
  private readonly stallCbs = new Set<() => void>();
  private readonly canPlayCbs = new Set<() => void>();
  private tickTimer: TimerHandle | null = null;

  constructor(
    private readonly clock: FakeClock,
    opts: FakePlayerOptions = {},
  ) {
    this.durationMsValue = opts.durationMs ?? 3_600_000;
    this.fillRate = opts.fillRate ?? 5;
    this.maxBufferAheadMs = opts.maxBufferAheadMs ?? 30_000;
    this.segmentMs = opts.segmentMs ?? 2_000;
    this.canPlayAheadMs = opts.canPlayAheadMs ?? 1_000;
    this.loadDelayMs = opts.loadDelayMs ?? 0;
    this.lastAt = clock.now();
    this.scheduleTick();
  }

  // ---- PlayerPort ----------------------------------------------------------

  load(playbackUrl: string): Promise<void> {
    this.loads.push(playbackUrl);
    this.update();
    this.pos = this.bufStart = this.bufEnd = 0;
    this.playing = false;
    this.stalled = false;
    this.stallReported = false;
    return new Promise((resolve) => this.clock.setTimeout(resolve, this.loadDelayMs));
  }

  currentTimeMs(): number {
    this.update();
    return this.pos;
  }

  seek(ms: number): void {
    this.update();
    this.seeks.push({ atWallMs: this.clock.now(), toMs: ms });
    this.moveTo(ms);
  }

  play(): Promise<void> {
    this.update();
    this.plays.push(this.clock.now());
    this.bufferedAtPlay.push(this.bufferedAheadMs(this.pos));
    this.playing = true;
    return Promise.resolve();
  }

  pause(): void {
    this.update();
    this.pauseCalls++;
    this.playing = false;
  }

  setPlaybackRate(rate: number): void {
    this.update();
    this.rates.push(rate);
    this.rate = rate;
  }

  setMaxHeight(px: number | null): void {
    this.maxHeights.push(px);
  }

  bufferedAheadMs(atMs: number): number {
    this.update();
    return atMs >= this.bufStart && atMs < this.bufEnd ? this.bufEnd - atMs : 0;
  }

  onStall(cb: () => void): Unsubscribe {
    this.stallCbs.add(cb);
    return () => this.stallCbs.delete(cb);
  }

  onCanPlay(cb: () => void): Unsubscribe {
    this.canPlayCbs.add(cb);
    return () => this.canPlayCbs.delete(cb);
  }

  durationMs(): number {
    return this.durationMsValue;
  }

  // ---- Test controls -------------------------------------------------------

  get isPlaying(): boolean {
    return this.playing;
  }

  get isStalled(): boolean {
    return this.stalled;
  }

  get currentRate(): number {
    return this.rate;
  }

  get maxHeight(): number | null | undefined {
    return this.maxHeights.at(-1);
  }

  /** Shift the playhead without a seek being recorded: simulated drift. */
  nudge(deltaMs: number): void {
    this.update();
    this.moveTo(this.pos + deltaMs);
  }

  /** Throw away everything buffered past the playhead: it stalls next tick. */
  dropBuffer(): void {
    this.update();
    this.bufStart = this.bufEnd = this.pos;
  }

  /** Number of seeks that landed strictly before `ms`. */
  seeksBefore(ms: number, sinceIndex = 0): number {
    return this.seeks.slice(sinceIndex).filter((s) => s.toMs < ms).length;
  }

  lastSeek(): number | undefined {
    return this.seeks.at(-1)?.toMs;
  }

  dispose(): void {
    if (this.tickTimer !== null) this.clock.clearTimeout(this.tickTimer);
    this.tickTimer = null;
  }

  // ---- Simulation ----------------------------------------------------------

  private moveTo(ms: number): void {
    this.pos = Math.min(Math.max(ms, 0), this.durationMsValue);
    const unbuffered = this.pos < this.bufStart || this.pos >= this.bufEnd;
    if (unbuffered) {
      this.bufStart = this.bufEnd = Math.floor(this.pos / this.segmentMs) * this.segmentMs;
    }
    // Like a <video>: seeking into unbuffered media while playing waits.
    this.stalled = this.playing && unbuffered;
    this.stallReported = false;
  }

  private update(): void {
    const now = this.clock.now();
    const dt = now - this.lastAt;
    this.lastAt = now;
    if (dt <= 0) return;
    if (this.networkUp) {
      const room = this.pos + this.maxBufferAheadMs - this.bufEnd;
      this.bufEnd = Math.min(this.durationMsValue, this.bufEnd + Math.min(this.fillRate * dt, Math.max(0, room)));
    }
    if (this.playing && !this.stalled) {
      this.pos = Math.min(this.pos + this.rate * dt, this.bufEnd);
      if (this.pos >= this.bufEnd && this.bufEnd < this.durationMsValue) this.stalled = true;
    }
  }

  private scheduleTick(): void {
    this.tickTimer = this.clock.setTimeout(() => this.tick(), TICK_MS);
  }

  private tick(): void {
    this.update();
    if (this.stalled && !this.stallReported) {
      this.stallReported = true;
      for (const cb of [...this.stallCbs]) cb();
    } else if (this.stalled && this.bufEnd - this.pos >= this.canPlayAheadMs) {
      this.stalled = false;
      this.stallReported = false;
      for (const cb of [...this.canPlayCbs]) cb();
    }
    this.scheduleTick();
  }
}
