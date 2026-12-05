import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/http';
import { MetricsApi, type Conversion, type Funnel, type Overview } from '../../api/metrics';
import { addDays, defaultRange, kolkataToday, pct, rangeDays, rangeError } from '../admin/format';
import { admin, fakeApi, fakeMetrics, renderApp, resetStores } from './helpers';

afterEach(cleanup);
beforeEach(() => resetStores(admin));

const overview: Overview = {
  parties: 1240, participants: 9870, uniqueJoiners: 7210,
  participantsPerParty: { p50: 6, p90: 18 },
  watchPct: { all: 0.71, nonSubscribers: 0.64 },
  completionRate: 0.58,
  endReasons: { HOST_ENDED: 610, HOST_TIMEOUT: 92, IDLE: 488, ABANDONED: 50 },
  rating: { mean: 4.2, distribution: { 1: 31, 2: 40, 3: 120, 4: 410, 5: 620 } },
  interactionsPerParticipantMinute: 0.42,
};

const conversion = (over: Partial<Conversion> = {}): Conversion => ({
  window: '7d',
  exposed: { users: 6480, converted: 486, rate: 0.075 },
  holdout: { users: 720, converted: 36, rate: 0.05 },
  liftPct: 50.0,
  insufficientSample: false,
  ...over,
});

const funnels: Record<string, Funnel> = {
  participant: { funnel: 'participant', stages: [
    { stage: 'invite_opened', users: 12000 },
    { stage: 'participant_joined', users: 7210, fromPrevious: 0.6 },
    { stage: 'subscription_started', users: 540, fromPrevious: 0.075 },
  ] },
  blocked_creator: { funnel: 'blocked_creator', stages: [
    { stage: 'create_party_blocked', users: 900 },
    { stage: 'cta_clicked', users: 300, fromPrevious: 0.333, clientReported: true },
    { stage: 'subscription_started', users: 90, fromPrevious: 0.3 },
  ] },
};

const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));

describe('admin dashboard (plan 009, 005 §8c)', () => {
  it('Overview: tiles and bars from /overview, for the last 7 days by default', async () => {
    const overviewFn = vi.fn(() => Promise.resolve(overview));
    renderApp('/admin', fakeApi({ metrics: fakeMetrics({ overview: overviewFn }) }));
    expect(await screen.findByText('1,240')).toBeTruthy();
    expect(screen.getByText('9,870')).toBeTruthy();
    expect(screen.getByText('6 / 18')).toBeTruthy();
    expect(screen.getByText('71%')).toBeTruthy();
    expect(screen.getByText('58%')).toBeTruthy();
    expect(screen.getByText('4.2')).toBeTruthy();
    const reasons = within(screen.getByRole('list', { name: 'End reasons' }));
    expect(reasons.getByText('Nobody joined')).toBeTruthy();
    expect(reasons.getByText('610')).toBeTruthy();
    const ratings = within(screen.getByRole('list', { name: 'Rating distribution' }));
    expect(ratings.getByText('620')).toBeTruthy();
    expect(overviewFn).toHaveBeenCalledWith(defaultRange());
    expect(screen.getByRole('link', { name: 'Engineering SLIs in Grafana' }).getAttribute('href')).toBe('http://localhost:3000');
  });

  it('Overview with no data: nulls show as a dash, never crash', async () => {
    const empty: Overview = {
      parties: 0, participants: 0, uniqueJoiners: 0,
      participantsPerParty: { p50: null, p90: null },
      watchPct: { all: null, nonSubscribers: null },
      completionRate: null,
      endReasons: { HOST_ENDED: 0, HOST_TIMEOUT: 0, IDLE: 0, ABANDONED: 0 },
      rating: { mean: null, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } },
      interactionsPerParticipantMinute: null,
    };
    renderApp('/admin', fakeApi({ metrics: fakeMetrics({ overview: vi.fn(() => Promise.resolve(empty)) }) }));
    expect(await screen.findByText('— / —')).toBeTruthy();
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(4);
  });

  it('the date range applies to every page; more than 90 days is refused before asking', async () => {
    const overviewFn = vi.fn(() => Promise.resolve(overview));
    const funnel = vi.fn((_r: unknown, name: string) => Promise.resolve(funnels[name] as Funnel));
    renderApp('/admin', fakeApi({ metrics: fakeMetrics({ overview: overviewFn, funnel }) }));
    await screen.findByText('1,240');
    const from = screen.getByLabelText('From');
    fireEvent.change(from, { target: { value: '2026-11-01' } });
    await waitFor(() => expect(overviewFn).toHaveBeenLastCalledWith({ from: '2026-11-01', to: kolkataToday() }));
    tab('Funnels');
    await screen.findByText('12,000 opens');
    expect(funnel).toHaveBeenCalledWith({ from: '2026-11-01', to: kolkataToday() }, 'participant');

    const calls = funnel.mock.calls.length;
    fireEvent.change(from, { target: { value: addDays(kolkataToday(), -90) } });
    expect(screen.getByRole('alert').textContent).toBe('Pick at most 90 days.');
    expect(funnel.mock.calls.length).toBe(calls);
  });

  it('Trends: one metric at a time, day or week buckets', async () => {
    const timeseries = vi.fn((_r: unknown, metric: string, granularity: string) => Promise.resolve(
      metric === 'parties'
        ? { metric: 'parties' as const, points: [{ bucket: '2026-12-01', value: granularity === 'day' ? 180 : 900 }] }
        : { metric: 'completion_rate' as const, points: [{ bucket: '2026-12-01', value: 0.58 }] },
    ));
    renderApp('/admin', fakeApi({ metrics: fakeMetrics({ overview: vi.fn(() => Promise.resolve(overview)), timeseries }) }));
    tab('Trends');
    expect(await screen.findByText('180')).toBeTruthy();
    expect(screen.getByText('2026-12-01')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Buckets'), { target: { value: 'week' } });
    expect(await screen.findByText('900')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Metric'), { target: { value: 'completion_rate' } });
    expect(await screen.findByText('58%')).toBeTruthy();
    expect(timeseries).toHaveBeenLastCalledWith(defaultRange(), 'completion_rate', 'week');
  });

  it('Funnels: both side by side, counts and conversion from the previous stage; cta_clicked client-reported', async () => {
    const funnel = vi.fn((_r: unknown, name: string) => Promise.resolve(funnels[name] as Funnel));
    renderApp('/admin', fakeApi({ metrics: fakeMetrics({ overview: vi.fn(() => Promise.resolve(overview)), funnel }) }));
    tab('Funnels');
    const participant = within(await screen.findByRole('region', { name: 'Participant funnel' }));
    expect(await participant.findByText('12,000 opens')).toBeTruthy();
    expect(participant.getByText('7,210 users')).toBeTruthy();
    expect(participant.getByText('60% of previous')).toBeTruthy();
    expect(participant.getByText('7.5% of previous')).toBeTruthy();
    const blocked = within(screen.getByRole('region', { name: 'Blocked creator funnel' }));
    expect(await blocked.findByText('Subscribe CTA clicked (client-reported)')).toBeTruthy();
    expect(blocked.getByText('33.3% of previous')).toBeTruthy();
  });

  it('Conversion: arms and lift; window picker defaults to 7d', async () => {
    const conversionFn = vi.fn(() => Promise.resolve(conversion()));
    renderApp('/admin', fakeApi({ metrics: fakeMetrics({ overview: vi.fn(() => Promise.resolve(overview)), conversion: conversionFn }) }));
    tab('Conversion');
    expect(await screen.findByText('+50.0%')).toBeTruthy();
    expect(screen.getByText('6,480')).toBeTruthy();
    expect(screen.getByText('7.5%')).toBeTruthy();
    expect(screen.getByText('5%')).toBeTruthy();
    expect(conversionFn).toHaveBeenCalledWith(defaultRange(), '7d');
    expect(screen.getByRole('button', { name: '7d' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '30d' }));
    await waitFor(() => expect(conversionFn).toHaveBeenLastCalledWith(defaultRange(), '30d'));
  });

  it('Conversion: insufficientSample shows the warning instead of the lift', async () => {
    const conversionFn = vi.fn(() => Promise.resolve(conversion({ holdout: { users: 40, converted: 2, rate: 0.05 }, insufficientSample: true })));
    renderApp('/admin', fakeApi({ metrics: fakeMetrics({ overview: vi.fn(() => Promise.resolve(overview)), conversion: conversionFn }) }));
    tab('Conversion');
    expect(await screen.findByText('Not enough users yet to call a lift')).toBeTruthy();
    expect(screen.queryByText('+50.0%')).toBeNull();
    expect(screen.queryByText('Lift')).toBeNull();
  });

  it('Feedback: newest first as served, no author, filter by rating, load more by cursor', async () => {
    const feedback = vi.fn((_r: unknown, q: { rating: number | null; cursor: string | null }) => Promise.resolve(
      q.rating === 2
        ? { items: [{ partyId: '5', rating: 2, comment: 'lagged a lot', createdAt: '2026-12-04T10:00:00Z' }], nextCursor: null }
        : q.cursor === null
          ? { items: [{ partyId: '9', rating: 5, comment: 'so fun', createdAt: '2026-12-05T10:00:00Z' }], nextCursor: 'c2' }
          : { items: [{ partyId: '8', rating: 4, comment: null, createdAt: '2026-12-04T09:00:00Z' }], nextCursor: null },
    ));
    renderApp('/admin', fakeApi({ metrics: fakeMetrics({ overview: vi.fn(() => Promise.resolve(overview)), feedback }) }));
    tab('Feedback');
    expect(await screen.findByText('so fun')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('No comment')).toBeTruthy();
    expect(feedback).toHaveBeenLastCalledWith(defaultRange(), { rating: null, cursor: 'c2' });
    const items = within(screen.getByRole('list', { name: 'Feedback' })).getAllByRole('listitem');
    expect(items.map((i) => i.querySelector('.feedback-comment')?.textContent)).toEqual(['so fun', 'No comment']);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();

    fireEvent.change(screen.getByLabelText('Rating'), { target: { value: '2' } });
    expect(await screen.findByText('lagged a lot')).toBeTruthy();
    expect(screen.queryByText('so fun')).toBeNull();
    expect(feedback).toHaveBeenLastCalledWith(defaultRange(), { rating: 2, cursor: null });
  });

  it('403 from the API shows "Admins only"', async () => {
    renderApp('/admin', fakeApi({ metrics: fakeMetrics({
      overview: vi.fn(() => Promise.reject(new ApiError(403, 'FORBIDDEN', 'Admins only.'))),
    }) }));
    expect(await screen.findByText('Admins only')).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Overview' })).toBeNull();
  });

  it.each([
    [new ApiError(422, 'INVALID_RANGE', 'Pick a range of at most 90 days.'), 'Pick a range of at most 90 days.'],
    [new ApiError(429, 'RATE_LIMITED', 'x'), 'Too many requests. Wait a minute and try again.'],
    [new ApiError(500, 'INTERNAL', 'x'), "Couldn't load these numbers. Try again."],
  ])('other errors show their copy (%s)', async (err, copy) => {
    renderApp('/admin', fakeApi({ metrics: fakeMetrics({ overview: vi.fn(() => Promise.reject(err)) }) }));
    expect((await screen.findByRole('alert')).textContent).toBe(copy);
  });
});

describe('admin range and number helpers', () => {
  it('a range counts its days inclusively; at most 90', () => {
    expect(rangeDays({ from: '2026-12-01', to: '2026-12-01' })).toBe(1);
    expect(rangeDays(defaultRange(new Date('2026-12-05T20:00:00Z')))).toBe(7);
    expect(rangeError({ from: '2026-09-07', to: '2026-12-05' })).toBeNull(); // 90 days
    expect(rangeError({ from: '2026-09-06', to: '2026-12-05' })).toBe('Pick at most 90 days.');
    expect(rangeError({ from: '2026-12-06', to: '2026-12-05' })).toBe('The start date must be on or before the end date.');
    expect(rangeError({ from: '', to: '2026-12-05' })).toBe('Pick a start and end date.');
  });

  it('"today" is the Asia/Kolkata day', () => {
    expect(kolkataToday(new Date('2026-12-05T20:00:00Z'))).toBe('2026-12-06'); // 01:30 IST
  });

  it('percentages keep one decimal at most', () => {
    expect(pct(0.71)).toBe('71%');
    expect(pct(0.075)).toBe('7.5%');
    expect(pct(null)).toBe('—');
  });
});

describe('MetricsApi (004 §8)', () => {
  it('sends the range and params to /v1/admin/metrics with the token', async () => {
    const fetchFn = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 })));
    const api = new MetricsApi(fetchFn as unknown as typeof fetch, () => 'jwt');
    const range = { from: '2026-11-29', to: '2026-12-05' };
    await api.feedback(range, { rating: 3, cursor: 'abc' });
    await api.feedback(range, { rating: null, cursor: null });
    await api.overview(range);
    await api.timeseries(range, 'rating_mean', 'week');
    await api.funnel(range, 'blocked_creator');
    await api.conversion(range, '24h');
    const urls = fetchFn.mock.calls.map((c) => c[0]);
    expect(urls).toEqual([
      '/v1/admin/metrics/feedback?from=2026-11-29&to=2026-12-05&limit=50&rating=3&cursor=abc',
      '/v1/admin/metrics/feedback?from=2026-11-29&to=2026-12-05&limit=50',
      '/v1/admin/metrics/overview?from=2026-11-29&to=2026-12-05',
      '/v1/admin/metrics/timeseries?from=2026-11-29&to=2026-12-05&metric=rating_mean&granularity=week',
      '/v1/admin/metrics/funnel?from=2026-11-29&to=2026-12-05&funnel=blocked_creator',
      '/v1/admin/metrics/conversion?from=2026-11-29&to=2026-12-05&window=24h',
    ]);
    expect((fetchFn.mock.calls[0]?.[1]?.headers as Record<string, string>).Authorization).toBe('Bearer jwt');
  });
});
