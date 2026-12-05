import { createContext, useContext, type ReactNode } from 'react';
import type { Fetch } from '../api/http';
import { MetricsApi } from '../api/metrics';
import { PartyApi } from '../api/party';
import { useAuth } from '../store/auth';

/** Admin metrics (analytics service, 004 §8). */
export type Metrics = Pick<MetricsApi, 'overview' | 'timeseries' | 'funnel' | 'conversion' | 'feedback'>;

/** The party API, plus admin metrics; injectable so screens can be tested with a fake. */
export type Api = Pick<
  PartyApi,
  | 'register' | 'login' | 'me' | 'catalog' | 'createParty' | 'myParties' | 'invitePreview' | 'join' | 'reconnect'
  | 'chatHistory' | 'leave' | 'playback' | 'submitFeedback' | 'reportCta' | 'subscribe'
> & { metrics: Metrics };

export function browserApi(): Api {
  const fetchFn: Fetch = (input, init) => fetch(input, init);
  const token = () => useAuth.getState().token;
  return Object.assign(new PartyApi(fetchFn, token), { metrics: new MetricsApi(fetchFn, token) });
}

const ApiContext = createContext<Api | null>(null);

export function ApiProvider({ api, children }: { api: Api; children: ReactNode }) {
  return <ApiContext.Provider value={api}>{children}</ApiContext.Provider>;
}

export function useApi(): Api {
  const api = useContext(ApiContext);
  if (!api) throw new Error('useApi outside ApiProvider');
  return api;
}
