import type { PartyState } from '@watch-party/protocol';

export type AnchorState = Pick<PartyState, 'status' | 'positionMs' | 'anchorAt'>;

/** Spec 001 §5. Unclamped; callers clamp with `clampPosition`. */
export function derivePosition(s: AnchorState, serverNow: number): number {
  if (s.status !== 'PLAYING') return s.positionMs;
  return s.positionMs + (serverNow - s.anchorAt);
}

/** Clamp to [0, durationMs]. A non-positive duration means unknown: no upper bound. */
export function clampPosition(ms: number, durationMs: number): number {
  const upper = durationMs > 0 ? durationMs : Number.POSITIVE_INFINITY;
  return Math.min(Math.max(ms, 0), upper);
}
