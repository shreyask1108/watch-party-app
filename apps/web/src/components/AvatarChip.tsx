import type { Presence } from '@watch-party/protocol';

/** Deterministic from userId, so the same person keeps their colour across reconnects (005 §3). */
const PALETTE = ['#3D63E6', '#E6553D', '#2FA36B', '#B04FD1', '#D99A1E', '#1E9BD9', '#D1477A', '#6B7F2F'];

export function colorFor(userId: string): string {
  let h = 0;
  for (let i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length] as string;
}

export function AvatarChip(props: {
  userId: string;
  name: string;
  subtitle?: string;
  subtitleColor?: string;
  isHost?: boolean;
  /** Draws the presence dot; the subtitle carries the words. */
  presence?: Presence;
}) {
  const initial = (props.name.trim()[0] ?? '?').toUpperCase();
  return (
    <div className="avatar-chip">
      <span className="avatar" style={{ background: colorFor(props.userId) }} aria-hidden>
        {initial}
        {props.presence && (
          <span className={`presence-dot presence-${props.presence.toLowerCase()}`} data-presence={props.presence} />
        )}
      </span>
      <span className="avatar-text">
        <span className="avatar-name">
          {props.name || 'Guest'}
          {props.isHost && <span className="host-badge">Host</span>}
        </span>
        {props.subtitle && (
          <span className="avatar-sub" style={props.subtitleColor ? { color: props.subtitleColor } : undefined}>
            {props.subtitle}
          </span>
        )}
      </span>
    </div>
  );
}
