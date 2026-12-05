import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { inviteTokenOf, type MyParties, type OpenParty } from '../api/party';
import { useApi } from '../app/api';
import { STATUS_LABEL, timeAgo } from '../app/format';
import { PrimaryButton, SecondaryButton } from '../components/Buttons';
import { ErrorBanner } from '../components/ErrorBanner';
import { StatusPill } from '../components/StatusPill';
import { END_REASON_COPY } from '../party/errors';
import { rememberInviteToken } from '../party/inviteTokens';
import { useToast } from '../store/toast';
import { AppHeader } from './Header';

/** FR-1 caps, shown so a host sees why a create might be refused; the server enforces them. */
export const MAX_OPEN = 3;
export const MAX_PER_DAY = 10;

/** 0 and "unknown" are different facts (005 §5.1). */
export function watchingLabel(count: number | null): string {
  return count === null ? '— watching' : `${count} watching`;
}

export function HomeScreen() {
  const api = useApi();
  const navigate = useNavigate();
  const toast = useToast();
  const [data, setData] = useState<MyParties | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    api.myParties().then(setData, () => setError("Couldn't load your parties. Refresh to try again."));
  }, [api]);

  const rejoin = (p: OpenParty) => {
    rememberInviteToken(p.partyId, inviteTokenOf(p.inviteUrl));
    navigate(`/party/${p.partyId}`);
  };

  const copy = (p: OpenParty) => {
    void navigator.clipboard?.writeText(p.inviteUrl).then(() => setCopied(p.partyId));
  };

  return (
    <>
      <AppHeader />
      <main className="page">
        <ErrorBanner message={toast.message} onDismiss={toast.clear} />
        <ErrorBanner message={error} />
        <section className="hero">
          <div>
            <h1>Start a watch party</h1>
            <p className="lede">Pick a title, share the link, and watch in sync.</p>
          </div>
          <div className="hero-actions">
            <PrimaryButton onClick={() => navigate('/create')}>Start a watch party</PrimaryButton>
            {data && (
              <p className="caps" aria-label="Hosting limits">
                {data.open.length} of {MAX_OPEN} open · {data.createdToday} of {MAX_PER_DAY} today
              </p>
            )}
          </div>
        </section>

        <section>
          <h2>Your open parties</h2>
          {data && data.open.length === 0 && <p className="empty">No open parties.</p>}
          <ul className="party-grid">
            {data?.open.map((p) => (
              <li key={p.partyId} className="card party-card">
                {p.content ? (
                  <img className="party-poster" src={p.content.posterUrl} alt="" />
                ) : (
                  <div className="party-poster tone" aria-hidden />
                )}
                <StatusPill tone={p.status === 'PLAYING' ? 'live' : 'neutral'}>{STATUS_LABEL[p.status]}</StatusPill>
                <h3>{p.title ?? p.content?.title ?? 'Watch party'}</h3>
                {p.content && p.title && <p className="meta">{p.content.title}</p>}
                <p className="meta">
                  {watchingLabel(p.participantCount)} · capacity {p.capacity}
                </p>
                <div className="row">
                  <PrimaryButton onClick={() => rejoin(p)}>Rejoin</PrimaryButton>
                  <SecondaryButton onClick={() => copy(p)}>
                    {copied === p.partyId ? 'Copied' : 'Copy invite link'}
                  </SecondaryButton>
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section>
          <h2>Recently ended</h2>
          {data && data.recent.length === 0 && <p className="empty">Nothing in the last 7 days.</p>}
          <ul className="recent-list">
            {data?.recent.map((r) => (
              <li key={r.partyId}>
                <span className="recent-title">{r.title ?? 'Watch party'}</span>
                <span className="meta">{timeAgo(r.endedAt)}</span>
                <span className="meta">
                  {r.peakParticipants === null ? '' : `peak ${r.peakParticipants}`}
                </span>
                <span className="meta">
                  {END_REASON_COPY[r.endReason as keyof typeof END_REASON_COPY] ?? r.endReason}
                </span>
              </li>
            ))}
          </ul>
        </section>
      </main>
    </>
  );
}
