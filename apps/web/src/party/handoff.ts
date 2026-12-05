import type { Joined } from '../api/party';

/**
 * The ticket from the join the invite page made, handed to the room so its
 * first connection doesn't join a second time. In memory only: tickets are
 * single-use and expire in 60s. Every later connection reconnects by party
 * id (005 §8a); no invite token is kept.
 */
const pendingTickets = new Map<string, Joined>();

export function handOffTicket(partyId: string, joined: Joined): void {
  pendingTickets.set(partyId, joined);
}

export function takeTicket(partyId: string): Joined | null {
  const t = pendingTickets.get(partyId) ?? null;
  pendingTickets.delete(partyId);
  return t;
}
