import type { EndReason, ErrorCode } from '@watch-party/protocol';
import { ApiError, NetworkError } from '../api/http';

/**
 * WS `ERROR` → what the user sees (005 §9). `null` means show nothing.
 * `INVALID_COMMAND` carries a user-facing sentence from the server
 * (002 §1.4), so its `message` is shown as is.
 */
export function wsErrorCopy(code: ErrorCode, message: string): string | null {
  switch (code) {
    case 'NOT_HOST':
      return 'Only the host can do that';
    case 'RATE_LIMITED':
      return null; // protects the server from a runaway client; not the user's concern
    case 'MUTED':
      return "You're muted in this party";
    case 'INVALID_STATE':
      return "That's not possible right now";
    case 'INVALID_COMMAND':
      return message;
    case 'MESSAGE_TOO_LONG':
      return 'Message is too long';
    case 'PARTY_ENDED':
      return 'This party has ended';
    case 'UNAVAILABLE':
      return 'Having trouble reaching the party — retrying';
  }
}

/** REST error → copy, for the invite page and room joins (005 §6, §9). */
export function joinErrorCopy(e: unknown, capacity?: number): string {
  if (e instanceof NetworkError) return 'Having trouble reaching the party — retrying';
  if (!(e instanceof ApiError)) return 'Something went wrong. Please try again.';
  switch (e.code) {
    case 'INVALID_INVITE':
    case 'NOT_FOUND':
      return "This invite isn't valid anymore";
    case 'ADMIN_ACCOUNT':
      return "Admin accounts can't host or join parties";
    case 'PARTY_FULL':
      return capacity
        ? `This party is full (${capacity} people). Ask the host if a seat frees up.`
        : 'This party is full. Ask the host if a seat frees up.';
    case 'PARTY_ENDED':
      return 'This party no longer exists';
    case 'UNAUTHORIZED':
      return 'Please sign in again.';
    default:
      // Region, age, and the rest carry user-presentable messages (003 §11).
      return e.message;
  }
}

/** Home's recently-ended wording (005 §5.1). */
export const END_REASON_COPY: Record<EndReason, string> = {
  HOST_ENDED: 'You ended it',
  HOST_TIMEOUT: 'Host away too long',
  IDLE: 'Idle after film',
  ABANDONED: 'Everyone left',
};

/**
 * The toast after a party ends (005 §8.8). Worded per reason; "You ended it"
 * only makes sense to the host, so a participant hears who did.
 */
export function endedToast(reason: EndReason | null, isHost: boolean): string {
  if (reason === null) return 'This party has ended';
  const why = reason === 'HOST_ENDED' && !isHost ? 'The host ended it' : END_REASON_COPY[reason];
  return `This party has ended · ${why}`;
}
