import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { codePoints, MAX_CHAT_CODE_POINTS, type ChatLog } from '../party/chat';
import { colorFor } from './AvatarChip';

export interface ChatPanelProps {
  log: ChatLog;
  youId: string | null;
  youName: string;
  /** Chat can't be sent (muted, or not connected yet); input is disabled with this reason. */
  disabledReason: string | null;
  hasMore: boolean;
  loading: boolean;
  onSend(text: string): void;
  onRetry(clientMsgId: string): void;
  onLoadMore(): void;
}

/** Show the counter once a message gets close to the limit. */
const COUNTER_FROM = MAX_CHAT_CODE_POINTS - 40;

/**
 * Party chat (005 §3). Text is rendered as text, never HTML: React escapes
 * it, and nothing here uses dangerouslySetInnerHTML.
 */
export function ChatPanel(props: ChatPanelProps) {
  const [draft, setDraft] = useState('');
  const listRef = useRef<HTMLOListElement>(null);
  const stick = useRef(true);
  const length = codePoints(draft.trim());
  const tooLong = length > MAX_CHAT_CODE_POINTS;
  const count = props.log.messages.length + props.log.pending.length;

  // Follow new messages only if the reader is already at the bottom.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [count]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const onScroll = () => {
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    };
    el.addEventListener('scroll', onScroll);
    return () => el.removeEventListener('scroll', onScroll);
  }, []);

  const send = (e?: FormEvent) => {
    e?.preventDefault();
    if (props.disabledReason || length === 0 || tooLong) return;
    props.onSend(draft);
    setDraft('');
    stick.current = true;
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  return (
    <section className="panel chat-panel" aria-label="Chat">
      <h2 className="panel-title">Chat</h2>
      {props.hasMore && (
        <button type="button" className="link load-more" onClick={props.onLoadMore} disabled={props.loading}>
          {props.loading ? 'Loading…' : 'Load earlier messages'}
        </button>
      )}
      <ol className="chat-list" ref={listRef} role="log" aria-live="polite" aria-label="Messages">
        {count === 0 && <li className="empty">No messages yet. Say hi!</li>}
        {props.log.messages.map((m) => (
          <li key={m.msgId} className="chat-msg">
            <span className="chat-name" style={{ color: colorFor(m.userId) }}>
              {m.userId === props.youId ? 'You' : m.displayName}
            </span>{' '}
            <span className="chat-text">{m.text}</span>
          </li>
        ))}
        {props.log.pending.map((p) => (
          <li key={p.clientMsgId} className={`chat-msg pending ${p.status}`}>
            <span className="chat-name" style={{ color: props.youId ? colorFor(props.youId) : undefined }}>
              You
            </span>{' '}
            <span className="chat-text">{p.text}</span>
            {p.status === 'sending' ? (
              <span className="chat-state"> · Sending…</span>
            ) : (
              <span className="chat-state failed" role="status">
                {' '}
                · {p.error ?? 'Not sent'} ·{' '}
                <button type="button" className="link" onClick={() => props.onRetry(p.clientMsgId)}>
                  Retry
                </button>
              </span>
            )}
          </li>
        ))}
      </ol>
      <form className="chat-input" onSubmit={send}>
        <label htmlFor="chat-draft" className="sr-only">
          Message
        </label>
        <textarea
          id="chat-draft"
          rows={1}
          value={draft}
          disabled={props.disabledReason !== null}
          placeholder={props.disabledReason ?? `Message as ${props.youName}`}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          aria-invalid={tooLong}
          aria-describedby="chat-count"
        />
        <button type="submit" className="btn btn-primary" disabled={props.disabledReason !== null || length === 0 || tooLong}>
          Send
        </button>
        <span id="chat-count" className={`chat-count ${tooLong ? 'over' : ''}`} aria-live="polite">
          {length >= COUNTER_FROM ? `${length}/${MAX_CHAT_CODE_POINTS}` : ''}
        </span>
      </form>
    </section>
  );
}
