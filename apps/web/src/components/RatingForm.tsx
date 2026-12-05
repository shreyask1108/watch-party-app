import { useState, type FormEvent } from 'react';
import { MAX_COMMENT } from '../api/party';
import { useApi } from '../app/api';
import { feedbackErrorCopy } from '../party/errors';
import { PrimaryButton, SecondaryButton } from './Buttons';

/**
 * 1–5 stars, an optional comment, Submit and Skip/Dismiss (005 §5.1, §8.7).
 * Submit posts `POST /v1/parties/{id}/feedback`; refusals show inline.
 */
export function RatingForm(props: {
  partyId: string;
  heading: string;
  skipLabel: string;
  onSubmitted(): void;
  onSkip(): void;
}) {
  const api = useApi();
  const [rating, setRating] = useState(0);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (rating < 1) return;
    setBusy(true);
    setError(null);
    const text = comment.trim();
    try {
      await api.submitFeedback(props.partyId, text ? { rating, comment: text } : { rating });
      props.onSubmitted();
    } catch (err) {
      setError(feedbackErrorCopy(err));
      setBusy(false);
    }
  };

  return (
    <form className="rating-form" onSubmit={(e) => void submit(e)} aria-label={props.heading}>
      <h2>{props.heading}</h2>
      <div className="stars" role="radiogroup" aria-label="Rating">
        {[1, 2, 3, 4, 5].map((n) => (
          <button
            key={n}
            type="button"
            role="radio"
            aria-checked={rating === n}
            aria-label={`${n} star${n === 1 ? '' : 's'}`}
            className={`star ${n <= rating ? 'on' : ''}`}
            onClick={() => setRating(n)}
          >
            ★
          </button>
        ))}
      </div>
      <label className="field">
        <span>Comment (optional)</span>
        <textarea value={comment} maxLength={MAX_COMMENT} rows={2} onChange={(e) => setComment(e.target.value)} />
      </label>
      <div className="row">
        <PrimaryButton type="submit" disabled={busy || rating < 1}>
          Submit
        </PrimaryButton>
        <SecondaryButton onClick={props.onSkip}>{props.skipLabel}</SecondaryButton>
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
    </form>
  );
}
