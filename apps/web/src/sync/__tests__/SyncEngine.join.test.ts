import { describe, expect, it } from 'vitest';
import { GIVE_UP_RETRY_MS, SAFE_BUFFER_MS, STARTUP_ESTIMATE_MS, SYNC_TARGET_MS } from '../constants';
import { setup } from './harness';

const FIFTEEN_MIN = 15 * 60_000;

describe('join acquisition, two-phase (spec 001 §8)', () => {
  it('two-phase join: final position is the derived position at play time, not at snapshot time', async () => {
    // Slow network: buffering at the prefetch point outlasts STARTUP_ESTIMATE_MS.
    const h = setup({ player: { fillRate: 2 } });
    const t0 = h.clock.now();
    const s = h.state({ positionMs: FIFTEEN_MIN });
    h.engine.applySnapshot(s);
    await h.clock.advance(10_000);

    const atSnapshot = FIFTEEN_MIN;
    const prefetch = h.player.seeks[0];
    expect(prefetch?.toMs).toBe(atSnapshot + STARTUP_ESTIMATE_MS);

    const playAt = h.player.plays[0] ?? NaN;
    expect(playAt - t0).toBeGreaterThan(STARTUP_ESTIMATE_MS);
    const reanchor = h.player.seeks.filter((x) => x.atWallMs <= playAt).at(-1);
    expect(reanchor?.atWallMs).toBe(playAt);
    expect(reanchor?.toMs).toBe(atSnapshot + (playAt - t0));
    expect(reanchor?.toMs).not.toBe(atSnapshot);

    expect(h.statuses()).toEqual(['LOADING', 'READY']);
    expect(h.player.bufferedAtPlay.every((ms) => ms >= SAFE_BUFFER_MS)).toBe(true);
    // AC-2: a joiner 15 minutes in is with the party, and stays there.
    for (let i = 0; i < 10; i++) {
      await h.clock.advance(1_000);
      expect(Math.abs(h.player.currentTimeMs() - h.derived(s))).toBeLessThanOrEqual(SYNC_TARGET_MS);
    }
  });

  it('if buffering outlasts the estimate and the party passes the buffer, prefetches again instead of stalling', async () => {
    const h = setup({ player: { fillRate: 1.5 } });
    const s = h.state({ positionMs: FIFTEEN_MIN });
    h.engine.applySnapshot(s);
    await h.clock.advance(30_000);

    const prefetches = h.player.seeks.filter((x) => x.atWallMs < (h.player.plays[0] ?? Infinity));
    expect(prefetches.length).toBeGreaterThan(2); // more than one prefetch, then the re-anchor
    expect(h.player.plays).toHaveLength(1);
    expect(h.player.bufferedAtPlay[0]).toBeGreaterThanOrEqual(SAFE_BUFFER_MS);
    expect(h.player.currentTimeMs()).toBe(h.derived(s));
  });

  it('re-anchor waits for P: buffering done in ~500ms, yet no seek lands before P', async () => {
    const h = setup({ player: { fillRate: 10 } });
    const t0 = h.clock.now();
    h.engine.applySnapshot(h.state({ positionMs: FIFTEEN_MIN }));
    const P = FIFTEEN_MIN + STARTUP_ESTIMATE_MS;

    await h.clock.advance(500);
    expect(h.statuses()).toEqual(['LOADING', 'READY']); // buffered within 500ms
    expect(h.player.isPlaying).toBe(false);
    expect(h.player.seeks.map((x) => x.toMs)).toEqual([P]);

    await h.clock.advance(5_000);
    expect(h.player.seeksBefore(P)).toBe(0);
    expect(h.player.plays[0]).toBe(t0 + STARTUP_ESTIMATE_MS);
    expect(h.player.lastSeek()).toBe(P);
  });

  it('paused join: lands on positionMs, does not play, uses no clock math', async () => {
    // A wildly wrong offset and a stale anchor must not matter when paused.
    const h = setup({ offsetMs: 3_600_000 });
    h.engine.applySnapshot(h.state({ status: 'PAUSED', positionMs: 432_100, anchorAt: 0 }));
    await h.clock.advance(10_000);

    expect(h.player.currentTimeMs()).toBe(432_100);
    expect(h.player.plays).toEqual([]);
    expect(h.player.isPlaying).toBe(false);
    expect(h.statuses()).toEqual(['LOADING', 'READY']);
  });

  it('waits for the initial clock sync before computing a playing target', async () => {
    const h = setup();
    const release = h.serverClock.holdSync();
    h.engine.applySnapshot(h.state({ positionMs: 60_000 }));
    await h.clock.advance(5_000);
    expect(h.player.seeks).toEqual([]);

    release();
    await h.clock.advance(10_000);
    expect(h.player.isPlaying).toBe(true);
  });

  it('a newer state for the same content during acquisition restarts positioning without reloading', async () => {
    const h = setup({ player: { fillRate: 2 } });
    h.engine.applySnapshot(h.state({ seq: 1, positionMs: FIFTEEN_MIN }));
    await h.clock.advance(500);

    const seeked = h.state({ seq: 2, positionMs: 300_000 }); // host seeks back
    h.engine.applyState(seeked);
    await h.clock.advance(10_000);

    expect(h.player.loads).toHaveLength(1);
    expect(h.player.seeks.map((x) => x.toMs)).toContain(300_000 + STARTUP_ESTIMATE_MS);
    expect(h.player.currentTimeMs()).toBe(h.derived(seeked));
    expect(h.statuses()).toEqual(['LOADING', 'READY']);
  });

  it('a party pause during acquisition lands paused on the new position', async () => {
    const h = setup({ player: { fillRate: 2 } });
    h.engine.applySnapshot(h.state({ seq: 1, positionMs: 60_000 }));
    await h.clock.advance(500);
    h.engine.applyState(h.state({ seq: 2, status: 'PAUSED', positionMs: 60_400 }));
    await h.clock.advance(10_000);
    expect(h.player.isPlaying).toBe(false);
    expect(h.player.currentTimeMs()).toBe(60_400);
  });

  it('a content change during load abandons the old source', async () => {
    let releaseFirst!: (url: string) => void;
    const h = setup({
      resolveSource: (id) =>
        id === 'first'
          ? new Promise((resolve) => (releaseFirst = resolve))
          : Promise.resolve(`https://cdn.test/${id}.m3u8`),
    });
    h.engine.applySnapshot(h.state({ seq: 1, contentId: 'first', status: 'READY' }));
    await h.clock.advance(100);
    h.engine.applyState(h.state({ seq: 2, contentId: 'second', status: 'READY' }));
    releaseFirst('https://cdn.test/first.m3u8');
    await h.clock.advance(5_000);

    expect(h.player.loads).toEqual(['https://cdn.test/second.m3u8']);
    expect(h.statuses()).toEqual(['LOADING', 'LOADING', 'READY']);
  });

  it('a failed load shows struggling and retries after 30s', async () => {
    let attempts = 0;
    const h = setup({
      resolveSource: async (id) => {
        attempts++;
        if (attempts === 1) throw new Error('catalog unavailable');
        return `https://cdn.test/${id}.m3u8`;
      },
    });
    h.engine.applySnapshot(h.state({ status: 'PAUSED', positionMs: 1_000 }));
    await h.clock.advance(1_000);
    expect(h.engine.getView().struggling).toBe(true);
    expect(h.player.loads).toEqual([]);

    await h.clock.advance(GIVE_UP_RETRY_MS);
    expect(attempts).toBe(2);
    expect(h.engine.getView().struggling).toBe(false);
    expect(h.player.currentTimeMs()).toBe(1_000);
  });

  it('a failed load can be retried by the user immediately', async () => {
    let attempts = 0;
    const h = setup({
      resolveSource: async (id) => {
        if (++attempts === 1) throw new Error('nope');
        return `https://cdn.test/${id}.m3u8`;
      },
    });
    h.engine.applySnapshot(h.state({ status: 'PAUSED' }));
    await h.clock.advance(100);
    h.engine.retry();
    await h.clock.advance(5_000);
    expect(attempts).toBe(2);
    expect(h.engine.getView().struggling).toBe(false);
  });

  it('applies the participant rendition cap from the start, and the host has none', () => {
    expect(setup().player.maxHeight).toBe(720);
    expect(setup({ baseMaxHeight: null }).player.maxHeight).toBeNull();
  });
});
