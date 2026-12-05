import type { Content, Participant, PartyState } from '@watch-party/protocol';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialRoom, type RoomState } from '../../store/room';
import { graceLeftMs, RoomView, type RoomActions } from '../room/RoomView';
import { ApiError } from '../../api/http';
import type { Api } from '../../app/api';
import { useAuth } from '../../store/auth';
import { fakeApi, nonSubscriber, renderWithRouter, resetStores, subscriber } from './helpers';

afterEach(cleanup);
beforeEach(() => resetStores());

const bbb: Content = { id: 'bbb', title: 'Big Buck Bunny', durationMs: 600_000, posterUrl: 'https://p/bbb.jpg' };
const state = (status: PartyState['status'], over: Partial<PartyState> = {}): PartyState => ({
  status, contentId: status === 'LOBBY' ? null : 'bbb', durationMs: 600_000, positionMs: 0, anchorAt: 0, seq: 4,
  hostUserId: 'u_asha', capacity: 8, hostAbsentSince: null, graceDeadline: null, positionAtHostDisconnect: null, ...over,
});
const asha: Participant = { userId: 'u_asha', displayName: 'Asha', isHost: true, muted: false, presence: 'CONNECTED', ready: true };
const kabir: Participant = { userId: 'u_kabir', displayName: 'Kabir', isHost: false, muted: false, presence: 'CONNECTED', ready: false };
const ravi: Participant = { userId: 'u_ravi', displayName: 'Ravi', isHost: false, muted: false, presence: 'BUFFERING', ready: false };

function room(isHost: boolean, s: PartyState, over: Partial<RoomState> = {}): RoomState {
  return {
    ...initialRoom,
    phase: 'live',
    connection: 'open',
    you: { userId: isHost ? 'u_asha' : 'u_kabir', isHost },
    state: s,
    participants: [asha, kabir, ravi],
    content: s.status === 'LOBBY' ? null : bbb,
    view: { status: s.status, buffering: false, driftMs: 42, offsetMs: -7, struggling: false },
    lastSeq: s.seq,
    ...over,
  };
}

function actions(): RoomActions {
  return {
    play: vi.fn(), pause: vi.fn(), seek: vi.fn(), selectContent: vi.fn(), endParty: vi.fn(), leave: vi.fn(),
    takeOver: vi.fn(), dismissNotice: vi.fn(), unmute: vi.fn(), retryPlayback: vi.fn(), selectAudio: vi.fn(),
    selectSubtitle: vi.fn(), sendChat: vi.fn(), retryChat: vi.fn(), loadMoreChat: vi.fn(), react: vi.fn(),
    mute: vi.fn(), kick: vi.fn(), jumpBack: vi.fn(), dismissJumpBack: vi.fn(),
  };
}

function show(
  r: RoomState,
  a = actions(),
  media = { positionMs: 30_000, durationMs: 600_000, autoplayMuted: false },
  api: Api = fakeApi(),
) {
  renderWithRouter(
    <RoomView
      room={r}
      partyTitle="Friday night"
      inviteUrl="http://x/wp/tok"
      media={media}
      tracks={{ audio: [], subtitles: [], audioId: -1, subtitleId: -1 }}
      player={<div data-testid="video" />}
      actions={a}
    />,
    api,
  );
  return a;
}

describe('role rendering (005 §8.2)', () => {
  it('the host gets transport controls and End party', () => {
    const a = show(room(true, state('PLAYING')));
    expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();
    expect(screen.getByRole('slider', { name: 'Seek' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Back 10 seconds' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'End party' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Leave party' })).toBeNull();
    expect(screen.getByText("You're hosting")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(a.pause).toHaveBeenCalled();
  });

  it('a participant gets no controls at all, a pill, and Leave party', () => {
    show(room(false, state('PLAYING')));
    expect(screen.queryByRole('group', { name: 'Playback controls' })).toBeNull();
    expect(screen.queryByRole('slider')).toBeNull();
    expect(screen.queryByRole('button', { name: /^(Play|Pause)/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'End party' })).toBeNull();
    expect(screen.getByText('Only Asha controls playback')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Leave party' })).toBeTruthy();
  });

  it('host-ness comes only from the snapshot you.isHost, not the hostUserId field', () => {
    // you.userId matches hostUserId but the server says not host: no controls.
    show(room(false, state('PLAYING'), { you: { userId: 'u_asha', isHost: false } }));
    expect(screen.queryByRole('slider')).toBeNull();
  });
});

describe('status transitions (005 §8.3–8.7)', () => {
  it('LOBBY: host picks from the catalog; participant waits', async () => {
    const a = show(room(true, state('LOBBY')));
    fireEvent.click(await screen.findByRole('button', { name: /Sintel/ }));
    expect(a.selectContent).toHaveBeenCalledWith('sintel');
    cleanup();
    show(room(false, state('LOBBY')));
    expect(screen.getByText('Waiting for Asha to choose something to watch')).toBeTruthy();
    expect(screen.queryByText('Choose what to watch')).toBeNull();
  });

  it('LOBBY shows presence, not readiness', () => {
    show(room(false, state('LOBBY')));
    const people = screen.getByRole('region', { name: 'People' });
    expect(within(people).getAllByText('Here')).toHaveLength(2);
    expect(within(people).getByText('Buffering…')).toBeTruthy();
    expect(within(people).queryByText('Ready')).toBeNull();
  });

  it('each person has a presence dot; buffering shows amber with words', () => {
    show(room(false, state('PLAYING'), { participants: [asha, kabir, { ...ravi }, { ...ravi, userId: 'u_mo', displayName: 'Mo', presence: 'RECONNECTING' }] }));
    const people = screen.getByRole('region', { name: 'People' });
    const dots = [...people.querySelectorAll('[data-presence]')].map((d) => d.getAttribute('data-presence'));
    expect(dots).toEqual(['CONNECTED', 'CONNECTED', 'BUFFERING', 'RECONNECTING']);
    expect(within(people).getByText('Buffering…')).toBeTruthy();
    expect(within(people).getByText('Reconnecting')).toBeTruthy();
  });

  it('join and leave toasts sit quietly at the bottom', () => {
    show(room(true, state('PLAYING'), { presenceToasts: [{ key: 1, text: 'Ravi joined' }, { key: 2, text: 'Kabir left' }] }));
    const toasts = screen.getByRole('list', { name: 'Arrivals and departures' });
    expect(toasts.getAttribute('aria-live')).toBe('polite');
    expect(within(toasts).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Ravi joined', 'Kabir left']);
  });

  it('READY: poster and title, "Play for everyone" with a hint, ready count from Participant.ready', () => {
    const a = show(room(true, state('READY')));
    expect(screen.getByRole('heading', { name: 'Big Buck Bunny' })).toBeTruthy();
    expect(screen.getByLabelText('Ready count').textContent).toBe('1 of 3 ready');
    const play = screen.getByRole('button', { name: 'Play for everyone' });
    expect((play as HTMLButtonElement).disabled).toBe(false);
    expect(play.getAttribute('title')).toBe('1 of 3 have buffered — starting now, the rest join already in sync');
    fireEvent.click(play);
    expect(a.play).toHaveBeenCalled();
  });

  it('PLAYING: sync pill shows own drift; overlay gone', () => {
    show(room(false, state('PLAYING')));
    expect(screen.getByText('In sync · 42 ms')).toBeTruthy();
    expect(screen.queryByText(/Waiting for/)).toBeNull();
  });

  it('CONTENT_ENDED: party stays open; host can pick again', () => {
    show(room(true, state('CONTENT_ENDED')));
    expect(screen.getByText(/That's the end — you can pick something else/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pick something else' }));
    expect(screen.getByText('Choose what to watch')).toBeTruthy();
    cleanup();
    show(room(false, state('CONTENT_ENDED')));
    expect(screen.getByText(/That's the end — Asha can pick something else/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pick something else' })).toBeNull();
  });

  it('a refused title shows its reason next to that title', async () => {
    show(room(true, state('LOBBY'), { contentError: { contentId: 'sintel', message: "That title isn't available in your region." } }));
    expect(await screen.findByText("That title isn't available in your region.")).toBeTruthy();
  });
});

describe('host grace (plan 008, 002 §7.3, AC-7)', () => {
  afterEach(() => vi.useRealTimers());

  it('participants see a countdown from graceDeadline, on the server clock, ticking locally', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    // Server is 7ms behind (offsetMs −7): 5:00 from server now, rounded up.
    const deadline = 1_700_000_000_000 - 7 + 300_000;
    show(room(false, state('PLAYING', { hostAbsentSince: 1_700_000_000_000, graceDeadline: deadline })));
    const banner = screen.getByRole('status', { name: 'Host away' });
    expect(banner.textContent).toContain('Asha lost connection');
    expect(banner.textContent).toContain('Playback continues');
    expect(banner.textContent).toContain('5:00');
    act(() => vi.advanceTimersByTime(61_000));
    expect(banner.textContent).toContain('3:59');
    // The participant still has no controls (no host connected anyway).
    expect(screen.queryByRole('group', { name: 'Playback controls' })).toBeNull();
  });

  it('graceLeftMs never goes negative', () => {
    expect(graceLeftMs(1000, 2000, 0)).toBe(0);
    expect(graceLeftMs(10_000, 2000, 500)).toBe(7500);
  });

  it('no banner without a deadline', () => {
    show(room(false, state('PLAYING')));
    expect(screen.queryByRole('status', { name: 'Host away' })).toBeNull();
  });

  it('the returning host gets "jump back to mm:ss", and can dismiss it', () => {
    const a = show(room(true, state('PLAYING', { positionAtHostDisconnect: 754_000 }), { jumpBackMs: 754_000 }));
    fireEvent.click(screen.getByRole('button', { name: 'Jump back to 12:34' }));
    expect(a.jumpBack).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(a.dismissJumpBack).toHaveBeenCalled();
  });

  it('the jump back is also offered after the title ended (SEEK leaves CONTENT_ENDED)', () => {
    show(room(true, state('CONTENT_ENDED'), { jumpBackMs: 5_000 }));
    expect(screen.getByRole('button', { name: 'Jump back to 0:05' })).toBeTruthy();
  });
});

describe('host seek (001 §11)', () => {
  it('sends SEEK on release, not during the drag', () => {
    const a = show(room(true, state('PAUSED')));
    const bar = screen.getByRole('slider', { name: 'Seek' });
    fireEvent.change(bar, { target: { value: '120000' } });
    fireEvent.change(bar, { target: { value: '240000' } });
    expect(a.seek).not.toHaveBeenCalled();
    fireEvent.pointerUp(bar);
    expect(a.seek).toHaveBeenCalledTimes(1);
    expect(a.seek).toHaveBeenCalledWith(240_000);
  });

  it('±10s skips from the current position', () => {
    const a = show(room(true, state('PAUSED')));
    fireEvent.click(screen.getByRole('button', { name: 'Forward 10 seconds' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back 10 seconds' }));
    expect(a.seek).toHaveBeenNthCalledWith(1, 40_000);
    expect(a.seek).toHaveBeenNthCalledWith(2, 20_000);
  });
});

describe('debug overlay and prompts', () => {
  it('shows drift, offset and seq when toggled', () => {
    show(room(false, state('PLAYING', { seq: 17 })));
    fireEvent.click(screen.getByRole('button', { name: 'Debug' }));
    const debug = screen.getByLabelText('Debug');
    expect(debug.textContent).toContain('42 ms');
    expect(debug.textContent).toContain('-7 ms');
    expect(debug.textContent).toContain('17');
  });

  it('device conflict prompts and continues here on confirm', () => {
    const a = show(room(false, state('PLAYING'), { phase: 'conflict', conflictLabel: 'Safari on iOS' }));
    expect(screen.getByRole('dialog').textContent).toContain("You're watching on Safari on iOS — continue here?");
    fireEvent.click(screen.getByRole('button', { name: 'Continue here' }));
    expect(a.takeOver).toHaveBeenCalled();
  });

  it('autoplay fell back to muted: offer unmute', () => {
    const a = show(room(false, state('PLAYING')), actions(), { positionMs: 0, durationMs: 1, autoplayMuted: true });
    fireEvent.click(screen.getByRole('button', { name: 'Tap to unmute' }));
    expect(a.unmute).toHaveBeenCalled();
  });
});

describe('chat (plan 006)', () => {
  const xss = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>';

  it('renders message text inert, never as HTML', () => {
    const { container } = renderWithRouterReturn(room(false, state('PLAYING'), {
      chat: { messages: [{ msgId: '1', clientMsgId: 'c', userId: 'u_asha', displayName: 'Asha', text: xss, serverTs: 1 }], pending: [] },
    }));
    expect(screen.getByText(xss)).toBeTruthy();
    expect(container.querySelector('.chat-list img, .chat-list script')).toBeNull();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('Enter sends; the draft clears', () => {
    const a = show(room(false, state('PLAYING')));
    const box = screen.getByLabelText('Message');
    fireEvent.change(box, { target: { value: 'hello there' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(a.sendChat).toHaveBeenCalledWith('hello there');
    expect((box as HTMLTextAreaElement).value).toBe('');
  });

  it('over 200 code points cannot be sent and shows the count', () => {
    const a = show(room(false, state('PLAYING')));
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: '😀'.repeat(201) } });
    expect(screen.getByText('201/200')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(screen.getByLabelText('Message'), { key: 'Enter' });
    expect(a.sendChat).not.toHaveBeenCalled();
  });

  it('a muted participant cannot type', () => {
    show(room(false, state('PLAYING'), { participants: [asha, { ...kabir, muted: true }] }));
    const box = screen.getByLabelText('Message') as HTMLTextAreaElement;
    expect(box.disabled).toBe(true);
    expect(box.placeholder).toBe("You're muted in this party");
  });

  it('pending and failed sends; retry', () => {
    const a = show(room(false, state('PLAYING'), {
      chat: { messages: [], pending: [
        { clientMsgId: 'p1', text: 'on its way', status: 'sending', error: null },
        { clientMsgId: 'p2', text: 'did not go', status: 'failed', error: 'Slow down — try again in a moment' },
      ] },
    }));
    expect(screen.getByText(/Sending…/)).toBeTruthy();
    expect(screen.getByText(/Slow down — try again in a moment/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(a.retryChat).toHaveBeenCalledWith('p2');
  });

  it('load earlier messages when there are more', () => {
    const a = show(room(false, state('PLAYING'), { chatHasMore: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Load earlier messages' }));
    expect(a.loadMoreChat).toHaveBeenCalled();
  });
});

describe('reactions and moderation (plan 006)', () => {
  it('the bar sends reaction ids; bursts float over the player', () => {
    const a = show(room(false, state('PLAYING'), { bursts: [{ key: 1, reaction: 'fire' }, { key: 2, reaction: 'heart' }] }));
    fireEvent.click(screen.getByRole('button', { name: 'Fire' }));
    expect(a.react).toHaveBeenCalledWith('fire');
    expect(document.querySelectorAll('.reaction-layer .float')).toHaveLength(2);
  });

  it('the host can mute, unmute and remove others, never themselves', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const a = show(room(true, state('PLAYING'), { participants: [asha, kabir, { ...ravi, muted: true }] }));
    expect(screen.queryByRole('button', { name: 'Mute Asha' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Mute Kabir' }));
    expect(a.mute).toHaveBeenCalledWith('u_kabir', true);
    fireEvent.click(screen.getByRole('button', { name: 'Unmute Ravi' }));
    expect(a.mute).toHaveBeenCalledWith('u_ravi', false);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Kabir' }));
    expect(confirm).toHaveBeenCalled();
    expect(a.kick).toHaveBeenCalledWith('u_kabir');
    expect(screen.getByText(/Muted · /)).toBeTruthy();
    confirm.mockRestore();
  });

  it('participants see no moderation controls', () => {
    show(room(false, state('PLAYING')));
    expect(screen.queryByRole('button', { name: /^(Mute|Unmute|Remove) / })).toBeNull();
  });
});

function renderWithRouterReturn(r: RoomState) {
  return renderWithRouter(
    <RoomView room={r} partyTitle="x" inviteUrl="http://x/wp/t" media={{ positionMs: 0, durationMs: 1, autoplayMuted: false }}
      tracks={{ audio: [], subtitles: [], audioId: -1, subtitleId: -1 }} player={<div />} actions={actions()} />,
    fakeApi(),
  );
}

describe('content ended: rating and subscribe CTA (plan 009, 005 §8.7)', () => {
  const ended = (isHost: boolean) => room(isHost, state('CONTENT_ENDED'), { partyId: '42' });
  const showEnded = (isHost: boolean, api: Api) => show(ended(isHost), actions(), undefined, api);

  it('everyone, host included, can rate 1–5 with an optional comment', async () => {
    resetStores(subscriber);
    const submitFeedback = vi.fn(() => Promise.resolve());
    showEnded(true, fakeApi({ submitFeedback }));
    const submit = screen.getByRole('button', { name: 'Submit' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true); // a rating is required; the comment isn't
    fireEvent.click(screen.getByRole('radio', { name: '4 stars' }));
    fireEvent.change(screen.getByLabelText('Comment (optional)'), { target: { value: '  Loved it  ' } });
    fireEvent.click(submit);
    expect(await screen.findByText('Thanks for rating.')).toBeTruthy();
    expect(submitFeedback).toHaveBeenCalledWith('42', { rating: 4, comment: 'Loved it' });
    expect(screen.queryByRole('button', { name: 'Submit' })).toBeNull();
    // The host's catalog picker entry point stays.
    expect(screen.getByRole('button', { name: 'Pick something else' })).toBeTruthy();
  });

  it('no comment is sent when none was written; the comment is capped at 1000', async () => {
    resetStores(nonSubscriber);
    const submitFeedback = vi.fn(() => Promise.resolve());
    showEnded(false, fakeApi({ submitFeedback }));
    expect((screen.getByLabelText('Comment (optional)') as HTMLTextAreaElement).maxLength).toBe(1000);
    fireEvent.click(screen.getByRole('radio', { name: '1 star' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(submitFeedback).toHaveBeenCalledWith('42', { rating: 1 }));
  });

  it('Skip hides the rating without sending anything', () => {
    resetStores(subscriber);
    const submitFeedback = vi.fn(() => Promise.resolve());
    showEnded(false, fakeApi({ submitFeedback }));
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    expect(screen.queryByRole('radiogroup', { name: 'Rating' })).toBeNull();
    expect(submitFeedback).not.toHaveBeenCalled();
  });

  it.each([
    ['FEEDBACK_CLOSED', 409, 'Rating for this party has closed'],
    ['NOT_PARTICIPANT', 403, 'Only people in this party can rate it'],
  ])('%s shows inline under the form', async (code, status, copy) => {
    resetStores(subscriber);
    showEnded(false, fakeApi({ submitFeedback: vi.fn(() => Promise.reject(new ApiError(status, code, 'x'))) }));
    fireEvent.click(screen.getByRole('radio', { name: '5 stars' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect((await screen.findByRole('alert')).textContent).toBe(copy);
    expect(screen.getByRole('button', { name: 'Submit' })).toBeTruthy(); // the form stays
  });

  it('subscribers see no subscribe CTA and report nothing', () => {
    resetStores(subscriber);
    const reportCta = vi.fn(() => Promise.resolve());
    showEnded(false, fakeApi({ reportCta }));
    expect(screen.queryByText(/Subscribe to host your own parties/)).toBeNull();
    expect(reportCta).not.toHaveBeenCalled();
  });

  it('non-subscribers: cta_shown once on render, cta_clicked on click, then "You\'re subscribed"', async () => {
    resetStores(nonSubscriber);
    const reportCta = vi.fn(() => Promise.resolve());
    const subscribe = vi.fn(() => Promise.resolve({ isSubscriber: true }));
    show(ended(false), actions(), undefined, fakeApi({ reportCta, subscribe }));
    expect(screen.getByText('Liked watching together? Subscribe to host your own parties.')).toBeTruthy();
    expect(reportCta).toHaveBeenCalledTimes(1);
    expect(reportCta).toHaveBeenCalledWith({ surface: 'CONTENT_END', action: 'SHOWN', partyId: '42' });
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
    expect(await screen.findByText("You're subscribed")).toBeTruthy();
    expect(reportCta).toHaveBeenCalledTimes(2);
    expect(reportCta).toHaveBeenLastCalledWith({ surface: 'CONTENT_END', action: 'CLICKED', partyId: '42' });
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(useAuth.getState().me?.isSubscriber).toBe(true);
  });

  it('a failed CTA report never gets in the way', async () => {
    resetStores(nonSubscriber);
    const reportCta = vi.fn(() => Promise.reject(new Error('offline')));
    showEnded(false, fakeApi({ reportCta, subscribe: vi.fn(() => Promise.reject(new Error('down'))) }));
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));
    expect(await screen.findByText("Couldn't start your subscription. Please try again.")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Subscribe' })).toBeTruthy();
  });
});
