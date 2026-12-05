import type { ChatMessage } from '@watch-party/protocol';
import { describe, expect, it } from 'vitest';
import { addPending, appendMessage, codePoints, emptyChat, mergeSnapshot, prependHistory, setPending } from '../chat';

const m = (n: number, userId = 'u_x', clientMsgId = `c${n}`): ChatMessage => ({
  msgId: String(1000 + n), clientMsgId, userId, displayName: 'X', text: `m${n}`, serverTs: n,
});
const ids = (ms: ChatMessage[]) => ms.map((x) => Number(x.msgId) - 1000);

describe('chat log', () => {
  it('first snapshot is taken as is', () => {
    expect(ids(mergeSnapshot(emptyChat, [m(1), m(2)]).messages)).toEqual([1, 2]);
  });

  it('a reconnect snapshot keeps older loaded history in front and adds what was missed', () => {
    // We held 1..5 (1..2 from "load more"); while away 6..7 were sent; the snapshot is the newest window 4..7.
    const held = { messages: [m(1), m(2), m(3), m(4), m(5)], pending: [] };
    expect(ids(mergeSnapshot(held, [m(4), m(5), m(6), m(7)]).messages)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('appends live messages once, in arrival order', () => {
    let log = mergeSnapshot(emptyChat, [m(1)]);
    log = appendMessage(log, m(3), 'me');
    log = appendMessage(log, m(2), 'me'); // server order is arrival order, not msgId order
    log = appendMessage(log, m(3), 'me');
    expect(ids(log.messages)).toEqual([1, 3, 2]);
  });

  it('the echo of our own send replaces the pending entry, matched on clientMsgId', () => {
    let log = addPending(emptyChat, { clientMsgId: 'mine', text: 'hi', status: 'sending', error: null });
    log = appendMessage(log, m(1, 'someone-else', 'mine'), 'me'); // same clientMsgId, another user: not ours
    expect(log.pending).toHaveLength(1);
    log = appendMessage(log, m(2, 'me', 'mine'), 'me');
    expect(log.pending).toEqual([]);
    expect(ids(log.messages)).toEqual([1, 2]);
  });

  it('a snapshot that contains our pending send confirms it', () => {
    const log = addPending(emptyChat, { clientMsgId: 'mine', text: 'hi', status: 'sending', error: null });
    expect(mergeSnapshot(log, [m(1, 'me', 'mine')]).pending).toEqual([]);
  });

  it('load more prepends without duplicates', () => {
    const log = mergeSnapshot(emptyChat, [m(3), m(4)]);
    expect(ids(prependHistory(log, [m(1), m(2), m(3)]).messages)).toEqual([1, 2, 3, 4]);
  });

  it('marks a pending send failed and back to sending', () => {
    let log = addPending(emptyChat, { clientMsgId: 'a', text: 'hi', status: 'sending', error: null });
    log = setPending(log, 'a', 'failed', 'Slow down');
    expect(log.pending[0]).toMatchObject({ status: 'failed', error: 'Slow down' });
    expect(setPending(log, 'nope', 'failed', 'x')).toBe(log);
  });

  it('counts code points, not UTF-16 units', () => {
    expect(codePoints('😀😀')).toBe(2);
    expect('😀😀'.length).toBe(4);
  });
});
