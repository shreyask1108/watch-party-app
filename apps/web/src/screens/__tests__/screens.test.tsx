import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/http';
import type { InvitePreview, MyParties } from '../../api/party';
import { takeTicket } from '../../party/handoff';
import { useAuth } from '../../store/auth';
import { useToast } from '../../store/toast';
import { admin, fakeApi, nonSubscriber, renderApp, resetStores, subscriber } from './helpers';

afterEach(cleanup);
beforeEach(() => {
  resetStores();
  window.localStorage.clear();
});

const where = () => screen.getByTestId('where').textContent;
/** A request that never settles: the screen stays as it is. */
const pending = <T,>() => new Promise<T>(() => {});

describe('admin redirect (005 §2)', () => {
  it.each(['/', '/create', '/party/42', '/wp/abc'])('%s → /admin for an ADMIN account', async (path) => {
    resetStores(admin);
    renderApp(path, fakeApi());
    await waitFor(() => expect(where()).toBe('/admin'));
    expect(screen.getByRole('heading', { name: 'Watch Party metrics' })).toBeTruthy();
  });

  it('a USER on /admin goes home', async () => {
    resetStores(subscriber);
    renderApp('/admin', fakeApi());
    await waitFor(() => expect(where()).toBe('/'));
  });

  it('signed out, a party route goes to login and comes back', async () => {
    renderApp('/party/42', fakeApi());
    await waitFor(() => expect(where()).toBe('/login?next=%2Fparty%2F42'));
  });

  it('loads /v1/me for a stored token; a rejected token signs out', async () => {
    useAuth.setState({ token: 'stale', me: null });
    renderApp('/', fakeApi({ me: vi.fn(() => Promise.reject(new ApiError(401, 'UNAUTHORIZED', 'x'))) }));
    await waitFor(() => expect(where()).toBe('/login?next=%2F'));
    expect(useAuth.getState().token).toBeNull();
  });
});

describe('Home (005 §5)', () => {
  const parties: MyParties = {
    open: [
      { partyId: '1', title: 'Friday night', status: 'PLAYING', content: { id: 'bbb', title: 'Big Buck Bunny', posterUrl: 'https://p' },
        participantCount: null, capacity: 20, inviteUrl: 'http://localhost:5173/wp/TOKEN1', createdAt: '2026-12-05T10:00:00Z' },
      { partyId: '2', title: null, status: 'LOBBY', content: null, participantCount: 0, capacity: 5,
        inviteUrl: 'http://localhost:5173/wp/TOKEN2', createdAt: '2026-12-05T09:00:00Z' },
    ],
    createdToday: 4,
    recent: (['HOST_ENDED', 'HOST_TIMEOUT', 'IDLE', 'ABANDONED'] as const).map((endReason, i) => ({
      partyId: `r${i}`, title: `Old ${i}`, endedAt: '2026-12-04T10:00:00Z', endReason, peakParticipants: 3,
      feedbackOpen: false, rated: false,
    })),
    feedbackDue: [],
  };

  it('null participantCount reads "— watching", 0 reads "0 watching"', async () => {
    resetStores(subscriber);
    renderApp('/', fakeApi({ myParties: vi.fn(() => Promise.resolve(parties)) }));
    expect(await screen.findByText('— watching · capacity 20')).toBeTruthy();
    expect(screen.getByText('0 watching · capacity 5')).toBeTruthy();
  });

  it('hero shows both FR-1 caps from the API', async () => {
    resetStores(subscriber);
    renderApp('/', fakeApi({ myParties: vi.fn(() => Promise.resolve(parties)) }));
    expect((await screen.findByLabelText('Hosting limits')).textContent).toBe('2 of 3 open · 4 of 10 today');
  });

  it('recently ended uses the EndReason wording', async () => {
    resetStores(subscriber);
    renderApp('/', fakeApi({ myParties: vi.fn(() => Promise.resolve(parties)) }));
    for (const text of ['You ended it', 'Host away too long', 'Idle after film', 'Nobody joined']) {
      expect(await screen.findByText(text)).toBeTruthy();
    }
  });

  it('Rejoin is a first join through the party\'s current link', async () => {
    resetStores(subscriber);
    renderApp('/', fakeApi({ myParties: vi.fn(() => Promise.resolve(parties)), invitePreview: vi.fn(() => pending<InvitePreview>()) }));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Rejoin' }))[0] as HTMLElement);
    await waitFor(() => expect(where()).toBe('/wp/TOKEN1?join=1'));
  });

  it('"Start a watch party" is clickable for a non-subscriber', async () => {
    resetStores(nonSubscriber);
    renderApp('/', fakeApi({ createParty: vi.fn(() => Promise.reject(new ApiError(403, 'SUBSCRIPTION_REQUIRED', 'x'))) }));
    const start = await screen.findByRole('button', { name: 'Start a watch party' });
    expect((start as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(start);
    await waitFor(() => expect(where()).toBe('/create'));
  });

  it('shows the toast left by an ended party', async () => {
    resetStores(subscriber);
    useToast.setState({ message: 'This party has ended · Host away too long' });
    renderApp('/', fakeApi());
    expect(await screen.findByText('This party has ended · Host away too long')).toBeTruthy();
  });
});

describe('Create and Upsell (005 §5.2, §7)', () => {
  it('a non-subscriber visit sends one create; the 403 renders Upsell', async () => {
    resetStores(nonSubscriber);
    const createParty = vi.fn(() => Promise.reject(new ApiError(403, 'SUBSCRIPTION_REQUIRED', 'Subscribe to host.')));
    renderApp('/create', fakeApi({ createParty }));
    expect(await screen.findByRole('heading', { name: 'Hosting needs a subscription. Joining never does.' })).toBeTruthy();
    expect(createParty).toHaveBeenCalledTimes(1);
    expect(createParty).toHaveBeenCalledWith({ contentId: null, capacity: 10, title: null }, expect.any(String));
    expect(screen.queryByRole('alert')).toBeNull(); // not an inline error
  });

  it('Upsell accepts a pasted invite link', async () => {
    resetStores(nonSubscriber);
    renderApp('/create', fakeApi({
      createParty: vi.fn(() => Promise.reject(new ApiError(403, 'SUBSCRIPTION_REQUIRED', 'x'))),
      invitePreview: vi.fn(() => pending<InvitePreview>()),
    }));
    fireEvent.change(await screen.findByPlaceholderText('Paste it here'), { target: { value: 'https://watch.test/wp/abcDEF1234567890xyz' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open invite' }));
    await waitFor(() => expect(where()).toBe('/wp/abcDEF1234567890xyz'));
  });

  it('a subscriber gets the form; submit creates, then joins through the invite', async () => {
    resetStores(subscriber);
    const createParty = vi.fn(() => Promise.resolve({ partyId: '77', inviteUrl: 'http://x/wp/TOK77', status: 'READY' as const }));
    renderApp('/create', fakeApi({ createParty, invitePreview: vi.fn(() => pending<InvitePreview>()) }));
    fireEvent.change(await screen.findByPlaceholderText('Friday night'), { target: { value: ' Movie night ' } });
    fireEvent.click(await screen.findByRole('button', { name: /Big Buck Bunny/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create party' }));
    await waitFor(() => expect(where()).toBe('/wp/TOK77?join=1'));
    expect(createParty).toHaveBeenCalledWith({ contentId: 'bbb', capacity: 10, title: 'Movie night' }, expect.any(String));
  });

  it('a subscriber refused anyway (stale flag) lands on Upsell', async () => {
    resetStores(subscriber);
    renderApp('/create', fakeApi({ createParty: vi.fn(() => Promise.reject(new ApiError(403, 'SUBSCRIPTION_REQUIRED', 'x'))) }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create party' }));
    expect(await screen.findByRole('heading', { name: 'Hosting needs a subscription. Joining never does.' })).toBeTruthy();
  });

  it('server limits show the server message', async () => {
    resetStores(subscriber);
    renderApp('/create', fakeApi({ createParty: vi.fn(() => Promise.reject(new ApiError(429, 'HOST_LIMIT', 'You can host up to 3 parties at once and 10 per day.'))) }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create party' }));
    expect(await screen.findByText('You can host up to 3 parties at once and 10 per day.')).toBeTruthy();
  });
});

describe('Invite (005 §6)', () => {
  const preview = { partyId: '9', title: 'Friday night', hostDisplayName: 'Asha', content: { title: 'Sintel', posterUrl: 'https://p' },
    participantCount: 3, capacity: 4, status: 'PLAYING' as const };

  it('signed out: preview, then Join goes to login carrying the invite', async () => {
    renderApp('/wp/TOK', fakeApi({ invitePreview: vi.fn(() => Promise.resolve(preview)) }));
    expect(await screen.findByText('Asha invited you to watch Sintel.')).toBeTruthy();
    expect(screen.getByText('No subscription needed to join.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(where()).toBe('/login?next=%2Fwp%2FTOK%3Fjoin%3D1'));
  });

  it('signed in: joins, hands the ticket to the room, keeps the token', async () => {
    resetStores(nonSubscriber);
    const join = vi.fn(() => Promise.resolve({ wsUrl: 'ws://x/ws', ticket: 'T1', title: 'Friday night', inviteUrl: 'http://x/wp/TOK' }));
    renderApp('/wp/TOK', fakeApi({ invitePreview: vi.fn(() => Promise.resolve(preview)), join }));
    fireEvent.click(await screen.findByRole('button', { name: 'Join' }));
    await waitFor(() => expect(where()).toBe('/party/9'));
    expect(join).toHaveBeenCalledWith('9', expect.objectContaining({ inviteToken: 'TOK', forceHandoff: false }));
    // Nothing about the invite is kept: the room reconnects by party id.
    expect(Object.keys(window.localStorage).filter((k) => /invite/i.test(k))).toEqual([]);
    // The room mounted and took the ticket rather than joining again.
    expect(takeTicket('9')).toBeNull();
    expect(join).toHaveBeenCalledTimes(1);
  });

  it('device conflict prompts, then retries with forceHandoff', async () => {
    resetStores(nonSubscriber);
    const join = vi.fn()
      .mockRejectedValueOnce(new ApiError(409, 'DEVICE_CONFLICT', 'x', { deviceLabel: 'Firefox on Windows' }))
      .mockResolvedValueOnce({ wsUrl: 'ws://x/ws', ticket: 'T2', title: null, inviteUrl: 'http://x/wp/TOK' });
    renderApp('/wp/TOK', fakeApi({ invitePreview: vi.fn(() => Promise.resolve(preview)), join }));
    fireEvent.click(await screen.findByRole('button', { name: 'Join' }));
    expect(await screen.findByText(/already in this party on Firefox on Windows/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Continue here' }));
    await waitFor(() => expect(where()).toBe('/party/9'));
    expect(join.mock.calls[1]?.[1]).toMatchObject({ forceHandoff: true });
  });

  it.each([
    ['PARTY_FULL', 409, 'This party is full (4 people). Ask the host if a seat frees up.'],
    ['INVALID_INVITE', 403, "This invite isn't valid anymore"],
    ['ADMIN_ACCOUNT', 403, "Admin accounts can't host or join parties"],
    ['REGION_RESTRICTED', 403, "This title isn't available in your region."],
  ])('join refused with %s shows its copy', async (code, status, copy) => {
    resetStores(nonSubscriber);
    const join = vi.fn(() => Promise.reject(new ApiError(status, code, "This title isn't available in your region.")));
    renderApp('/wp/TOK', fakeApi({ invitePreview: vi.fn(() => Promise.resolve(preview)), join }));
    fireEvent.click(await screen.findByRole('button', { name: 'Join' }));
    expect(await screen.findByText(copy)).toBeTruthy();
  });

  it('an unknown or revoked token says so', async () => {
    renderApp('/wp/NOPE', fakeApi({ invitePreview: vi.fn(() => Promise.reject(new ApiError(404, 'NOT_FOUND', 'Not found.'))) }));
    expect(await screen.findByText("This invite isn't valid anymore")).toBeTruthy();
  });
});

describe('Login (005 §4)', () => {
  it('a new email asks for a name, then registers with it and returns to the invite', async () => {
    const register = vi.fn(() => Promise.resolve({ token: 'jwt', userId: 'u_new', displayName: 'Priya' }));
    const api = fakeApi({
      login: vi.fn(() => Promise.reject(new ApiError(404, 'ACCOUNT_NOT_FOUND', 'x'))),
      register,
      me: vi.fn(() => Promise.resolve({ ...nonSubscriber, displayName: 'Priya' })),
      invitePreview: vi.fn(() => pending<InvitePreview>()),
    });
    renderApp('/login?next=%2Fwp%2FTOK%3Fjoin%3D1', api);
    expect(screen.getByText(/No subscription needed to join a party/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'priya@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.change(await screen.findByLabelText('Your name'), { target: { value: ' Priya ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account and continue' }));
    await waitFor(() => expect(where()).toBe('/wp/TOK?join=1'));
    expect(register).toHaveBeenCalledWith('priya@example.test', 'Priya');
  });

  it('invalid email is caught client-side; server errors are generic', async () => {
    const login = vi.fn(() => Promise.reject(new ApiError(500, 'INTERNAL', 'boom')));
    renderApp('/login', fakeApi({ login }));
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Enter a valid email address.')).toBeTruthy();
    expect(login).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'a@b.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Something went wrong, try again.')).toBeTruthy();
  });

  it('an admin lands on /admin', async () => {
    renderApp('/login', fakeApi({
      login: vi.fn(() => Promise.resolve({ token: 'jwt', userId: 'u_admin', displayName: 'Admin' })),
      me: vi.fn(() => Promise.resolve(admin)),
    }));
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'admin@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(where()).toBe('/admin'));
  });
});
