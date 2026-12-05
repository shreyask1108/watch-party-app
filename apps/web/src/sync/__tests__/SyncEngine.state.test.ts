import type { PartyStatus } from '@watch-party/protocol';
import { describe, expect, it } from 'vitest';
import {
  CORRECTION_INTERVAL_MS,
  DEAD_ZONE_MS,
  HARD_SEEK_MS,
  RATE_FAST,
  RATE_NORMAL,
  RATE_SLOW,
} from '../constants';
import type { FakePlayer } from './FakePlayer';
import { setup } from './harness';

function calls(p: FakePlayer) {
  return { seeks: p.seeks.length, plays: p.plays.length, pauses: p.pauseCalls, rates: p.rates.length, loads: p.loads.length };
}

describe('applying server state (spec 001 §6)', () => {
  it('stale seq: lower or equal seq is discarded', async () => {
    const h = setup();
    await h.joinPlaying({ seq: 5 });
    const before = calls(h.player);
    const sentBefore = h.sent.length;

    h.engine.applyState(h.state({ seq: 5, status: 'PAUSED' }));
    h.engine.applyState(h.state({ seq: 4, status: 'PAUSED' }));
    h.engine.applyState(h.state({ seq: 0, status: 'PAUSED', contentId: 'other' }));
    await h.clock.advance(0);

    expect(h.engine.getView().status).toBe('PLAYING');
    expect(h.player.isPlaying).toBe(true);
    expect(calls(h.player)).toEqual(before);
    expect(h.sent).toHaveLength(sentBefore);
  });

  it('duplicate state: applying twice is a no-op', async () => {
    const h = setup();
    await h.joinPlaying({ seq: 1 });
    const paused = h.state({ seq: 2, status: 'PAUSED', positionMs: 700_000 });
    h.engine.applyState(paused);
    await h.clock.advance(0);
    const after = calls(h.player);
    const sentAfter = h.sent.length;

    h.engine.applyState(paused);
    h.engine.applyState({ ...paused });
    await h.clock.advance(0);

    expect(calls(h.player)).toEqual(after);
    expect(h.sent).toHaveLength(sentAfter);
  });

  it('out-of-order: seq 5 then seq 4 → state reflects 5', async () => {
    const h = setup();
    await h.joinPlaying({ seq: 1 });
    h.engine.applyState(h.state({ seq: 5, status: 'PAUSED', positionMs: 650_000 }));
    h.engine.applyState(h.state({ seq: 4, status: 'PLAYING', positionMs: 100_000 }));
    await h.clock.advance(5_000);

    expect(h.engine.getView().status).toBe('PAUSED');
    expect(h.player.isPlaying).toBe(false);
    expect(h.player.currentTimeMs()).toBe(650_000);
  });

  it.each([
    [100, false],
    [DEAD_ZONE_MS, false],
    [DEAD_ZONE_MS + 1, true],
    [-400, true],
    [5_000, true],
  ])('PAUSED with drift %dms: pauses, seeks = %s', async (drift, seeks) => {
    const h = setup();
    await h.joinPlaying({ seq: 1 });
    const at = h.player.currentTimeMs();
    const seeksBefore = h.player.seeks.length;

    h.engine.applyState(h.state({ seq: 2, status: 'PAUSED', positionMs: at - drift }));

    expect(h.player.isPlaying).toBe(false);
    expect(h.player.seeks.length - seeksBefore).toBe(seeks ? 1 : 0);
    if (seeks) expect(h.player.lastSeek()).toBe(at - drift);
  });

  it.each([
    [400, false],
    [-1_999, false],
    [HARD_SEEK_MS, true],
    [-3_000, true],
  ])('PLAYING with drift %dms: seeks = %s, then plays', async (drift, seeks) => {
    const h = setup();
    await h.joinPlaying({ seq: 1 });
    h.engine.applyState(h.state({ seq: 2, status: 'PAUSED', positionMs: 650_000 }));
    await h.clock.advance(10_000);
    const seeksBefore = h.player.seeks.length;
    const playsBefore = h.player.plays.length;

    h.engine.applyState(h.state({ seq: 3, status: 'PLAYING', positionMs: 650_000 - drift }));

    expect(h.player.seeks.length - seeksBefore).toBe(seeks ? 1 : 0);
    expect(h.player.plays.length - playsBefore).toBe(1);
    expect(h.player.isPlaying).toBe(true);
  });

  it.each<PartyStatus>(['READY', 'CONTENT_ENDED', 'ENDED'])('%s is applied like PAUSED', async (status) => {
    const h = setup();
    await h.joinPlaying({ seq: 1 });
    h.engine.applyState(h.state({ seq: 2, status, positionMs: 3_600_000 }));
    expect(h.player.isPlaying).toBe(false);
    expect(h.player.lastSeek()).toBe(3_600_000);
    expect(h.engine.getView().status).toBe(status);
  });

  it('content change: STATUS LOADING, loads the resolved source, re-applies the rendition cap', async () => {
    const resolved: string[] = [];
    const h = setup({
      resolveSource: async (id) => {
        resolved.push(id);
        return `https://cdn.test/${id}/master.m3u8`;
      },
    });
    await h.joinPlaying({ seq: 1, contentId: 'bbb' });
    const capsBefore = h.player.maxHeights.length;

    h.engine.applyState(h.state({ seq: 2, contentId: 'sintel', status: 'READY', positionMs: 0 }));
    await h.clock.advance(5_000);

    expect(resolved).toEqual(['bbb', 'sintel']);
    expect(h.player.loads).toEqual(['https://cdn.test/bbb/master.m3u8', 'https://cdn.test/sintel/master.m3u8']);
    expect(h.statuses()).toEqual(['LOADING', 'READY', 'LOADING', 'READY']);
    expect(h.player.maxHeights.length).toBeGreaterThan(capsBefore);
    expect(h.player.maxHeight).toBe(720);
  });

  it('LOBBY with no content pauses and loads nothing', async () => {
    const h = setup();
    h.engine.applySnapshot(h.state({ seq: 0, status: 'LOBBY', contentId: null }));
    await h.clock.advance(5_000);
    expect(h.player.loads).toEqual([]);
    expect(h.sent).toEqual([]);
    expect(h.engine.getView().status).toBe('LOBBY');

    // And content going away again unloads.
    await h.joinPlaying({ seq: 1 });
    h.engine.applyState(h.state({ seq: 2, status: 'LOBBY', contentId: null }));
    expect(h.player.isPlaying).toBe(false);
  });
});

describe('correction loop (spec 001 §7)', () => {
  it.each([
    // drift, expected rate, seeks
    [0, RATE_NORMAL, false],
    [100, RATE_NORMAL, false],
    [-100, RATE_NORMAL, false],
    [DEAD_ZONE_MS - 1, RATE_NORMAL, false],
    [DEAD_ZONE_MS, RATE_SLOW, false],
    [400, RATE_SLOW, false],
    [-400, RATE_FAST, false],
    [HARD_SEEK_MS - 1, RATE_SLOW, false],
    [3_000, RATE_NORMAL, true],
    [-3_000, RATE_NORMAL, true],
  ])('drift table: %dms → rate %d, seek %s', async (drift, rate, seeks) => {
    const h = setup();
    const s = await h.joinPlaying();
    const seeksBefore = h.player.seeks.length;

    h.player.nudge(drift);
    await h.clock.advance(CORRECTION_INTERVAL_MS);

    expect(h.player.currentRate).toBe(rate);
    expect(h.player.seeks.length - seeksBefore).toBe(seeks ? 1 : 0);
    if (seeks) expect(h.player.currentTimeMs()).toBe(h.derived(s));
    expect(h.engine.getView().driftMs).toBe(drift);
  });

  it('a rate nudge closes a 400ms drift into the dead zone, then returns to 1.0', async () => {
    const h = setup();
    const s = await h.joinPlaying();
    h.player.nudge(400);
    await h.clock.advance(15_000);
    expect(Math.abs(h.player.currentTimeMs() - h.derived(s))).toBeLessThan(DEAD_ZONE_MS);
    expect(h.player.currentRate).toBe(RATE_NORMAL);
  });

  it('does not correct while paused', async () => {
    const h = setup();
    await h.joinPlaying({ seq: 1 });
    h.engine.applyState(h.state({ seq: 2, status: 'PAUSED', positionMs: 650_000 }));
    h.player.nudge(5_000);
    const seeksBefore = h.player.seeks.length;
    await h.clock.advance(10_000);
    expect(h.player.seeks.length).toBe(seeksBefore);
  });

  it('stays exactly on the derived position through 10 minutes of clean playback', async () => {
    const h = setup();
    const s = await h.joinPlaying();
    for (let i = 0; i < 60; i++) {
      await h.clock.advance(10_000);
      expect(h.player.currentTimeMs()).toBe(h.derived(s));
    }
  });
});
