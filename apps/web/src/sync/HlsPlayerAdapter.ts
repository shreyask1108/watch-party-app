import Hls from 'hls.js';
import type { PlayerPort, Unsubscribe } from './PlayerPort';

const HLS_MIME = 'application/vnd.apple.mpegurl';

/**
 * `PlayerPort` over an `HTMLVideoElement`, using hls.js where Media Source
 * Extensions exist and native HLS (Safari) otherwise. Deliberately thin: no
 * sync logic lives here. Exercised end to end, not by unit tests.
 */
export class HlsPlayerAdapter implements PlayerPort {
  private hls: Hls | null = null;
  private maxHeightPx: number | null = null;

  constructor(private readonly video: HTMLVideoElement) {
    // Keep pitch steady while the engine nudges the rate ±5% (spec 001 §7).
    video.preservesPitch = true;
  }

  load(playbackUrl: string): Promise<void> {
    this.destroyHls();
    if (Hls.isSupported()) {
      const hls = new Hls();
      this.hls = hls;
      return new Promise((resolve, reject) => {
        hls.once(Hls.Events.MANIFEST_PARSED, () => {
          this.applyMaxHeight();
          resolve();
        });
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (data.fatal) reject(new Error(`hls.js: ${data.details}`));
        });
        hls.loadSource(playbackUrl);
        hls.attachMedia(this.video);
      });
    }
    if (this.video.canPlayType(HLS_MIME)) {
      return new Promise((resolve, reject) => {
        const done = (): void => {
          this.video.removeEventListener('loadedmetadata', done);
          this.video.removeEventListener('error', fail);
          resolve();
        };
        const fail = (): void => {
          this.video.removeEventListener('loadedmetadata', done);
          this.video.removeEventListener('error', fail);
          reject(new Error('native HLS failed to load'));
        };
        this.video.addEventListener('loadedmetadata', done);
        this.video.addEventListener('error', fail);
        this.video.src = playbackUrl;
      });
    }
    return Promise.reject(new Error('HLS is not supported in this browser'));
  }

  currentTimeMs(): number {
    return this.video.currentTime * 1000;
  }

  seek(ms: number): void {
    this.video.currentTime = ms / 1000;
  }

  play(): Promise<void> {
    return this.video.play();
  }

  pause(): void {
    this.video.pause();
  }

  setPlaybackRate(rate: number): void {
    this.video.playbackRate = rate;
  }

  setMaxHeight(px: number | null): void {
    this.maxHeightPx = px;
    this.applyMaxHeight();
  }

  bufferedAheadMs(atMs: number): number {
    const at = atMs / 1000;
    const ranges = this.video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      if (at >= ranges.start(i) && at < ranges.end(i)) return (ranges.end(i) - at) * 1000;
    }
    return 0;
  }

  onStall(cb: () => void): Unsubscribe {
    this.video.addEventListener('waiting', cb);
    return () => this.video.removeEventListener('waiting', cb);
  }

  onCanPlay(cb: () => void): Unsubscribe {
    this.video.addEventListener('canplay', cb);
    return () => this.video.removeEventListener('canplay', cb);
  }

  durationMs(): number {
    const d = this.video.duration;
    return Number.isFinite(d) ? d * 1000 : 0;
  }

  destroy(): void {
    this.destroyHls();
    this.video.removeAttribute('src');
    this.video.load();
  }

  /** Native HLS (Safari) offers no rendition control; the cap applies to hls.js only. */
  private applyMaxHeight(): void {
    const hls = this.hls;
    if (!hls || hls.levels.length === 0) return;
    if (this.maxHeightPx === null) {
      hls.autoLevelCapping = -1;
      return;
    }
    const cap = this.maxHeightPx;
    let best = -1;
    let lowest = 0;
    hls.levels.forEach((level, i) => {
      const bestHeight = hls.levels[best]?.height ?? -1;
      if (level.height <= cap && level.height > bestHeight) best = i;
      if (level.height < (hls.levels[lowest]?.height ?? Infinity)) lowest = i;
    });
    // If no rendition fits under the cap, use the lowest there is.
    hls.autoLevelCapping = best >= 0 ? best : lowest;
  }

  private destroyHls(): void {
    this.hls?.destroy();
    this.hls = null;
  }
}
