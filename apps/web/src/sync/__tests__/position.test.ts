import type { PartyStatus } from '@watch-party/protocol';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../clock';
import { clampPosition, derivePosition } from '../position';

const ANCHOR = 1_733_380_000_000;

describe('derivePosition (spec 001 §5)', () => {
  it('derive while playing: position advances exactly with the clock', async () => {
    const clock = new FakeClock(ANCHOR);
    const s = { status: 'PLAYING' as const, positionMs: 120_000, anchorAt: ANCHOR };
    const seen: [number, number][] = [];
    for (const step of [0, 1, 999, 1_000, 60_000, 3_600_000]) {
      await clock.advance(step);
      seen.push([clock.now() - ANCHOR, derivePosition(s, clock.now())]);
    }
    for (const [elapsed, pos] of seen) expect(pos).toBe(120_000 + elapsed);
  });

  it.each<PartyStatus>(['PAUSED', 'LOBBY', 'READY', 'CONTENT_ENDED', 'ENDED'])(
    'derive while %s: position constant as the clock advances',
    async (status) => {
      const clock = new FakeClock(ANCHOR);
      const s = { status, positionMs: 42_000, anchorAt: ANCHOR };
      for (const step of [0, 1, 1_000, 3_600_000]) {
        await clock.advance(step);
        expect(derivePosition(s, clock.now())).toBe(42_000);
      }
    },
  );

  it('uses server time, so an anchor in the "future" of a skewed device still derives correctly', () => {
    const s = { status: 'PLAYING' as const, positionMs: 0, anchorAt: ANCHOR };
    expect(derivePosition(s, ANCHOR + 5_000)).toBe(5_000);
  });
});

describe('clampPosition', () => {
  it.each([
    [-50, 10_000, 0],
    [0, 10_000, 0],
    [5_000, 10_000, 5_000],
    [10_000, 10_000, 10_000],
    [12_000, 10_000, 10_000],
    [12_000, 0, 12_000], // unknown duration: no upper bound
    [-1, 0, 0],
  ])('clamp(%d, duration %d) = %d', (ms, duration, expected) => {
    expect(clampPosition(ms, duration)).toBe(expected);
  });
});
