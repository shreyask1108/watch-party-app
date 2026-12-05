export type Unsubscribe = () => void;

/** The engine's only view of the video player (spec 001 §3). */
export interface PlayerPort {
  /** Replace the current source. Resolves once the player can accept seeks. */
  load(playbackUrl: string): Promise<void>;
  currentTimeMs(): number;
  seek(ms: number): void;
  play(): Promise<void>;
  pause(): void;
  setPlaybackRate(rate: number): void;
  /** Highest rendition height allowed, in px. `null` removes the cap. */
  setMaxHeight(px: number | null): void;
  /** Contiguous buffered media from `atMs` onward; 0 if `atMs` is unbuffered. */
  bufferedAheadMs(atMs: number): number;
  onStall(cb: () => void): Unsubscribe;
  onCanPlay(cb: () => void): Unsubscribe;
  durationMs(): number;
}
