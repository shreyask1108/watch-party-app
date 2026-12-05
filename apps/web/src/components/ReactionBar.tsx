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

const LABELS: Record<ReactionId, string> = {
  heart: 'Love', laugh: 'Laugh', wow: 'Wow', sad: 'Sad', angry: 'Angry', fire: 'Fire', clap: 'Clap', party: 'Party',
};

/** The fixed 8 reactions (005 §3). Sends the ID; never the emoji. */
export function ReactionBar({ onReact, disabled = false }: { onReact(id: ReactionId): void; disabled?: boolean }) {
  return (
    <div className="reaction-bar" role="group" aria-label="Reactions">
      {(Object.keys(REACTION_GLYPHS) as ReactionId[]).map((id) => (
        <button
          key={id}
          type="button"
          className="reaction"
          disabled={disabled}
          aria-label={LABELS[id]}
          title={LABELS[id]}
          onClick={() => onReact(id)}
        >
          <span aria-hidden>{REACTION_GLYPHS[id]}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * Floating reactions over the player. Positions derive from each burst's key,
 * so a re-render never makes them jump. Purely decorative: hidden from
 * assistive tech, and still under prefers-reduced-motion (CSS).
 */
export function ReactionLayer({ bursts }: { bursts: { key: number; reaction: ReactionId }[] }) {
  return (
    <div className="reaction-layer" aria-hidden>
      {bursts.map((b) => (
        <span
          key={b.key}
          className="float"
          style={{ left: `${8 + ((b.key * 37) % 84)}%`, animationDelay: `${(b.key % 5) * 60}ms` }}
        >
          {REACTION_GLYPHS[b.reaction]}
        </span>
      ))}
    </div>
  );
}
