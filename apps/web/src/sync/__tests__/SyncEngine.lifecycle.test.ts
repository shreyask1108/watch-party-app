import { describe, expect, it } from 'vitest';
import { CORRECTION_INTERVAL_MS, LOOP_GAP_RESYNC_MS } from '../constants';
import { setup } from './harness';

describe('visibility and sleep (spec 001 §12)', () => {
  it('on becoming visible: re-syncs the clock, then runs one correction pass', async () => {
    const h = setup({ player: { maxBufferAheadMs: Infinity } });
    const s = await h.joinPlaying();
    h.player.nudge(5_000);
    const resyncs = h.serverClock.resyncs;

    h.engine.onVisible();
    await h.clock.advance(0); // no loop tick needed

    expect(h.serverClock.resyncs).toBe(resyncs + 1);
    expect(h.player.currentTimeMs()).toBe(h.derived(s));
  });

  it('a loop gap of more than 5s triggers a re-sync and correction', async () => {
    const h = setup({ player: { maxBufferAheadMs: Infinity } });
    const s = await h.joinPlaying();
    h.player.nudge(-4_000);
    const resyncs = h.serverClock.resyncs;

    await h.clock.sleep(LOOP_GAP_RESYNC_MS + CORRECTION_INTERVAL_MS);

    expect(h.serverClock.resyncs).toBe(resyncs + 1);
    expect(h.player.currentTimeMs()).toBe(h.derived(s));
  });

  it('a normal loop does not re-sync the clock on its own', async () => {
    const h = setup();
    await h.joinPlaying();
    const resyncs = h.serverClock.resyncs;
    await h.clock.advance(60_000);
    expect(h.serverClock.resyncs).toBe(resyncs);
  });

  it('a device that slept 20 minutes ends up back at the party position', async () => {
    const h = setup();
    const s = await h.joinPlaying();
    await h.clock.sleep(20 * 60_000);
    await h.clock.advance(10_000);
    expect(h.serverClock.resyncs).toBeGreaterThan(0);
    expect(h.engine.getView().buffering).toBe(false);
    expect(h.player.currentTimeMs()).toBe(h.derived(s));
  });
});

describe('snapshots and lifecycle', () => {
  it('a reconnect snapshot re-syncs the clock; the first does not', async () => {
    const h = setup();
    const s = await h.joinPlaying({ seq: 3 });
    expect(h.serverClock.resyncs).toBe(0);
    h.engine.applySnapshot({ ...s });
    expect(h.serverClock.resyncs).toBe(1);
  });

  it('exposes the clock offset in the view', () => {
    const h = setup({ offsetMs: -7_200_000 });
    expect(h.engine.getView().offsetMs).toBe(-7_200_000);
  });

  it('dispose stops every timer and ignores later messages', async () => {
    const h = setup();
    await h.joinPlaying({ seq: 1 });
    h.engine.hostPause(); // leaves a pending-command timer
    h.engine.dispose();
    h.player.dispose();
    expect(h.clock.pendingTimers()).toBe(0);

    const seeks = h.player.seeks.length;
    h.engine.applyState(h.state({ seq: 2, positionMs: 1 }));
    await h.clock.advance(60_000);
    expect(h.player.seeks.length).toBe(seeks);
  });

  it('start() is idempotent', async () => {
    const h = setup();
    h.engine.start();
    await h.joinPlaying();
    h.player.nudge(400);
    const rates = h.player.rates.length;
    await h.clock.advance(CORRECTION_INTERVAL_MS);
    expect(h.player.rates.length).toBe(rates + 1);
  });
});
