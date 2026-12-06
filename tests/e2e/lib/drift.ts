import type { Page } from '@playwright/test';

/**
 * Drift sampler (plan 010): reads `video.currentTime` in every context and
 * reports the spread of positions at one common instant.
 *
 * The reads can't be truly simultaneous, so each page reports its position
 * together with the wall-clock time it read it (every context runs on this
 * one machine, so they share a clock). Each reading is then carried forward
 * to the latest read time at its own playback rate — only while that video is
 * really advancing; a paused, seeking or starved video stays where it is.
 */

export interface Reading {
  /** Wall-clock ms when read: `performance.timeOrigin + performance.now()`. */
  at: number;
  positionMs: number;
  paused: boolean;
  seeking: boolean;
  /** `HTMLMediaElement.readyState`; ≥ 3 means it can advance. */
  readyState: number;
  rate: number;
}

export interface Sample {
  /** The common instant every position was carried to. */
  at: number;
  positions: number[];
  spreadMs: number;
}

export async function read(page: Page): Promise<Reading> {
  return page.locator('video.video').evaluate((v: HTMLVideoElement) => ({
    at: performance.timeOrigin + performance.now(),
    positionMs: v.currentTime * 1000,
    paused: v.paused,
    seeking: v.seeking,
    readyState: v.readyState,
    rate: v.playbackRate,
  }));
}

export function advancing(r: Reading): boolean {
  return !r.paused && !r.seeking && r.readyState >= 3;
}

/** Positions carried to one instant, and their spread. Pure, for unit testing. */
export function align(readings: Reading[]): Sample {
  const at = Math.max(...readings.map((r) => r.at));
  const positions = readings.map((r) => (advancing(r) ? r.positionMs + (at - r.at) * r.rate : r.positionMs));
  const spreadMs = Math.max(...positions) - Math.min(...positions);
  return { at, positions, spreadMs };
}

export async function sample(pages: Page[]): Promise<Sample> {
  return align(await Promise.all(pages.map(read)));
}

/** What every context must show before a command counts as applied. */
export type Applied = (readings: Reading[]) => boolean;

export const allPaused: Applied = (rs) => rs.every((r) => r.paused && !r.seeking) && align(rs).spreadMs <= SPREAD_LIMIT_MS;
export const allAdvancing: Applied = (rs) => rs.every(advancing);
export const allAdvancingFrom =
  (targetMs: number): Applied =>
  (rs) =>
    rs.every((r) => advancing(r) && r.positionMs >= targetMs - SPREAD_LIMIT_MS);

/** Product AC-1/AC-2: positions within 500ms of each other. */
export const SPREAD_LIMIT_MS = 500;

/**
 * Bound on the propagation window: from the host's tap until every context
 * has applied the command (fetched media at a new position included).
 */
export const APPLY_LIMIT_MS = 5000;

export interface Window {
  label: string;
  startedAt: number;
  appliedAfterMs: number;
  /** Largest spread seen inside the window; reported, not asserted. */
  maxSpreadMs: number;
}

/**
 * Samples every `intervalMs` for the whole run. The only samples left out of
 * the spread are those inside a command's propagation window — between the
 * host's tap and every context applying it — whose length is itself
 * recorded and checked against `APPLY_LIMIT_MS`. A context that never
 * applies a command, or drifts apart afterwards, fails either way.
 */
export class DriftRecorder {
  readonly samples: Sample[] = [];
  readonly windows: Window[] = [];

  constructor(
    private readonly pages: Page[],
    private readonly intervalMs = 500,
  ) {}

  /** Samples for `ms`. */
  async watch(ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const started = Date.now();
      this.samples.push(await sample(this.pages));
      await sleep(Math.min(this.intervalMs - (Date.now() - started), end - Date.now()));
    }
  }

  /** Runs a host command, then waits until every context has applied it. */
  async command(label: string, run: () => Promise<void>, applied: Applied): Promise<Window> {
    const startedAt = Date.now();
    await run();
    let maxSpreadMs = 0;
    for (;;) {
      const readings = await Promise.all(this.pages.map(read));
      maxSpreadMs = Math.max(maxSpreadMs, align(readings).spreadMs);
      const appliedAfterMs = Date.now() - startedAt;
      if (applied(readings) || appliedAfterMs > APPLY_LIMIT_MS * 4) {
        const w = { label, startedAt, appliedAfterMs, maxSpreadMs };
        this.windows.push(w);
        return w;
      }
      await sleep(50);
    }
  }

  summary() {
    const spreads = this.samples.map((s) => s.spreadMs).sort((a, b) => a - b);
    const pct = (p: number) => spreads[Math.min(spreads.length - 1, Math.floor(p * spreads.length))] ?? 0;
    return {
      samples: spreads.length,
      maxSpreadMs: Math.round(spreads.at(-1) ?? 0),
      p50SpreadMs: Math.round(pct(0.5)),
      p99SpreadMs: Math.round(pct(0.99)),
      windows: this.windows.map((w) => ({
        label: w.label,
        appliedAfterMs: w.appliedAfterMs,
        maxSpreadMs: Math.round(w.maxSpreadMs),
      })),
      // Every sample over 300ms, placed relative to the last command, so a
      // failure says when and which participant was off.
      excursions: this.samples
        .filter((x) => x.spreadMs > 300)
        .map((x) => {
          const last = this.windows.filter((w) => w.startedAt <= x.at).at(-1);
          return {
            spreadMs: Math.round(x.spreadMs),
            after: last ? `${last.label} +${Math.round(x.at - last.startedAt)}ms` : 'start',
            positions: x.positions.map(Math.round),
          };
        }),
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/**
 * True when the page's position moves forward over `overMs` at playback
 * speed (within half to double the clock). Media flags alone (`readyState`,
 * `paused`) can claim a video plays while it stands still, and a seek moves
 * the position without playing anything.
 */
export async function progressing(page: Page, overMs = 500): Promise<boolean> {
  const before = await read(page);
  await page.waitForTimeout(overMs);
  const after = await read(page);
  return playedBetween(before, after);
}

/** Pure half of `progressing`, for unit testing. */
export function playedBetween(before: Reading, after: Reading): boolean {
  const moved = after.positionMs - before.positionMs;
  const elapsed = after.at - before.at;
  return moved > elapsed / 2 && moved < elapsed * 2;
}
