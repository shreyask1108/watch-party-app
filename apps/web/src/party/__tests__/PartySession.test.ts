import type { ChatMessage, Content, Participant, PartyState, ServerMessage } from '@watch-party/protocol';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/http';
import type { Joined, ReconnectRequest } from '../../api/party';
import type { SocketLike } from '../../realtime/WsClient';
import { initialRoom, type RoomState } from '../../store/room';
import { FakeClock, flushMicrotasks } from '../../sync/clock';
import { FakePlayer } from '../../sync/__tests__/FakePlayer';
import { applyPresence, HEARTBEAT_INTERVAL_MS, PartySession, PRESENCE_TOAST_MS } from '../PartySession';

class FakeSocket implements SocketLike {
  sent: Record<string, unknown>[] = [];
  closed = false;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.closed = true;
  }
  receive(msg: ServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

const state = (over: Partial<PartyState> = {}): PartyState => ({
  status: 'LOBBY', contentId: null, durationMs: 0, positionMs: 0, anchorAt: 0, seq: 1,
  hostUserId: 'u_asha', capacity: 10, hostAbsentSince: null, graceDeadline: null,
  positionAtHostDisconnect: null, ...over,
});

const person = (userId: string, over: Partial<Participant> = {}): Participant => ({
  userId, displayName: userId, isHost: userId === 'u_asha', muted: false, presence: 'CONNECTED', ready: false, ...over,
});

const bbb: Content = { id: 'bbb', title: 'Big Buck Bunny', durationMs: 600_000, posterUrl: 'https://p/bbb.jpg' };

type JoinImpl = (req: ReconnectRequest) => Promise<Joined>;

const joined = (ticket: string): Joined => ({ wsUrl: 'ws://rt/ws', ticket, title: 'Friday night', inviteUrl: 'http://web/wp/CURRENT' });

function setup(opts: { join?: JoinImpl; initialTicket?: boolean; history?: ChatMessage[] } = {}) {
  const clock = new FakeClock();
  const player = new FakePlayer(clock);
  const sockets: FakeSocket[] = [];
  const joins: ReconnectRequest[] = [];
  const historyCalls: (string | null)[] = [];
  let ids = 0;
  let room: RoomState = { ...initialRoom };
  const session = new PartySession({
    api: {
      reconnect: async (_pid, req) => {
        joins.push(req);
        if (opts.join) return opts.join(req);
        return joined(`t${joins.length}`);
      },
      playback: async (id) => ({ playbackUrl: `https://cdn/${id}.m3u8` }),
      chatHistory: async (_pid, before) => {
        historyCalls.push(before);
        return { messages: opts.history ?? [] };
      },
    },
    newId: () => `cm${++ids}`,
    partyId: '42',
    deviceId: 'dev1',
    deviceLabel: 'Chrome on Mac',
    initialTicket: opts.initialTicket ? { ...joined('handed'), inviteUrl: 'http://web/wp/FIRST' } : null,
    player,
    clock,
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    random: () => 0,
    store: { get: () => room, set: (p) => (room = { ...room, ...p }) },
  });
  const open = async () => {
    session.start();
    await flushMicrotasks();
    const s = sockets[sockets.length - 1] as FakeSocket;
    s.onopen?.({});
    return s;
  };
  return { clock, player, sockets, joins, session, open, room: () => room, historyCalls };
}

const snapshot = (isHost: boolean, over: Partial<PartyState> = {}, content: Content | null = null): ServerMessage => ({
  type: 'SNAPSHOT',
  state: state(over),
  participants: [person('u_asha'), person('u_kabir')],
  chat: [],
  serverTime: 1_700_000_000_000,
  you: { userId: isHost ? 'u_asha' : 'u_kabir', isHost },
  content,
});

describe('PartySession', () => {
  it('first connection uses the invite page\'s ticket; later ones reconnect by party id, no invite', async () => {
    const h = setup({ initialTicket: true });
    const s = await h.open();
    expect(s.url).toBe('ws://rt/ws?ticket=handed');
    expect(h.joins).toHaveLength(0);
    expect(h.room().inviteUrl).toBe('http://web/wp/FIRST');
    s.onclose?.({ code: 1006 });
    await h.clock.advance(1000);
    expect(h.joins).toEqual([{ deviceId: 'dev1', deviceLabel: 'Chrome on Mac', forceHandoff: false }]);
    expect(h.sockets[1]?.url).toBe('ws://rt/ws?ticket=t1');
    // Header data follows the latest response: the link may have been rotated.
    expect(h.room().partyTitle).toBe('Friday night');
    expect(h.room().inviteUrl).toBe('http://web/wp/CURRENT');
  });

  it('SNAPSHOT makes the room live and caps a participant at 720p', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(false, {}, null));
    const r = h.room();
    expect(r.phase).toBe('live');
    expect(r.you).toEqual({ userId: 'u_kabir', isHost: false });
    expect(r.participants.map((p) => p.userId)).toEqual(['u_asha', 'u_kabir']);
    expect(r.lastSeq).toBe(1);
    expect(r.view).not.toBeNull();
    expect(h.player.maxHeight).toBe(720);
    // Clock sync pings over the socket.
    expect(s.sent.some((m) => m.type === 'PING')).toBe(true);
  });

  it('the host has no rendition cap', async () => {
    const h = setup();
    (await h.open()).receive(snapshot(true));
    expect(h.player.maxHeight).toBeNull();
  });

  it('STATE updates state and content; an older seq never steps back', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(false));
    s.receive({ type: 'STATE', state: state({ status: 'READY', contentId: 'bbb', durationMs: 600_000, seq: 3 }), content: bbb });
    expect(h.room().state?.seq).toBe(3);
    expect(h.room().content).toEqual(bbb);
    s.receive({ type: 'STATE', state: state({ seq: 2 }), content: null });
    expect(h.room().state?.seq).toBe(3);
    expect(h.room().content).toEqual(bbb);
  });

  it('host commands go out as CMD with a clientSeq; a rejection by ref is accepted', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(true, { status: 'PAUSED', contentId: 'bbb', durationMs: 600_000 }, bbb));
    h.session.hostPlay();
    const cmd = s.sent.find((m) => m.type === 'CMD');
    expect(cmd).toMatchObject({ type: 'CMD', action: 'PLAY' });
    s.receive({ type: 'ERROR', code: 'RATE_LIMITED', message: 'Too many commands.', ref: String(cmd?.clientSeq) });
    expect(h.room().notice).toBeNull(); // swallowed (005 §9)
  });

  it('a refused title shows its message next to that title', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(true));
    h.session.selectContent('dark-truths');
    expect(s.sent.at(-1)).toEqual({ type: 'SELECT_CONTENT', contentId: 'dark-truths' });
    s.receive({ type: 'ERROR', code: 'INVALID_COMMAND', message: "That title isn't available in your region." });
    expect(h.room().contentError).toEqual({ contentId: 'dark-truths', message: "That title isn't available in your region." });
    expect(h.room().notice).toBeNull();
  });

  it('other errors become a notice', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(true));
    s.receive({ type: 'ERROR', code: 'UNAVAILABLE', message: 'x' });
    expect(h.room().notice).toBe('Having trouble reaching the party — retrying');
  });

  it('PARTY_ENDED ends the session with its reason, after the ENDED STATE', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(false));
    s.receive({ type: 'STATE', state: state({ status: 'ENDED', seq: 2 }), content: null });
    expect(h.room().phase).toBe('live');
    s.receive({ type: 'PARTY_ENDED', reason: 'HOST_TIMEOUT' });
    expect(h.room().phase).toBe('ended');
    expect(h.room().endReason).toBe('HOST_TIMEOUT');
    expect(s.closed).toBe(true);
  });

  it('FORCE_DISCONNECT stops reconnecting and says why', async () => {
    for (const [reason, phase] of [['HANDOFF', 'handoff'], ['KICKED', 'kicked'], ['LEFT', 'left']] as const) {
      const h = setup();
      const s = await h.open();
      s.receive(snapshot(false));
      s.receive({ type: 'FORCE_DISCONNECT', reason });
      expect(h.room().phase).toBe(phase);
      s.onclose?.({ code: 1000 });
      await h.clock.advance(60_000);
      expect(h.sockets).toHaveLength(1);
    }
  });

  it('HOST_ABSENT / HOST_RETURNED keep the grace deadline in state (002 §7.3)', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(false, { status: 'PLAYING', contentId: 'bbb', durationMs: 600_000 }, bbb));
    // Even if the STATE that carried it was missed, HOST_ABSENT is enough to count down.
    s.receive({ type: 'HOST_ABSENT', graceDeadline: 1_700_000_300_000, positionAtHostDisconnect: 42_000 });
    expect(h.room().state?.graceDeadline).toBe(1_700_000_300_000);
    expect(h.room().state?.positionAtHostDisconnect).toBe(42_000);
    // Playback isn't touched: still PLAYING.
    expect(h.room().state?.status).toBe('PLAYING');
    s.receive({ type: 'HOST_RETURNED' });
    expect(h.room().state?.graceDeadline).toBeNull();
    expect(h.room().state?.hostAbsentSince).toBeNull();
  });

  it('a returning host is offered a jump back; any host command or a jump answers it', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(true, { status: 'PLAYING', contentId: 'bbb', durationMs: 600_000, positionAtHostDisconnect: 95_000 }, bbb));
    expect(h.room().jumpBackMs).toBe(95_000);
    h.session.jumpBack();
    expect(s.sent.find((m) => m.type === 'CMD')).toMatchObject({ action: 'SEEK', positionMs: 95_000 });
    expect(h.room().jumpBackMs).toBeNull();

    // Another return: a plain PAUSE also dismisses the offer.
    s.receive(snapshot(true, { status: 'PLAYING', contentId: 'bbb', durationMs: 600_000, positionAtHostDisconnect: 10_000, seq: 9 }, bbb));
    expect(h.room().jumpBackMs).toBe(10_000);
    h.session.hostPause();
    expect(h.room().jumpBackMs).toBeNull();
  });

  it('participants and a host with nothing retained get no jump-back offer', async () => {
    const p = setup();
    (await p.open()).receive(snapshot(false, { positionAtHostDisconnect: 95_000 }));
    expect(p.room().jumpBackMs).toBeNull();
    const fresh = setup();
    (await fresh.open()).receive(snapshot(true));
    expect(fresh.room().jumpBackMs).toBeNull();
  });

  it('DEVICE_CONFLICT asks first; taking over re-joins with forceHandoff', async () => {
    let conflict = true;
    const h = setup({
      join: async () => {
        if (conflict) throw new ApiError(409, 'DEVICE_CONFLICT', 'Elsewhere', { deviceLabel: 'Safari on iOS' });
        return joined('ok');
      },
    });
    h.session.start();
    await flushMicrotasks();
    expect(h.room().phase).toBe('conflict');
    expect(h.room().conflictLabel).toBe('Safari on iOS');
    conflict = false;
    h.session.takeOver();
    await flushMicrotasks();
    expect(h.joins.at(-1)?.forceHandoff).toBe(true);
    expect(h.sockets).toHaveLength(1);
  });

  it('a reconnect that finds the party gone ends it; one that finds no seat says to use the invite', async () => {
    const gone = setup({ join: async () => Promise.reject(new ApiError(410, 'PARTY_ENDED', 'Ended.')) });
    gone.session.start();
    await flushMicrotasks();
    expect(gone.room().phase).toBe('ended');

    const gone2 = setup({ join: async () => Promise.reject(new ApiError(403, 'NOT_PARTICIPANT', 'x')) });
    gone2.session.start();
    await flushMicrotasks();
    expect(gone2.room().phase).toBe('failed');
    expect(gone2.room().failure).toBe("You're no longer in this party. Open the invite link to join again.");
    expect(gone2.sockets).toHaveLength(0);
  });

  it('PRESENCE updates the list: whole participant on UPDATED, userId only on LEFT', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(false));
    s.receive({ type: 'PRESENCE', event: 'UPDATED', participant: person('u_kabir', { ready: true }) });
    expect(h.room().participants.find((p) => p.userId === 'u_kabir')?.ready).toBe(true);
    s.receive({ type: 'PRESENCE', event: 'LEFT', participant: person('u_kabir', { displayName: '' }) });
    expect(h.room().participants.map((p) => p.userId)).toEqual(['u_asha']);
  });

  it('someone joining after you is added, with a quiet toast that expires (002 §2 step 9)', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(true));
    s.receive({ type: 'PRESENCE', event: 'JOINED', participant: person('u_ravi', { displayName: 'Ravi' }) });
    expect(h.room().participants.map((p) => p.userId)).toEqual(['u_asha', 'u_kabir', 'u_ravi']);
    expect(h.room().presenceToasts.map((t) => t.text)).toEqual(['Ravi joined']);
    await h.clock.advance(PRESENCE_TOAST_MS);
    expect(h.room().presenceToasts).toEqual([]);
  });

  it('no join toast for yourself or for someone returning from RECONNECTING; LEFT names who left', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(true));
    s.receive({ type: 'PRESENCE', event: 'JOINED', participant: person('u_asha') });
    s.receive({ type: 'PRESENCE', event: 'UPDATED', participant: person('u_kabir', { presence: 'RECONNECTING' }) });
    s.receive({ type: 'PRESENCE', event: 'JOINED', participant: person('u_kabir') });
    expect(h.room().presenceToasts).toEqual([]);
    expect(h.room().participants.find((p) => p.userId === 'u_kabir')?.presence).toBe('CONNECTED');
    // LEFT carries only a reliable userId (002 §1.3): the name comes from the list.
    s.receive({ type: 'PRESENCE', event: 'LEFT', participant: person('u_kabir', { displayName: '' }) });
    expect(h.room().presenceToasts.map((t) => t.text)).toEqual(['u_kabir left']);
  });
});

describe('PartySession heartbeats (002 §7.1)', () => {
  const beats = (s: { sent: Record<string, unknown>[] }) => s.sent.filter((m) => m.type === 'HEARTBEAT');

  it('every 5s: position, PAUSED unless the party is playing, buffer ahead', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(false));
    expect(beats(s)).toHaveLength(0);
    await h.clock.advance(HEARTBEAT_INTERVAL_MS);
    expect(beats(s)).toHaveLength(1);
    const b = beats(s)[0] as { positionMs: number; state: string; bufferAheadMs: number };
    expect(b.state).toBe('PAUSED');
    expect(Number.isInteger(b.positionMs) && b.positionMs >= 0).toBe(true);
    expect(Number.isInteger(b.bufferAheadMs) && b.bufferAheadMs >= 0).toBe(true);
    await h.clock.advance(HEARTBEAT_INTERVAL_MS);
    expect(beats(s)).toHaveLength(2);
  });

  it('PLAYING while the party plays; nothing after stop', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(false, { status: 'PLAYING', contentId: 'bbb', durationMs: 600_000, anchorAt: 1_700_000_000_000 }, bbb));
    await h.clock.advance(HEARTBEAT_INTERVAL_MS);
    expect(beats(s).at(-1)?.state).toBe('PLAYING');
    h.session.stop();
    const sent = beats(s).length;
    await h.clock.advance(HEARTBEAT_INTERVAL_MS * 3);
    expect(beats(s)).toHaveLength(sent);
  });
});

const msg = (n: number, userId = 'u_asha', clientMsgId = `c${n}`): ChatMessage => ({
  msgId: String(9000 + n), clientMsgId, userId, displayName: userId, text: `m${n}`, serverTs: n,
});

describe('PartySession chat and reactions', () => {
  it('chat before the snapshot waits for it, then merges by msgId', async () => {
    const h = setup();
    const s = await h.open();
    s.receive({ type: 'CHAT', ...msg(2) });
    s.receive({ type: 'CHAT', ...msg(3) });
    expect(h.room().chat.messages).toEqual([]);
    s.receive({ ...snapshot(false), chat: [msg(1), msg(2)] } as ServerMessage);
    expect(h.room().chat.messages.map((m) => m.msgId)).toEqual(['9001', '9002', '9003']);
  });

  it('a send shows as pending at once and the echo confirms it', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(false));
    h.session.sendChat('  hello  ');
    expect(s.sent.at(-1)).toEqual({ type: 'CHAT', clientMsgId: 'cm1', text: 'hello' });
    expect(h.room().chat.pending).toEqual([{ clientMsgId: 'cm1', text: 'hello', status: 'sending', error: null }]);
    s.receive({ type: 'CHAT', ...msg(1, 'u_kabir', 'cm1') });
    expect(h.room().chat.pending).toEqual([]);
    expect(h.room().chat.messages).toHaveLength(1);
    await h.clock.advance(20_000); // the timeout was cleared
    expect(h.room().chat.pending).toEqual([]);
  });

  it('a rejection by ref fails that message with copy; retry resends the same clientMsgId', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(false));
    h.session.sendChat('spam');
    s.receive({ type: 'ERROR', code: 'RATE_LIMITED', message: 'x', ref: 'cm1' });
    expect(h.room().chat.pending[0]).toMatchObject({ status: 'failed', error: 'Slow down — try again in a moment' });
    expect(h.room().notice).toBeNull();
    h.session.retryChat('cm1');
    expect(h.room().chat.pending[0]?.status).toBe('sending');
    expect(s.sent.filter((m) => m.type === 'CHAT').map((m) => m.clientMsgId)).toEqual(['cm1', 'cm1']);
  });

  it('no echo within 10s → failed', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(false));
    h.session.sendChat('anyone?');
    await h.clock.advance(9_999);
    expect(h.room().chat.pending[0]?.status).toBe('sending');
    await h.clock.advance(1);
    expect(h.room().chat.pending[0]).toMatchObject({ status: 'failed', error: 'Not sent' });
  });

  it('refuses empty and over-long text locally (code points)', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(false));
    h.session.sendChat('   ');
    h.session.sendChat('😀'.repeat(201));
    h.session.sendChat('😀'.repeat(200));
    expect(s.sent.filter((m) => m.type === 'CHAT')).toHaveLength(1);
  });

  it('load more asks for messages before the oldest held, and prepends them', async () => {
    const older = Array.from({ length: 50 }, (_, i) => msg(i - 100));
    const h = setup({ history: older });
    const s = await h.open();
    s.receive({ ...snapshot(false), chat: Array.from({ length: 50 }, (_, i) => msg(i)) } as ServerMessage);
    expect(h.room().chatHasMore).toBe(true);
    await h.session.loadMoreChat();
    expect(h.historyCalls).toEqual(['9000']);
    expect(h.room().chat.messages).toHaveLength(100);
    expect(h.room().chat.messages[0]?.msgId).toBe(String(9000 - 100));
    expect(h.room().chatHasMore).toBe(true);
  });

  it('a short first snapshot means there is nothing older', async () => {
    const h = setup();
    const s = await h.open();
    s.receive({ ...snapshot(false), chat: [msg(1)] } as ServerMessage);
    expect(h.room().chatHasMore).toBe(false);
  });

  it('REACTIONS become capped bursts that expire', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(false));
    s.receive({ type: 'REACTIONS', counts: { fire: 40, heart: 2 }, windowMs: 400 });
    const bursts = h.room().bursts;
    expect(bursts.filter((b) => b.reaction === 'fire')).toHaveLength(6);
    expect(bursts.filter((b) => b.reaction === 'heart')).toHaveLength(2);
    expect(new Set(bursts.map((b) => b.key)).size).toBe(8);
    await h.clock.advance(2_000);
    expect(h.room().bursts).toEqual([]);
  });

  it('reactions, mute and kick go out as protocol messages', async () => {
    const h = setup();
    const s = await h.open();
    s.receive(snapshot(true));
    h.session.react('clap');
    h.session.mute('u_kabir', true);
    h.session.kick('u_kabir');
    expect(s.sent.slice(-3)).toEqual([
      { type: 'REACTION', reaction: 'clap' },
      { type: 'MUTE', userId: 'u_kabir', muted: true },
      { type: 'KICK', userId: 'u_kabir' },
    ]);
  });
});

describe('applyPresence', () => {
  it('appends JOINED, replaces UPDATED in place, removes LEFT', () => {
    const a = person('a');
    const b = person('b');
    expect(applyPresence([a], 'JOINED', b)).toEqual([a, b]);
    expect(applyPresence([a, b], 'UPDATED', { ...a, muted: true })).toEqual([{ ...a, muted: true }, b]);
    expect(applyPresence([a, b], 'LEFT', a)).toEqual([b]);
  });
});
