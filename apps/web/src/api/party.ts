import type { ChatMessage, Content, PartyStatus } from '@watch-party/protocol';
import { request, type Fetch } from './http';

// Shapes from specs/technical/003-party-service.md.

export type Role = 'USER' | 'ADMIN';

export interface Session {
  token: string;
  userId: string;
  displayName: string;
}

export interface Me {
  userId: string;
  displayName: string;
  isSubscriber: boolean;
  role: Role;
}

/** §9c: metadata only, the same shape as protocol `Content`. */
export type CatalogItem = Content;

export interface CatalogPage {
  items: CatalogItem[];
  nextCursor: string | null;
}

export interface CreateRequest {
  contentId: string | null;
  capacity: number;
  title: string | null;
}

export interface Created {
  partyId: string;
  inviteUrl: string;
  status: PartyStatus;
}

export interface InvitePreview {
  partyId: string;
  title: string | null;
  hostDisplayName: string;
  content: { title: string; posterUrl: string } | null;
  participantCount: number;
  capacity: number;
  status: PartyStatus;
}

export interface OpenParty {
  partyId: string;
  title: string | null;
  status: PartyStatus;
  content: { id: string; title: string; posterUrl: string } | null;
  participantCount: number | null;
  capacity: number;
  inviteUrl: string;
  createdAt: string;
}

export interface EndedParty {
  partyId: string;
  title: string | null;
  endedAt: string;
  endReason: string;
  peakParticipants: number | null;
}

export interface MyParties {
  open: OpenParty[];
  /** Parties created today (Asia/Kolkata), for the daily-cap count (003 §9a). */
  createdToday: number;
  recent: EndedParty[];
}

export interface JoinRequest {
  inviteToken: string;
  deviceId: string;
  deviceLabel: string | null;
  forceHandoff: boolean;
}

export interface ReconnectRequest {
  deviceId: string;
  deviceLabel: string | null;
  forceHandoff: boolean;
}

/** Join and reconnect: a ticket, plus the room header's title and current invite link. */
export interface Joined {
  wsUrl: string;
  ticket: string;
  title: string | null;
  inviteUrl: string;
}

export interface Playback {
  playbackUrl: string;
  expiresAt: string;
}

/** The invite token is the last path segment of an invite URL (`…/wp/{token}`). */
export function inviteTokenOf(inviteUrl: string): string {
  return inviteUrl.slice(inviteUrl.lastIndexOf('/') + 1);
}

export class PartyApi {
  constructor(
    private readonly fetchFn: Fetch,
    private readonly token: () => string | null,
  ) {}

  /** `displayName` is optional; the server derives one from the email without it (003 §1). */
  register(email: string, displayName?: string): Promise<Session> {
    return request(this.fetchFn, '/v1/auth/register', {
      method: 'POST',
      body: displayName ? { email, displayName } : { email },
    });
  }

  login(email: string): Promise<Session> {
    return request(this.fetchFn, '/v1/auth/login', { method: 'POST', body: { email } });
  }

  me(): Promise<Me> {
    return this.get('/v1/me');
  }

  catalog(cursor: string | null): Promise<CatalogPage> {
    return this.get(cursor ? `/v1/catalog?cursor=${encodeURIComponent(cursor)}` : '/v1/catalog');
  }

  createParty(req: CreateRequest, idempotencyKey: string): Promise<Created> {
    return request(this.fetchFn, '/v1/parties', {
      method: 'POST',
      token: this.token(),
      body: req,
      headers: { 'Idempotency-Key': idempotencyKey },
    });
  }

  myParties(): Promise<MyParties> {
    return this.get('/v1/me/parties');
  }

  /** Unauthenticated (§4). */
  invitePreview(inviteToken: string): Promise<InvitePreview> {
    return request(this.fetchFn, `/v1/invites/${encodeURIComponent(inviteToken)}`);
  }

  join(partyId: string, req: JoinRequest): Promise<Joined> {
    return request(this.fetchFn, `/v1/parties/${partyId}/join`, {
      method: 'POST',
      token: this.token(),
      body: req,
    });
  }

  /** A fresh ticket for a current member; no invite (003 §5.3). */
  reconnect(partyId: string, req: ReconnectRequest): Promise<Joined> {
    return request(this.fetchFn, `/v1/parties/${partyId}/reconnect`, {
      method: 'POST',
      token: this.token(),
      body: req,
    });
  }

  /** Older chat, oldest first; served by realtime through the same origin (002 §5). */
  chatHistory(partyId: string, before: string | null): Promise<{ messages: ChatMessage[] }> {
    const q = before ? `?before=${encodeURIComponent(before)}&limit=50` : '?limit=50';
    return this.get(`/v1/parties/${partyId}/chat${q}`);
  }

  leave(partyId: string): Promise<void> {
    return request(this.fetchFn, `/v1/parties/${partyId}/participants/me`, {
      method: 'DELETE',
      token: this.token(),
    });
  }

  playback(contentId: string): Promise<Playback> {
    return this.get(`/v1/content/${encodeURIComponent(contentId)}/playback`);
  }

  private get<T>(path: string): Promise<T> {
    return request(this.fetchFn, path, { token: this.token() });
  }
}
