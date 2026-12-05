import { describe, expect, it } from 'vitest';
import {
  GIVE_UP_AFTER_MS,
  GIVE_UP_RETRY_MS,
  PARTICIPANT_MAX_HEIGHT_PX,
  QUALITY_FLOOR_HEIGHT_PX,
  QUALITY_FLOOR_MS,
  SAFE_BUFFER_MS,
  STARTUP_ESTIMATE_MS,
} from '../constants';
import type { SyncView } from '../SyncEngine';
import { setup, type Harness } from './harness';

/** Cut the network and drain the buffer: the player stalls on its next tick. */
async function stall(h: Harness): Promise<number> {
  h.player.networkUp = false;
  h.player.dropBuffer();
  await h.clock.advance(100);
  expect(h.player.isStalled).toBe(true);
  return h.player.currentTimeMs();
}

/** Stall, stay down for `downMs`, restore the network, and let recovery finish. */
async function stallAndRecover(h: Harness, downMs: number): Promise<void> {
  await stall(h);
  await h.clock.advance(downMs);
  h.player.networkUp = true;
  await h.clock.advance(5_000);
  expect(h.engine.getView().buffering).toBe(false);
}

describe('buffering recovery (spec 001 §9)', () => {
  it('AC-3: after a 20s stall, resumes at the party position, not the stall position', async () => {
    const h = setup();
    const s = await h.joinPlaying();
    const stalledAt = await stall(h);
    expect(h.engine.getView().buffering).toBe(true);
    expect(h.statuses().at(-1)).toBe('BUFFERING');

    await h.clock.advance(20_000);
    h.player.networkUp = true;
    await h.clock.advance(5_000);

    const view = h.engine.getView();
    expect(view.buffering).toBe(false);
    expect(view.status).toBe('PLAYING');
    expect(h.player.isPlaying).toBe(true);
    expect(h.player.currentTimeMs()).toBe(h.derived(s));
    expect(h.player.currentTimeMs() - stalledAt).toBeGreaterThan(20_000);
    expect(h.statuses()).toEqual(['LOADING', 'READY', 'BUFFERING', 'PLAYING']);
  });

  it('a buffering participant never pauses the party or sends a command', async () => {
    const h = setup();
    await h.joinPlaying();
    await stall(h);
    await h.clock.advance(20_000);
    expect(h.commands()).toEqual([]);
    expect(h.sent.every((m) => m.type === 'STATUS')).toBe(true);
  });

  it('suspends the correction loop while buffering', async () => {
    const h = setup();
    await h.joinPlaying();
    await stall(h);
    const seeks = h.player.seeks.length;
    const rates = h.player.rates.length;
    await h.clock.advance(10_000);
    expect(h.player.seeks.length).toBe(seeks);
    expect(h.player.rates.length).toBe(rates);
  });

  it('safe buffer: does not resume (re-anchor seek or play) until the threshold is met', async () => {
    const h = setup();
    await h.joinPlaying();
    await stall(h);
    await h.clock.advance(5_000);

    // Network returns just long enough for canplay and the prefetch seek...
    h.player.networkUp = true;
    const seeksBefore = h.player.seeks.length;
    while (h.player.seeks.length === seeksBefore) await h.clock.advance(50);
    h.player.networkUp = false;
    const P = h.player.lastSeek() ?? NaN;
    const playsBefore = h.player.plays.length;
    expect(h.player.bufferedAheadMs(P)).toBeLessThan(SAFE_BUFFER_MS);

    // ...then nothing resumes while the buffer at P is short.
    await h.clock.advance(15_000);
    expect(h.player.seeks.length).toBe(seeksBefore + 1);
    expect(h.player.plays.length).toBe(playsBefore);
    expect(h.engine.getView().buffering).toBe(true);

    h.player.networkUp = true;
    await h.clock.advance(5_000);
    expect(h.player.plays.length).toBe(playsBefore + 1);
    expect(h.player.bufferedAtPlay.at(-1)).toBeGreaterThanOrEqual(SAFE_BUFFER_MS);
    expect(h.engine.getView().buffering).toBe(false);
  });

  it('re-anchor waits for P: buffer refills in under 500ms, yet no seek lands before P', async () => {
    const h = setup({ player: { fillRate: 20 } });
    const s = await h.joinPlaying();
    await stall(h);
    await h.clock.advance(20_000);
    h.player.networkUp = true;

    const seeksBefore = h.player.seeks.length;
    while (h.player.seeks.length === seeksBefore) await h.clock.advance(50);
    const prefetchAt = h.clock.now();
    const P = h.player.lastSeek() ?? NaN;
    expect(P).toBe(h.derived(s) + STARTUP_ESTIMATE_MS);

    await h.clock.advance(500);
    expect(h.player.bufferedAheadMs(P)).toBeGreaterThanOrEqual(SAFE_BUFFER_MS);
    expect(h.player.isPlaying).toBe(false);

    await h.clock.advance(5_000);
    expect(h.player.seeksBefore(P, seeksBefore)).toBe(0);
    expect(h.player.plays.at(-1)).toBe(prefetchAt + STARTUP_ESTIMATE_MS);
    expect(h.player.currentTimeMs()).toBe(h.derived(s));
  });

  it('a short stall with the party position already buffered resumes with one seek', async () => {
    const h = setup({ player: { fillRate: 50, canPlayAheadMs: 5_000 } });
    const s = await h.joinPlaying();
    await stall(h);
    await h.clock.advance(300);
    const pausesBefore = h.player.pauseCalls;
    const seeksBefore = h.player.seeks.length;
    h.player.networkUp = true;
    await h.clock.advance(1_000);

    expect(h.engine.getView().buffering).toBe(false);
    expect(h.player.seeks.length).toBe(seeksBefore + 1);
    expect(h.player.pauseCalls).toBe(pausesBefore);
    expect(h.player.currentTimeMs()).toBe(h.derived(s));
    expect(h.statuses().at(-1)).toBe('PLAYING');
  });

  it('a party pause while buffering pauses the player; recovery lands on positionMs', async () => {
    const h = setup();
    await h.joinPlaying({ seq: 1 });
    await stall(h);
    h.engine.applyState(h.state({ seq: 2, status: 'PAUSED', positionMs: 610_000 }));
    expect(h.player.isPlaying).toBe(false);

    h.player.networkUp = true;
    await h.clock.advance(5_000);
    expect(h.engine.getView().buffering).toBe(false);
    expect(h.player.isPlaying).toBe(false);
    expect(h.player.currentTimeMs()).toBe(610_000);
  });

  it('publishes buffering changes to subscribers', async () => {
    const h = setup();
    await h.joinPlaying();
    const seen: boolean[] = [];
    const unsubscribe = h.engine.subscribe((v: SyncView) => {
      if (seen.at(-1) !== v.buffering) seen.push(v.buffering);
    });
    await stallAndRecover(h, 2_000);
    unsubscribe();
    await stallAndRecover(h, 2_000);
    expect(seen).toEqual([true, false]);
  });
});

describe('death-spiral protection (spec 001 §10)', () => {
  it('3 stalls in 60s caps the rendition at 480p', async () => {
    const h = setup();
    await h.joinPlaying();
    await stallAndRecover(h, 1_000);
    await stallAndRecover(h, 1_000);
    expect(h.player.maxHeight).toBe(PARTICIPANT_MAX_HEIGHT_PX);
    await stallAndRecover(h, 1_000);
    expect(h.player.maxHeight).toBe(QUALITY_FLOOR_HEIGHT_PX);
  });

  it('3 stalls spread over more than 60s do not trigger the floor', async () => {
    const h = setup();
    await h.joinPlaying();
    for (let i = 0; i < 3; i++) {
      await stallAndRecover(h, 1_000);
      await h.clock.advance(25_000);
    }
    expect(h.player.maxHeights.every((px) => px === PARTICIPANT_MAX_HEIGHT_PX)).toBe(true);
  });

  it.each([
    ['participant', PARTICIPANT_MAX_HEIGHT_PX, PARTICIPANT_MAX_HEIGHT_PX],
    ['host', null, null],
  ])('floor expiry: after 120s the %s cap returns to %s, not unlimited', async (_who, base, restored) => {
    const h = setup({ baseMaxHeight: base });
    await h.joinPlaying();
    for (let i = 0; i < 3; i++) await stallAndRecover(h, 1_000);
    expect(h.player.maxHeight).toBe(QUALITY_FLOOR_HEIGHT_PX);
    const flooredAt = h.clock.now();

    await h.clock.advance(QUALITY_FLOOR_MS - 20_000); // still within 120s of the floor
    expect(h.player.maxHeight).toBe(QUALITY_FLOOR_HEIGHT_PX);
    await h.clock.advance(flooredAt + QUALITY_FLOOR_MS - h.clock.now() + 1);
    expect(h.player.maxHeight).toBe(restored);
  });

  it('give up: 30s of failed recovery sets struggling and stops retrying; retries after 30s more', async () => {
    const h = setup();
    await h.joinPlaying();
    await stall(h);
    await h.clock.advance(GIVE_UP_AFTER_MS - 1_000);
    expect(h.engine.getView().struggling).toBe(false);
    await h.clock.advance(1_000);
    expect(h.engine.getView().struggling).toBe(true);
    expect(h.engine.getView().buffering).toBe(true);

    // Stopped retrying: the network comes back, canplay fires, nothing happens.
    h.player.networkUp = true;
    const seeks = h.player.seeks.length;
    await h.clock.advance(GIVE_UP_RETRY_MS - 1_000);
    expect(h.player.seeks.length).toBe(seeks);
    expect(h.engine.getView().struggling).toBe(true);

    // The automatic retry recovers.
    await h.clock.advance(5_000);
    expect(h.engine.getView()).toMatchObject({ struggling: false, buffering: false });
    expect(h.player.isPlaying).toBe(true);
  });

  it('keeps cycling give-up and retry while the network stays down', async () => {
    const h = setup();
    await h.joinPlaying();
    await stall(h);
    await h.clock.advance(GIVE_UP_AFTER_MS + GIVE_UP_RETRY_MS + 1_000);
    const seeksAfterFirstRetry = h.player.seeks.length;
    expect(h.engine.getView().struggling).toBe(true);
    await h.clock.advance(GIVE_UP_AFTER_MS + GIVE_UP_RETRY_MS);
    expect(h.player.seeks.length).toBeGreaterThan(seeksAfterFirstRetry);
    expect(h.engine.getView().struggling).toBe(true);
    expect(h.player.isPlaying).toBe(false);
  });

  it('the user can retry from the struggling state', async () => {
    const h = setup();
    const s = await h.joinPlaying();
    await stall(h);
    await h.clock.advance(GIVE_UP_AFTER_MS);
    expect(h.engine.getView().struggling).toBe(true);

    h.player.networkUp = true;
    h.engine.retry();
    await h.clock.advance(5_000);
    expect(h.engine.getView()).toMatchObject({ struggling: false, buffering: false });
    expect(h.player.currentTimeMs()).toBe(h.derived(s));
  });

  it('retry() is a no-op when not struggling', async () => {
    const h = setup();
    await h.joinPlaying();
    const seeks = h.player.seeks.length;
    h.engine.retry();
    await h.clock.advance(1_000);
    expect(h.player.seeks.length).toBe(seeks);
  });
});
