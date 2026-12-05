import { createContext, useContext, useEffect, useState } from 'react';
import { ApiError, NetworkError } from '../../api/http';
import type {
  ConversionWindow,
  DateRange,
  EndReasonKey,
  FeedbackItem,
  Funnel,
  FunnelName,
  Granularity,
  Metric,
  RatingKey,
} from '../../api/metrics';
import { useApi } from '../../app/api';
import { SecondaryButton } from '../../components/Buttons';
import { count, decimal, pct } from './format';

/** Any page's `403`: the whole dashboard becomes "Admins only" (005 §8c). */
export const ForbiddenContext = createContext<() => void>(() => undefined);

type Loaded<T> = { key: string; data: T; error: null } | { key: string; data: null; error: unknown };

/**
 * One request per parameter set, `key`. Results for an older key are
 * ignored, so changing the range never shows stale numbers.
 */
function useMetric<T>(key: string, load: () => Promise<T>): { data: T | null; error: unknown; loading: boolean } {
  const forbid = useContext(ForbiddenContext);
  const [result, setResult] = useState<Loaded<T> | null>(null);
  useEffect(() => {
    let live = true;
    load().then(
      (data) => live && setResult({ key, data, error: null }),
      (error: unknown) => {
        if (!live) return;
        if (error instanceof ApiError && error.status === 403) forbid();
        setResult({ key, data: null, error });
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` names everything `load` reads
  }, [key]);
  const current = result?.key === key ? result : null;
  return { data: current?.data ?? null, error: current?.error ?? null, loading: current === null };
}

/** 004 §8.1 / §8.2 errors, in words. */
export function metricsErrorCopy(e: unknown): string {
  if (e instanceof NetworkError) return "Can't reach the metrics service. Try again.";
  if (e instanceof ApiError) {
    switch (e.code) {
      case 'UNAUTHORIZED':
        return 'Please sign in again.';
      case 'INVALID_RANGE':
      case 'VALIDATION_FAILED':
        return e.message;
      case 'RATE_LIMITED':
        return 'Too many requests. Wait a minute and try again.';
    }
  }
  return "Couldn't load these numbers. Try again.";
}

function Status({ loading, error }: { loading: boolean; error: unknown }) {
  if (loading) return <p className="empty">Loading…</p>;
  if (error) return <p className="banner banner-error" role="alert">{metricsErrorCopy(error)}</p>;
  return null;
}

export interface Bar {
  label: string;
  value: number;
  text?: string;
}

/** Plain CSS bars, scaled to the largest value. */
export function Bars({ rows, label }: { rows: Bar[]; label: string }) {
  const max = Math.max(0, ...rows.map((r) => r.value));
  return (
    <ul className="bars" aria-label={label}>
      {rows.map((r) => (
        <li key={r.label} className="bar-row">
          <span className="bar-label">{r.label}</span>
          <span className="bar-track" aria-hidden>
            <span className="bar-fill" style={{ width: `${max > 0 ? (r.value / max) * 100 : 0}%` }} />
          </span>
          <span className="bar-value">{r.text ?? count(r.value)}</span>
        </li>
      ))}
    </ul>
  );
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="tile">
      <span className="tile-label">{label}</span>
      <span className="tile-value">{value}</span>
    </div>
  );
}

const END_REASON_LABEL: Record<EndReasonKey, string> = {
  HOST_ENDED: 'Host ended',
  HOST_TIMEOUT: 'Host away too long',
  IDLE: 'Idle after film',
  ABANDONED: 'Nobody joined',
};

const RATINGS: RatingKey[] = ['1', '2', '3', '4', '5'];

export function OverviewPage({ range }: { range: DateRange }) {
  const api = useApi();
  const { data, error, loading } = useMetric(JSON.stringify(range), () => api.metrics.overview(range));
  if (!data) return <Status loading={loading} error={error} />;
  return (
    <div className="admin-page">
      <div className="tiles">
        <Tile label="Parties" value={count(data.parties)} />
        <Tile label="Participants" value={count(data.participants)} />
        <Tile label="Unique joiners" value={count(data.uniqueJoiners)} />
        <Tile
          label="People per party (p50 / p90)"
          value={`${count(data.participantsPerParty.p50)} / ${count(data.participantsPerParty.p90)}`}
        />
        <Tile label="Watched, everyone" value={pct(data.watchPct.all)} />
        <Tile label="Watched, non-subscribers" value={pct(data.watchPct.nonSubscribers)} />
        <Tile label="Completion rate" value={pct(data.completionRate)} />
        <Tile label="Mean rating" value={decimal(data.rating.mean)} />
        <Tile label="Interactions per participant-minute" value={decimal(data.interactionsPerParticipantMinute, 2)} />
      </div>
      <div className="admin-columns">
        <section>
          <h2>End reasons</h2>
          <Bars
            label="End reasons"
            rows={(Object.keys(END_REASON_LABEL) as EndReasonKey[]).map((k) => ({
              label: END_REASON_LABEL[k],
              value: data.endReasons[k] ?? 0,
            }))}
          />
        </section>
        <section>
          <h2>Ratings</h2>
          <Bars
            label="Rating distribution"
            rows={RATINGS.map((k) => ({ label: `${k} ★`, value: data.rating.distribution[k] ?? 0 }))}
          />
        </section>
      </div>
    </div>
  );
}

export const METRIC_LABEL: Record<Metric, string> = {
  parties: 'Parties',
  participants: 'Participants',
  completion_rate: 'Completion rate',
  rating_mean: 'Mean rating',
  non_subscriber_watch_pct: 'Non-subscriber watch %',
};

function metricText(metric: Metric, v: number | null): string {
  if (v === null) return '—';
  if (metric === 'completion_rate' || metric === 'non_subscriber_watch_pct') return pct(v);
  if (metric === 'rating_mean') return decimal(v);
  return count(v);
}

export function TrendsPage({ range }: { range: DateRange }) {
  const api = useApi();
  const [metric, setMetric] = useState<Metric>('parties');
  const [granularity, setGranularity] = useState<Granularity>('day');
  const { data, error, loading } = useMetric(JSON.stringify([range, metric, granularity]), () =>
    api.metrics.timeseries(range, metric, granularity),
  );
  return (
    <div className="admin-page">
      <div className="row">
        <label className="inline-field">
          <span>Metric</span>
          <select value={metric} onChange={(e) => setMetric(e.target.value as Metric)}>
            {(Object.keys(METRIC_LABEL) as Metric[]).map((m) => (
              <option key={m} value={m}>{METRIC_LABEL[m]}</option>
            ))}
          </select>
        </label>
        <label className="inline-field">
          <span>Buckets</span>
          <select value={granularity} onChange={(e) => setGranularity(e.target.value as Granularity)}>
            <option value="day">Day</option>
            <option value="week">Week</option>
          </select>
        </label>
      </div>
      {data ? (
        data.points.length === 0 ? (
          <p className="empty">No data in this range.</p>
        ) : (
          <Bars
            label={METRIC_LABEL[data.metric] ?? data.metric}
            rows={data.points.map((p) => ({ label: p.bucket, value: p.value ?? 0, text: metricText(data.metric, p.value) }))}
          />
        )
      ) : (
        <Status loading={loading} error={error} />
      )}
    </div>
  );
}

const FUNNEL_TITLE: Record<FunnelName, string> = {
  participant: 'Participant',
  blocked_creator: 'Blocked creator',
};

const STAGE_LABEL: Record<string, string> = {
  invite_opened: 'Invite opened',
  participant_joined: 'Joined a party',
  create_party_blocked: 'Create blocked',
  cta_clicked: 'Subscribe CTA clicked',
  subscription_started: 'Subscribed',
};

function FunnelView({ name, range }: { name: FunnelName; range: DateRange }) {
  const api = useApi();
  const { data, error, loading } = useMetric(JSON.stringify([range, name]), () => api.metrics.funnel(range, name));
  return (
    <section className="funnel" aria-label={`${FUNNEL_TITLE[name]} funnel`}>
      <h2>{FUNNEL_TITLE[name]} funnel</h2>
      {data ? <FunnelStages funnel={data} /> : <Status loading={loading} error={error} />}
    </section>
  );
}

function FunnelStages({ funnel }: { funnel: Funnel }) {
  const max = Math.max(0, ...funnel.stages.map((s) => s.users));
  return (
    <ol className="funnel-stages">
      {funnel.stages.map((s) => (
        <li key={s.stage} className="funnel-stage">
          <span className="bar-label">
            {STAGE_LABEL[s.stage] ?? s.stage}
            {/* Counted from what the browser reported: never a conversion (004 §1.5, §8.3). */}
            {s.clientReported === true && ' (client-reported)'}
          </span>
          <span className="bar-track" aria-hidden>
            <span className="bar-fill" style={{ width: `${max > 0 ? (s.users / max) * 100 : 0}%` }} />
          </span>
          {/* invite_opened is anonymous, so it counts opens (004 §5). */}
          <span className="bar-value">
            {count(s.users)} {s.stage === 'invite_opened' ? 'opens' : 'users'}
          </span>
          {s.fromPrevious !== undefined && s.fromPrevious !== null && (
            <span className="meta">{pct(s.fromPrevious)} of previous</span>
          )}
        </li>
      ))}
    </ol>
  );
}

export function FunnelsPage({ range }: { range: DateRange }) {
  return (
    <div className="admin-page admin-columns">
      <FunnelView name="participant" range={range} />
      <FunnelView name="blocked_creator" range={range} />
    </div>
  );
}

export function ConversionPage({ range }: { range: DateRange }) {
  const api = useApi();
  const [win, setWin] = useState<ConversionWindow>('7d');
  const { data, error, loading } = useMetric(JSON.stringify([range, win]), () =>
    api.metrics.conversion(range, win),
  );
  return (
    <div className="admin-page">
      <div className="row" role="group" aria-label="Attribution window">
        {(['24h', '7d', '30d'] as const).map((w) => (
          <button
            key={w}
            type="button"
            className={`btn ${w === win ? 'btn-primary' : 'btn-secondary'}`}
            aria-pressed={w === win}
            onClick={() => setWin(w)}
          >
            {w}
          </button>
        ))}
      </div>
      {data ? (
        <>
          <table className="arms">
            <thead>
              <tr>
                <th scope="col">Arm</th>
                <th scope="col">Users</th>
                <th scope="col">Converted</th>
                <th scope="col">Rate</th>
              </tr>
            </thead>
            <tbody>
              {(
                [
                  ['Saw the party', data.exposed],
                  ['Holdout', data.holdout],
                ] as const
              ).map(([name, arm]) => (
                <tr key={name}>
                  <th scope="row">{name}</th>
                  <td>{count(arm.users)}</td>
                  <td>{count(arm.converted)}</td>
                  <td>{pct(arm.rate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.insufficientSample ? (
            <p className="banner banner-warn" role="status">Not enough users yet to call a lift</p>
          ) : (
            <div className="tile lift">
              <span className="tile-label">Lift</span>
              <span className="tile-value">
                {data.liftPct === null ? '—' : `${data.liftPct > 0 ? '+' : ''}${data.liftPct.toFixed(1)}%`}
              </span>
              {data.liftPct === null && <span className="meta">No holdout conversions yet</span>}
            </div>
          )}
        </>
      ) : (
        <Status loading={loading} error={error} />
      )}
    </div>
  );
}

interface FeedbackList {
  key: string;
  items: FeedbackItem[];
  cursor: string | null;
  error: unknown;
  loadingMore: boolean;
}

export function FeedbackPage({ range }: { range: DateRange }) {
  const api = useApi();
  const forbid = useContext(ForbiddenContext);
  const [rating, setRating] = useState<number | null>(null);
  const key = JSON.stringify([range, rating]);
  const [list, setList] = useState<FeedbackList | null>(null);

  const fetchPage = (cursor: string | null) =>
    api.metrics.feedback(range, { rating, cursor }).then(
      (page) =>
        setList((prev) => ({
          key,
          items: cursor && prev?.key === key ? [...prev.items, ...page.items] : page.items,
          cursor: page.nextCursor,
          error: null,
          loadingMore: false,
        })),
      (error: unknown) => {
        if (error instanceof ApiError && error.status === 403) forbid();
        setList((prev) => ({
          key,
          items: prev?.key === key ? prev.items : [],
          cursor: prev?.key === key ? prev.cursor : null,
          error,
          loadingMore: false,
        }));
      },
    );

  useEffect(() => {
    void fetchPage(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` names everything the request reads
  }, [key]);

  const current = list?.key === key ? list : null;
  const more = () => {
    if (!current?.cursor) return;
    setList({ ...current, loadingMore: true });
    void fetchPage(current.cursor);
  };

  return (
    <div className="admin-page">
      <label className="inline-field">
        <span>Rating</span>
        <select
          value={rating ?? ''}
          onChange={(e) => setRating(e.target.value === '' ? null : Number(e.target.value))}
        >
          <option value="">All ratings</option>
          {[1, 2, 3, 4, 5].map((n) => (
            <option key={n} value={n}>{n} ★</option>
          ))}
        </select>
      </label>
      {!current ? (
        <p className="empty">Loading…</p>
      ) : (
        <>
          {current.items.length === 0 && !current.error && <p className="empty">No feedback in this range.</p>}
          <ul className="feedback-list" aria-label="Feedback">
            {current.items.map((f, i) => (
              <li key={i} className="feedback-item">
                <span className="feedback-rating" aria-label={`${f.rating} of 5`}>
                  {'★'.repeat(f.rating)}
                  <span className="dim">{'★'.repeat(Math.max(0, 5 - f.rating))}</span>
                </span>
                <p className="feedback-comment">{f.comment ?? <span className="meta">No comment</span>}</p>
                <span className="meta">
                  {new Date(f.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}
                </span>
              </li>
            ))}
          </ul>
          {current.error !== null && <Status loading={false} error={current.error} />}
          {current.cursor && (
            <SecondaryButton disabled={current.loadingMore} onClick={more}>
              Load more
            </SecondaryButton>
          )}
        </>
      )}
    </div>
  );
}
