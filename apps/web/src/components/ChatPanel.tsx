/** Inert in plan 005 but always present, so the room layout doesn't shift when 006 lands (005 §3). */
export function ChatPanel() {
  return (
    <section className="panel chat-panel" aria-label="Chat">
      <h2 className="panel-title">Chat</h2>
      <p className="empty">Chat opens in a later update.</p>
    </section>
  );
}
