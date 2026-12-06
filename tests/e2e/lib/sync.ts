import type { Page } from '@playwright/test';
import { advancing, align, APPLY_LIMIT_MS, playedBetween, SPREAD_LIMIT_MS, type Reading } from './drift';

/**
 * AC-1's measurement (002 §12 "How AC-1 is measured") of what "in sync"
 * means around a command (001 §9 "Settling after a command").
 *
 * Every 250ms the test reads each context's player position with the time it
 * read it and carries the readings to one instant (`align`, drift.ts). At that
 * instant it computes the spread, and each engine's drift: its position minus
 * the party's derived position (001 §5) from the latest STATE any context
 * received over its WebSocket. The test's clock stands in for the server's:
 * the services and Chrome share one machine's clock.
 */

export { APPLY_LIMIT_MS, SPREAD_LIMIT_MS };

/** 001 §7 dead zone (apps/web/src/sync/constants.ts `DEAD_ZONE_MS`). */
export const DEAD_ZONE_MS = 150;
/** 001 §7: the correction loop's period. */
export const CORRECTION_PERIOD_MS = 1000;
/** 001 §7: the rate nudge. */
export const NUDGE = 0.05;
/** 001 §9 rule 2: the backstop until an engine is in steady state. */
export const BACKSTOP_MS = 2000;
/** 001 §9 rule 1: a seek settles within this. */
export const SETTLE_LIMIT_MS = 10_000;
/** 001 §9 rule 1: how long a seek's settled condition must hold. */
export const SETTLE_HOLD_MS = 1000;
/** 002 §12: the sampling period. */
export const SAMPLE_INTERVAL_MS = 250;
/**
 * 002 §12: the largest clock-sync offset (server clock minus this machine's)
 * any engine may report before the test's clock no longer stands in for the
 * server's.
 */
export const CLOCK_OFFSET_LIMIT_MS = 50;

// ---------------------------------------------------------------------------
// Party state, captured from the contexts' WebSockets

/** The fields of `PartyState` (protocol schema) the derivation needs. */
export interface PartyState {
  status: string;
  durationMs: number;
  positionMs: number;
  anchorAt: number;
  seq: number;
}

/**
 * The latest party state (highest `seq`) any watched context has received,
 * from `STATE` and `SNAPSHOT` frames (one JSON message per frame). Attach to
 * a page before it connects.
 */
export class PartyStates {
  latest: PartyState | null = null;

  watch(page: Page): void {
    page.on('websocket', (ws) => {
      ws.on('framereceived', ({ payload }) => {
        if (typeof payload === 'string') this.receive(payload);
      });
    });
  }

  /** One received frame. Public for unit testing. */
  receive(payload: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(payload);
    } catch {
      return;
    }
    if (typeof msg !== 'object' || msg === null) return;
    const { type, state } = msg as { type?: unknown; state?: PartyState };
    if ((type === 'STATE' || type === 'SNAPSHOT') && state && (this.latest === null || state.seq > this.latest.seq)) {
      this.latest = state;
    }
  }
}

/** 001 §5, clamped to `[0, durationMs]` as at the engine's call site. */
export function derivePosition(s: PartyState, at: number): number {
  const p = s.status === 'PLAYING' ? s.positionMs + (at - s.anchorAt) : s.positionMs;
  return Math.min(Math.max(p, 0), s.durationMs);
}

// ---------------------------------------------------------------------------
// Rule 3: one engine's steady state

/** 001 §9 rule 3: an excursion with peak excess `e` over the dead zone is back inside within this. */
export function excursionBoundMs(peakExcessMs: number): number {
  return CORRECTION_PERIOD_MS + peakExcessMs / NUDGE;
}

/**
 * 002 §12: when |drift| crossed 150ms between two samples, interpolated
 * linearly. `abs1` and `abs2` are |drift| values, not signed drift, for both
 * the start and the end of an excursion.
 */
export function crossingAt(t1: number, abs1: number, t2: number, abs2: number): number {
  return t1 + ((t2 - t1) * (abs1 - DEAD_ZONE_MS)) / (abs1 - abs2);
}

export interface Excursion {
  engine: number;
  /** Interpolated time |drift| crossed above 150ms. */
  startedAt: number;
  /** Interpolated time it crossed back below; for one still open, when it was judged. */
  endedAt: number;
  /** Back inside, or still open when a command started or the run ended. */
  end: 'returned' | 'command' | 'run end';
  durationMs: number;
  /** Largest sampled excess over 150ms during the excursion: `e`. */
  peakExcessMs: number;
  /** `1000 + 20·e`. */
  boundMs: number;
  ok: boolean;
}

/**
 * 001 §9 rule 3 for one engine, fed its signed drift outside command windows
 * (002 §12). The engine enters steady state at its first such sample with
 * |drift| < 150ms after a command; from then on every excursion is timed
 * against its bound. Until then it is converging, under rule 2, which the
 * caller checks.
 */
export class SteadyState {
  readonly excursions: Excursion[] = [];
  private steady = false;
  private prev: { at: number; abs: number } | null = null;
  private open: { startedAt: number; peakExcessMs: number } | null = null;

  constructor(private readonly engine: number) {}

  get inSteadyState(): boolean {
    return this.steady;
  }

  /** One sample of signed drift. */
  push(at: number, driftMs: number): void {
    const abs = Math.abs(driftMs);
    const outside = abs >= DEAD_ZONE_MS;
    const prev = this.prev;
    this.prev = { at, abs };
    if (!this.steady) {
      this.steady = !outside;
      return;
    }
    if (prev === null) return;
    if (this.open === null) {
      if (outside) this.open = { startedAt: crossingAt(prev.at, prev.abs, at, abs), peakExcessMs: abs - DEAD_ZONE_MS };
    } else if (outside) {
      this.open.peakExcessMs = Math.max(this.open.peakExcessMs, abs - DEAD_ZONE_MS);
    } else {
      this.finish(crossingAt(prev.at, prev.abs, at, abs), 'returned');
    }
  }

  /**
   * A command starts, or the run ends, at `at`. An open excursion is judged
   * now: it fails only if its bound has already passed. The engine goes back
   * to converging, under rule 2.
   */
  close(at: number, end: 'command' | 'run end'): void {
    this.finish(at, end);
    this.steady = false;
    this.prev = null;
  }

  private finish(endedAt: number, end: Excursion['end']): void {
    if (this.open === null) return;
    const { startedAt, peakExcessMs } = this.open;
    const durationMs = endedAt - startedAt;
    const boundMs = excursionBoundMs(peakExcessMs);
    this.excursions.push({ engine: this.engine, startedAt, endedAt, end, durationMs, peakExcessMs, boundMs, ok: durationMs <= boundMs });
    this.open = null;
  }
}

// ---------------------------------------------------------------------------
// Samples

export interface SyncReading extends Reading {
  /** The page's engine's own `driftMs` (001 §13) from its debug overlay: a cross-check only. */
  engineDriftMs: number | null;
  /** The last `seq` the page applied, from the overlay: diagnostics only. */
  engineSeq: number | null;
  /** The engine's clock-sync offset (001 §4: server minus this page's clock), from the overlay. */
  engineOffsetMs: number | null;
}

/**
 * drift.ts `read`, plus the debug overlay's drift, offset and seq (null while
 * the overlay is closed), in one evaluation.
 */
export async function readWithOverlay(page: Page): Promise<SyncReading> {
  const { overlay, ...reading } = await page.locator('video.video').evaluate((v: HTMLVideoElement) => ({
    at: performance.timeOrigin + performance.now(),
    positionMs: v.currentTime * 1000,
    paused: v.paused,
    seeking: v.seeking,
    readyState: v.readyState,
    rate: v.playbackRate,
    overlay: [...document.querySelectorAll('dl.debug dd')].map((dd) => (dd.textContent ?? '').trim()),
  }));
  const num = (text: string | undefined, re: RegExp) => {
    const m = re.exec(text ?? '');
    return m ? Number(m[1]) : null;
  };
  return {
    ...reading,
    engineDriftMs: num(overlay[1], /^(-?\d+) ms$/),
    engineOffsetMs: num(overlay[2], /^(-?\d+) ms$/),
    engineSeq: num(overlay[3], /^(\d+)$/),
  };
}

export interface EngineSample {
  reading: SyncReading;
  /** Carried to the sample's instant. */
  positionMs: number;
  /** Position minus the derived position; null before any STATE arrived. */
  driftMs: number | null;
}

export interface SyncSample {
  at: number;
  spreadMs: number;
  engines: EngineSample[];
  /** The `seq` of the state the drifts were derived from. */
  stateSeq: number | null;
}

/** One sample from simultaneous readings and the latest party state. Pure. */
export function toSample(readings: SyncReading[], state: PartyState | null): SyncSample {
  const aligned = align(readings);
  const derived = state ? derivePosition(state, aligned.at) : null;
  return {
    at: aligned.at,
    spreadMs: aligned.spreadMs,
    engines: readings.map((reading, i) => {
      const positionMs = aligned.positions[i] ?? reading.positionMs;
      return { reading, positionMs, driftMs: derived === null ? null : positionMs - derived };
    }),
    stateSeq: state?.seq ?? null,
  };
}

/** The run can't be judged: the test's clock doesn't stand in for the server's (002 §12). */
export class MeasurementInvalid extends Error {
  override name = 'MeasurementInvalid';
}

/**
 * 002 §12: every engine's clock-sync offset is within 50ms, so the test's
 * clock stands in for the server's. Returns why not, or null. An offset the
 * overlay doesn't show can't be checked, so it fails too. Pure.
 */
export function clockProblem(s: SyncSample): string | null {
  for (const [i, e] of s.engines.entries()) {
    const offset = e.reading.engineOffsetMs;
    if (offset === null) return `engine ${i} shows no clock offset`;
    if (Math.abs(offset) > CLOCK_OFFSET_LIMIT_MS) {
      return `engine ${i}'s clock offset is ${offset}ms, beyond ${CLOCK_OFFSET_LIMIT_MS}ms`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Host taps

type TapWindow = typeof window & { __wpTapAt?: number | null; __wpTapArmed?: boolean };

/**
 * Starts listening for the host's next tap: the first `pointerup` or `click`
 * on the page, in the capture phase. A button acts on `click` and the seek
 * bar on release (`pointerup`).
 */
async function armTap(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as TapWindow;
    w.__wpTapAt = null;
    if (w.__wpTapArmed) return;
    w.__wpTapArmed = true;
    const mark = () => {
      if (w.__wpTapAt === null) w.__wpTapAt = performance.timeOrigin + performance.now();
    };
    document.addEventListener('pointerup', mark, { capture: true });
    document.addEventListener('click', mark, { capture: true });
  });
}

/** When the armed tap landed (wall-clock ms), or null if none did. */
async function tapAt(page: Page): Promise<number | null> {
  return page.evaluate(() => (window as TapWindow).__wpTapAt ?? null);
}

// ---------------------------------------------------------------------------
// Rule 1: when a command has settled

/** A fresh, possibly stateful check per command: true once the command has settled. */
export type Settles = () => (s: SyncSample) => boolean;

/** True when every engine in `now` played (moved at playback speed) since `then`. */
function allPlayedSince(then: SyncSample, now: SyncSample): boolean {
  return (
    then.engines.length === now.engines.length &&
    now.engines.every((e, i) => {
      const before = then.engines[i];
      return before !== undefined && !e.reading.paused && playedBetween(before.reading, e.reading);
    })
  );
}

/** Pause applied: every player paused. */
export const pauseApplied: Settles = () => (s) => s.engines.every((e) => e.reading.paused && !e.reading.seeking);

/**
 * Play applied: every player's position moved forward at playback speed since
 * the previous sample. Media flags alone can claim a video plays while it
 * stands still.
 */
export const playApplied: Settles = () => {
  let prev: SyncSample | null = null;
  return (s) => {
    const ok = prev !== null && allPlayedSince(prev, s);
    prev = s;
    return ok;
  };
};

/**
 * A seek has settled (001 §9 rule 1): every participant is playing from the
 * new position and the spread is at most 500ms, held for 1s. Playing is
 * judged by position over the hold, since a seek moves the position without
 * playing.
 */
export const seekSettled =
  (targetMs: number): Settles =>
  () => {
    let heldFrom: SyncSample | null = null;
    return (s) => {
      const holds =
        s.spreadMs <= SPREAD_LIMIT_MS &&
        s.engines.every((e) => !e.reading.paused && e.positionMs >= targetMs - SPREAD_LIMIT_MS);
      if (!holds) {
        heldFrom = null;
        return false;
      }
      if (heldFrom === null) {
        heldFrom = s;
        return false;
      }
      if (s.at - heldFrom.at < SETTLE_HOLD_MS) return false;
      if (allPlayedSince(heldFrom, s)) return true;
      heldFrom = s; // someone stood still: the hold starts again
      return false;
    };
  };

// ---------------------------------------------------------------------------
// The recorder

export interface Window {
  label: string;
  startedAt: number;
  /** From the host's tap to the sample where it settled (or the recorder gave up). */
  settledAfterMs: number;
  limitMs: number;
  /** Largest spread inside the window; reported, not asserted. */
  maxSpreadMs: number;
  /** The `seq` known when the command started. */
  seqAtStart: number | null;
}

export interface BackstopHit {
  engine: number;
  driftMs: number;
  /** "seek 20:00 +120ms": the command before, and how long after its tap. */
  after: string;
  inWindow: boolean;
  /** The seq known at the tap, the seq the drift was derived from, and the seq the page had applied. */
  seqAtCommand: number | null;
  stateSeq: number | null;
  engineSeq: number | null;
  positionMs: number;
  paused: boolean;
}

/**
 * Samples every 250ms for the whole run (002 §12) and records, for the caller
 * to assert: the spread of every sample outside command windows; rule 2 hits
 * for every engine inside windows and for converging engines outside them;
 * rule 3 excursions for engines in steady state; and each window's length.
 */
export class SyncRecorder {
  /** Samples outside command windows. */
  readonly samples: SyncSample[] = [];
  readonly windows: Window[] = [];
  readonly backstopHits: BackstopHit[] = [];
  private readonly engines: SteadyState[];
  /** |test drift − engine driftMs| for steady engines while playing: the cross-check. */
  private readonly crossCheck: number[] = [];
  /** Largest |clock offset| each engine reported. */
  private readonly maxOffsetMs: number[];

  /** `host` is the page whose taps start command windows. */
  constructor(
    private readonly pages: Page[],
    private readonly states: PartyStates,
    private readonly host: Page,
    private readonly intervalMs = SAMPLE_INTERVAL_MS,
  ) {
    this.engines = pages.map((_, i) => new SteadyState(i));
    this.maxOffsetMs = pages.map(() => 0);
  }

  /** One sample; throws `MeasurementInvalid` if the clock check fails (002 §12). */
  private async sample(): Promise<SyncSample> {
    const readings = await Promise.all(this.pages.map(readWithOverlay));
    const s = toSample(readings, this.states.latest);
    s.engines.forEach((e, i) => {
      const offset = Math.abs(e.reading.engineOffsetMs ?? 0);
      this.maxOffsetMs[i] = Math.max(this.maxOffsetMs[i] ?? 0, offset);
    });
    const problem = clockProblem(s);
    if (problem) throw new MeasurementInvalid(`measurement invalid: ${problem} (${this.after(s.at)})`);
    return s;
  }

  private backstop(s: SyncSample, inWindow: boolean): void {
    s.engines.forEach((e, i) => {
      if (e.driftMs === null || Math.abs(e.driftMs) <= BACKSTOP_MS) return;
      if (!inWindow && this.engines[i]?.inSteadyState) return; // rule 3 applies instead
      this.backstopHits.push({
        engine: i,
        driftMs: Math.round(e.driftMs),
        after: this.after(s.at),
        inWindow,
        seqAtCommand: this.windows.at(-1)?.seqAtStart ?? null,
        stateSeq: s.stateSeq,
        engineSeq: e.reading.engineSeq,
        positionMs: Math.round(e.positionMs),
        paused: e.reading.paused,
      });
    });
  }

  /** Samples for `ms`, outside any command window. */
  async watch(ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const started = Date.now();
      const s = await this.sample();
      this.samples.push(s);
      this.backstop(s, false);
      s.engines.forEach((e, i) => {
        const steady = this.engines[i];
        if (e.driftMs === null || !steady) return;
        if (steady.inSteadyState && e.reading.engineDriftMs !== null && advancing(e.reading)) {
          this.crossCheck.push(Math.abs(e.driftMs - e.reading.engineDriftMs));
        }
        steady.push(s.at, e.driftMs);
      });
      await sleep(Math.min(this.intervalMs - (Date.now() - started), end - Date.now()));
    }
  }

  /**
   * Runs a host command and samples until it has settled, or twice its limit
   * has passed (the caller's assertion then fails). The window starts when
   * the host's tap lands on the page, not when the test began the tap.
   * Open excursions are judged at the tap; every engine is then under rule 2
   * until the window closes and it next enters the dead zone.
   */
  async command(label: string, run: () => Promise<void>, settles: Settles, limitMs: number): Promise<Window> {
    const seqAtStart = this.states.latest?.seq ?? null;
    await armTap(this.host);
    await run();
    const startedAt = await tapAt(this.host);
    if (startedAt === null) throw new Error(`"${label}": no tap landed on the host page`);
    for (const e of this.engines) e.close(startedAt, 'command');
    const w: Window = { label, startedAt, settledAfterMs: 0, limitMs, maxSpreadMs: 0, seqAtStart };
    this.windows.push(w);
    const settled = settles();
    for (;;) {
      const tick = Date.now();
      const s = await this.sample();
      w.maxSpreadMs = Math.max(w.maxSpreadMs, s.spreadMs);
      this.backstop(s, true);
      if (settled(s) || s.at - startedAt > limitMs * 2) {
        w.settledAfterMs = Math.round(s.at - startedAt);
        return w;
      }
      await sleep(this.intervalMs - (Date.now() - tick));
    }
  }

  /** Ends the run: excursions still open are judged now. */
  finish(): void {
    const now = Date.now();
    for (const e of this.engines) e.close(now, 'run end');
  }

  private after(at: number): string {
    const last = this.windows.filter((w) => w.startedAt <= at).at(-1);
    return last ? `${last.label} +${Math.round(at - last.startedAt)}ms` : 'start';
  }

  private describe(x: Excursion) {
    return {
      engine: x.engine,
      after: this.after(x.startedAt),
      end: x.end,
      durationMs: Math.round(x.durationMs),
      peakExcessMs: Math.round(x.peakExcessMs),
      boundMs: Math.round(x.boundMs),
      ok: x.ok,
    };
  }

  summary() {
    const spreads = this.samples.map((s) => s.spreadMs).sort((a, b) => a - b);
    const excursions = this.engines.flatMap((e) => e.excursions);
    const cross = [...this.crossCheck].sort((a, b) => a - b);
    return {
      samples: spreads.length,
      // Samples with no party state to derive drift from: rules 2 and 3 would pass vacuously.
      samplesWithoutState: this.samples.filter((x) => x.stateSeq === null).length,
      // 002 §12 clock check: the largest |offset| each engine reported (limit 50ms).
      maxClockOffsetMs: this.maxOffsetMs,
      maxSpreadMs: Math.round(spreads.at(-1) ?? 0),
      p50SpreadMs: Math.round(pct(spreads, 0.5)),
      p99SpreadMs: Math.round(pct(spreads, 0.99)),
      windows: this.windows.map((w) => ({
        label: w.label,
        settledAfterMs: w.settledAfterMs,
        limitMs: w.limitMs,
        maxSpreadMs: Math.round(w.maxSpreadMs),
      })),
      backstopHits: this.backstopHits,
      excursions: {
        count: excursions.length,
        failed: excursions.filter((x) => !x.ok).map((x) => this.describe(x)),
        // The five closest to their bound, to show the margin.
        closest: [...excursions]
          .sort((a, b) => b.durationMs / b.boundMs - a.durationMs / a.boundMs)
          .slice(0, 5)
          .map((x) => this.describe(x)),
      },
      // Every sample over 300ms, placed relative to the last command.
      spreadsOver300: this.samples
        .filter((x) => x.spreadMs > 300)
        .map((x) => ({
          spreadMs: Math.round(x.spreadMs),
          after: this.after(x.at),
          positions: x.engines.map((e) => Math.round(e.positionMs)),
        })),
      // 002 §12 cross-check: the engines' own driftMs against the test's. Not asserted.
      engineDriftCrossCheck: {
        samples: cross.length,
        p50AbsDiffMs: Math.round(pct(cross, 0.5)),
        p95AbsDiffMs: Math.round(pct(cross, 0.95)),
        maxAbsDiffMs: Math.round(cross.at(-1) ?? 0),
      },
    };
  }
}

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}
