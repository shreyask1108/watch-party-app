import { randomUUID } from 'node:crypto';

/**
 * Setup through the public API (003 §2), never through the UI under test.
 * Every test makes its own fresh accounts, so tests share no state and the
 * host limits (3 active, 10 a day) never bite.
 */

export const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:5173';

export interface User {
  email: string;
  token: string;
  userId: string;
  displayName: string;
}

export interface Party {
  partyId: string;
  inviteToken: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  if (init.token) headers.set('authorization', `Bearer ${init.token}`);
  const res = await fetch(`${BASE_URL}${path}`, { ...init, headers });
  const text = await res.text();
  if (!res.ok) {
    let code: string | undefined;
    try {
      code = (JSON.parse(text) as { code?: string }).code;
    } catch {
      code = undefined;
    }
    throw new ApiError(res.status, code, `${init.method ?? 'GET'} ${path} → ${res.status} ${text}`);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

/**
 * A fresh account. Subscribers come from the mock `POST /v1/me/subscription`
 * (003 §9e); a subscriber is never put in the invite holdout (003 §5 step 4a),
 * so their join is never refused with `HOLDOUT`.
 */
export async function newUser(displayName: string, opts: { subscriber: boolean }): Promise<User> {
  const email = `e2e-${randomUUID()}@example.test`;
  const session = await call<Omit<User, 'email'>>('/v1/auth/register', {
    method: 'POST',
    body: JSON.stringify({ email, displayName }),
  });
  const user = { ...session, email };
  if (opts.subscriber) await call('/v1/me/subscription', { method: 'POST', token: user.token });
  return user;
}

export async function createParty(host: User, contentId: string, capacity = 10): Promise<Party> {
  const created = await call<{ partyId: string; inviteUrl: string }>('/v1/parties', {
    method: 'POST',
    token: host.token,
    headers: { 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ capacity, contentId, title: `E2E ${contentId}` }),
  });
  const inviteToken = new URL(created.inviteUrl).pathname.split('/').pop() ?? '';
  return { partyId: created.partyId, inviteToken };
}

/**
 * A fresh non-subscriber already seated in `party`, with the device id they
 * joined on: open their browser with that id and the room is a same-device
 * rejoin (003 §5). Fresh accounts fall in the invite holdout at the
 * configured rate (003 §5 step 4a), so a held-out account is set aside and
 * another made — the holdout is the experiment working, not a failure here.
 */
export async function nonSubscriberGuest(
  displayName: string,
  party: Party,
): Promise<{ user: User; deviceId: string }> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const user = await newUser(displayName, { subscriber: false });
    const deviceId = randomUUID().replaceAll('-', '');
    try {
      await call(`/v1/parties/${party.partyId}/join`, {
        method: 'POST',
        token: user.token,
        body: JSON.stringify({ inviteToken: party.inviteToken, deviceId, deviceLabel: 'E2E', forceHandoff: false }),
      });
      return { user, deviceId };
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'HOLDOUT')) throw e;
    }
  }
  throw new Error('every fresh account was held out');
}
