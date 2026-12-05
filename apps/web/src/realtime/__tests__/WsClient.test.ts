import type { ServerMessage } from '@watch-party/protocol';
import { describe, expect, it } from 'vitest';
import { ApiError, NetworkError } from '../../api/http';
import { FakeClock, flushMicrotasks } from '../../sync/clock';
import { RECONNECT_BASE_MS, WsClient, type ConnectionStatus, type SocketLike } from '../WsClient';

class FakeSocket implements SocketLike {
  sent: string[] = [];
  closed: number | null = null;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000): void {
    this.closed = code;
  }

  open(): void {
    this.onopen?.({});
  }

  receive(msg: ServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  drop(code = 1006): void {
    this.onclose?.({ code });
  }
}

function setup(join?: () => Promise<{ wsUrl: string; ticket: string }>) {
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  const statuses: ConnectionStatus[] = [];
  const messages: ServerMessage[] = [];
  const fatal: unknown[] = [];
  let joins = 0;
  const client = new WsClient({
    join:
      join ??
      (async () => {
        joins++;
        return { wsUrl: 'ws://rt/ws', ticket: `t${joins}` };
      }),
    createSocket: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    scheduler: clock,
    random: () => 0.5,
    onMessage: (m) => messages.push(m),
    onStatus: (s) => statuses.push(s),
    onFatal: (e) => fatal.push(e),
  });
  return { clock, client, sockets, statuses, messages, fatal, joins: () => joins };
}

const last = <T>(xs: T[]): T => xs[xs.length - 1] as T;

describe('WsClient', () => {
  it('joins for a ticket, connects, and delivers messages', async () => {
    const h = setup();
    h.client.start();
    await flushMicrotasks();
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]?.url).toBe('ws://rt/ws?ticket=t1');
    h.sockets[0]?.open();
    expect(last(h.statuses)).toBe('open');
    h.sockets[0]?.receive({ type: 'PONG', t1: 1, serverTime: 2 });
    expect(h.messages).toEqual([{ type: 'PONG', t1: 1, serverTime: 2 }]);
    expect(h.client.send({ type: 'PING', t1: 5 })).toBe(true);
    expect(h.sockets[0]?.sent).toEqual(['{"type":"PING","t1":5}']);
  });

  it('re-runs join for a fresh ticket on every reconnect, with jittered backoff', async () => {
    const h = setup();
    h.client.start();
    await flushMicrotasks();
    h.sockets[0]?.open();
    h.sockets[0]?.drop();
    expect(last(h.statuses)).toBe('reconnecting');

    // attempt 0: random 0.5 × 500ms = 250ms
    await h.clock.advance(249);
    expect(h.sockets).toHaveLength(1);
    await h.clock.advance(1);
    expect(h.sockets).toHaveLength(2);
    expect(h.sockets[1]?.url).toBe('ws://rt/ws?ticket=t2');

    // Never opened → the next delay doubles: 0.5 × 1000 = 500ms.
    h.sockets[1]?.drop();
    await h.clock.advance(RECONNECT_BASE_MS - 1);
    expect(h.sockets).toHaveLength(2);
    await h.clock.advance(1);
    expect(h.sockets).toHaveLength(3);
    expect(h.joins()).toBe(3);
  });

  it('a successful open resets the backoff', async () => {
    const h = setup();
    h.client.start();
    await flushMicrotasks();
    h.sockets[0]?.drop(); // never opened
    await h.clock.advance(250);
    h.sockets[1]?.drop(); // never opened
    await h.clock.advance(1000);
    h.sockets[2]?.open();
    h.sockets[2]?.drop();
    await h.clock.advance(250);
    expect(h.sockets).toHaveLength(4);
  });

  it('retries transient join failures and stops on permanent ones', async () => {
    let calls = 0;
    const h = setup(async () => {
      calls++;
      if (calls === 1) throw new NetworkError(new Error('offline'));
      if (calls === 2) throw new ApiError(503, 'UNAVAILABLE', 'Please try again.');
      throw new ApiError(410, 'PARTY_ENDED', 'This party has ended.');
    });
    h.client.start();
    await flushMicrotasks();
    await h.clock.advance(60_000);
    expect(calls).toBe(3);
    expect(h.fatal).toHaveLength(1);
    expect((h.fatal[0] as ApiError).code).toBe('PARTY_ENDED');
    expect(last(h.statuses)).toBe('stopped');
    expect(h.sockets).toHaveLength(0);
  });

  it('RECONNECT_HINT reconnects after afterMs, even if the server closes first', async () => {
    const h = setup();
    h.client.start();
    await flushMicrotasks();
    h.sockets[0]?.open();
    h.sockets[0]?.receive({ type: 'RECONNECT_HINT', afterMs: 7000 });
    expect(h.messages.map((m) => m.type)).toEqual(['RECONNECT_HINT']);

    h.sockets[0]?.drop(1012); // drain closed us early: wait for the hint, not backoff
    await h.clock.advance(6999);
    expect(h.sockets).toHaveLength(1);
    await h.clock.advance(1);
    expect(h.sockets).toHaveLength(2);
  });

  it('RECONNECT_HINT closes the old socket itself when it is still open', async () => {
    const h = setup();
    h.client.start();
    await flushMicrotasks();
    h.sockets[0]?.open();
    h.sockets[0]?.receive({ type: 'RECONNECT_HINT', afterMs: 100 });
    await h.clock.advance(100);
    expect(h.sockets[0]?.closed).toBe(1000);
    expect(h.sockets).toHaveLength(2);
    // The old socket's late close event is ignored: no extra reconnect.
    h.sockets[0]?.drop();
    await h.clock.advance(60_000);
    expect(h.sockets).toHaveLength(2);
  });

  it('stop closes the socket and prevents reconnects', async () => {
    const h = setup();
    h.client.start();
    await flushMicrotasks();
    h.sockets[0]?.open();
    h.client.stop();
    expect(h.sockets[0]?.closed).toBe(1000);
    h.sockets[0]?.drop();
    await h.clock.advance(60_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.client.send({ type: 'PING', t1: 1 })).toBe(false);
    expect(last(h.statuses)).toBe('stopped');
  });

  it('ignores non-JSON frames', async () => {
    const h = setup();
    h.client.start();
    await flushMicrotasks();
    h.sockets[0]?.open();
    h.sockets[0]?.onmessage?.({ data: 'nope' });
    expect(h.messages).toEqual([]);
  });
});
