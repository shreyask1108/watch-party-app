import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { ApiError } from '../api/http';
import { inviteTokenOf, type CatalogItem, type CreateRequest } from '../api/party';
import { useApi } from '../app/api';
import { PrimaryButton } from '../components/Buttons';
import { CatalogPicker } from '../components/CatalogPicker';
import { ErrorBanner } from '../components/ErrorBanner';
import { rememberInviteToken } from '../party/inviteTokens';
import { useAuth } from '../store/auth';
import { AppHeader } from './Header';
import { UpsellScreen } from './UpsellScreen';

export const DEFAULT_CAPACITY = 10;

/**
 * The client never decides eligibility: the server's refusal does, and that
 * refusal is what emits `create_party_blocked` (AC-12, 005 §5.2). A
 * non-subscriber's visit therefore sends a create straight away.
 */
export function CreateScreen() {
  const api = useApi();
  const navigate = useNavigate();
  const me = useAuth((s) => s.me);
  const [upsell, setUpsell] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [title, setTitle] = useState('');
  const [capacity, setCapacity] = useState(String(DEFAULT_CAPACITY));
  const [content, setContent] = useState<CatalogItem | null>(null);
  // One key per form: a retried submit is the same create (003 §3 step 2).
  const key = useRef(crypto.randomUUID());
  const probed = useRef(false);

  const create = async (req: CreateRequest, idempotencyKey: string) => {
    setBusy(true);
    setError(null);
    try {
      const created = await api.createParty(req, idempotencyKey);
      rememberInviteToken(created.partyId, inviteTokenOf(created.inviteUrl));
      navigate(`/party/${created.partyId}`, { replace: true });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'SUBSCRIPTION_REQUIRED') setUpsell(true);
      else setError(e instanceof ApiError ? e.message : 'Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!me || me.isSubscriber || probed.current) return;
    probed.current = true; // StrictMode runs effects twice; send one create
    void create({ contentId: null, capacity: DEFAULT_CAPACITY, title: null }, crypto.randomUUID());
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per visit
  }, [me]);

  if (upsell) return <UpsellScreen />;
  if (!me || !me.isSubscriber) {
    return (
      <>
        <AppHeader />
        <main className="page">
          <ErrorBanner message={error} />
          {!error && <p className="empty">Checking…</p>}
        </main>
      </>
    );
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const cap = Number(capacity);
    void create(
      { contentId: content?.id ?? null, capacity: Number.isInteger(cap) ? cap : NaN, title: title.trim() || null },
      key.current,
    );
  };

  return (
    <>
      <AppHeader />
      <main className="page">
        <form className="card create-form" onSubmit={submit}>
          <h1>Start a watch party</h1>
          <label className="field">
            <span>Party name (optional)</span>
            <input value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} placeholder="Friday night" />
          </label>
          <label className="field">
            <span>How many people, including you?</span>
            <input type="number" min={2} max={100} value={capacity} onChange={(e) => setCapacity(e.target.value)} />
          </label>
          <fieldset className="field">
            <legend>What to watch (optional — you can pick in the lobby)</legend>
            <CatalogPicker
              selectedId={content?.id ?? null}
              onPick={(item) => setContent((c) => (c?.id === item.id ? null : item))}
            />
          </fieldset>
          <ErrorBanner message={error} />
          <PrimaryButton type="submit" disabled={busy}>
            Create party
          </PrimaryButton>
        </form>
      </main>
    </>
  );
}
