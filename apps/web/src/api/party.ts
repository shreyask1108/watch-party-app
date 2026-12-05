import type { ChatMessage, Content, PartyStatus } from '@watch-party/protocol';
import { ApiError, request, type Fetch } from './http';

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
  /** Within the 1h feedback window (003 §7). */
  feedbackOpen: boolean;
  /** The caller has rated it. */
  rated: boolean;
}

/** A party the caller took part in, ended within the hour, not yet rated (003 §9a). */
export interface FeedbackDue {
  partyId: string;
  title: string | null;
  content: { id: string; title: string; posterUrl: string } | null;
  endedAt: string;
  feedbackClosesAt: string;
}

export interface MyParties {
  open: OpenParty[];
  /** Parties created today (Asia/Kolkata), for the daily-cap count (003 §9a). */
  createdToday: number;
  recent: EndedParty[];
  /** Drives Home's rating card, for participants as well as hosts (005 §5.1). */
  feedbackDue: FeedbackDue[];
}

/** 003 §7: rating 1..5, optional comment ≤ 1000 characters. */
export interface FeedbackRequest {
  rating: number;
  comment?: string;
}

export const MAX_COMMENT = 1000;

export type CtaSurface = 'CONTENT_END' | 'CREATE_BLOCKED';
export type CtaAction = 'SHOWN' | 'CLICKED';

/** 003 §9f. `partyId` only where there is one (CONTENT_END). */
export interface CtaEvent {
  surface: CtaSurface;
  action: CtaAction;
  partyId?: string;
}

/**
 * `403 HOLDOUT` on join (003 §5 step 4a): the plain content link instead of
 * the party. Both null when the party has no title yet.
 */
export interface Holdout {
  content: { id: string; title: string; posterUrl: string } | null;
  contentUrl: string | null;
}

/** The holdout body of a join refusal, or null if it isn't one. */
export function holdoutOf(e: unknown): Holdout | null {
  if (!(e instanceof ApiError) || e.code !== 'HOLDOUT') return null;
  const c = e.body.content;
  const url = e.body.contentUrl;
  const content =
    c !== null && typeof c === 'object' && 'id' in c && 'title' in c &&
    typeof c.id === 'string' && typeof c.title === 'string'
      ? { id: c.id, title: c.title, posterUrl: 'posterUrl' in c && typeof c.posterUrl === 'string' ? c.posterUrl : '' }
      : null;
  return { content, contentUrl: typeof url === 'string' ? url : null };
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

  /** Upsert: a resubmission replaces the earlier rating (003 §7). */
  submitFeedback(partyId: string, req: FeedbackRequest): Promise<void> {
    return request(this.fetchFn, `/v1/parties/${partyId}/feedback`, {
      method: 'POST',
      token: this.token(),
      body: req,
    });
  }

  /** Client-reported CTA impression or click (003 §9f). */
  reportCta(event: CtaEvent): Promise<void> {
    return request(this.fetchFn, '/v1/events/cta', { method: 'POST', token: this.token(), body: event });
  }

  /** Mock adapter only: stands in for the external subscription flow (003 §9e). */
  subscribe(): Promise<{ isSubscriber: boolean }> {
    return request(this.fetchFn, '/v1/me/subscription', { method: 'POST', token: this.token() });
  }

  playback(contentId: string): Promise<Playback> {
    return this.get(`/v1/content/${encodeURIComponent(contentId)}/playback`);
  }

  private get<T>(path: string): Promise<T> {
    return request(this.fetchFn, path, { token: this.token() });
  }
}
