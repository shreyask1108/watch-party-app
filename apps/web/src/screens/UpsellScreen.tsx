import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { useSubscribeCta } from '../app/cta';
import { PrimaryButton, SecondaryButton } from '../components/Buttons';
import { AppHeader } from './Header';

/** An invite URL (`…/wp/{token}`) or a bare token. */
export function parseInvite(input: string): string | null {
  const s = input.trim();
  const m = /\/wp\/([0-9A-Za-z]+)\/?(?:[?#].*)?$/.exec(s) ?? /^([0-9A-Za-z]{16,})$/.exec(s);
  return m?.[1] ?? null;
}

/**
 * Shown when the server refuses create with SUBSCRIPTION_REQUIRED (005 §7).
 * It gates hosting, never the feature: joining is always free. The subscribe
 * button is the mock subscription (003 §9e); `onStart` then opens the form.
 */
export function UpsellScreen({ onStart }: { onStart(): void }) {
  const navigate = useNavigate();
  const cta = useSubscribeCta('CREATE_BLOCKED', null, true);
  const [link, setLink] = useState('');
  const [error, setError] = useState<string | null>(null);

  const open = (e: FormEvent) => {
    e.preventDefault();
    const token = parseInvite(link);
    if (!token) {
      setError("That doesn't look like an invite link.");
      return;
    }
    navigate(`/wp/${token}`);
  };

  return (
    <>
      <AppHeader />
      <main className="center-page">
        <section className="card upsell">
          <h1>Hosting needs a subscription. Joining never does.</h1>
          <p className="lede">
            Subscribers can host watch parties for up to 100 people. Anyone with an invite link can join and watch
            the whole title free, subscription or not.
          </p>
          {cta.state === 'done' ? (
            <div className="cta" role="status">
              <p>You&apos;re subscribed. Ready to host?</p>
              <PrimaryButton onClick={onStart}>Start a watch party</PrimaryButton>
            </div>
          ) : (
            <>
              <PrimaryButton disabled={cta.state === 'busy'} onClick={() => void cta.subscribe()}>
                Subscribe
              </PrimaryButton>
              {cta.state === 'error' && (
                <p className="field-error">Couldn&apos;t start your subscription. Please try again.</p>
              )}
            </>
          )}
          <form className="paste-invite" onSubmit={open}>
            <label className="field">
              <span>Got an invite link instead?</span>
              <input value={link} onChange={(e) => setLink(e.target.value)} placeholder="Paste it here" />
            </label>
            {error && <p className="field-error">{error}</p>}
            <SecondaryButton type="submit">Open invite</SecondaryButton>
          </form>
        </section>
      </main>
    </>
  );
}
