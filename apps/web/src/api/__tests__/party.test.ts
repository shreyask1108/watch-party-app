import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../http';
import { holdoutOf, PartyApi } from '../party';

function client(status = 204, body = '') {
  const fetchFn = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(() => Promise.resolve(new Response(body || null, { status })));
  return { api: new PartyApi(fetchFn as unknown as typeof fetch, () => 'jwt'), fetchFn };
}

const sent = (fetchFn: ReturnType<typeof client>['fetchFn'], i = 0) => {
  const [url, init] = fetchFn.mock.calls[i] ?? [];
  return { url, method: init?.method, body: init?.body ? JSON.parse(init.body as string) as unknown : undefined };
};

describe('PartyApi, plan 009 endpoints (003 §7, §9e, §9f)', () => {
  it('feedback posts rating and optional comment', async () => {
    const { api, fetchFn } = client();
    await api.submitFeedback('42', { rating: 5, comment: 'great' });
    expect(sent(fetchFn)).toEqual({ url: '/v1/parties/42/feedback', method: 'POST', body: { rating: 5, comment: 'great' } });
  });

  it('CTA events post surface, action and partyId', async () => {
    const { api, fetchFn } = client();
    await api.reportCta({ surface: 'CONTENT_END', action: 'SHOWN', partyId: '42' });
    expect(sent(fetchFn)).toEqual({ url: '/v1/events/cta', method: 'POST', body: { surface: 'CONTENT_END', action: 'SHOWN', partyId: '42' } });
  });

  it('mock subscription', async () => {
    const { api, fetchFn } = client(200, '{"isSubscriber":true}');
    await expect(api.subscribe()).resolves.toEqual({ isSubscriber: true });
    expect(sent(fetchFn)).toMatchObject({ url: '/v1/me/subscription', method: 'POST' });
  });
});

describe('holdoutOf (003 §5 step 4a)', () => {
  it('reads content and contentUrl from a HOLDOUT refusal', () => {
    const e = new ApiError(403, 'HOLDOUT', 'x', {
      content: { id: 'bbb', title: 'Big Buck Bunny', posterUrl: 'https://p' }, contentUrl: 'https://w/content/bbb',
    });
    expect(holdoutOf(e)).toEqual({ content: { id: 'bbb', title: 'Big Buck Bunny', posterUrl: 'https://p' }, contentUrl: 'https://w/content/bbb' });
  });

  it('both null when no title is selected; null for anything else', () => {
    expect(holdoutOf(new ApiError(403, 'HOLDOUT', 'x', { content: null, contentUrl: null }))).toEqual({ content: null, contentUrl: null });
    expect(holdoutOf(new ApiError(403, 'INVALID_INVITE', 'x'))).toBeNull();
    expect(holdoutOf(new Error('x'))).toBeNull();
  });
});
