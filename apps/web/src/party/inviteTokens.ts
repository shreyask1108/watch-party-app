import { readItem, writeItem } from '../app/storage';

/**
 * Join needs the invite token and `/party/:id` doesn't carry it, so the
 * client keeps one per party for refresh and reconnect (005 §8a).
 */
const KEY = 'wp.inviteTokens';
const MAX = 20;

function load(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(readItem(KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function rememberInviteToken(partyId: string, token: string): void {
  // Keep the newest MAX; insertion order is age, so this party moves to the end.
  const entries = Object.entries(load()).filter(([id]) => id !== partyId);
  entries.push([partyId, token]);
  writeItem(KEY, JSON.stringify(Object.fromEntries(entries.slice(-MAX))));
}

export function inviteTokenFor(partyId: string): string | null {
  return load()[partyId] ?? null;
}

/**
 * A ticket from the join the invite page already made, handed to the room so
 * its first connection doesn't join a second time. In memory only: tickets
 * are single-use and expire in 60s.
 */
const pendingTickets = new Map<string, { wsUrl: string; ticket: string }>();

export function handOffTicket(partyId: string, joined: { wsUrl: string; ticket: string }): void {
  pendingTickets.set(partyId, joined);
}

export function takeTicket(partyId: string): { wsUrl: string; ticket: string } | null {
  const t = pendingTickets.get(partyId) ?? null;
  pendingTickets.delete(partyId);
  return t;
}
