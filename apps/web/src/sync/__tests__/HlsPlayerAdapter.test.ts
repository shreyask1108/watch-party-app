import { expect, it } from 'vitest';
import { HlsPlayerAdapter } from '../HlsPlayerAdapter';

// Plan 002: construction only. Playback is exercised end to end (plan 010).
it('constructs over a video element and reports an empty, unloaded player', () => {
  // eslint-disable-next-line no-restricted-globals -- the adapter wraps a real element
  const video = document.createElement('video');
  const player = new HlsPlayerAdapter(video);
  expect(player.durationMs()).toBe(0);
  expect(player.currentTimeMs()).toBe(0);
  expect(player.bufferedAheadMs(0)).toBe(0);
  player.setMaxHeight(720); // no source yet: a no-op, not an error
});
