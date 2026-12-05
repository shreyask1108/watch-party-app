import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/http';
import type { FeedbackDue, InvitePreview, MyParties } from '../../api/party';
import { useAuth } from '../../store/auth';
import { emptyParties, fakeApi, nonSubscriber, renderApp, resetStores, subscriber } from './helpers';

afterEach(cleanup);
beforeEach(() => {
  resetStores();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

const where = () => screen.getByTestId('where').textContent;

describe('Home rating card (plan 009, 005 §5.1)', () => {
  const due = (partyId: string, title: string | null, contentTitle: string | null = null): FeedbackDue => ({
    partyId, title, endedAt: '2026-12-05T10:00:00Z', feedbackClosesAt: '2026-12-05T11:00:00Z',
    content: contentTitle ? { id: 'bbb', title: contentTitle, posterUrl: 'https://p' } : null,
  });
  const parties: MyParties = { ...emptyParties, feedbackDue: [due('7', 'Friday night'), due('8', null, 'Sintel')] };

  it('one card per feedbackDue entry, titled by party, else by content', async () => {
    resetStores(nonSubscriber);
    renderApp('/', fakeApi({ myParties: vi.fn(() => Promise.resolve(parties)) }));
    expect(await screen.findByRole('heading', { name: 'How was Friday night?' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'How was Sintel?' })).toBeTruthy();
  });

  it('submit posts the rating and removes that card', async () => {
    resetStores(nonSubscriber);
    const submitFeedback = vi.fn(() => Promise.resolve());
    renderApp('/', fakeApi({ myParties: vi.fn(() => Promise.resolve(parties)), submitFeedback }));
    const card = within(await screen.findByRole('form', { name: 'How was Friday night?' }));
    fireEvent.click(card.getByRole('radio', { name: '3 stars' }));
    fireEvent.change(card.getByLabelText('Comment (optional)'), { target: { value: 'lagged a bit' } });
    fireEvent.click(card.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'How was Friday night?' })).toBeNull());
    expect(submitFeedback).toHaveBeenCalledWith('7', { rating: 3, comment: 'lagged a bit' });
    expect(screen.getByRole('heading', { name: 'How was Sintel?' })).toBeTruthy();
  });

  it('a closed window shows inline and keeps the card', async () => {
    resetStores(nonSubscriber);
    renderApp('/', fakeApi({
      myParties: vi.fn(() => Promise.resolve(parties)),
      submitFeedback: vi.fn(() => Promise.reject(new ApiError(409, 'FEEDBACK_CLOSED', 'x'))),
    }));
    const card = within(await screen.findByRole('form', { name: 'How was Friday night?' }));
    fireEvent.click(card.getByRole('radio', { name: '2 stars' }));
    fireEvent.click(card.getByRole('button', { name: 'Submit' }));
    expect(await card.findByText('Rating for this party has closed')).toBeTruthy();
  });

  it('dismiss hides it for this session only, without rating', async () => {
    resetStores(nonSubscriber);
    const submitFeedback = vi.fn(() => Promise.resolve());
    const api = fakeApi({ myParties: vi.fn(() => Promise.resolve(parties)), submitFeedback });
    renderApp('/', api);
    const card = within(await screen.findByRole('form', { name: 'How was Friday night?' }));
    fireEvent.click(card.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('heading', { name: 'How was Friday night?' })).toBeNull();
    expect(submitFeedback).not.toHaveBeenCalled();

    // A refresh in the same session: still hidden, though the server lists it.
    cleanup();
    renderApp('/', api);
    expect(await screen.findByRole('heading', { name: 'How was Sintel?' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'How was Friday night?' })).toBeNull();

    // A new session (another tab, device, or after closing): asked again.
    cleanup();
    window.sessionStorage.clear();
    renderApp('/', api);
    expect(await screen.findByRole('heading', { name: 'How was Friday night?' })).toBeTruthy();
  });
});

describe('holdout on join (plan 009, 005 §6)', () => {
  const preview: InvitePreview = { partyId: '9', title: 'Friday night', hostDisplayName: 'Asha',
    content: { title: 'Sintel', posterUrl: 'https://p/s.jpg' }, participantCount: 3, capacity: 4, status: 'PLAYING' };

  it('403 HOLDOUT shows the title and a link to it, not an error or the party', async () => {
    resetStores(nonSubscriber);
    const contentUrl = `${window.location.origin}/content/sintel`;
    const join = vi.fn(() => Promise.reject(new ApiError(403, 'HOLDOUT', 'x', {
      content: { id: 'sintel', title: 'Sintel', posterUrl: 'https://p/s.jpg' }, contentUrl,
    })));
    renderApp('/wp/TOK', fakeApi({ invitePreview: vi.fn(() => Promise.resolve(preview)), join }));
    fireEvent.click(await screen.findByRole('button', { name: 'Join' }));
    expect(await screen.findByRole('heading', { name: 'Sintel is available to watch' })).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Watch Sintel' });
    expect(link.getAttribute('href')).toBe('/content/sintel');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/holdout|experiment/i)).toBeNull();
    expect(screen.queryByText('Asha invited you to watch Sintel.')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Join' })).toBeNull();

    // The title page shows the title at once, then its duration from the catalog.
    fireEvent.click(link);
    await waitFor(() => expect(where()).toBe('/content/sintel'));
    expect(screen.getByRole('heading', { name: 'Sintel' })).toBeTruthy();
    expect(screen.getByText('Watch it in the JioHotstar app.')).toBeTruthy();
    expect(await screen.findByText('14:47')).toBeTruthy();
  });

  it('an absolute link elsewhere stays a plain link', async () => {
    resetStores(nonSubscriber);
    const join = vi.fn(() => Promise.reject(new ApiError(403, 'HOLDOUT', 'x', {
      content: { id: 'sintel', title: 'Sintel', posterUrl: 'https://p/s.jpg' }, contentUrl: 'https://watch.example/content/sintel',
    })));
    renderApp('/wp/TOK', fakeApi({ invitePreview: vi.fn(() => Promise.resolve(preview)), join }));
    fireEvent.click(await screen.findByRole('button', { name: 'Join' }));
    expect((await screen.findByRole('link', { name: 'Watch Sintel' })).getAttribute('href'))
      .toBe('https://watch.example/content/sintel');
  });

  it('no title selected yet: "Browse titles"', async () => {
    resetStores(nonSubscriber);
    const join = vi.fn(() => Promise.reject(new ApiError(403, 'HOLDOUT', 'x', { content: null, contentUrl: null })));
    renderApp('/wp/TOK', fakeApi({ invitePreview: vi.fn(() => Promise.resolve({ ...preview, content: null })), join }));
    fireEvent.click(await screen.findByRole('button', { name: 'Join' }));
    expect(await screen.findByRole('link', { name: 'Browse titles' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('also on the automatic join back from login', async () => {
    resetStores(nonSubscriber);
    const join = vi.fn(() => Promise.reject(new ApiError(403, 'HOLDOUT', 'x', { content: null, contentUrl: null })));
    renderApp('/wp/TOK?join=1', fakeApi({ invitePreview: vi.fn(() => Promise.resolve(preview)), join }));
    expect(await screen.findByRole('link', { name: 'Browse titles' })).toBeTruthy();
  });
});

describe('title page (plan 009, 005 §8d)', () => {
  it('pages through the catalog to find the title; no party UI', async () => {
    resetStores(nonSubscriber);
    const catalog = vi.fn((cursor: string | null) => Promise.resolve(cursor === null
      ? { items: [{ id: 'bbb', title: 'Big Buck Bunny', durationMs: 634_584, posterUrl: 'https://p/bbb.jpg' }], nextCursor: '20' }
      : { items: [{ id: 'tears', title: 'Tears of Steel', durationMs: 734_000, posterUrl: 'https://p/tos.jpg' }], nextCursor: null }));
    renderApp('/content/tears', fakeApi({ catalog }));
    expect(await screen.findByRole('heading', { name: 'Tears of Steel' })).toBeTruthy();
    expect(screen.getByText('12:14')).toBeTruthy();
    expect(screen.getByText('Watch it in the JioHotstar app.')).toBeTruthy();
    expect(catalog).toHaveBeenCalledWith('20');
    expect(screen.queryByRole('button', { name: /party|Join/i })).toBeNull();
  });

  it('an unknown title says so', async () => {
    resetStores(nonSubscriber);
    renderApp('/content/nope', fakeApi());
    expect(await screen.findByText("This title isn't available.")).toBeTruthy();
  });
});

describe('Upsell subscribe CTA (plan 009, 005 §7)', () => {
  const blocked = () => vi.fn(() => Promise.reject(new ApiError(403, 'SUBSCRIPTION_REQUIRED', 'x')));

  it('reports cta_shown once on render and cta_clicked on click; subscribing offers to start the party', async () => {
    resetStores(nonSubscriber);
    const reportCta = vi.fn(() => Promise.resolve());
    const subscribe = vi.fn(() => Promise.resolve({ isSubscriber: true }));
    renderApp('/create', fakeApi({ createParty: blocked(), reportCta, subscribe }));
    await screen.findByRole('heading', { name: 'Hosting needs a subscription. Joining never does.' });
    expect(reportCta).toHaveBeenCalledTimes(1);
    expect(reportCta).toHaveBeenCalledWith({ surface: 'CREATE_BLOCKED', action: 'SHOWN' });

    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
    expect(await screen.findByText("You're subscribed. Ready to host?")).toBeTruthy();
    expect(reportCta).toHaveBeenCalledTimes(2);
    expect(reportCta).toHaveBeenLastCalledWith({ surface: 'CREATE_BLOCKED', action: 'CLICKED' });
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(useAuth.getState().me?.isSubscriber).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Start a watch party' }));
    expect(await screen.findByRole('button', { name: 'Create party' })).toBeTruthy();
  });

  it('a failed subscription says so and can be retried', async () => {
    resetStores(nonSubscriber);
    renderApp('/create', fakeApi({ createParty: blocked(), subscribe: vi.fn(() => Promise.reject(new Error('down'))) }));
    fireEvent.click(await screen.findByRole('button', { name: 'Subscribe' }));
    expect(await screen.findByText("Couldn't start your subscription. Please try again.")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Subscribe' })).toBeTruthy();
  });

  it('a subscriber never sees it', async () => {
    resetStores(subscriber);
    const reportCta = vi.fn(() => Promise.resolve());
    renderApp('/create', fakeApi({ reportCta }));
    await screen.findByRole('button', { name: 'Create party' });
    expect(reportCta).not.toHaveBeenCalled();
  });
});
