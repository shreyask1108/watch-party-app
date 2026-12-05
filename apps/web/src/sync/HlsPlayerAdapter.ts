import Hls from 'hls.js';
import type { PlayerPort, Unsubscribe } from './PlayerPort';

const HLS_MIME = 'application/vnd.apple.mpegurl';

/** An audio or subtitle track. Selection is local to this viewer (product spec §5). */
export interface MediaTrack {
  id: number;
  label: string;
}

export interface TrackList {
  audio: MediaTrack[];
  subtitles: MediaTrack[];
  /** Index into `audio`, or -1 if there's no choice. */
  audioId: number;
  /** Index into `subtitles`, or -1 for off. */
  subtitleId: number;
}

/**
 * `PlayerPort` over an `HTMLVideoElement`, using hls.js where Media Source
 * Extensions exist and native HLS (Safari) otherwise. Deliberately thin: no
 * sync logic lives here. Exercised end to end, not by unit tests.
 */
export class HlsPlayerAdapter implements PlayerPort {
  private hls: Hls | null = null;
  private maxHeightPx: number | null = null;
  private readonly trackListeners = new Set<() => void>();
  /** True when the browser refused autoplay and playback fell back to muted. */
  private mutedForAutoplay = false;

  constructor(private readonly video: HTMLVideoElement) {
    // Keep pitch steady while the engine nudges the rate ±5% (spec 001 §7).
    video.preservesPitch = true;
  }

  load(playbackUrl: string): Promise<void> {
    this.destroyHls();
    if (Hls.isSupported()) {
      const hls = new Hls();
      this.hls = hls;
      hls.subtitleDisplay = true;
      for (const ev of [Hls.Events.MANIFEST_PARSED, Hls.Events.AUDIO_TRACKS_UPDATED, Hls.Events.SUBTITLE_TRACKS_UPDATED,
        Hls.Events.AUDIO_TRACK_SWITCHED, Hls.Events.SUBTITLE_TRACK_SWITCH]) {
        hls.on(ev, () => this.emitTracks());
      }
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

  /**
   * Browsers refuse unmuted autoplay without a user gesture (e.g. after a
   * reload). Muted playback is always allowed, so fall back to it and let the
   * UI offer "tap to unmute": staying in sync beats waiting for a tap.
   */
  async play(): Promise<void> {
    try {
      await this.video.play();
    } catch (e) {
      if (!(e instanceof DOMException) || e.name !== 'NotAllowedError' || this.video.muted) throw e;
      this.video.muted = true;
      this.mutedForAutoplay = true;
      this.emitTracks();
      await this.video.play();
    }
  }

  get autoplayMuted(): boolean {
    return this.mutedForAutoplay && this.video.muted;
  }

  /** Called from a user gesture. */
  unmute(): void {
    this.video.muted = false;
    this.mutedForAutoplay = false;
    this.emitTracks();
  }

  // ---- Local track selection (not synced, not part of PlayerPort) ----------

  tracks(): TrackList {
    const hls = this.hls;
    if (hls) {
      return {
        audio: hls.audioTracks.map((t, id) => ({ id, label: t.name || t.lang || `Audio ${id + 1}` })),
        subtitles: hls.subtitleTracks.map((t, id) => ({ id, label: t.name || t.lang || `Subtitles ${id + 1}` })),
        audioId: hls.audioTracks.length > 1 ? hls.audioTrack : -1,
        subtitleId: hls.subtitleTrack,
      };
    }
    // Native HLS (Safari): subtitles via textTracks; audio follows the device.
    const text = Array.from(this.video.textTracks).filter((t) => t.kind === 'subtitles' || t.kind === 'captions');
    return {
      audio: [],
      subtitles: text.map((t, id) => ({ id, label: t.label || t.language || `Subtitles ${id + 1}` })),
      audioId: -1,
      subtitleId: text.findIndex((t) => t.mode === 'showing'),
    };
  }

  selectAudio(id: number): void {
    if (this.hls) this.hls.audioTrack = id;
    this.emitTracks();
  }

  /** -1 turns subtitles off. */
  selectSubtitle(id: number): void {
    if (this.hls) {
      this.hls.subtitleTrack = id;
    } else {
      Array.from(this.video.textTracks)
        .filter((t) => t.kind === 'subtitles' || t.kind === 'captions')
        .forEach((t, i) => (t.mode = i === id ? 'showing' : 'disabled'));
    }
    this.emitTracks();
  }

  onTracksChanged(cb: () => void): Unsubscribe {
    this.trackListeners.add(cb);
    return () => this.trackListeners.delete(cb);
  }

  private emitTracks(): void {
    for (const cb of this.trackListeners) cb();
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
