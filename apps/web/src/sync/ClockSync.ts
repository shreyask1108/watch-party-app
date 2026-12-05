import type { Clock, Scheduler, TimerHandle } from './clock';
import {
  CLOCK_PING_TIMEOUT_MS,
  CLOCK_RESYNC_INTERVAL_MS,
  CLOCK_RESYNC_RTT_FACTOR,
  CLOCK_SYNC_SAMPLES,
  CLOCK_SYNC_SAMPLE_GAP_MS,
} from './constants';

/** Sends `PING { t1 }` and resolves with the matching `PONG`. */
export type PingTransport = (t1: number) => Promise<{ t1: number; serverTime: number }>;

interface Sample {
  rttMs: number;
  offsetMs: number;
}

/**
 * NTP-style offset estimation (spec 001 §4). The local wall clock is never
 * trusted for position; only `serverNow()` is.
 */
export class ClockSync {
  private offset = 0;
  private bestRtt = Number.POSITIVE_INFINITY;
  private resyncTimer: TimerHandle | null = null;
  private stopped = false;
  private readonly synced: Promise<void>;
  private markSynced!: () => void;

  constructor(
    private readonly clock: Clock,
    private readonly scheduler: Scheduler,
    private readonly transport: PingTransport,
  ) {
    this.synced = new Promise((resolve) => (this.markSynced = resolve));
  }

  serverNow(): number {
    return this.clock.now() + this.offset;
  }

  get offsetMs(): number {
    return this.offset;
  }

  get bestRttMs(): number {
    return this.bestRtt;
  }

  /**
   * Resolves once the initial burst has finished. If every sample was lost
   * the offset stays 0: degraded sync beats never starting.
   */
  whenSynced(): Promise<void> {
    return this.synced;
  }

  /** Initial burst, then a single-sample re-sync every 30s until `stop()`. */
  async start(): Promise<void> {
    const samples: Sample[] = [];
    for (let i = 0; i < CLOCK_SYNC_SAMPLES; i++) {
      if (i > 0) await this.delay(CLOCK_SYNC_SAMPLE_GAP_MS);
      if (this.stopped) return;
      const s = await this.sample();
      if (s) samples.push(s);
    }
    // Lowest RTT wins; averaging would mix in queueing delay.
    const best = samples.reduce<Sample | null>((a, b) => (!a || b.rttMs < a.rttMs ? b : a), null);
    if (best) this.accept(best);
    this.markSynced();
    this.scheduleResync();
  }

  /** One sample; replaces the offset only if its RTT ≤ 1.5 × best known. */
  async resyncOnce(): Promise<void> {
    const s = await this.sample();
    if (!s || this.stopped) return;
    if (s.rttMs <= this.bestRtt * CLOCK_RESYNC_RTT_FACTOR) this.accept(s);
  }

  stop(): void {
    this.stopped = true;
    if (this.resyncTimer !== null) this.scheduler.clearTimeout(this.resyncTimer);
    this.resyncTimer = null;
  }

  private accept(s: Sample): void {
    this.offset = s.offsetMs;
    this.bestRtt = Math.min(this.bestRtt, s.rttMs);
  }

  private scheduleResync(): void {
    if (this.stopped) return;
    this.resyncTimer = this.scheduler.setTimeout(() => {
      this.resyncTimer = null;
      void this.resyncOnce().then(() => this.scheduleResync());
    }, CLOCK_RESYNC_INTERVAL_MS);
  }

  private async sample(): Promise<Sample | null> {
    const t1 = this.clock.now();
    let timer: TimerHandle | null = null;
    const timeout = new Promise<null>((resolve) => {
      timer = this.scheduler.setTimeout(() => resolve(null), CLOCK_PING_TIMEOUT_MS);
    });
    try {
      const pong = await Promise.race([this.transport(t1), timeout]);
      if (!pong || pong.t1 !== t1) return null;
      const t3 = this.clock.now();
      const rttMs = t3 - t1;
      return { rttMs, offsetMs: pong.serverTime - (t1 + rttMs / 2) };
    } catch {
      return null;
    } finally {
      if (timer !== null) this.scheduler.clearTimeout(timer);
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => this.scheduler.setTimeout(resolve, ms));
  }
}
