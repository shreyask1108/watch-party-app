import type { ChatMessage } from '@watch-party/protocol';

/** A sent message's own state until the server's echo replaces it. */
export interface PendingChat {
  clientMsgId: string;
  text: string;
  status: 'sending' | 'failed';
  error: string | null;
}

/**
 * The room's chat: confirmed messages in server order (all clients agree on
 * it, 002 §5), then this user's unconfirmed sends. Messages are keyed on
 * `msgId`, so replays and overlaps merge instead of duplicating.
 */
export interface ChatLog {
  messages: ChatMessage[];
  pending: PendingChat[];
}

export const emptyChat: ChatLog = { messages: [], pending: [] };

/** Chat limit, counted in code points like the server (002 §5). */
export const MAX_CHAT_CODE_POINTS = 200;

export function codePoints(text: string): number {
  return [...text].length;
}

/**
 * SNAPSHOT carries the latest messages. Anything we already hold that isn't
 * in it is older than its window (a snapshot is always the newest), so it goes
 * first; the snapshot follows in its own order. Pending sends whose echo is in
 * the snapshot are confirmed.
 */
export function mergeSnapshot(log: ChatLog, snapshot: ChatMessage[]): ChatLog {
  const inSnapshot = new Set(snapshot.map((m) => m.msgId));
  const older = log.messages.filter((m) => !inSnapshot.has(m.msgId));
  const confirmed = new Set(snapshot.map((m) => m.clientMsgId));
  return {
    messages: [...older, ...snapshot],
    pending: log.pending.filter((p) => !confirmed.has(p.clientMsgId)),
  };
}

/** A live CHAT: appended in arrival order, once; confirms our pending send. */
export function appendMessage(log: ChatLog, msg: ChatMessage, youId: string | null): ChatLog {
  if (log.messages.some((m) => m.msgId === msg.msgId)) return log;
  return {
    messages: [...log.messages, msg],
    pending: msg.userId === youId ? log.pending.filter((p) => p.clientMsgId !== msg.clientMsgId) : log.pending,
  };
}

/** "Load more": older messages go in front, skipping any we already have. */
export function prependHistory(log: ChatLog, older: ChatMessage[]): ChatLog {
  const have = new Set(log.messages.map((m) => m.msgId));
  return { ...log, messages: [...older.filter((m) => !have.has(m.msgId)), ...log.messages] };
}

export function addPending(log: ChatLog, p: PendingChat): ChatLog {
  return { ...log, pending: [...log.pending.filter((x) => x.clientMsgId !== p.clientMsgId), p] };
}

export function setPending(log: ChatLog, clientMsgId: string, status: PendingChat['status'], error: string | null): ChatLog {
  if (!log.pending.some((p) => p.clientMsgId === clientMsgId)) return log;
  return {
    ...log,
    pending: log.pending.map((p) => (p.clientMsgId === clientMsgId ? { ...p, status, error } : p)),
  };
}
