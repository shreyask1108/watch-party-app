import type { Content, Participant, PartyState, ServerMessage } from '@watch-party/protocol';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/http';
import type { Joined, ReconnectRequest } from '../../api/party';
import type { SocketLike } from '../../realtime/WsClient';
import { initialRoom, type RoomState } from '../../store/room';
import { FakeClock, flushMicrotasks } from '../../sync/clock';
import { FakePlayer } from '../../sync/__tests__/FakePlayer';
import { applyPresence, PartySession } from '../PartySession';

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

function setup(opts: { join?: JoinImpl; initialTicket?: boolean } = {}) {
  const clock = new FakeClock();
  const player = new FakePlayer(clock);
  const sockets: FakeSocket[] = [];
  const joins: ReconnectRequest[] = [];
  let room: RoomState = { ...initialRoom };
  const session = new PartySession({
    api: {
      reconnect: async (_pid, req) => {
        joins.push(req);
        if (opts.join) return opts.join(req);
        return joined(`t${joins.length}`);
      },
      playback: async (id) => ({ playbackUrl: `https://cdn/${id}.m3u8` }),
    },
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
  return { clock, player, sockets, joins, session, open, room: () => room };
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
