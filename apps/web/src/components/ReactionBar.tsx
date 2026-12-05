import type { ReactionId } from '@watch-party/protocol';

/** IDs travel on the wire; glyphs are client-side only (002 §1.3). */
export const REACTION_GLYPHS: Record<ReactionId, string> = {
  heart: '❤️',
  laugh: '😂',
  wow: '😮',
  sad: '😢',
  angry: '😡',
  fire: '🔥',
  clap: '👏',
  party: '🎉',
};

/** Static in plan 005; plan 006 wires it to REACTION messages. */
export function ReactionBar() {
  return (
    <div className="reaction-bar" aria-label="Reactions (coming soon)">
      {(Object.keys(REACTION_GLYPHS) as ReactionId[]).map((id) => (
        <button key={id} type="button" className="reaction" disabled title="Reactions arrive in a later update">
          <span aria-hidden>{REACTION_GLYPHS[id]}</span>
          <span className="sr-only">{id}</span>
        </button>
      ))}
    </div>
  );
}
