import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HlsPlayerAdapter, SEEK_STALL_GRACE_MS } from '../HlsPlayerAdapter';

// Playback itself is exercised end to end (plan 010); these cover the event
// mapping the engine depends on.

/** A video element whose media state the test controls. */
function fakeVideo() {
  // eslint-disable-next-line no-restricted-globals -- the adapter wraps a real element
  const video = document.createElement('video');
  const media = { seeking: false, paused: false, readyState: 4 };
  for (const key of Object.keys(media) as (keyof typeof media)[]) {
    Object.defineProperty(video, key, { get: () => media[key] });
  }
  const fire = (name: string) => video.dispatchEvent(new Event(name));
  return { video, media, fire };
}

it('constructs over a video element and reports an empty, unloaded player', () => {
  // eslint-disable-next-line no-restricted-globals -- the adapter wraps a real element
  const video = document.createElement('video');
  const player = new HlsPlayerAdapter(video);
  expect(player.durationMs()).toBe(0);
  expect(player.currentTimeMs()).toBe(0);
  expect(player.bufferedAheadMs(0)).toBe(0);
  player.setMaxHeight(720); // no source yet: a no-op, not an error
});

describe('onStall', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('reports a waiting that is not part of a seek', () => {
    const { video, fire } = fakeVideo();
    const stall = vi.fn();
    new HlsPlayerAdapter(video).onStall(stall);
    fire('waiting');
    expect(stall).toHaveBeenCalledTimes(1);
  });

  it('ignores the waiting of a seek into buffered media (the browser fires one per seek)', () => {
    const { video, media, fire } = fakeVideo();
    const stall = vi.fn();
    new HlsPlayerAdapter(video).onStall(stall);
    for (let i = 0; i < 5; i++) {
      media.seeking = true;
      fire('seeking');
      fire('waiting');
      vi.advanceTimersByTime(70);
      media.seeking = false;
      fire('seeked'); // readyState 4: playable at once
    }
    vi.advanceTimersByTime(10_000);
    expect(stall).not.toHaveBeenCalled();
  });

  it('reports a seek still running after the grace: the target is not buffered', () => {
    const { video, media, fire } = fakeVideo();
    const stall = vi.fn();
    new HlsPlayerAdapter(video).onStall(stall);
    media.seeking = true;
    fire('waiting');
    vi.advanceTimersByTime(SEEK_STALL_GRACE_MS - 1);
    expect(stall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(stall).toHaveBeenCalledTimes(1);
    media.seeking = false;
    media.readyState = 1;
    fire('seeked');
    expect(stall).toHaveBeenCalledTimes(1); // once per stall
  });

  it('reports a seek that completes without enough data to play', () => {
    const { video, media, fire } = fakeVideo();
    const stall = vi.fn();
    new HlsPlayerAdapter(video).onStall(stall);
    media.seeking = true;
    fire('waiting');
    media.seeking = false;
    media.readyState = 2;
    fire('seeked');
    expect(stall).toHaveBeenCalledTimes(1);
  });

  it('a paused seek is never a stall', () => {
    const { video, media, fire } = fakeVideo();
    const stall = vi.fn();
    new HlsPlayerAdapter(video).onStall(stall);
    media.paused = true;
    media.seeking = true;
    fire('waiting');
    vi.advanceTimersByTime(SEEK_STALL_GRACE_MS * 4);
    media.readyState = 1;
    media.seeking = false;
    fire('seeked');
    expect(stall).not.toHaveBeenCalled();
  });

  it('unsubscribing cancels a pending seek check', () => {
    const { video, media, fire } = fakeVideo();
    const stall = vi.fn();
    const off = new HlsPlayerAdapter(video).onStall(stall);
    media.seeking = true;
    fire('waiting');
    off();
    vi.advanceTimersByTime(SEEK_STALL_GRACE_MS * 2);
    fire('waiting');
    expect(stall).not.toHaveBeenCalled();
  });
});
