import { describe, expect, it } from 'vitest';
import { align, type Reading } from './drift';

const playing = (at: number, positionMs: number, rate = 1): Reading => ({
  at, positionMs, paused: false, seeking: false, readyState: 4, rate,
});

describe('align (the drift sampler)', () => {
  it('carries every advancing reading to the latest read time', () => {
    // Read 30ms apart, but playing in lockstep: no spread.
    const s = align([playing(1000, 5000), playing(1030, 5030), playing(1010, 5010)]);
    expect(s.at).toBe(1030);
    expect(s.positions).toEqual([5030, 5030, 5030]);
    expect(s.spreadMs).toBe(0);
  });

  it('uses each video\'s own playback rate', () => {
    const s = align([playing(1000, 5000, 1.05), playing(1100, 5100)]);
    expect(s.positions[0]).toBeCloseTo(5105);
    expect(s.spreadMs).toBeCloseTo(5);
  });

  it('does not carry forward a paused, seeking or starved video', () => {
    const stuck = [
      { ...playing(1000, 5000), paused: true },
      { ...playing(1000, 5000), seeking: true },
      { ...playing(1000, 5000), readyState: 2 },
    ];
    for (const r of stuck) {
      const s = align([r, playing(1400, 5400)]);
      expect(s.positions[0]).toBe(5000);
      expect(s.spreadMs).toBe(400);
    }
  });

  it('reports the spread as largest minus smallest', () => {
    expect(align([playing(0, 1000), playing(0, 1600), playing(0, 1200)]).spreadMs).toBe(600);
  });
});
