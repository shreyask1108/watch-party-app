import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { inviteTokenOf, type FeedbackDue, type MyParties, type OpenParty } from '../api/party';
import { useApi } from '../app/api';
import { STATUS_LABEL, timeAgo } from '../app/format';
import { readSessionItem, writeSessionItem } from '../app/storage';
import { PrimaryButton, SecondaryButton } from '../components/Buttons';
import { ErrorBanner } from '../components/ErrorBanner';
import { RatingForm } from '../components/RatingForm';
import { StatusPill } from '../components/StatusPill';
import { END_REASON_COPY } from '../party/errors';
import { useToast } from '../store/toast';
import { AppHeader } from './Header';

/** FR-1 caps, shown so a host sees why a create might be refused; the server enforces them. */
export const MAX_OPEN = 3;
export const MAX_PER_DAY = 10;

/** 0 and "unknown" are different facts (005 §5.1). */
export function watchingLabel(count: number | null): string {
  return count === null ? '— watching' : `${count} watching`;
}

const DISMISSED_KEY = 'wp.ratingDismissed';

/** Rating cards dismissed in this tab's session (005 §5.1): not a rating, so the server still lists them. */
function dismissedRatings(): string[] {
  try {
    const v: unknown = JSON.parse(readSessionItem(DISMISSED_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function RatingCards({ due }: { due: FeedbackDue[] }) {
  const [hidden, setHidden] = useState<string[]>(dismissedRatings);
  const [rated, setRated] = useState<string[]>([]);
  const shown = due.filter((d) => !hidden.includes(d.partyId) && !rated.includes(d.partyId));
  if (shown.length === 0) return null;
  const dismiss = (partyId: string) => {
    const next = [...dismissedRatings(), partyId];
    writeSessionItem(DISMISSED_KEY, JSON.stringify(next));
    setHidden(next);
  };
  return (
    <section aria-label="Rate your parties">
      <ul className="rating-cards">
        {shown.map((d) => (
          <li key={d.partyId} className="card rating-card">
            <RatingForm
              partyId={d.partyId}
              heading={`How was ${d.title ?? d.content?.title ?? 'your watch party'}?`}
              skipLabel="Dismiss"
              onSubmitted={() => setRated((r) => [...r, d.partyId])}
              onSkip={() => dismiss(d.partyId)}
            />
          </li>
        ))}
      </ul>
    </section>
  );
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

  // A first join from this page, through the party's current link (003 §9a).
  const rejoin = (p: OpenParty) => navigate(`/wp/${inviteTokenOf(p.inviteUrl)}?join=1`);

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

        {/* Tolerates a service that predates feedbackDue (003 §9a). */}
        {data && <RatingCards due={data.feedbackDue ?? []} />}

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
