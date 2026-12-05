import { request, type Fetch } from './http';

// Admin metrics API, served by the analytics service under /v1/admin/metrics
// (004 §8). Aggregates only: these DTOs have no identity fields (AC-19).

export const METRICS_BASE = '/v1/admin/metrics';

/** ISO dates (Asia/Kolkata days), inclusive; at most 90 days apart (004 §8.2). */
export interface DateRange {
  from: string;
  to: string;
}

export type EndReasonKey = 'HOST_ENDED' | 'HOST_TIMEOUT' | 'IDLE' | 'ABANDONED';
export type RatingKey = '1' | '2' | '3' | '4' | '5';

export interface Overview {
  parties: number;
  participants: number;
  uniqueJoiners: number;
  // Null when there is nothing to measure (no parties, no watch time, no content).
  participantsPerParty: { p50: number | null; p90: number | null };
  watchPct: { all: number | null; nonSubscribers: number | null };
  completionRate: number | null;
  endReasons: Record<EndReasonKey, number>;
  rating: { mean: number | null; distribution: Record<RatingKey, number> };
  interactionsPerParticipantMinute: number | null;
}

export type Metric = 'parties' | 'participants' | 'completion_rate' | 'rating_mean' | 'non_subscriber_watch_pct';
export type Granularity = 'day' | 'week';

export interface Timeseries {
  metric: Metric;
  points: { bucket: string; value: number | null }[];
}

export type FunnelName = 'participant' | 'blocked_creator';

export interface FunnelStage {
  stage: string;
  users: number;
  /** Absent on the first stage. */
  fromPrevious?: number | null;
  /** Counted from client-reported events (cta_clicked): shown, never a conversion. */
  clientReported?: boolean;
}

export interface Funnel {
  funnel: FunnelName;
  stages: FunnelStage[];
}

export type ConversionWindow = '24h' | '7d' | '30d';

export interface Arm {
  users: number;
  converted: number;
  rate: number;
}

export interface Conversion {
  window: ConversionWindow;
  exposed: Arm;
  holdout: Arm;
  /** Null when the holdout rate is 0. */
  liftPct: number | null;
  /** Either arm under 100 users: show a warning, not the lift. */
  insufficientSample: boolean;
}

export interface FeedbackItem {
  partyId: string;
  rating: number;
  comment: string | null;
  createdAt: string;
}

export interface FeedbackPage {
  items: FeedbackItem[];
  nextCursor: string | null;
}

export interface FeedbackQuery {
  rating: number | null;
  cursor: string | null;
}

export class MetricsApi {
  constructor(
    private readonly fetchFn: Fetch,
    private readonly token: () => string | null,
  ) {}

  overview(range: DateRange): Promise<Overview> {
    return this.get('/overview', { ...range });
  }

  timeseries(range: DateRange, metric: Metric, granularity: Granularity): Promise<Timeseries> {
    return this.get('/timeseries', { ...range, metric, granularity });
  }

  funnel(range: DateRange, funnel: FunnelName): Promise<Funnel> {
    return this.get('/funnel', { ...range, funnel });
  }

  conversion(range: DateRange, window: ConversionWindow): Promise<Conversion> {
    return this.get('/conversion', { ...range, window });
  }

  feedback(range: DateRange, q: FeedbackQuery): Promise<FeedbackPage> {
    const params: Record<string, string> = { ...range, limit: '50' };
    if (q.rating !== null) params.rating = String(q.rating);
    if (q.cursor !== null) params.cursor = q.cursor;
    return this.get('/feedback', params);
  }

  private get<T>(path: string, params: Record<string, string>): Promise<T> {
    return request(this.fetchFn, `${METRICS_BASE}${path}?${new URLSearchParams(params).toString()}`, {
      token: this.token(),
    });
  }
}
