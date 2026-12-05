import { describe, expect, it } from 'vitest';
import { FakeClock, SystemClock } from '../clock';

describe('FakeClock', () => {
  it('fires timers in due order at their due time', async () => {
    const clock = new FakeClock(0);
    const fired: [string, number][] = [];
    clock.setTimeout(() => fired.push(['b', clock.now()]), 200);
    clock.setTimeout(() => fired.push(['a', clock.now()]), 100);
    clock.setTimeout(() => fired.push(['c', clock.now()]), 200);
    await clock.advance(150);
    expect(fired).toEqual([['a', 100]]);
    await clock.advance(100);
    expect(fired).toEqual([['a', 100], ['b', 200], ['c', 200]]);
    expect(clock.now()).toBe(250);
  });

  it('fires timers scheduled by timers within the same advance', async () => {
    const clock = new FakeClock(0);
    const fired: number[] = [];
    clock.setTimeout(() => {
      fired.push(clock.now());
      clock.setTimeout(() => fired.push(clock.now()), 50);
    }, 50);
    await clock.advance(100);
    expect(fired).toEqual([50, 100]);
  });

  it('runs promise continuations between timers', async () => {
    const clock = new FakeClock(0);
    const log: string[] = [];
    void (async () => {
      await new Promise<void>((r) => clock.setTimeout(r, 10));
      log.push(`after-wait@${clock.now()}`);
      await new Promise<void>((r) => clock.setTimeout(r, 10));
      log.push(`after-second@${clock.now()}`);
    })();
    await clock.advance(25);
    expect(log).toEqual(['after-wait@10', 'after-second@20']);
  });

  it('clearTimeout cancels', async () => {
    const clock = new FakeClock(0);
    let fired = false;
    const t = clock.setTimeout(() => (fired = true), 10);
    clock.clearTimeout(t);
    await clock.advance(100);
    expect(fired).toBe(false);
    expect(clock.pendingTimers()).toBe(0);
  });

  it('sleep jumps time and fires overdue timers late, once', async () => {
    const clock = new FakeClock(0);
    const fired: number[] = [];
    clock.setTimeout(() => fired.push(clock.now()), 1_000);
    await clock.sleep(20 * 60_000);
    expect(fired).toEqual([20 * 60_000]);
  });
});

describe('SystemClock', () => {
  it('reads the real clock and schedules real timers', () => {
    const clock = new SystemClock();
    expect(clock.now()).toBeGreaterThan(1_700_000_000_000);
    const handle = clock.setTimeout(() => undefined, 60_000);
    clock.clearTimeout(handle); // never waited on: no real time in tests
  });
});
