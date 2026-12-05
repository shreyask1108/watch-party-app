import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { ApiError } from '../api/http';
import { holdoutOf, type Holdout, type InvitePreview } from '../api/party';
import { useApi } from '../app/api';
import { STATUS_LABEL } from '../app/format';
import { PrimaryButton, SecondaryButton } from '../components/Buttons';
import { ErrorBanner } from '../components/ErrorBanner';
import { StatusPill } from '../components/StatusPill';
import { deviceId, deviceLabel } from '../party/device';
import { joinErrorCopy } from '../party/errors';
import { handOffTicket } from '../party/handoff';
import { useAuth } from '../store/auth';

/**
 * Unauthenticated preview, then the first join (005 §6). This is the only
 * place the invite token is used; the room reconnects by party id (§8a).
 */
export function InviteScreen() {
  const { token = '' } = useParams();
  const [params] = useSearchParams();
  const api = useApi();
  const navigate = useNavigate();
  const signedIn = useAuth((s) => s.token !== null);
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ label: string | null } | null>(null);
  const [holdout, setHoldout] = useState<Holdout | null>(null);
  const [busy, setBusy] = useState(false);
  const autoJoined = useRef(false);

  useEffect(() => {
    api.invitePreview(token).then(setPreview, (e: unknown) => setError(joinErrorCopy(e)));
  }, [api, token]);

  const join = useCallback(
    async (forceHandoff: boolean) => {
      if (!preview) return;
      setBusy(true);
      setError(null);
      try {
        const joined = await api.join(preview.partyId, {
          inviteToken: token,
          deviceId: deviceId(),
          deviceLabel: deviceLabel(),
          forceHandoff,
        });
        handOffTicket(preview.partyId, joined);
        navigate(`/party/${preview.partyId}`, { replace: true });
      } catch (e) {
        const held = holdoutOf(e);
        if (held) {
          setHoldout(held);
        } else if (e instanceof ApiError && e.code === 'DEVICE_CONFLICT') {
          const label = e.body.deviceLabel;
          setConflict({ label: typeof label === 'string' ? label : null });
        } else {
          setError(joinErrorCopy(e, preview.capacity));
        }
      } finally {
        setBusy(false);
      }
    },
    [api, navigate, preview, token],
  );

  const onJoin = () => {
    if (!signedIn) {
      navigate(`/login?next=${encodeURIComponent(`/wp/${token}?join=1`)}`);
      return;
    }
    void join(false);
  };

  // Back from login with ?join=1: carry on into the party.
  useEffect(() => {
    if (preview && signedIn && params.get('join') === '1' && !autoJoined.current) {
      autoJoined.current = true;
      void join(false);
    }
  }, [preview, signedIn, params, join]);

  if (holdout) {
    return (
      <main className="center-page">
        <HoldoutCard holdout={holdout} />
      </main>
    );
  }

  return (
    <main className="center-page">
      <section className="card invite">
        {!preview && !error && <p className="empty">Loading invite…</p>}
        {preview && (
          <>
            {preview.content && (
              <img className="invite-poster" src={preview.content.posterUrl} alt="" />
            )}
            <StatusPill tone={preview.status === 'PLAYING' ? 'live' : 'neutral'}>{STATUS_LABEL[preview.status]}</StatusPill>
            <h1>{preview.title ?? 'Watch party'}</h1>
            <p className="lede">
              {preview.hostDisplayName} invited you
              {preview.content ? ` to watch ${preview.content.title}` : ''}.
            </p>
            <p className="meta">
              {preview.participantCount} of {preview.capacity} here
            </p>
            {conflict ? (
              <div className="prompt" role="dialog" aria-label="Continue on this device">
                <p>
                  You&apos;re already in this party{conflict.label ? ` on ${conflict.label}` : ' on another device'}.
                  Continue here?
                </p>
                <div className="row">
                  <PrimaryButton disabled={busy} onClick={() => void join(true)}>Continue here</PrimaryButton>
                  <SecondaryButton onClick={() => setConflict(null)}>Cancel</SecondaryButton>
                </div>
              </div>
            ) : (
              preview.status !== 'ENDED' && (
                <PrimaryButton disabled={busy} onClick={onJoin}>Join</PrimaryButton>
              )
            )}
            {preview.status === 'ENDED' && <p className="empty">This party has ended.</p>}
            {!signedIn && <p className="quiet">No subscription needed to join.</p>}
          </>
        )}
        <ErrorBanner message={error} />
      </section>
    </main>
  );
}

/**
 * `403 HOLDOUT` (005 §6): the title instead of the party. Not an error, and
 * no mention of an experiment.
 */
function HoldoutCard({ holdout }: { holdout: Holdout }) {
  const { content, contentUrl } = holdout;
  if (!content || !contentUrl) {
    return (
      <section className="card invite">
        <h1>Find something to watch</h1>
        <p>
          <Link to="/" className="btn btn-primary">Browse titles</Link>
        </p>
      </section>
    );
  }
  const label = `Watch ${content.title}`;
  const local = sameOriginPath(contentUrl);
  return (
    <section className="card invite">
      {content.posterUrl && <img className="title-poster" src={content.posterUrl} alt="" />}
      <h1>{content.title} is available to watch</h1>
      <p>
        {local ? (
          <Link to={local} state={{ content }} className="btn btn-primary">{label}</Link>
        ) : (
          <a href={contentUrl} className="btn btn-primary">{label}</a>
        )}
      </p>
    </section>
  );
}

/** The path of a same-origin URL, so the router can carry state; null otherwise. */
function sameOriginPath(url: string): string | null {
  try {
    const u = new URL(url, window.location.href);
    return u.origin === window.location.origin ? u.pathname + u.search : null;
  } catch {
    return null;
  }
}
