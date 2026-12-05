import { createContext, useContext, type ReactNode } from 'react';
import { PartyApi } from '../api/party';
import { useAuth } from '../store/auth';

/** The party API, injectable so screens can be tested with a fake. */
export type Api = Pick<
  PartyApi,
  'register' | 'login' | 'me' | 'catalog' | 'createParty' | 'myParties' | 'invitePreview' | 'join' | 'reconnect' | 'chatHistory' | 'leave' | 'playback'
>;

export function browserApi(): Api {
  return new PartyApi((input, init) => fetch(input, init), () => useAuth.getState().token);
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
