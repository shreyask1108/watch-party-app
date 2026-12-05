import { describe, expect, it } from 'vitest';
import { FakeClock } from '../clock';
import { ClockSync, type PingTransport } from '../ClockSync';
import {
  CLOCK_PING_TIMEOUT_MS,
  CLOCK_RESYNC_INTERVAL_MS,
  CLOCK_SYNC_SAMPLES,
  CLOCK_SYNC_SAMPLE_GAP_MS,
} from '../constants';

const TWO_HOURS = 2 * 60 * 60 * 1000;

interface Leg {
  /** ms from send until the server stamps serverTime */
  out: number;
  /** ms from the server stamp until the client receives the PONG */
  back: number;
}

/**
 * A server whose clock is `local + trueOffset`. Each PING takes the next
 * scripted leg; asymmetric legs model queueing delay.
 */
function fakeServer(clock: FakeClock, trueOffset: number, legs: (Leg | 'lost' | 'error' | 'mismatch')[]) {
  const sentAt: number[] = [];
  let i = 0;
  const transport: PingTransport = (t1) => {
    sentAt.push(clock.now());
    const leg = legs[Math.min(i++, legs.length - 1)];
    if (leg === 'error') return Promise.reject(new Error('socket closed'));
    if (leg === 'mismatch') return Promise.resolve({ t1: t1 - 1, serverTime: 0 });
    if (leg === 'lost' || leg === undefined) return new Promise(() => undefined);
    return new Promise((resolve) => {
      clock.setTimeout(() => {
        const serverTime = clock.now() + trueOffset;
        clock.setTimeout(() => resolve({ t1, serverTime }), leg.back);
      }, leg.out);
    });
  };
  return { transport, sentAt, calls: () => i };
}

const sym = (rtt: number): Leg => ({ out: rtt / 2, back: rtt / 2 });

describe('ClockSync (spec 001 §4)', () => {
  it('chooses the lowest-RTT sample rather than averaging', async () => {
    const clock = new FakeClock();
    const trueOffset = 3_000;
    // High-RTT samples queue on the way out, which biases their offsets.
    const server = fakeServer(clock, trueOffset, [
      { out: 180, back: 20 },
      { out: 90, back: 10 },
      sym(20), // lowest RTT, symmetric: exact
      { out: 45, back: 5 },
      { out: 270, back: 30 },
    ]);
    const sync = new ClockSync(clock, clock, server.transport);
    void sync.start();
    await clock.advance(5_000);

    expect(server.calls()).toBe(CLOCK_SYNC_SAMPLES);
    expect(sync.bestRttMs).toBe(20);
    expect(sync.offsetMs).toBe(trueOffset);
  });

  it('takes 5 samples about 100ms apart', async () => {
    const clock = new FakeClock();
    const server = fakeServer(clock, 0, [sym(10)]);
    const sync = new ClockSync(clock, clock, server.transport);
    void sync.start();
    await clock.advance(5_000);

    expect(server.sentAt).toHaveLength(CLOCK_SYNC_SAMPLES);
    for (let i = 1; i < server.sentAt.length; i++) {
      expect((server.sentAt[i] ?? 0) - (server.sentAt[i - 1] ?? 0)).toBeGreaterThanOrEqual(CLOCK_SYNC_SAMPLE_GAP_MS);
    }
  });

  it.each([
    ['2h behind', TWO_HOURS],
    ['2h ahead', -TWO_HOURS],
    ['in sync', 0],
  ])('a device %s yields the correct serverNow', async (_label, trueOffset) => {
    const clock = new FakeClock();
    const server = fakeServer(clock, trueOffset, [sym(60), sym(40), sym(80), sym(40), sym(100)]);
    const sync = new ClockSync(clock, clock, server.transport);
    void sync.start();
    await clock.advance(5_000);

    const serverClockNow = clock.now() + trueOffset;
    expect(sync.serverNow()).toBe(serverClockNow);
  });

  it('whenSynced resolves after the initial burst', async () => {
    const clock = new FakeClock();
    const server = fakeServer(clock, 500, [sym(10)]);
    const sync = new ClockSync(clock, clock, server.transport);
    let synced = false;
    void sync.whenSynced().then(() => (synced = true));
    void sync.start();
    await clock.advance(CLOCK_SYNC_SAMPLE_GAP_MS);
    expect(synced).toBe(false);
    await clock.advance(1_000);
    expect(synced).toBe(true);
    expect(sync.offsetMs).toBe(500);
  });

  it('re-syncs with a single sample every 30s', async () => {
    const clock = new FakeClock();
    const server = fakeServer(clock, 0, [sym(10)]);
    const sync = new ClockSync(clock, clock, server.transport);
    void sync.start();
    await clock.advance(1_000);
    expect(server.calls()).toBe(5);
    await clock.advance(CLOCK_RESYNC_INTERVAL_MS);
    expect(server.calls()).toBe(6);
    await clock.advance(CLOCK_RESYNC_INTERVAL_MS);
    expect(server.calls()).toBe(7);

    sync.stop();
    await clock.advance(CLOCK_RESYNC_INTERVAL_MS * 3);
    expect(server.calls()).toBe(7);
  });

  it.each([
    ['RTT equal to best', 20, true],
    ['RTT exactly 1.5× best', 30, true],
    ['RTT just over 1.5× best', 32, false],
    ['RTT lower than best', 10, true],
  ])('re-sync sample with %s: replaces offset = %s', async (_label, rtt, replaces) => {
    const clock = new FakeClock();
    // Burst at offset 1000 with best RTT 20; the re-sample sees offset 1200.
    let offset = 1_000;
    let legs: Leg[] = [sym(20)];
    const transport: PingTransport = (t1) => {
      const leg = legs[0] ?? sym(20);
      return new Promise((resolve) => {
        clock.setTimeout(() => {
          const serverTime = clock.now() + offset;
          clock.setTimeout(() => resolve({ t1, serverTime }), leg.back);
        }, leg.out);
      });
    };
    const sync = new ClockSync(clock, clock, transport);
    void sync.start();
    await clock.advance(1_000);
    expect(sync.offsetMs).toBe(1_000);

    offset = 1_200;
    legs = [sym(rtt)];
    void sync.resyncOnce();
    await clock.advance(100);
    expect(sync.offsetMs).toBe(replaces ? 1_200 : 1_000);
    expect(sync.bestRttMs).toBe(Math.min(20, replaces ? rtt : 20));
    sync.stop();
  });

  it('ignores lost, failed, and mismatched samples', async () => {
    const clock = new FakeClock();
    const server = fakeServer(clock, 700, ['mismatch', 'lost', sym(50), 'error', 'lost']);
    const sync = new ClockSync(clock, clock, server.transport);
    void sync.start();
    await clock.advance(CLOCK_SYNC_SAMPLES * (CLOCK_PING_TIMEOUT_MS + CLOCK_SYNC_SAMPLE_GAP_MS));
    expect(server.calls()).toBe(CLOCK_SYNC_SAMPLES);
    expect(sync.offsetMs).toBe(700);
    expect(sync.bestRttMs).toBe(50);
    sync.stop();
  });

  it('if every sample is lost, still resolves whenSynced with offset 0', async () => {
    const clock = new FakeClock();
    const server = fakeServer(clock, 9_999, ['lost']);
    const sync = new ClockSync(clock, clock, server.transport);
    let synced = false;
    void sync.whenSynced().then(() => (synced = true));
    void sync.start();
    await clock.advance(CLOCK_SYNC_SAMPLES * (CLOCK_PING_TIMEOUT_MS + CLOCK_SYNC_SAMPLE_GAP_MS));
    expect(synced).toBe(true);
    expect(sync.offsetMs).toBe(0);
    sync.stop();
  });

  it('stop() during the initial burst ends it', async () => {
    const clock = new FakeClock();
    const server = fakeServer(clock, 0, [sym(10)]);
    const sync = new ClockSync(clock, clock, server.transport);
    void sync.start();
    await clock.advance(50);
    sync.stop();
    await clock.advance(10_000);
    expect(server.calls()).toBe(1);
  });
});
