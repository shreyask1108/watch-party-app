// Time and timers are injected (spec 001 §1.2, §3). Engine code never reads
// the wall clock or schedules real timers directly; SystemClock is the only
// place in src/sync allowed to.

export interface Clock {
  /** Local epoch ms. */
  now(): number;
}

export type TimerHandle = number;

export interface Scheduler {
  setTimeout(cb: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export class SystemClock implements Clock, Scheduler {
  now(): number {
    // eslint-disable-next-line no-restricted-globals -- the one real clock
    return Date.now();
  }

  setTimeout(cb: () => void, ms: number): TimerHandle {
    // eslint-disable-next-line no-restricted-globals -- the one real timer
    return setTimeout(cb, ms) as unknown as TimerHandle; // Node types say Timeout
  }

  clearTimeout(handle: TimerHandle): void {
    // eslint-disable-next-line no-restricted-globals -- the one real timer
    clearTimeout(handle as unknown as Parameters<typeof clearTimeout>[0]);
  }
}

interface FakeTimer {
  id: TimerHandle;
  at: number;
  cb: () => void;
}

/**
 * Deterministic clock and scheduler for tests. Timers fire only when the
 * test advances time, in due-time order, with pending promise callbacks
 * drained after each one so async engine code runs to its next timer.
 */
export class FakeClock implements Clock, Scheduler {
  private current: number;
  private nextId = 1;
  private timers: FakeTimer[] = [];

  constructor(startMs = 1_700_000_000_000) {
    this.current = startMs;
  }

  now(): number {
    return this.current;
  }

  setTimeout(cb: () => void, ms: number): TimerHandle {
    const id = this.nextId++;
    this.timers.push({ id, at: this.current + Math.max(0, ms), cb });
    return id;
  }

  clearTimeout(handle: TimerHandle): void {
    this.timers = this.timers.filter((t) => t.id !== handle);
  }

  pendingTimers(): number {
    return this.timers.length;
  }

  /** Advance by `ms`, firing every timer due on the way at its due time. */
  async advance(ms: number): Promise<void> {
    const target = this.current + ms;
    await flushMicrotasks();
    for (;;) {
      const next = this.nextDue(target);
      if (!next) break;
      this.current = Math.max(this.current, next.at);
      this.timers = this.timers.filter((t) => t !== next);
      next.cb();
      await flushMicrotasks();
    }
    this.current = target;
  }

  /**
   * Jump forward without running anything in between, like a device that
   * slept: overdue timers then fire late, all at the new time.
   */
  async sleep(ms: number): Promise<void> {
    this.current += ms;
    await this.advance(0);
  }

  private nextDue(limit: number): FakeTimer | undefined {
    let best: FakeTimer | undefined;
    for (const t of this.timers) {
      if (t.at <= limit && (!best || t.at < best.at || (t.at === best.at && t.id < best.id))) {
        best = t;
      }
    }
    return best;
  }
}

/** Drain queued promise callbacks. Bounded; deep enough for engine chains. */
export async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}
