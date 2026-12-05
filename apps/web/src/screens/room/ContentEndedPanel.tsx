import { useState } from 'react';
import { useSubscribeCta } from '../../app/cta';
import { PrimaryButton } from '../../components/Buttons';
import { RatingForm } from '../../components/RatingForm';
import { useAuth } from '../../store/auth';

/**
 * The feedback half of `CONTENT_ENDED` (005 §8.7): a rating for everyone,
 * host included, and a subscribe CTA for non-subscribers only.
 */
export function ContentEndedPanel({ partyId }: { partyId: string | null }) {
  const [rating, setRating] = useState<'open' | 'sent' | 'skipped'>('open');
  return (
    <div className="content-ended">
      {partyId && rating === 'open' && (
        <RatingForm
          partyId={partyId}
          heading="How was it?"
          skipLabel="Skip"
          onSubmitted={() => setRating('sent')}
          onSkip={() => setRating('skipped')}
        />
      )}
      {rating === 'sent' && <p className="meta" role="status">Thanks for rating.</p>}
      <SubscribeCta partyId={partyId} />
    </div>
  );
}

function SubscribeCta({ partyId }: { partyId: string | null }) {
  const me = useAuth((s) => s.me);
  // Decided when the CTA first renders: subscribing must not make it vanish.
  const [eligible] = useState(() => me !== null && !me.isSubscriber);
  const { state, subscribe } = useSubscribeCta('CONTENT_END', partyId, eligible);
  if (!eligible) return null;
  return (
    <div className="cta">
      {state === 'done' ? (
        <p role="status">You&apos;re subscribed</p>
      ) : (
        <>
          <p>Liked watching together? Subscribe to host your own parties.</p>
          <PrimaryButton disabled={state === 'busy'} onClick={() => void subscribe()}>
            Subscribe
          </PrimaryButton>
          {state === 'error' && <p className="field-error">Couldn&apos;t start your subscription. Please try again.</p>}
        </>
      )}
    </div>
  );
}
