import { describe, expect, it } from 'vitest';
import type { Reading } from './drift';
import {
  clockProblem,
  crossingAt,
  derivePosition,
  excursionBoundMs,
  PartyStates,
  pauseApplied,
  playApplied,
  seekSettled,
  SteadyState,
  toSample,
  type PartyState,
  type SyncSample,
} from './sync';

const playing = (at: number, positionMs: number, rate = 1): Reading => ({
  at, positionMs, paused: false, seeking: false, readyState: 4, rate,
});

describe('derivePosition and PartyStates (the party state, 001 §5)', () => {
  const state = (over: Partial<PartyState>): PartyState => ({
    status: 'PLAYING', durationMs: 1_800_000, positionMs: 60_000, anchorAt: 1_000_000, seq: 1, ...over,
  });

  it('adds the time since the anchor while playing, and only then', () => {
    expect(derivePosition(state({}), 1_000_250)).toBe(60_250);
    expect(derivePosition(state({ status: 'PAUSED' }), 1_000_250)).toBe(60_000);
  });

  it('clamps to the title', () => {
    expect(derivePosition(state({ positionMs: 1_799_900 }), 1_000_250)).toBe(1_800_000);
    expect(derivePosition(state({ positionMs: 0 }), 999_000)).toBe(0);
  });

  it('keeps the highest seq from STATE and SNAPSHOT frames, ignoring the rest', () => {
    const s = new PartyStates();
    s.receive(JSON.stringify({ type: 'SNAPSHOT', state: state({ seq: 4 }) }));
    s.receive(JSON.stringify({ type: 'STATE', state: state({ seq: 6, positionMs: 1 }) }));
    s.receive(JSON.stringify({ type: 'STATE', state: state({ seq: 5, positionMs: 2 }) })); // late, stale
    s.receive(JSON.stringify({ type: 'CHAT', state: state({ seq: 9 }) }));
    s.receive('not json');
    expect(s.latest).toMatchObject({ seq: 6, positionMs: 1 });
  });
});

describe('crossingAt (002 §12 interpolation, |drift| values)', () => {
  it('interpolates a crossing out of the dead zone', () => {
    // |drift| 100 at t=0, 300 at t=250: crosses 150 a quarter of the way.
    expect(crossingAt(0, 100, 250, 300)).toBeCloseTo(62.5);
  });

  it('interpolates a crossing back in', () => {
    // |drift| 250 at t=1000, 50 at t=1250: crosses 150 half way.
    expect(crossingAt(1000, 250, 1250, 50)).toBeCloseTo(1125);
  });

  it('lands exactly on a sample that reads 150', () => {
    expect(crossingAt(0, 100, 250, 150)).toBe(250); // out: at the second sample
    expect(crossingAt(500, 150, 750, 100)).toBe(500); // in: at the first sample
  });
});

describe('SteadyState (001 §9 rule 3, one engine)', () => {
  /** Feeds `[t, signed drift]` pairs. */
  const feed = (pairs: [number, number][]) => {
    const e = new SteadyState(0);
    for (const [t, d] of pairs) e.push(t, d);
    return e;
  };
  /** The one excursion recorded. */
  const only = (e: SteadyState) => {
    expect(e.excursions).toHaveLength(1);
    const [x] = e.excursions;
    if (!x) throw new Error('no excursion');
    return x;
  };

  it('is converging until its first sample inside the dead zone', () => {
    const e = feed([[0, -900], [250, -600], [500, -300]]);
    expect(e.inSteadyState).toBe(false);
    expect(e.excursions).toEqual([]);
    e.push(750, -120);
    expect(e.inSteadyState).toBe(true);
  });

  it('times an excursion between interpolated crossings, with e the largest excess', () => {
    const e = feed([[0, 100], [250, 300], [500, 350], [750, 250], [1000, 50]]);
    const x = only(e);
    expect(x.startedAt).toBeCloseTo(62.5);
    expect(x.endedAt).toBeCloseTo(875);
    expect(x.durationMs).toBeCloseTo(812.5);
    expect(x.peakExcessMs).toBe(200);
    expect(x.boundMs).toBe(excursionBoundMs(200));
    expect(x.boundMs).toBe(1000 + 20 * 200);
    expect(x.ok).toBe(true);
    expect(x.end).toBe('returned');
  });

  it('uses |drift| for signed inputs: behind the party', () => {
    const e = feed([[0, -100], [250, -300], [500, -350], [750, -250], [1000, -50]]);
    const x = only(e);
    expect(x.startedAt).toBeCloseTo(62.5);
    expect(x.endedAt).toBeCloseTo(875);
    expect(x.peakExcessMs).toBe(200);
  });

  it('uses |drift| when the sign flips between two samples', () => {
    // +100 → −300: |drift| 100 → 300, out at a quarter. −250 → +50: in half way.
    const e = feed([[0, 100], [250, -300], [500, -250], [750, 50]]);
    const x = only(e);
    expect(x.startedAt).toBeCloseTo(62.5);
    expect(x.endedAt).toBeCloseTo(625);
  });

  it('starts and ends an excursion exactly at samples that read 150', () => {
    const e = feed([[0, 100], [250, 150], [500, -150], [750, 100]]);
    const x = only(e);
    expect(x.startedAt).toBe(250);
    expect(x.endedAt).toBe(500);
    expect(x.peakExcessMs).toBe(0);
    expect(x.boundMs).toBe(1000);
  });

  it('fails an excursion that outlasts 1000 + 20·e, with no widening', () => {
    // e = 10 → bound 1200ms. Out at 125 (interpolated), back in at 1375: 1250ms.
    const e = feed([[0, 140], [250, 160], [500, 160], [750, 160], [1000, 160], [1250, 160], [1500, 140]]);
    const x = only(e);
    expect(x.startedAt).toBeCloseTo(125);
    expect(x.endedAt).toBeCloseTo(1375);
    expect(x.boundMs).toBe(1200);
    expect(x.ok).toBe(false);
  });

  it('judges an excursion still open when the next command starts: passes if within its bound', () => {
    // e = 150 → bound 4000ms; open since 62.5, command at 2000.
    const e = feed([[0, 100], [250, 300], [500, 250]]);
    e.close(2000, 'command');
    const x = only(e);
    expect(x.end).toBe('command');
    expect(x.endedAt).toBe(2000);
    expect(x.durationMs).toBeCloseTo(1937.5);
    expect(x.ok).toBe(true);
    // Then rule 2 takes over: converging again, until back in the dead zone.
    expect(e.inSteadyState).toBe(false);
  });

  it('judges an excursion still open when the next command starts: fails if its bound has passed', () => {
    // e = 20 → bound 1400ms; open since 125, command at 2000.
    const e = feed([[0, 140], [250, 160], [500, 170], [750, 170]]);
    e.close(2000, 'command');
    expect(e.excursions[0]).toMatchObject({ end: 'command', peakExcessMs: 20, boundMs: 1400, ok: false });
  });

  it('records nothing at a command when no excursion is open', () => {
    const e = feed([[0, 100], [250, 120]]);
    e.close(500, 'command');
    expect(e.excursions).toEqual([]);
    // Back to converging: the next samples outside the dead zone are not an excursion.
    e.push(1000, 400);
    e.push(1250, 100);
    e.push(1500, 300);
    expect(e.excursions).toHaveLength(0);
    e.push(1750, 100);
    expect(e.excursions).toHaveLength(1);
  });
});

describe('when a command has settled (001 §9 rule 1)', () => {
  const sample = (readings: Reading[]): SyncSample =>
    toSample(readings.map((r) => ({ ...r, engineDriftMs: null, engineSeq: null, engineOffsetMs: 0 })), null);

  it('pause: every player paused', () => {
    const settled = pauseApplied();
    expect(settled(sample([{ ...playing(0, 5000), paused: true }, playing(0, 5000)]))).toBe(false);
    expect(settled(sample([{ ...playing(0, 5000), paused: true }, { ...playing(0, 5100), paused: true }]))).toBe(true);
  });

  it('play: every position moved at playback speed since the last sample', () => {
    const settled = playApplied();
    expect(settled(sample([playing(0, 5000), playing(0, 5000)]))).toBe(false); // nothing to compare yet
    expect(settled(sample([playing(250, 5250), playing(250, 5000)]))).toBe(false); // one stands still
    expect(settled(sample([playing(500, 5500), playing(500, 5240)]))).toBe(true);
  });

  describe('seek', () => {
    const target = 1_200_000;
    const at = (t: number, ...positions: number[]) => sample(positions.map((p) => playing(t, p)));

    it('settles once spread ≤500ms and every participant plays from the target, held 1s', () => {
      const settled = seekSettled(target)();
      expect(settled(at(0, 1_200_100, 1_199_700))).toBe(false); // hold starts
      expect(settled(at(500, 1_200_600, 1_200_200))).toBe(false);
      expect(settled(at(1000, 1_201_100, 1_200_700))).toBe(true);
    });

    it('restarts the hold when the spread passes 500ms', () => {
      const settled = seekSettled(target)();
      settled(at(0, 1_200_100, 1_199_700));
      expect(settled(at(500, 1_200_700, 1_200_150))).toBe(false); // 550ms
      expect(settled(at(1000, 1_201_100, 1_200_700))).toBe(false); // hold restarted at 1000
      expect(settled(at(2000, 1_202_100, 1_201_700))).toBe(true);
    });

    it('is not settled while a participant is still at the old position', () => {
      const settled = seekSettled(target)();
      settled(at(0, 1_200_100, 300_000));
      expect(settled(at(1000, 1_201_100, 301_000))).toBe(false);
    });

    it('is not settled while a participant stands still at the target', () => {
      const settled = seekSettled(target)();
      settled(at(0, 1_200_100, 1_200_000));
      expect(settled(at(1000, 1_201_100, 1_200_000))).toBe(false); // spread 1100 anyway
      const stuck = seekSettled(target)();
      stuck(at(0, 1_200_450, 1_200_000));
      // Spread still ≤500ms, but the first stood still over the hold.
      expect(stuck(at(1000, 1_200_450, 1_200_900))).toBe(false);
    });
  });
});

describe('toSample (each engine\'s drift, computed by the test)', () => {
  const reading = (at: number, positionMs: number) => ({ ...playing(at, positionMs), engineDriftMs: 7, engineSeq: 3, engineOffsetMs: 0 });
  const state: PartyState = { status: 'PLAYING', durationMs: 1_800_000, positionMs: 60_000, anchorAt: 1_000_000, seq: 3 };

  it('is each carried position minus the derived position at the same instant', () => {
    // Read 20ms apart; carried to 1_000_520, where the party is at 60_520.
    const s = toSample([reading(1_000_500, 60_400), reading(1_000_520, 60_700)], state);
    expect(s.at).toBe(1_000_520);
    expect(s.engines.map((e) => e.driftMs)).toEqual([-100, 180]);
    expect(s.stateSeq).toBe(3);
  });

  it('has no drift before any STATE arrived, and never uses the engine\'s own', () => {
    const s = toSample([reading(0, 1000)], null);
    expect(s.engines[0]?.driftMs).toBeNull();
    expect(s.engines[0]?.reading.engineDriftMs).toBe(7);
  });
});

describe('clockProblem (002 §12: the test clock stands in for the server clock)', () => {
  const at = (...offsets: (number | null)[]) =>
    toSample(offsets.map((o) => ({ ...playing(0, 1000), engineDriftMs: null, engineSeq: null, engineOffsetMs: o })), null);

  it('passes offsets up to 50ms either way', () => {
    expect(clockProblem(at(0, 3, -50, 50))).toBeNull();
  });

  it('fails an offset beyond 50ms, naming the engine', () => {
    expect(clockProblem(at(0, 51))).toBe("engine 1's clock offset is 51ms, beyond 50ms");
    expect(clockProblem(at(-1700, 0))).toBe("engine 0's clock offset is -1700ms, beyond 50ms");
  });

  it('fails an offset the overlay does not show: it cannot be checked', () => {
    expect(clockProblem(at(0, null))).toBe('engine 1 shows no clock offset');
  });
});
