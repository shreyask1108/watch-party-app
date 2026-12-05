import { describe, expect, it } from 'vitest';
import { COMMAND_PENDING_TIMEOUT_MS, CORRECTION_INTERVAL_MS, DEAD_ZONE_MS, RATE_SLOW } from '../constants';
import { setup } from './harness';

const host = () => setup({ baseMaxHeight: null });

describe('host optimistic UI (spec 001 §11)', () => {
  it('local applies before the broadcast; the held party state is unchanged', async () => {
    const h = host();
    await h.joinPlaying({ seq: 1 });

    const clientSeq = h.engine.hostPause();

    expect(h.player.isPlaying).toBe(false); // applied immediately
    expect(h.commands()).toEqual([{ type: 'CMD', action: 'PAUSE', clientSeq }]);
    expect(h.engine.getView().status).toBe('PLAYING'); // not the authority
  });

  it('sends SEEK with a clamped, rounded position, and PLAY/PAUSE without one', async () => {
    const h = host();
    await h.joinPlaying({ seq: 1, durationMs: 1_000_000 });
    h.engine.hostSeek(123_456.7);
    h.engine.hostSeek(5_000_000);
    h.engine.hostSeek(-10);
    h.engine.hostPause();
    h.engine.hostPlay();
    expect(h.commands()).toEqual([
      { type: 'CMD', action: 'SEEK', positionMs: 123_457, clientSeq: 0 },
      { type: 'CMD', action: 'SEEK', positionMs: 1_000_000, clientSeq: 1 },
      { type: 'CMD', action: 'SEEK', positionMs: 0, clientSeq: 2 },
      { type: 'CMD', action: 'PAUSE', clientSeq: 3 },
      { type: 'CMD', action: 'PLAY', clientSeq: 4 },
    ]);
  });

  it('the correction loop does not undo an optimistic seek while the command is pending', async () => {
    const h = host();
    await h.joinPlaying({ seq: 1 });
    h.engine.hostSeek(900_000);
    const seeks = h.player.seeks.length;
    await h.clock.advance(CORRECTION_INTERVAL_MS * 2);
    expect(h.player.seeks.length).toBe(seeks);
    expect(h.player.currentTimeMs()).toBeGreaterThanOrEqual(900_000);
  });

  it('a newer STATE reconciles and clears the pending command (no revert later)', async () => {
    const h = host();
    await h.joinPlaying({ seq: 1 });
    h.engine.hostPause();
    const paused = h.state({ seq: 2, status: 'PAUSED', positionMs: h.player.currentTimeMs() });
    h.engine.applyState(paused);

    await h.clock.advance(COMMAND_PENDING_TIMEOUT_MS * 3);
    expect(h.player.isPlaying).toBe(false);
    expect(h.engine.getView().status).toBe('PAUSED');
    expect(h.player.currentTimeMs()).toBe(paused.positionMs);
  });

  it('rejection reverts the local player to the held state', async () => {
    const h = host();
    const s = await h.joinPlaying({ seq: 1 });
    const clientSeq = h.engine.hostSeek(h.player.currentTimeMs() + 10_000); // within the buffer
    await h.clock.advance(200);

    h.engine.commandRejected(clientSeq);

    expect(h.player.currentTimeMs()).toBe(h.derived(s));
    expect(h.player.isPlaying).toBe(true);
  });

  it.each(['rejection', 'timeout'])('after a %s revert, the correction loop runs again', async (how) => {
    const h = host();
    await h.joinPlaying({ seq: 1 });
    const clientSeq = h.engine.hostSeek(h.player.currentTimeMs() + 10_000); // within the buffer
    if (how === 'rejection') h.engine.commandRejected(clientSeq);
    else await h.clock.advance(COMMAND_PENDING_TIMEOUT_MS);
    h.player.nudge(400);
    await h.clock.advance(CORRECTION_INTERVAL_MS);
    expect(h.player.currentRate).toBe(RATE_SLOW);
  });

  it("a stall caused by the host's own seek does not yank the player back while pending", async () => {
    const h = host();
    await h.joinPlaying({ seq: 1 });
    const seeksBefore = h.player.seeks.length;
    h.engine.hostSeek(900_000); // far outside the buffer: the player stalls
    await h.clock.advance(1_500); // stall, then canplay, while the command is pending
    expect(h.engine.getView().buffering).toBe(true);
    expect(h.player.seeksBefore(900_000, seeksBefore)).toBe(0);

    const seeked = h.state({ seq: 2, positionMs: 900_000 });
    h.engine.applyState(seeked);
    await h.clock.advance(5_000);
    expect(h.player.seeksBefore(900_000, seeksBefore)).toBe(0);
    expect(h.engine.getView().buffering).toBe(false);
    expect(h.player.currentTimeMs()).toBe(h.derived(seeked));
  });

  it('a rejected seek that had stalled the player recovers at the held position', async () => {
    const h = host();
    const s = await h.joinPlaying({ seq: 1 });
    const clientSeq = h.engine.hostSeek(900_000);
    await h.clock.advance(1_500);
    h.engine.commandRejected(clientSeq);
    await h.clock.advance(5_000);
    expect(h.engine.getView().buffering).toBe(false);
    expect(h.player.currentTimeMs()).toBe(h.derived(s));
  });

  it('rejection of a paused command resumes playback near the party position', async () => {
    const h = host();
    const s = await h.joinPlaying({ seq: 1 });
    const clientSeq = h.engine.hostPause();
    await h.clock.advance(1_000);
    h.engine.commandRejected(clientSeq);
    expect(h.player.isPlaying).toBe(true);
    expect(Math.abs(h.player.currentTimeMs() - h.derived(s))).toBeLessThan(DEAD_ZONE_MS);
  });

  it('the 10s republish with the same seq does not revert; only rejection or timeout does', async () => {
    const h = host();
    const s = await h.joinPlaying({ seq: 1 });
    h.engine.hostSeek(900_000);
    h.engine.applyState({ ...s }); // republish: same seq, discarded
    expect(h.player.currentTimeMs()).toBeGreaterThanOrEqual(900_000);
  });

  it('with no STATE and no rejection, reverts after 3s', async () => {
    const h = host();
    const s = await h.joinPlaying({ seq: 1 });
    const target = h.player.currentTimeMs() + 10_000; // within the buffer
    h.engine.hostSeek(target);
    await h.clock.advance(COMMAND_PENDING_TIMEOUT_MS - 1);
    expect(h.player.currentTimeMs()).toBeGreaterThan(target);
    await h.clock.advance(1);
    expect(h.player.currentTimeMs()).toBe(h.derived(s));
  });

  it('ignores a rejection for a command that is no longer pending', async () => {
    const h = host();
    await h.joinPlaying({ seq: 1 });
    const first = h.engine.hostSeek(800_000);
    h.engine.hostSeek(900_000);
    h.engine.commandRejected(first);
    expect(h.player.currentTimeMs()).toBeGreaterThanOrEqual(900_000);
  });

  it('a host play from paused applies immediately', async () => {
    const h = host();
    await h.joinPlaying({ seq: 1 });
    h.engine.applyState(h.state({ seq: 2, status: 'PAUSED', positionMs: 650_000 }));
    h.engine.hostPlay();
    expect(h.player.isPlaying).toBe(true);
  });

  it('commands while not positioned are sent but not applied locally', async () => {
    const h = host();
    h.engine.applySnapshot(h.state({ seq: 1, status: 'PAUSED', positionMs: 1_000 }));
    h.engine.hostSeek(50_000); // still loading
    expect(h.commands()).toHaveLength(1);
    expect(h.player.seeks).toEqual([]);
  });
});
