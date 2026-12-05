import type { PartyStatus, Presence } from '@watch-party/protocol';

/** mm:ss, or h:mm:ss past an hour. */
export function formatTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export const STATUS_LABEL: Record<PartyStatus, string> = {
  LOBBY: 'Lobby',
  READY: 'Ready',
  PLAYING: 'Playing',
  PAUSED: 'Paused',
  CONTENT_ENDED: 'Finished',
  ENDED: 'Ended',
};

export const PRESENCE_LABEL: Record<Presence, string> = {
  CONNECTED: 'Watching',
  BUFFERING: 'Buffering…',
  RECONNECTING: 'Reconnecting',
};

/** "2 hours ago"-style, for the recently ended list. */
export function timeAgo(iso: string, now = Date.now()): string {
  const mins = Math.round((now - Date.parse(iso)) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}
